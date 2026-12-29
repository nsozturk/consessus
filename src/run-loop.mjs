import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { commandName } from "./orders.mjs";
import { runState } from "./run-record.mjs";
import { plainText } from "./sessions.mjs";

// One unattended run: the lead chat splits the owner's goal into tasks, each member works on its own branch, another
// member reviews, and this program (never a model) tests and merges. Every step is on disk before it is taken, so the
// same command goes on after a crash. A model's report starts a check; it is never itself the proof.
const exec = promisify(execFile);
export const MINUTES = { plan: 15, work: 45, review: 20, seen: 3 };
const MAX_ATTEMPTS = 2, MAX_SEND_FAILURES = 2, USAGE_EVERY_MS = 10 * 60_000, MAX_USAGE_MISSES = 3, CHECK_MS = 20 * 60_000;

export const runGit = async (directory, ...args) => (await exec("git", ["-C", directory, ...args], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
// The owner's own command, run the way the owner would type it.
export async function runCheck(directory, command) {
  try { await exec("/bin/sh", ["-c", command], { cwd: directory, timeout: CHECK_MS, maxBuffer: 16 * 1024 * 1024 }); return { ok: true }; }
  catch (error) { return { ok: false, output: `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim().slice(-1200) || String(error.message).slice(0, 300) }; }
}

const keyOf = member => `${member.app}:${member.id}`;
// Chats like to wrap JSON in a code fence or a sentence.
function jsonIn(text, open, close) {
  const from = text.indexOf(open), to = text.lastIndexOf(close);
  try { return from < 0 || to < from ? undefined : JSON.parse(text.slice(from, to + 1)); } catch { return undefined; }
}
export function parsePlan(text, maxTasks) {
  const list = jsonIn(text, "[", "]");
  if (!Array.isArray(list) || !list.length || list.length > maxTasks) return undefined;
  const tasks = list.map(entry => ({ title: plainText(entry?.title ?? "").trim(), text: typeof entry?.task === "string" ? entry.task.trim() : "" }));
  return tasks.every(task => task.title && task.title.length <= 120 && task.text && task.text.length <= 3000) ? tasks : undefined;
}
export function parseVerdict(text) {
  const verdict = jsonIn(text, "{", "}");
  return ["approve", "reject"].includes(verdict?.verdict) ? { approved: verdict.verdict === "approve", reason: String(verdict.reason ?? "").slice(0, 1500) } : undefined;
}

export const isFinished = state => state.phase === "finished";

export async function createLoop({ run, directory, orders, send, usageOf, isLive, git = runGit, check = runCheck, clock = Date.now, log = () => {} }) {
  const stateFile = path.join(directory, "state.json"), nightDir = path.join(run.workspace, "night");
  let state = readPrivateJson(stateFile);
  if (state === null) throw new Error(`The saved state of run ${run.id} is damaged: ${stateFile}`);
  const save = () => writePrivateJson(stateFile, state);
  const checkout = async () => {
    const lines = (await git(run.repo, "status", "--porcelain=v2", "--branch")).split("\n"), head = name => lines.find(line => line.startsWith(`# branch.${name} `))?.split(" ")[2];
    return { commit: head("oid"), branch: head("head"), files: lines.filter(line => !line.startsWith("#")).join("\n") };
  };
  if (state === undefined) {
    const { commit: base, branch: mainBranch, files: mainStatus } = await checkout();
    state = { phase: "plan", base, mainBranch, mainStatus,
      members: run.members.map(({ app, id }) => ({ app, id, active: true, sendFailures: 0, flight: null })), planTries: 0, tasks: [], usage: {}, usageAt: 0 };
    save();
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
      writtenBy: kind === "work" ? state.lead : "consessus, the program of the run",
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
  const planText = () => `Plan the work for this goal. You lead; the other chats and you will do the tasks at the same time, each on a branch of its own, so tasks must not touch the same files and must not need each other's result.\n\nGoal:\n${run.goal}\n\nRepository: ${run.repo} (branch point ${state.base})\nEvery task must keep this passing: ${run.check}\n\nReport only a JSON array of 1 to ${run.maxTasks} entries: [{"title": "at most 120 characters", "task": "what to do, which files, when it is done; at most 3000 characters"}]\n\n${finishHint}`;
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
    if (kind === "plan") {
      const tasks = report && parsePlan(report.text, run.maxTasks);
      if (tasks) {
        state.tasks = tasks.map((entry, index) => ({ id: `t${index + 1}`, ...entry, state: "todo", attempt: 0, authors: 0 }));
        state.lead = keyOf(member); state.phase = "work";
        say(`plan by ${state.lead}: ${tasks.length} task(s)`);
      } else { state.planTries++; if (report) say(`the plan of ${keyOf(member)} could not be read`); }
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
    const over = !isLive() ? "the owner's run record ended" : await trespass();
    if (over) { finish(over); save(); return true; }
    if (!fs.existsSync(nightDir)) {
      fs.mkdirSync(run.workspace, { recursive: true });
      await git(run.repo, "worktree", "add", "-q", "-B", run.night, nightDir, state.base);
      await git(nightDir, "checkout", "-q", "--detach");
    }
    for (const member of state.members) if (member.flight) await settle(member);
    await refreshUsage();
    const flying = () => state.members.some(member => member.flight);

    if (state.phase === "plan" && !flying()) {
      const lead = memberOf(run.lead)?.active && state.planTries < 2 ? memberOf(run.lead) : free(run.lead);
      if (!lead || state.planTries >= 3) finish("nobody produced a usable plan"); else await hand(lead, "plan", planText());
    }
    if (state.phase === "work") {
      const open = state.tasks.filter(task => !["merged", "parked"].includes(task.state));
      if (!open.length) finish("every task is merged or parked");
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
    save();
    return isFinished(state);
  }

  const summary = () => {
    const count = wanted => state.tasks.filter(task => wanted.includes(task.state)).length;
    const now = state.members.filter(member => member.flight).map(member => `${member.flight.kind} ${member.flight.task ?? ""} ${member.app}`.replace(/ +/g, " "));
    return `${count(["merged"])}/${state.tasks.length} merged | parked ${count(["parked"])} | now: ${now.join(", ") || "-"}`;
  };
  return { step, summary, state: () => structuredClone(state) };
}

const cell = text => plainText(text ?? "-").replaceAll("|", "\\|").trim() || "-";
export function formatRunReport(run, state) {
  const merged = state.tasks.filter(task => task.state === "merged").length;
  return [`# Run ${run.id}`, "", `**${merged} of ${state.tasks.length} tasks merged.** ${state.phase === "finished" ? `Ended because ${state.reason}.` : "Still running."}`, "",
    `Goal: ${run.goal}`, "", `Result branch: \`${run.night}\` in ${run.repo} (nothing was pushed or merged into your own branch)`, "",
    "| Task | State | Written by | Reviewed by | Branch | Note |", "|---|---|---|---|---|---|",
    ...state.tasks.map(task => `| ${cell(`${task.id} ${task.title}`)} | ${task.state} | ${cell(task.author)} | ${cell(task.reviewer)} | ${cell(task.branch)} | ${cell(task.reason).slice(0, 300)} |`), "",
    "| Member | Took work until the end | Plan usage |", "|---|---|---|",
    ...state.members.map(member => { const usage = state.usage[member.app]; return `| ${keyOf(member)} | ${member.active ? "yes" : cell(member.reason)} | ${usage?.used === undefined ? "unknown" : `${usage.first}% -> ${usage.used}%`} |`; }), "",
    ...(state.mainTouched ? ["Files in your own checkout changed during the run. Check them: `git status`.", ""] : []),
    `Look at the result: \`git -C '${run.repo}' log --oneline ${state.base.slice(0, 12)}..${run.night}\``, `Work folders: ${run.workspace}`, ""].join("\n");
}
