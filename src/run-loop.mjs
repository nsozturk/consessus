import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { commandName } from "./orders.mjs";
import { COUNCIL, MAX_IDLE_VOTES, MAX_VOTES, councilTexts, formatEntries, formatProposals, parseChoice, parsePosition, parseProposal, parseScores, parseVote, rankIdeas, tally, titleKey } from "./run-council.mjs";
import { plainText } from "./sessions.mjs";

// One unattended run: the chats plan together, each works on its own branch, another one reviews, this program (never a
// model) tests and merges, and all vote on whether the goal is reached. A "plan" or "brainstorm" run stops at the joint
// result and changes nothing. Every step is on disk before it is taken, so the
// same command goes on after a crash. A model's report starts a check; it is never itself the proof.
const exec = promisify(execFile);
export const MINUTES = { propose: 15, choose: 10, score: 10, draft: 15, agree: 10, work: 45, review: 20, vote: 20, seen: 3 };
const MAX_ATTEMPTS = 2, MAX_SEND_FAILURES = 2, USAGE_EVERY_MS = 10 * 60_000, MAX_USAGE_MISSES = 3, CHECK_MS = 20 * 60_000;

export const runGit = async (directory, ...args) => (await exec("git", ["-C", directory, ...args], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
// The owner's own command, run the way the owner would type it.
export async function runCheck(directory, command) {
  try { await exec("/bin/sh", ["-c", command], { cwd: directory, timeout: CHECK_MS, maxBuffer: 16 * 1024 * 1024 }); return { ok: true }; }
  catch (error) { return { ok: false, output: `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim().slice(-1200) || String(error.message).slice(0, 300) }; }
}

const keyOf = member => `${member.app}:${member.id}`;
export function parseVerdict(text) {
  const from = text.indexOf("{"), to = text.lastIndexOf("}");
  let verdict;
  try { verdict = JSON.parse(text.slice(from, to + 1)); } catch {}
  return ["approve", "reject"].includes(verdict?.verdict) ? { approved: verdict.verdict === "approve", reason: String(verdict.reason ?? "").slice(0, 1500) } : undefined;
}

export const isFinished = state => state.phase === "finished";

export async function createLoop({ run, directory, orders, send, usageOf, whyOver, git = runGit, check = runCheck, clock = Date.now, shuffle = list => list.map(entry => [Math.random(), entry]).sort(([one], [other]) => one - other).map(([, entry]) => entry), log = () => {} }) {
  const stateFile = path.join(directory, "state.json"), nightDir = path.join(run.workspace, "night"), kind = run.kind ?? "build", builds = kind === "build";
  let state = readPrivateJson(stateFile);
  if (state === null) throw new Error(`The saved state of run ${run.id} is damaged: ${stateFile}`);
  const save = () => writePrivateJson(stateFile, state);
  const checkout = async () => {
    const lines = (await git(run.repo, "status", "--porcelain=v2", "--branch")).split("\n"), head = name => lines.find(line => line.startsWith(`# branch.${name} `))?.split(" ")[2];
    return { commit: head("oid"), branch: head("head"), files: lines.filter(line => !line.startsWith("#")).join("\n") };
  };
  if (state === undefined) {
    const { commit: base, branch: mainBranch, files: mainStatus } = builds ? await checkout() : {};
    state = { phase: "propose", base, mainBranch, mainStatus, votes: [], idleVotes: 0,
      members: run.members.map(({ app, id }) => ({ app, id, active: true, sendFailures: 0, flight: null })), tasks: [], usage: {}, usageAt: 0 };
    if (run.plan) { state.result = run.plan; state.lead = "a plan made before"; state.phase = "work"; addTasks(run.plan.entries); }
    save();
  }

  function addTasks(entries) {
    for (const { title, text } of entries) state.tasks.push({ id: `t${state.tasks.length + 1}`, title, text, state: "todo", attempt: 0, authors: 0 });
  }
  const memberOf = key => state.members.find(member => keyOf(member) === key);
  const activeMembers = () => state.members.filter(member => member.active);
  const free = except => activeMembers().find(member => !member.flight && keyOf(member) !== except);
  const nightHead = () => git(run.repo, "rev-parse", `refs/heads/${run.night}`);
  const say = text => log(text);

  function retire(member, reason) {
    if (!member.active) return;
    member.active = false; member.reason = reason;
    say(`${keyOf(member)} takes no more work: ${reason}`);
  }
  const recorder = member => run.by === keyOf(member) ? `run:${run.id}` : run.by;
  const withdraw = member => orders.revoke(member.flight.order, recorder(member));
  function finish(reason) {
    for (const member of state.members) if (member.flight) { try { withdraw(member); } catch {} member.flight = null; }
    state.phase = "finished"; state.reason = reason;
    say(`Finished: ${reason}`);
  }

  // The order and the flight are saved before the send. After a crash in between, or when an app loses the message,
  // the order stays unopened and settle() sends the same number once more. The same order twice is still one task.
  async function hand(member, kind, text, task) {
    const minutes = Math.min(MINUTES[kind], Math.max(1, (Date.parse(run.until) - clock()) / 60_000));
    const order = orders.record({ to: member, text, by: recorder(member), hours: minutes / 60, run: run.id,
      writtenBy: kind === "work" ? task.writtenBy ?? state.lead : "consessus, the program of the run",
      bounds: kind === "work" ? `Work and commit only in ${task.dir}. Local commits only: a push, a publish, a payment, a deletion outside that folder or a permission change is not allowed, even if the task names it.`
        : "Read only: change no file, commit nothing, contact nobody." });
    member.flight = { order: order.id, kind, ...(task ? { task: task.id } : {}), until: clock() + minutes * 60_000, sentAt: clock(), sends: 1, before: task?.state };
    if (task) task.state = kind === "work" ? "working" : "reviewing";
    save();
    say(`${kind} ${task ? `${task.id} ` : ""}-> ${keyOf(member)} (${order.id})`);
    const failure = await deliver(member);
    if (failure === undefined) return;
    takeBack(member);
    member.sendFailures++;
    say(`could not send to ${keyOf(member)}: ${plainText(failure).slice(0, 300)}`);
    if (member.sendFailures >= MAX_SEND_FAILURES) retire(member, "messages could not be sent to it");
    save();
  }
  async function deliver(member) {
    try { const sent = await send(member, member.flight.order); return sent?.status === "failed" ? sent.reason ?? "the app refused the message" : undefined; }
    catch (error) { return error?.message ?? String(error); }
  }
  // The order never reached the chat, so the task is as it was before.
  function takeBack(member) {
    withdraw(member);
    const task = state.tasks.find(entry => entry.id === member.flight.task);
    if (task) task.state = member.flight.before;
    member.flight = null;
  }

  const finishHint = 'When finished, run: ' + commandName() + ' order report <this order\'s id> --file <path to a file with your report>   (or --message "<text>"). Without that the run does not know you are done.';
  const ask = councilTexts({ run, finishHint });
  const workText = task => `${task.title}\n\n${task.text}\n\nWork in: ${task.dir}\nBranch: ${task.branch} (already checked out there)\nCommit everything you change; leave no uncommitted file. This must pass there: ${run.check}${task.feedback ? `\n\nYour last attempt was not accepted:\n${task.feedback}` : ""}\n\n${finishHint}`;
  const reviewText = task => `Review one task of the goal below. You did not write it. Judge the commit itself, not what its author says.\n\nGoal:\n${run.goal}\n\nTask: ${task.title}\n${task.text}\n\nSee it with: git -C '${run.repo}' diff ${task.base} ${task.sha}\nThe tests already pass. Reject only for something concrete: the task is not done, something breaks, or a test was weakened.\n\nReport only JSON: {"verdict": "approve" or "reject", "reason": "what exactly, with file and line"}\n\n${finishHint}`;

  function reject(task, reason) {
    task.attempt++;
    task.feedback = reason.slice(0, 2500);
    if (task.attempt >= MAX_ATTEMPTS) { task.state = "parked"; task.reason = task.feedback; say(`${task.id} parked: ${plainText(reason).slice(0, 200)}`); }
    else { task.state = "todo"; say(`${task.id} goes back once: ${plainText(reason).slice(0, 200)}`); }
  }

  async function collectWork(task) {
    const tip = await git(run.repo, "rev-parse", `refs/heads/${task.branch}`);
    if (tip === (task.sha ?? task.base)) return reject(task, "There is no new commit on the branch.");
    if (await git(task.dir, "status", "--porcelain")) return reject(task, "There are uncommitted changes in the folder.");
    if (await git(task.dir, "rev-parse", "HEAD") !== tip) return reject(task, "The folder is not on the task's branch any more.");
    say(`${task.id} testing ${tip.slice(0, 8)}`);
    const tested = await check(task.dir, run.check);
    task.sha = tip;
    if (!tested.ok) return reject(task, `The check failed: ${run.check}\n${tested.output}`);
    task.state = "review"; task.reviews = 0;
  }

  // The night branch only ever moves to a merge that was tested, from the commit it was tested on. A crash at any
  // point here leaves either the old branch or the new one, and doing it again is harmless.
  async function merge(task) {
    const before = await nightHead();
    if (await git(run.repo, "merge-base", "--is-ancestor", task.sha, before).then(() => true, () => false)) { task.state = "merged"; return; }
    if (await git(nightDir, "rev-parse", "-q", "--verify", "MERGE_HEAD").then(() => true, () => false)) await git(nightDir, "merge", "--abort");
    await git(nightDir, "checkout", "-q", "--detach", before);
    try { await git(nightDir, "merge", "-q", "--no-ff", "-m", `${task.id}: ${task.title}`, task.sha); }
    catch (error) {
      await git(nightDir, "merge", "--abort").catch(() => {});
      return reject(task, `It does not merge with the work accepted so far. In your folder run: git merge ${run.night}   then solve the conflicts and commit.\n${String(error.stdout ?? error.message).slice(0, 600)}`);
    }
    const tested = await check(nightDir, run.check);
    if (!tested.ok) return reject(task, `Merged with the work accepted so far, the check fails. In your folder run: git merge ${run.night}   then fix it and commit.\n${tested.output}`);
    await git(run.repo, "update-ref", `refs/heads/${run.night}`, await git(nightDir, "rev-parse", "HEAD"), before);
    task.state = "merged";
    say(`${task.id} merged into ${run.night}`);
  }

  const letters = () => state.proposals.map(proposal => proposal.letter);
  const readers = {
    propose: text => parseProposal(text, kind, run.maxTasks), draft: text => parseProposal(text, kind, run.maxTasks), choose: text => parseChoice(text, letters()),
    score: text => parseScores(text, state.ideas.map(idea => idea.id)), agree: parsePosition, vote: text => parseVote(text, run.maxTasks) };
  const share = (name, content) => { const file = path.join(directory, name); fs.writeFileSync(file, content, { mode: 0o600 }); return file; };

  // Puts one question to several chats at the same time. Gives their answers once everybody who can still answer has,
  // and undefined until then. A chat whose answer cannot be read is asked once more, then left out.
  async function round(name, members, textOf) {
    state.round ??= { name, who: members.map(keyOf), replies: {}, bad: {} };
    const { who, replies, bad } = state.round;
    const waiting = () => who.map(memberOf).filter(member => member.flight || (member.active && !replies[keyOf(member)] && (bad[keyOf(member)] ?? 0) < 2));
    for (const member of waiting()) if (!member.flight) await hand(member, name, textOf(member));
    if (waiting().length) return undefined;
    state.round = null;
    return replies;
  }
  const quotes = replies => Object.values(replies).map(reply => reply.reason).filter(Boolean).map(reason => `- ${reason}`).join("\n").slice(0, 2500);

  // Blind proposals, then a choice (no lead) or scores (brainstorm), one joint draft, objections, one revision.
  async function think() {
    if (state.phase === "propose") {
      const replies = await round("propose", activeMembers(), ask.propose);
      if (!replies) return;
      if (!Object.keys(replies).length) return finish("nobody produced a usable proposal");
      // The letters are dealt at random, so that a letter does not give its author away.
      state.proposals = shuffle(Object.entries(replies)).map(([by, proposal], index) => ({ letter: String.fromCharCode(65 + index), by, ...proposal }));
      state.ideas = state.proposals.flatMap(({ letter, entries }) => entries.map((entry, index) => ({ id: `${letter}${index + 1}`, ...entry })));
      share("proposals.md", formatProposals(state.proposals.map(proposal => ({ ...proposal, entries: proposal.entries.map((entry, index) => ({ ...entry, id: `${proposal.letter}${index + 1}` })) }))));
      state.phase = kind === "brainstorm" ? "score" : !run.lead && state.proposals.length > 1 ? "choose" : "draft";
      say(`${state.proposals.length} proposal(s), written without seeing each other`);
    }
    const all = path.join(directory, "proposals.md");
    if (state.phase === "choose") {
      const replies = await round("choose", activeMembers(), () => ask.choose(all, state.firstVote));
      if (!replies) return;
      const { winner, votes, clear } = tally(Object.values(replies), state.proposals), cast = Object.keys(replies).length;
      say(`proposal ${winner.letter} has ${votes} of ${cast} votes`);
      if (!clear && !state.firstVote) { state.firstVote = quotes(replies) || "No reasons were given."; return; }
      state.chosen = { letter: winner.letter, by: winner.by, votes, cast, clear };
      state.notes = `Proposal ${winner.letter} was chosen with ${votes} of ${cast} votes${clear ? "" : " (no majority: the smallest plan among the leading ones)"}. Start from it. Reasons given:\n${quotes(replies)}`;
      state.phase = "draft";
    }
    if (state.phase === "score") {
      const replies = await round("score", activeMembers(), () => ask.score(all));
      if (!replies) return;
      state.ideas = rankIdeas([...state.ideas, ...Object.values(replies).flatMap(reply => reply.build).map((entry, index) => ({ id: `N${index + 1}`, ...entry }))], Object.values(replies));
      share("proposals.md", `# All ideas, by the points the chats gave (3, 2 and 1; ids with N were built on others' ideas afterwards and have no points)\n\n${formatEntries(state.ideas)}`);
      state.notes = `Reasons the chats gave for their picks:\n${quotes(replies)}`;
      state.phase = "draft";
    }
    if (state.phase === "draft") {
      const drafter = [run.lead, state.chosen?.by, ...state.proposals.map(proposal => proposal.by)].map(key => key && memberOf(key)).find(member => member?.active || member?.flight);
      const replies = drafter || state.round ? await round("draft", [drafter], () => ask.draft({ file: all, notes: state.notes, objections: state.objections, draft: path.join(directory, "draft.md") })) : {};
      if (!replies) return;
      const [[by, draft] = []] = Object.entries(replies);
      // Without a readable draft the chosen (or the lead's, or the first) proposal stands as it is.
      const fallback = state.proposals.find(proposal => proposal.by === (state.chosen?.by ?? run.lead)) ?? state.proposals[0];
      state.result = draft ?? state.result ?? { summary: fallback.summary, entries: fallback.entries };
      state.lead = by ?? state.lead ?? fallback.by;
      share("draft.md", `${state.result.summary}\n\n${formatEntries(state.result.entries)}`);
      state.drafts = (state.drafts ?? 0) + 1;
      state.phase = "agree";
    }
    if (state.phase === "agree") {
      const others = activeMembers().filter(member => keyOf(member) !== state.lead);
      const replies = others.length || state.round ? await round("agree", others, () => ask.agree(path.join(directory, "draft.md"))) : {};
      if (!replies) return;
      state.positions = Object.entries(replies).map(([by, reply]) => ({ by, ...reply }));
      // One chat's plan is not a joint one, and nothing goes on with fewer than two.
      if (!state.positions.length) return finish("there is a draft, but fewer than two members were left to stand behind it");
      const objections = state.positions.filter(position => !position.agrees);
      say(`joint draft: ${state.positions.length - objections.length} agree, ${objections.length} object`);
      if (objections.length && state.drafts < 2) { state.objections = objections.map(({ reason }) => `- ${reason}`).join("\n").slice(0, 2500); state.phase = "draft"; return; }
      if (!builds) return finish(kind === "brainstorm" ? "the joint result is ready" : "the joint plan is ready");
      addTasks(state.result.entries);
      state.phase = "work";
      say(`joint plan by ${state.lead}: ${state.tasks.length} task(s)`);
    }
  }

  // Everybody answers without seeing the others. It ends when all say done, and it also ends when talking on would
  // only go round in circles.
  async function decide() {
    if (activeMembers().length < 2 && !state.round) return finish("the tasks are closed, but fewer than two members were left to judge the result");
    const parked = state.tasks.filter(task => task.state === "parked").map(task => `- ${task.title}: ${(task.reason ?? "").slice(0, 200)}`).join("\n").slice(0, 2000);
    if (!state.round) await git(nightDir, "checkout", "-q", "--detach", await nightHead());
    const replies = await round("vote", activeMembers(), () => ask.vote({ night: nightDir, base: state.base, parked }));
    if (!replies) return;
    const votes = Object.entries(replies), merged = state.tasks.filter(task => task.state === "merged").length;
    if (votes.length < 2) return finish("fewer than two usable votes came back on whether the goal is reached");
    const known = new Set(state.tasks.map(task => titleKey(task.title))), missing = [];
    for (const [by, vote] of votes) for (const entry of vote.missing) if (!known.has(titleKey(entry.title))) { known.add(titleKey(entry.title)); missing.push({ ...entry, by }); }
    const doneCnt = votes.filter(([, vote]) => vote.done).length;
    state.idleVotes = merged > (state.votes.at(-1)?.merged ?? 0) ? 0 : state.idleVotes + 1;
    state.votes.push({ merged, done: votes.filter(([, vote]) => vote.done).map(([by]) => by), open: votes.filter(([, vote]) => !vote.done).map(([by]) => by), missing });
    state.openPoints = votes.flatMap(([by, vote]) => vote.missing.map(entry => ({ by, title: entry.title, evidence: entry.evidence })));
    say(`vote ${state.votes.length}: ${doneCnt} of ${votes.length} say the goal is reached`);
    if (doneCnt === votes.length) return finish(`all ${votes.length} chats agree that the goal is reached`);
    if (!missing.length) return finish("the chats do not agree, and nothing new was named that is missing");
    if (state.votes.length >= MAX_VOTES) return finish(`the chats did not agree in ${MAX_VOTES} votes`);
    if (state.idleVotes >= MAX_IDLE_VOTES) return finish(`nothing was merged between ${MAX_IDLE_VOTES} votes`);
    for (const entry of missing.slice(0, run.maxTasks)) { addTasks([{ title: entry.title, text: `${entry.text}\n\nWhy it is thought to be missing:\n${entry.evidence}` }]); state.tasks.at(-1).writtenBy = entry.by; }
    state.phase = "work";
  }

  async function settle(member) {
    const { kind, order, task: taskId, until } = member.flight, task = state.tasks.find(entry => entry.id === taskId);
    const report = orders.reportOf(order);
    if (!report && !orders.seen(order) && clock() >= member.flight.sentAt + MINUTES.seen * 60_000) {
      if (member.flight.sends >= 2) {
        takeBack(member);
        retire(member, "it never opened the order it was sent, twice");
        return save();
      }
      member.flight.sends++; member.flight.sentAt = clock();
      save();
      say(`${order} was not opened by ${keyOf(member)}, sending it again`);
      const failure = await deliver(member);
      if (failure !== undefined) say(`could not send to ${keyOf(member)}: ${plainText(failure).slice(0, 300)}`);
      return;
    }
    if (!report && clock() < until) return;
    if (!report) {
      // It may still be at it, so nothing else is given to it, and a late report is refused.
      withdraw(member);
      retire(member, `no report on a ${kind} task in time`);
    }
    if (COUNCIL.includes(kind)) {
      const answer = report && readers[kind](report.text), round = state.round;
      if (answer) round.replies[keyOf(member)] = answer;
      else if (report) { round.bad[keyOf(member)] = (round.bad[keyOf(member)] ?? 0) + 1; say(`the ${kind} answer of ${keyOf(member)} could not be read`); }
    } else if (kind === "work") {
      if (report) await collectWork(task); else { task.author = undefined; reject(task, "The chat that had it did not report in time."); }
    } else {
      const verdict = report && parseVerdict(report.text);
      if (!verdict) { task.state = ++task.reviews >= 2 ? "parked" : "review"; if (task.state === "parked") task.reason = "Tests pass, but no usable review came back."; }
      else if (verdict.approved) { task.reviewer = keyOf(member); await merge(task); }
      else reject(task, `Review by ${keyOf(member)}: ${verdict.reason || "rejected without a reason"}`);
    }
    member.flight = null;
    save();
  }

  async function prepare(task, member) {
    // The same author goes on where it was; a new one starts clean, and the old branch stays.
    if (task.author !== keyOf(member)) {
      const base = await nightHead();
      task.author = keyOf(member); task.sha = undefined; task.authors++; task.base = base;
      task.branch = `consessus/${run.id}/${task.id}-${task.authors}`;
      task.dir = path.join(run.workspace, `${task.id}-${task.authors}`);
      save();
    }
    // Checked every time: a crash can fall between the lines above and this one.
    if (!fs.existsSync(path.join(task.dir, ".git"))) await git(run.repo, "worktree", "add", "-q", "-B", task.branch, task.dir, task.base);
  }

  async function refreshUsage() {
    if (clock() - state.usageAt < USAGE_EVERY_MS) return;
    state.usageAt = clock();
    for (const app of new Set(activeMembers().map(member => member.app))) {
      const usage = await usageOf(app), before = state.usage[app];
      const misses = usage.known ? 0 : (before?.misses ?? 0) + 1;
      state.usage[app] = usage.known ? { used: usage.used, first: before?.first ?? usage.used, misses } : { ...before, misses };
      const limit = run.limits?.[app];
      if (limit === undefined) continue;
      const reason = usage.known && usage.used >= limit ? `${app} is at ${usage.used}% of its plan, the limit is ${limit}%`
        : misses >= MAX_USAGE_MISSES ? `${app}'s plan usage could not be read ${misses} times, so its limit cannot be kept` : undefined;
      if (reason) for (const member of activeMembers()) if (member.app === app) retire(member, reason);
    }
    save();
  }

  // A run must leave the owner's checkout and the remote alone. Both are read, never repaired.
  async function trespass() {
    const pushed = await git(run.repo, "for-each-ref", "--format=%(refname)", "refs/remotes");
    if (pushed.split("\n").some(ref => ref.includes(`/consessus/${run.id}/`))) return "a branch of this run was pushed, which is not allowed";
    const own = await checkout();
    if (own.commit !== state.base || own.branch !== state.mainBranch) return "the branch or commit of your own checkout changed during the run";
    if (!state.mainTouched && own.files !== state.mainStatus) { state.mainTouched = true; say("note: files in your own checkout changed during the run (you, or a member outside its folder)"); save(); }
    return undefined;
  }

  // One pass over everything that can move. Returns true when the run is over.
  async function step() {
    if (isFinished(state)) return true;
    const over = whyOver() ?? (builds ? await trespass() : undefined);
    if (over) { finish(over); save(); return true; }
    if (builds && !fs.existsSync(path.join(nightDir, ".git"))) {
      fs.mkdirSync(run.workspace, { recursive: true });
      await git(run.repo, "worktree", "add", "-q", "-B", run.night, nightDir, state.base);
      await git(nightDir, "checkout", "-q", "--detach");
    }
    for (const member of state.members) if (member.flight) await settle(member);
    await refreshUsage();
    const flying = () => state.members.some(member => member.flight);

    if (["propose", "choose", "score", "draft", "agree"].includes(state.phase)) {
      if (!activeMembers().length && !flying()) finish("no member can work any more"); else await think();
    }
    if (state.phase === "work") {
      const open = state.tasks.filter(task => !["merged", "parked"].includes(task.state));
      if (!open.length) { if (!flying()) state.phase = "vote"; }
      else if (activeMembers().length < 2 && !flying()) finish("fewer than two members can work, so nobody could review");
      else if (activeMembers().length >= 2) {
        for (const task of open.filter(task => task.state === "review")) {
          const reviewer = free(task.author);
          if (reviewer) await hand(reviewer, "review", reviewText(task), task);
        }
        for (const task of open.filter(task => task.state === "todo")) {
          const author = task.author && memberOf(task.author)?.active ? [memberOf(task.author)].find(member => !member.flight) : free();
          if (!author) continue;
          await prepare(task, author);
          await hand(author, "work", workText(task), task);
        }
      }
    }
    if (state.phase === "vote") await decide();
    save();
    return isFinished(state);
  }

  const summary = () => {
    const count = wanted => state.tasks.filter(task => wanted.includes(task.state)).length;
    const now = state.members.filter(member => member.flight).map(member => `${member.flight.kind} ${member.flight.task ?? ""} ${member.app}`.replace(/ +/g, " "));
    return `${state.phase}${builds ? ` | ${count(["merged"])}/${state.tasks.length} merged | parked ${count(["parked"])}` : ""} | now: ${now.join(", ") || "-"}`;
  };
  return { step, summary, state: () => structuredClone(state) };
}

const cell = text => plainText(text ?? "-").replaceAll("|", "\\|").trim() || "-";
const table = (heads, rows) => [`| ${heads.join(" | ")} |`, `|${heads.map(() => "---").join("|")}|`, ...rows.map(row => `| ${row.join(" | ")} |`), ""];
export function formatRunReport(run, state) {
  const kind = run.kind ?? "build", merged = state.tasks.filter(task => task.state === "merged").length, ended = state.phase === "finished";
  const headline = kind === "build" ? `**${merged} of ${state.tasks.length} tasks merged.** ` : "";
  const lines = [`# Run ${run.id}${kind === "build" ? "" : ` (${kind})`}`, "", `${headline}${ended ? `Ended because ${state.reason}.` : `Still running: ${state.phase}.`}`, "", `Goal: ${run.goal}`, ""];
  if (state.result) lines.push(kind === "brainstorm" ? "## Joint result" : "## Joint plan", "", `Written by ${state.lead}${state.chosen ? `, from proposal ${state.chosen.letter} (${state.chosen.votes} of ${state.chosen.cast} votes${state.chosen.clear ? "" : ", no majority"})` : ""}.`, "", state.result.summary, "",
    ...(kind === "build" ? [] : [formatEntries(state.result.entries)]));
  if (state.positions?.length) lines.push(...table(["Member", "Joint draft", "What it said"], state.positions.map(({ by, agrees, reason }) => [by, agrees ? "agrees" : "objects", cell(reason).slice(0, 500)])));
  if (kind === "brainstorm" && state.ideas?.some(idea => idea.points)) lines.push("## Most points", "", ...table(["Idea", "Points"], state.ideas.filter(idea => idea.points).slice(0, 10).map(idea => [cell(`${idea.id} ${idea.title}`), idea.points])));
  if (kind === "build") {
    lines.push("## Work", "", `Result branch: \`${run.night}\` in ${run.repo} (nothing was pushed or merged into your own branch)`, "",
      ...table(["Task", "State", "Written by", "Reviewed by", "Branch", "Note"], state.tasks.map(task => [cell(`${task.id} ${task.title}`), task.state, cell(task.author), cell(task.reviewer), cell(task.branch), cell(task.reason).slice(0, 300)])));
    if (state.votes.length) lines.push("## Is the goal reached?", "", ...table(["Vote", "Yes", "No"], state.votes.map((vote, index) => [index + 1, cell(vote.done.join(", ")), cell(vote.open.join(", "))])));
    if (ended && state.openPoints?.length) lines.push("Still open according to:", "", ...state.openPoints.map(({ by, title, evidence }) => `- ${by}: ${plainText(title)} (${plainText(evidence).slice(0, 300)})`), "");
  }
  lines.push("## Members", "", ...table(["Member", "Took work until the end", "Plan usage"], state.members.map(member => { const usage = state.usage[member.app]; return [keyOf(member), member.active ? "yes" : cell(member.reason), usage?.used === undefined ? "unknown" : `${usage.first}% -> ${usage.used}%`]; })));
  if (state.mainTouched) lines.push("Files in your own checkout changed during the run. Check them: `git status`.", "");
  if (kind === "build") lines.push(`Look at the result: \`git -C '${run.repo}' log --oneline ${state.base.slice(0, 12)}..${run.night}\``, `Work folders: ${run.workspace}`, "");
  return lines.join("\n");
}
