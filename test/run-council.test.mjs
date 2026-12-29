import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LEAD, SECOND, THIRD, fixture, git, plan, statesOf } from "./run-fixture.mjs";
import { formatRunReport } from "../src/run-loop.mjs";
import { reportBack } from "../src/run-cli.mjs";
import { parseChoice, parsePosition, parseProposal, parseScores, parseVote, rankIdeas, tally } from "../src/run-council.mjs";
import { paidProblems, readUsage } from "../src/preflight.mjs";

const THREE = [LEAD, SECOND, THIRD], kinds = run => run.sent.map(entry => entry.kind);
const shared = (run, name) => fs.readFileSync(path.join(run.base.directory, name), "utf8");
const ideas = (...titles) => JSON.stringify({ summary: "s", ideas: titles.map(title => ({ title, idea: `${title} in full` })) });
const missing = (...files) => JSON.stringify({ done: false, missing: files.map(file => ({ title: `write ${file}`, task: `write ${file}`, evidence: `ls shows no ${file}` })) });

test("everybody proposes without the others, the lead joins it, an objection changes the draft once", async t => {
  let proposals, seen, drafts = 0;
  const run = fixture(t, { members: THREE, act: {
    propose: ({ member }) => plan(`${member.id}.txt`),
    draft: ({ order }) => { drafts++; seen = order.task; return plan(drafts === 1 ? "wrong.txt" : "right.txt"); },
    agree: ({ member }) => drafts === 1 && member.id === "third" ? '{"position":"object","reason":"wrong.txt misses the point"}' : '{"position":"agree"}' } });
  const loop = await run.start();
  await loop.step();
  assert.deepEqual(kinds(run), ["propose", "propose", "propose"]);
  assert.equal(fs.existsSync(path.join(run.base.directory, "proposals.md")), false);
  const state = await run.drive(loop);
  proposals = shared(run, "proposals.md");
  for (const name of ["lead.txt", "second.txt", "third.txt"]) assert.match(proposals, new RegExp(name));
  assert.doesNotMatch(proposals, /codex|antigravity|claude/);
  assert.match(seen, /wrong\.txt misses the point/);
  assert.deepEqual([drafts, state.lead, run.nightFiles()], [2, "codex:lead", ["base.txt", "right.txt"]]);
  assert.match(formatRunReport(run.run, state), /all 3 chats agree that the goal is reached/);
});

test("an objection that stays is written down and does not go round for ever", async t => {
  const run = fixture(t, { tasks: plan("one.txt"), act: { agree: () => '{"position":"object","reason":"too small"}' } }), state = await run.drive(await run.start());
  assert.equal(kinds(run).filter(kind => kind === "draft").length, 2);
  assert.match(formatRunReport(run.run, state), /antigravity:second \| objects \| too small/);
});

test("without a lead the majority chooses the plan", async t => {
  const run = fixture(t, { members: THREE, lead: undefined, act: { propose: ({ member }) => plan(`${member.id}.txt`), draft: () => plan("joint.txt"), choose: () => '{"choice":"b"}' } });
  const state = await run.drive(await run.start({ shuffle: list => list }));
  assert.deepEqual([state.chosen.by, state.chosen.votes, state.chosen.clear, state.lead], ["antigravity:second", 3, true, "antigravity:second"]);
  assert.equal(kinds(run).filter(kind => kind === "choose").length, 3);
});

test("a tie is voted on once more with the reasons, then the smallest plan leads", async t => {
  let again;
  const run = fixture(t, { lead: undefined, act: { propose: ({ member }) => member.id === "lead" ? plan("one.txt", "two.txt") : plan("one.txt"),
    choose: ({ member, order }) => { if (/no majority/.test(order.task)) again = order.task; return member.id === "lead" ? '{"choice":"A","reason":"covers both"}' : '{"choice":"B","reason":"simpler"}'; } } });
  const state = await run.drive(await run.start({ shuffle: list => list }));
  assert.match(again, /covers both[\s\S]*simpler/);
  assert.deepEqual([kinds(run).filter(kind => kind === "choose").length, state.chosen.letter, state.chosen.clear], [4, "B", false]);
});

test("what a vote finds missing becomes work, and the run ends when all say the goal is reached", async t => {
  let votes = 0;
  const run = fixture(t, { tasks: plan("one.txt"), act: { vote: ({ member }) => ++votes <= 2 && member.id === "second" ? missing("two.txt") : '{"done":true}' } });
  const state = await run.drive(await run.start());
  assert.deepEqual([statesOf(state), state.votes.length, run.nightFiles()], [["merged", "merged"], 2, ["base.txt", "one.txt", "two.txt"]]);
  assert.equal(state.tasks[1].writtenBy, "antigravity:second");
  assert.match(state.reason, /all 2 chats agree/);
});

test("the same gap is not opened twice, and voting stops after three votes or two without progress", async t => {
  const same = fixture(t, { tasks: plan("one.txt"), act: { vote: () => missing("ONE.txt!").replace("write ONE.txt!", "Write, one.txt") } });
  assert.match((await same.drive(await same.start())).reason, /nothing new was named/);
  let count = 0;
  const wishes = fixture(t, { tasks: plan("one.txt"), act: { vote: ({ member }) => member.id === "lead" ? '{"done":true}' : missing(`more${count++}.txt`) } });
  const long = await wishes.drive(await wishes.start(), { most: 120 });
  assert.match(long.reason, /did not agree in 3 votes/);
  assert.match(formatRunReport(wishes.run, long), /Still open according to:[\s\S]*more2\.txt/);
  const stuck = fixture(t, { tasks: plan("one.txt"), act: { work: () => "done", vote: () => missing(`more${count++}.txt`) } });
  assert.match((await stuck.drive(await stuck.start(), { most: 120 })).reason, /nothing was merged/);
});

