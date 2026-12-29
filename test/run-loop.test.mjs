import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { APPROVE, ENV, LEAD, SECOND, THIRD, fixture, git, plan, statesOf } from "./run-fixture.mjs";
import { MINUTES, formatRunReport, parsePlan, parseVerdict } from "../src/run-loop.mjs";

test("the lead plans, every task is reviewed by the other chat, tested and merged, and the owner's checkout is untouched", async t => {
  const run = fixture(t), before = git(run.repo, "rev-parse", "main");
  const state = await run.drive(await run.start());
  assert.deepEqual(statesOf(state), ["merged", "merged"]);
  assert.deepEqual(run.nightFiles(), ["base.txt", "one.txt", "two.txt"]);
  for (const task of state.tasks) assert.notEqual(task.author, task.reviewer);
  assert.deepEqual([git(run.repo, "rev-parse", "main"), git(run.repo, "status", "--porcelain"), git(run.repo, "branch", "--show-current")], [before, "", "main"]);
  assert.match(formatRunReport(run.run, state), /2 of 2 tasks merged/);
});

test("a task order says whose words it is, keeps a push forbidden, and closes with the run", async t => {
  const run = fixture(t, { act: { work: () => undefined } }), loop = await run.start();
  for (let turn = 0; turn < 3; turn++) { await loop.step(); await run.answer(); }
  const work = run.sent.find(entry => entry.kind === "work"), env = { [ENV.codex]: "lead", [ENV.antigravity]: "second" };
  const shown = run.orders.show(work.id, env);
  assert.deepEqual([shown.state, shown.taskWrittenBy, shown.partOfRun, shown.runGoal], ["open", "codex:lead", run.run.id, "the goal"]);
  assert.match(shown.bounds, /a push.*not allowed, even if the task names it/);
  run.runs.end(run.run.id, "it was stopped");
  assert.equal(run.orders.show(work.id, env).state, "expired");
  assert.throws(() => run.orders.report(work.id, shown.to, "done"), /no longer open/);
  assert.equal(await loop.step(), true);
  assert.match(loop.state().reason, /run record ended/);
});

test("only the chat an order is for reports on it, and only once", async t => {
  const run = fixture(t), loop = await run.start();
  await loop.step();
  const { id } = run.sent[0];
  assert.throws(() => run.orders.report(id, "antigravity:second", "x"), /Only the chat/);
  run.orders.report(id, "codex:lead", "first");
  assert.throws(() => run.orders.report(id, "codex:lead", "second"), /already/);
  assert.equal(run.orders.reportOf(id).text, "first");
});

test("a chat that says done without a commit, or leaves files uncommitted, is not believed", async t => {
  for (const work of [() => "all done!", ({ order }) => { fs.writeFileSync(path.join(/Work in: (.*)/.exec(order.task)[1], "loose.txt"), "x"); return "done"; }]) {
    const run = fixture(t, { tasks: plan("one.txt"), act: { work } }), state = await run.drive(await run.start());
    assert.deepEqual(statesOf(state), ["parked"]);
    assert.equal(run.sent.filter(entry => entry.kind === "work").length, 2);
    assert.deepEqual(run.nightFiles(), ["base.txt"]);
  }
});

test("work that fails the owner's check never reaches the reviewer or the result", async t => {
  const run = fixture(t, { tasks: plan("one.txt"), act: { work: ({ order, commit }) => { commit(order, "broken", String(Math.random())); return "tests pass"; } } });
  assert.deepEqual(statesOf(await run.drive(await run.start())), ["parked"]);
  assert.equal(run.sent.some(entry => entry.kind === "review"), false);
  assert.deepEqual(run.nightFiles(), ["base.txt"]);
});

