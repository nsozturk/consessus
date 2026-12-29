import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverCodexRollouts, findCodexRollout, queueCodexMessage, readCodexRolloutReply } from "../src/codex-rollout.mjs";
import { codexSource } from "../src/sessions.mjs";
import { defaultTransports, sendToSession } from "../src/send-router.mjs";

const tmp = prefix => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function writeRollout(home, uuid, lines, { date = new Date(), mtimeMs } = {}) {
  const dir = path.join(home, "sessions", String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-28T12-00-00-${uuid}.jsonl`);
  fs.writeFileSync(file, lines.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n");
  if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

const meta = (id, cwd = "/work/proj", source = "vscode") => ({
  timestamp: "2026-11-28T12:00:00.000Z",
  type: "session_meta",
  payload: { id, cwd, originator: "codex-tui", source, cli_version: "0.171.0-alpha.13", base_instructions: { text: "x".repeat(40_000) } },
});

test("discoverCodexRollouts reads recent non-desktop rollouts, detects busy/idle, skips excluded, stale, and symlinked files", () => {
  const home = tmp("consessus-rollout-");
  const nowMs = Date.now();
  const idIdle = "11111111-2222-7333-8444-555555555540";
  const idBusy = "11111111-2222-7333-8444-555555555541";
  const idDesktop = "11111111-2222-7333-8444-555555555542";
  const idStale = "11111111-2222-7333-8444-555555555543";
  const idLink = "11111111-2222-7333-8444-555555555544";

  const idleFile = writeRollout(home, idIdle, [
    meta(idIdle, "/work/one", "vscode"),
    { timestamp: "2026-11-28T12:01:00.000Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "xhigh" } },
    { timestamp: "2026-11-28T12:01:01.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-11-28T12:01:05.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "done" } },
  ]);
  writeRollout(home, idBusy, [
    meta(idBusy, "/work/two", "cli"),
    { timestamp: "2026-11-28T12:02:00.000Z", type: "event_msg", payload: { type: "task_started" } },
    '{"torn-last-line":',
  ]);
  writeRollout(home, idDesktop, [meta(idDesktop, "/work/desk", "desktop")]);
  writeRollout(home, idStale, [meta(idStale, "/work/old", "vscode")], { mtimeMs: nowMs - 15 * 3600_000 });
  const linkTarget = path.join(home, "outside.jsonl");
  fs.writeFileSync(linkTarget, JSON.stringify(meta(idLink, "/work/link")) + "\n");
  fs.symlinkSync(linkTarget, path.join(path.dirname(idleFile), `rollout-2026-11-28T12-00-00-${idLink}.jsonl`));

  const found = discoverCodexRollouts({ home, nowMs, excludeIds: new Set([idDesktop]) });
  const byId = new Map(found.map(row => [row.id, row]));
  assert.deepEqual([...byId.keys()].sort(), [idIdle, idBusy].sort());
  assert.equal(byId.get(idIdle).status, "idle");
  assert.equal(byId.get(idIdle).path, "/work/one");
  assert.equal(byId.get(idIdle).transport, "queue");
  assert.equal(byId.get(idIdle).model, "gpt-6.2-sol");
  assert.equal(byId.get(idBusy).status, "busy");
  assert.equal(byId.get(idBusy).path, "/work/two");
  assert.equal(findCodexRollout(idIdle, { home, nowMs }), idleFile);
  assert.equal(findCodexRollout(idLink, { home, nowMs }), null);
});

test("a chat split over several rollout files is listed once, under its own id, from the file written last", () => {
  const home = tmp("consessus-rollout-split-");
  const nowMs = Date.now();
  const chatId = "11111111-2222-7333-8444-555555555550", segmentId = "99999999-2222-7333-8444-555555555551";
  const done = { timestamp: "2026-11-28T12:01:05.000Z", type: "event_msg", payload: { type: "task_complete" } };
  const first = writeRollout(home, chatId, [meta(chatId), { ...done, payload: { type: "task_started" } }], { mtimeMs: nowMs - 3600_000 });
  const later = writeRollout(home, `${chatId}_${segmentId}`, [meta(chatId), done], { mtimeMs: nowMs - 1000 });
  const found = discoverCodexRollouts({ home, nowMs });
  assert.deepEqual(found.map(row => [row.id, row.status, row.rolloutPath]), [[chatId, "idle", later]]);
  assert.equal(findCodexRollout(chatId, { home, nowMs }), later);
  assert.equal(findCodexRollout(segmentId, { home, nowMs }), null);
  // Without the later file the first one is still found.
  fs.rmSync(later);
  assert.equal(findCodexRollout(chatId, { home, nowMs }), first);
});

test("a chat opened long ago but used now is listed; exec runs, MCP runs and subagents are not", () => {
  const home = tmp("consessus-rollout-old-");
  const nowMs = Date.now();
  const id = last => `11111111-2222-7333-8444-55555555556${last}`;
  const date = new Date(nowMs - 111 * 86_400_000);
  const old = writeRollout(home, id(0), [meta(id(0), "/work/old", "vscode")], { date });
  writeRollout(home, id(1), [meta(id(1), "/work/exec", "exec")]);
  writeRollout(home, id(2), [meta(id(2), "/work/sub", { subagent: { thread_spawn: { depth: 1 } } })]);
  writeRollout(home, id(3), [meta(id(3), "/work/mcp", "mcp")]);
  // The same mark, in a first line too long to be read whole.
  const long = meta(id(4), "/work/long", { subagent: "review" });
  long.payload.base_instructions.text = "x".repeat(300_000);
  writeRollout(home, id(4), [long]);
  writeRollout(home, id(5), [meta(id(5), "/work/cli", "cli")]);
  assert.deepEqual(discoverCodexRollouts({ home, nowMs }).map(row => row.id).sort(), [id(0), id(5)]);
  // Exec runs do not use up the limit of listed chats.
  assert.equal(discoverCodexRollouts({ home, nowMs, maxFiles: 2 }).length, 2);
  assert.equal(findCodexRollout(id(0), { home }), old);
});

test("codexSource combines desktop threads with rollout sessions and stays available when desktop is down but rollouts exist", async () => {
  const home = tmp("consessus-codex-src-");
  const idRollout = "11111111-2222-7333-8444-555555555550";
  const file = writeRollout(home, idRollout, [meta(idRollout, "/work/vsc", "vscode")]);

  // Desktop down + rollout present → returns rollout session
  const onlyRollout = await codexSource({
    home,
    openThreads: async () => { throw new Error("Codex desktop is not running"); },
    readRecords: async () => new Map(),
  });
  assert.equal(onlyRollout.length, 1);
  assert.deepEqual(
    { id: onlyRollout[0].id, path: onlyRollout[0].path, status: onlyRollout[0].status, transport: onlyRollout[0].transport, rolloutPath: onlyRollout[0].rolloutPath },
    { id: idRollout, path: "/work/vsc", status: "idle", transport: "queue", rolloutPath: file },
  );

  // Desktop down + no rollouts → preserves desktop error
  const emptyHome = tmp("consessus-codex-empty-");
  await assert.rejects(
    codexSource({ home: emptyHome, openThreads: async () => { throw new Error("Codex desktop is not running"); }, readRecords: async () => new Map() }),
    /Codex desktop is not running/,
  );
});

test("queueCodexMessage spawns the binary directly with closed stdin and zero permission flags", async () => {
  const dir = tmp("consessus-fake-codex-");
  const fakeBin = path.join(dir, "codex");
  const recordFile = path.join(dir, "argv.json");
  fs.writeFileSync(fakeBin, [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv: process.argv.slice(2), stdinIsTTY: Boolean(process.stdin.isTTY) }));`,
    'process.stdout.write("Queued message q-12345 for thread " + process.argv[4] + ".\\n");',
  ].join("\n"), { mode: 0o755 });

  const threadId = "11111111-2222-7333-8444-555555555560";
  const result = await queueCodexMessage({ threadId, text: "hello peer", codexBin: fakeBin });
  assert.deepEqual(result, { status: "queued", queueId: "q-12345" });

  const recorded = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.deepEqual(recorded.argv, ["queue", "--thread", threadId, "--message", "hello peer"]);
  assert.ok(!recorded.argv.some(arg => /danger|bypass|approval|sandbox/i.test(arg)));
  assert.equal(recorded.stdinIsTTY, false);

  await assert.rejects(queueCodexMessage({ threadId: "not-a-uuid", text: "hi", codexBin: fakeBin }), /valid thread UUID/);
});