test("a brainstorm scores and joins ideas, changes nothing, and uses no skill unless the owner says so", async t => {
  for (const skills of [undefined, true]) {
    let asked;
    const run = fixture(t, { kind: "brainstorm", skills, act: { propose: ({ order, member }) => { asked = order.task; return ideas(`${member.id} idea`, `${member.id} other`); },
      score: ({ member }) => JSON.stringify({ top: member.id === "lead" ? ["B1", "A1"] : ["B1"], build: [{ title: `${member.id} built`, idea: "better" }] }), draft: () => ideas("joint idea") } });
    const branches = git(run.repo, "branch", "--list"), state = await run.drive(await run.start({ shuffle: list => list }));
    assert.match(asked, skills ? /may use one skill/ : /Use no skill, no plugin/);
    assert.deepEqual([state.ideas[0].id, state.ideas[0].points, state.reason], ["B1", 6, "the joint result is ready"]);
    assert.match(shared(run, "proposals.md"), /N1\. lead built/);
    assert.equal(git(run.repo, "branch", "--list"), branches);
    assert.equal(fs.existsSync(run.run.workspace), false);
    assert.match(formatRunReport(run.run, state), /joint idea in full/);
  }
});

test("a plan run ends with the plan; a later run starts from it without planning again", async t => {
  const first = fixture(t, { kind: "plan", check: undefined }), planned = await first.drive(await first.start());
  assert.deepEqual([planned.reason, planned.tasks.length, kinds(first).includes("work")], ["the joint plan is ready", 0, false]);
  const second = fixture(t, { plan: planned.result }), state = await second.drive(await second.start());
  assert.deepEqual([statesOf(state), kinds(second)[0]], [["merged", "merged"], "work"]);
});

test("a plan only one chat stands behind is not called joint", async t => {
  const silent = fixture(t, { kind: "plan", act: { propose: ({ member }) => member.id === "second" ? "no idea" : plan("one.txt"), agree: () => "hm" } });
  const alone = await silent.drive(await silent.start());
  assert.match(alone.reason, /fewer than two members were left/);
  assert.equal(alone.tasks.length, 0);
});

test("the report goes to the chat that asked: once when it is opened, once more when not, never to Claude", async t => {
  const run = fixture(t, { kind: "plan" }), { orders } = run.base, log = () => {};
  for (const [by, opens, sends] of [["codex:lead", true, 1], ["codex:lead", false, 2], ["claude:lead", true, 0], ["local-operator", true, 0]]) {
    const sent = [];
    await reportBack({ ...run.run, by }, orders, "/tmp/report.md", log, { waitMs: 60, stepMs: 5, send: async ({ to, message }) => { sent.push(to); if (opens) orders.show(message.match(/o-[0-9a-f]{12}/)[0], { CODEX_THREAD_ID: "lead" }); } });
    assert.deepEqual(sent, Array(sends).fill(by));
  }
});

test("the owner may move in their own checkout while chats only think", async t => {
  const run = fixture(t, { kind: "plan" }), loop = await run.start();
  await loop.step();
  git(run.repo, "commit", "-q", "--allow-empty", "-m", "x");
  assert.equal((await run.drive(loop)).reason, "the joint plan is ready");
});

test("answers are read strictly", () => {
  assert.equal(parseProposal("```json\n" + plan("a") + "\n```", "build", 5).entries.length, 1);
  assert.equal(parseProposal(`Here: ${ideas("a")}`, "brainstorm", 5).summary, "s");
  for (const bad of ["", "[]", plan("a", "b", "c"), ideas("a"), '[{"title":"x"}]', '[{"title":"","task":"y"}]', `[{"title":"${"x".repeat(121)}","task":"y"}]`]) assert.equal(parseProposal(bad, "build", 2), undefined);
  assert.equal(parseChoice('{"choice":"C"}', ["A", "B"]), undefined);
  for (const bad of ['{"top":[]}', '{"top":["Z9"]}', '{"top":["A1","A2","A3","A4"]}', '{"top":"A1"}']) assert.equal(parseScores(bad, ["A1", "A2", "A3", "A4"]), undefined);
  assert.deepEqual(parseScores('{"top":["a1","A1"]}', ["A1"]).top, ["A1"]);
  assert.equal(parsePosition('{"position":"maybe"}'), undefined);
  for (const bad of ['{"done":"true"}', '{"done":false}', '{"done":false,"missing":[]}', '{"done":false,"missing":[{"title":"x","task":"y"}]}', "all done"]) assert.equal(parseVote(bad, 5), undefined);
  assert.equal(tally([{ choice: "A" }, { choice: "B" }], [{ letter: "A", entries: [1, 2] }, { letter: "B", entries: [1] }]).clear, false);
  assert.deepEqual(rankIdeas([{ id: "A1" }, { id: "B1" }], [{ top: ["B1", "A1"] }]).map(idea => idea.points), [3, 2]);
});

test("until the plan is empty: never where it could start to cost, or where nobody knows", async () => {
  const codex = async remaining => ({ app: "codex", usage: await readUsage("codex", { run: async () => JSON.stringify([{ provider: "codex", credits: { balanceReadSucceeded: true, remaining }, usage: { secondary: { usedPercent: 5, windowMinutes: 10080 } } }]) }) });
  const claude = { app: "claude", usage: { known: true, used: 5 } };
  assert.deepEqual(paidProblems([await codex(0)]), []);
  assert.match(paidProblems([await codex(3)], ["codex"])[0], /at your cost/);
  assert.match(paidProblems([await codex(0), claude])[0], /claude.*cannot be read/);
  assert.deepEqual(paidProblems([await codex(0), claude], ["claude"]), []);
});