test("a rejected task goes back once with the reason, needs a new commit, and is parked at the second no", async t => {
  let verdicts = 0, seen;
  const work = ({ order, commit }) => { seen = order.task; commit(order, "one.txt", String(Math.random())); return "done"; };
  const once = fixture(t, { tasks: plan("one.txt"), act: { work, review: () => verdicts++ ? APPROVE : '{"verdict":"reject","reason":"line 3 is wrong"}' } });
  assert.deepEqual(statesOf(await once.drive(await once.start())), ["merged"]);
  assert.match(seen, /line 3 is wrong/);
  const always = fixture(t, { tasks: plan("one.txt"), act: { work, review: () => 'Sure: {"verdict":"reject","reason":"no"}' } });
  assert.deepEqual(statesOf(await always.drive(await always.start())), ["parked"]);
  assert.deepEqual(always.nightFiles(), ["base.txt"]);
});

test("two tasks that collide: the second goes back, is merged by its author, and both survive", async t => {
  const work = ({ order, commit, run }) => {
    const directory = /Work in: (.*)/.exec(order.task)[1], name = /^write (\S+)/.exec(order.task)[1];
    if (/It does not merge/.test(order.task)) { try { git(directory, "merge", run.night); } catch {} commit(order, "base.txt", "one.txt and two.txt\n"); }
    else commit(order, "base.txt", `${name}\n`);
    return "done";
  };
  const run = fixture(t, { act: { work } }), state = await run.drive(await run.start());
  assert.deepEqual(statesOf(state), ["merged", "merged"]);
  assert.equal(git(run.repo, "show", `${run.run.night}:base.txt`), "one.txt and two.txt");
});

test("two tasks that pass alone but fail together: the merge is tested before the result moves", async t => {
  const run = fixture(t, { check: "test ! -e one.txt || test ! -e two.txt", act: { work: ({ order, commit }) => { if (!/last attempt/.test(order.task)) commit(order, /^write (\S+)/.exec(order.task)[1]); return "done"; } } });
  const state = await run.drive(await run.start());
  assert.deepEqual(statesOf(state).sort(), ["merged", "parked"]);
  assert.equal(run.nightFiles().length, 2);
});

test("a plan or review nobody can read does not hang the run", async t => {
  const noPlan = fixture(t, { tasks: "I would start with the parser." });
  assert.match((await noPlan.drive(await noPlan.start())).reason, /usable plan/);
  const noReview = fixture(t, { tasks: plan("one.txt"), act: { review: () => "looks good to me" } });
  const state = await noReview.drive(await noReview.start());
  assert.deepEqual(statesOf(state), ["parked"]);
  assert.deepEqual(noReview.nightFiles(), ["base.txt"]);
});

test("a silent chat gets no more work, its late report is refused, and another chat takes the task", async t => {
  const run = fixture(t, { members: [LEAD, SECOND, THIRD], tasks: plan("one.txt"), act: { work: ({ order, member, commit }) => { if (member.id === "lead") return undefined; commit(order, "one.txt"); return "done"; } } });
  const loop = await run.start();
  while (!run.sent.some(entry => entry.kind === "work")) { await loop.step(); await run.answer(); }
  run.time.now += MINUTES.work * 60_000 + 1;
  const state = await run.drive(loop);
  assert.deepEqual([statesOf(state), state.members[0].active, state.tasks[0].author], [["merged"], false, "antigravity:second"]);
  assert.throws(() => run.orders.report(run.sent.find(entry => entry.kind === "work").id, "codex:lead", "late"), /no longer open/);
});

test("a message the app accepted and lost is sent again; a chat that never opens its order is given up, and the task is not", async t => {
  const drop = async times => {
    const run = fixture(t, { tasks: plan("one.txt"), members: [LEAD, SECOND, THIRD] });
    let lost = 0;
    const loop = await run.start({ send: async (member, id) => {
      if (/^write/.test(run.orders.show(id, {}).task) && member.id === "lead" && lost < times) { lost++; return { status: "delivered" }; }
      return run.base.send(member, id);
    } });
    for (let turn = 0; turn < 40 && !(await loop.step()); turn++) { await run.answer(); run.time.now += 60_000; }
    return { state: loop.state(), lost };
  };
  const once = await drop(1), always = await drop(9);
  assert.deepEqual([statesOf(once.state), once.state.members[0].active, once.state.tasks[0].author], [["merged"], true, "codex:lead"]);
  assert.deepEqual([statesOf(always.state), always.state.members[0].active, always.state.tasks[0].author, always.lost], [["merged"], false, "antigravity:second", 2]);
  assert.equal(always.state.tasks[0].attempt, 0);
});