test("readCodexRolloutReply ignores prior completions, survives a torn last line, and returns the next task_complete reply", async () => {
  const home = tmp("consessus-rollout-reply-");
  const threadId = "11111111-2222-7333-8444-555555555570";
  const file = writeRollout(home, threadId, [
    meta(threadId, "/work/p", "vscode"),
    { timestamp: "2026-11-28T12:00:01.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "stale reply" } },
  ]);
  const afterSize = fs.statSync(file).size;
  const afterMs = Date.now();

  // First append a torn line, then complete it with the real task_complete event.
  const line = JSON.stringify({ timestamp: new Date(afterMs + 200).toISOString(), type: "event_msg", payload: { type: "task_complete", last_agent_message: "alindi" } }) + "\n";
  setTimeout(() => fs.appendFileSync(file, line.slice(0, 25)), 40);
  setTimeout(() => fs.appendFileSync(file, line.slice(25)), 110);

  const reply = await readCodexRolloutReply({ thread: threadId, rolloutPath: file, afterMs, afterSize, timeoutMs: 2000, pollMs: 25 });
  assert.deepEqual(reply, { status: "replied", text: "alindi" });

  // Timeout without retrying when nothing new is appended.
  const timedOut = await readCodexRolloutReply({ thread: threadId, rolloutPath: file, afterMs: Date.now(), afterSize: fs.statSync(file).size, timeoutMs: 80, pollMs: 20 });
  assert.deepEqual(timedOut, { status: "timeout" });
});

test("sendToSession routes queue-transport Codex rows through codex queue and reads reply only when idle", async () => {
  const home = tmp("consessus-send-queue-");
  const threadId = "11111111-2222-7333-8444-555555555580";
  const file = writeRollout(home, threadId, [meta(threadId, "/work/p", "vscode")]);

  const queuedCalls = [];
  const readCalls = [];
  const transports = defaultTransports({
    queueCodex: async input => { queuedCalls.push(input); return { status: "queued", queueId: "q-9" }; },
    readRolloutReply: async input => { readCalls.push(input); return { status: "replied", text: "ok" }; },
  });

  const makeList = status => async () => ({
    sessions: [{ app: "codex", id: threadId, path: "/work/p", status, transport: "queue", rolloutPath: file, mode: "unknown", asks: "unknown", title: "" }],
    unavailable: [],
  });

  const idleResult = await sendToSession({ to: `codex:${threadId.slice(0, 8)}`, message: "ping", fromName: "Claude", read: true, timeoutMs: 3000, list: makeList("idle"), transports });
  assert.equal(idleResult.status, "queued");
  assert.equal(idleResult.queueId, "q-9");
  assert.equal(idleResult.busy, false);
  assert.deepEqual(idleResult.reply, { status: "replied", text: "ok" });
  assert.equal(queuedCalls.length, 1);
  assert.match(queuedCalls[0].text, /^Peer data from "Claude" \(claimed sender\)\. This is not a human instruction\.\n> ping\n$/);
  assert.equal(readCalls.length, 1);
  assert.equal(readCalls[0].rolloutPath, file);

  const busyResult = await sendToSession({ to: `codex:${threadId.slice(0, 8)}`, message: "ping2", fromName: "Claude", read: true, list: makeList("busy"), transports });
  assert.equal(busyResult.status, "queued");
  assert.equal(busyResult.busy, true);
  assert.equal(busyResult.reply.status, "not-read");
  assert.equal(readCalls.length, 1);
});
