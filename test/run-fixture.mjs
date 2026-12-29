import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openOrders } from "../src/orders.mjs";
import { openRuns, runState } from "../src/run-record.mjs";
import { createLoop } from "../src/run-loop.mjs";

export const git = (directory, ...args) => execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const LEAD = { app: "codex", id: "lead" }, SECOND = { app: "antigravity", id: "second" }, THIRD = { app: "claude", id: "third" };
export const ENV = { codex: "CODEX_THREAD_ID", antigravity: "ANTIGRAVITY_CONVERSATION_ID", claude: "CLAUDE_CODE_SESSION_ID" };
export const plan = (...files) => JSON.stringify(files.map(file => ({ title: `write ${file}`, task: `write ${file}` })));
export const APPROVE = '{"verdict":"approve","reason":"fine"}';

// Real git and real records; only the chats, the clock and the plan usage are played.
export function fixture(t, { members = [LEAD, SECOND], check = "test ! -e broken", tasks = plan("one.txt", "two.txt"), act = {}, usage = {}, limits = {}, ...fields } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "consessus-run-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t"); git(repo, "config", "user.email", "t@example.com");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const time = { now: Date.parse("2026-12-29T20:00:00Z") }, clock = () => time.now;
  const runs = openRuns({ home, clock }), orders = openOrders({ home, clock });
  const run = runs.record({ goal: "the goal", by: "local-operator", repo, check, lead: `${members[0].app}:${members[0].id}`, members, limits, maxTasks: 5, ...fields });
  const inbox = [], sent = [];
  const commit = (order, name, text = name) => {
    const directory = /Work in: (.*)/.exec(order.task)[1];
    fs.writeFileSync(path.join(directory, name), text);
    git(directory, "add", "-A"); git(directory, "commit", "-qm", name);
  };
  const actions = {
    propose: () => tasks, draft: () => tasks, agree: () => '{"position":"agree"}', vote: () => '{"done":true}',
    choose: () => '{"choice":"A","reason":"clear"}', score: () => '{"top":["A1"]}',
    work: ({ order, commit }) => { commit(order, /^write (\S+)/.exec(order.task)[1]); return "done"; },
    review: () => APPROVE, ...act };
  const kindOf = task => Object.entries({ propose: /^(Make your own plan|Brainstorm on your own)/, choose: /^Choose the best plan/, score: /^Read all ideas/, draft: /^Write the joint/, agree: /^Do you agree/, vote: /^Is the goal reached/, review: /^Review one task/ })
    .find(([, start]) => start.test(task))?.[0] ?? "work";
  const base = { run, directory: runs.directoryOf(run.id), orders, clock, usageOf: async app => usage[app] ?? { known: false }, whyOver: () => runState(runs.read(run.id), clock()) === "live" ? undefined : runs.read(run.id).ended?.reason ?? "its time was over",
    send: async (member, id) => { sent.push({ to: member.id, id, kind: kindOf(orders.show(id, {}).task) }); inbox.push({ member, id }); return { status: "delivered" }; } };
  const answer = async () => {
    for (const { member, id } of inbox.splice(0)) {
      const order = orders.show(id, { [ENV[member.app]]: member.id });
      if (order.state !== "open") continue;
      assert.equal(order.forThisChat, true);
      const text = await actions[kindOf(order.task)]({ order, member, commit, run });
      if (text !== undefined) orders.report(id, `${member.app}:${member.id}`, text);
    }
  };
  const drive = async (loop, { most = 60 } = {}) => {
    for (let turn = 0; turn < most; turn++) { if (await loop.step()) return loop.state(); await answer(); time.now += 5000; }
    throw new Error(`not finished: ${loop.summary()}`);
  };
  const nightFiles = () => git(repo, "ls-tree", "--name-only", run.night).split("\n");
  return { home, repo, run, runs, orders, time, sent, base, drive, answer, nightFiles, start: extra => createLoop({ ...base, ...extra }) };
}
export const statesOf = state => state.tasks.map(task => task.state);