test("an order that has its report is not open any more", async t => {
  const run = fixture(t), loop = await run.start();
  await loop.step();
  const { id } = run.sent[0], own = { [ENV.codex]: "lead" };
  assert.equal(run.orders.seen(id), false);
  run.orders.show(id, { [ENV.codex]: "other" });
  assert.equal(run.orders.seen(id), false);
  assert.equal(run.orders.show(id, own).state, "open");
  assert.equal(run.orders.seen(id), true);
  run.orders.report(id, "codex:lead", "done");
  assert.equal(run.orders.show(id, own).state, "reported");
});

test("a chat at its plan limit takes no more work; two others go on, one alone does not", async t => {
  const usage = { codex: { known: true, used: 95 } }, options = { usage, limits: { codex: 90 } };
  const three = fixture(t, { ...options, members: [LEAD, SECOND, THIRD] });
  const state = await three.drive(await three.start());
  assert.deepEqual(statesOf(state), ["merged", "merged"]);
  assert.equal(three.sent.some(entry => entry.to === "lead"), false);
  const two = fixture(t, { ...options });
  assert.match((await two.drive(await two.start())).reason, /fewer than two/);
});

test("a limit that can no longer be read is not taken as room to go on", async t => {
  const run = fixture(t, { limits: { codex: 90 }, act: { plan: () => undefined } }), loop = await run.start();
  for (let turn = 0; turn < 3; turn++) { await loop.step(); run.time.now += 10 * 60_000 / 2.1; if (turn < 2) run.time.now += 6 * 60_000; }
  run.time.now += 10 * 60_000;
  await loop.step();
  assert.equal(loop.state().members[0].active, false);
});

test("a chat that cannot be reached is dropped, not asked for ever", async t => {
  const run = fixture(t, { tasks: plan("one.txt"), members: [LEAD, SECOND, THIRD] });
  let tries = 0;
  const loop = await run.start({ send: async (member, id) => { if (member.id === "second") { tries++; return { status: "failed", reason: "gone" }; } return run.base.send(member, id); } });
  assert.deepEqual(statesOf(await run.drive(loop)), ["merged"]);
  assert.equal(tries <= 2, true);
});

test("a pushed branch or a moved checkout stops the run", async t => {
  const pushed = fixture(t, { tasks: plan("one.txt") }), first = await pushed.start();
  await first.step();
  git(pushed.repo, "update-ref", `refs/remotes/origin/${pushed.run.night}`, "HEAD");
  assert.equal(await first.step(), true);
  assert.match(first.state().reason, /pushed/);
  const moved = fixture(t, { tasks: plan("one.txt") }), second = await moved.start();
  await second.step();
  git(moved.repo, "commit", "-q", "--allow-empty", "-m", "x");
  assert.equal(await second.step(), true);
  assert.match(second.state().reason, /your own checkout/);
});

test("plans and verdicts are read strictly", () => {
  assert.equal(parsePlan("```json\n" + plan("a") + "\n```", 5).length, 1);
  for (const bad of ["", "[]", plan("a", "b", "c"), '[{"title":"x"}]', '[{"title":"","task":"y"}]', '{"title":"x","task":"y"}', `[{"title":"${"x".repeat(121)}","task":"y"}]`]) assert.equal(parsePlan(bad, 2), undefined);
  assert.equal(parseVerdict('{"verdict":"approve"}').approved, true);
  for (const bad of ["approve", '{"verdict":"APPROVED"}', '{"verdict":true}', ""]) assert.equal(parseVerdict(bad), undefined);
});
