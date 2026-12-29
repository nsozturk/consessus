import test from "node:test";
import assert from "node:assert/strict";
import { formatPreflight, parseLimits, preflight, readUsage } from "../src/preflight.mjs";

const chat = (app, change = {}) => ({ app, id: `${app}-chat-1`, path: "/p", status: "idle", mode: "full", asks: "never", ...change });
const used = (percent, window = "7d") => ({ known: true, used: percent, windows: [{ window, used: percent }] });
const usageOf = table => async app => table[app] ?? { known: false, reason: "not readable" };
const answer = (provider, usage, extra = {}) => async () => JSON.stringify([{ provider, usage, ...extra }]);

test("two chats that never ask and have plan left are ready", async () => {
  const result = await preflight([chat("claude"), chat("codex")], { limits: { claude: 60 }, usageOf: usageOf({ claude: used(20), codex: used(99) }) });
  assert.equal(result.ready, true);
  assert.match(formatPreflight(result), /All members can work without you/);
});

test("a chat that may ask, or whose mode is not known, blocks and says where the owner changes it", async () => {
  for (const asks of ["sometimes", "always", "unknown"]) {
    const result = await preflight([chat("claude", { asks, mode: "auto" }), chat("codex")], { usageOf: usageOf({ claude: used(1), codex: used(1) }) });
    assert.deepEqual([result.ready, result.members[0].ready, result.members[1].ready], [false, false, true]);
    assert.match(result.members[0].blockers[0], /In Claude Code, you change it/);
  }
});

test("a limit stops at the percent itself, and without one a full plan still stops", async () => {
  const run = async (percent, limits) => (await preflight([chat("claude"), chat("codex")], { limits, usageOf: usageOf({ claude: used(percent), codex: used(0) }) })).members[0].ready;
  assert.deepEqual([await run(59, { claude: 60 }), await run(60, { claude: 60 }), await run(99, {}), await run(100, {})], [true, false, true, false]);
});

test("usage that cannot be read is unknown, never zero, and a limit on it cannot be kept", async () => {
  const chats = [chat("antigravity"), chat("codex")], table = { codex: used(5) };
  const open = await preflight(chats, { usageOf: usageOf(table) });
  assert.equal(open.ready, true);
  assert.match(open.members[0].notes[0], /usage unknown/);
  const limited = await preflight(chats, { limits: { antigravity: 50 }, usageOf: usageOf(table) });
  assert.equal(limited.ready, false);
  assert.match(limited.members[0].blockers[0], /cannot be kept/);
});

test("one chat, the same chat twice, or a mailbox is not a team", async () => {
  const options = { usageOf: usageOf({ codex: used(1), claude: used(1) }) };
  assert.equal((await preflight([], options)).ready, false);
  assert.equal((await preflight([chat("codex"), chat("codex")], options)).ready, false);
  assert.equal((await preflight([chat("codex"), chat("claude", { status: "listener" })], options)).ready, false);
  await assert.rejects(preflight([chat("codex")], { ...options, limits: { claude: 50 } }), /no claude chat/);
});

test("each app's usage is read once, however many of its chats are checked", async () => {
  let reads = 0;
  await preflight([chat("codex"), chat("codex", { id: "codex-chat-2" })], { usageOf: async () => { reads++; return used(1); } });
  assert.equal(reads, 1);
});

test("the fullest window counts", async () => {
  const usage = { primary: { usedPercent: 91, windowMinutes: 300, resetsAt: "2026-12-29T23:00:00Z" }, secondary: { usedPercent: 20, windowMinutes: 10080 }, tertiary: null };
  const read = await readUsage("claude", { run: answer("claude", usage) });
  assert.deepEqual([read.used, read.windows.map(entry => entry.window)], [91, ["5h", "7d"]]);
  assert.equal((await readUsage("codex", { run: answer("codex", { primary: null, secondary: { usedPercent: 12, windowMinutes: 10080 } }) })).used, 12);
});

test("no answer, a wrong answer or an error from the usage tool is unknown", async () => {
  const failed = (code, stdout) => async () => { throw Object.assign(new Error("x"), { code, stdout }); };
  const cases = [failed("ENOENT"), failed(1), failed(1, "not json"), async () => "", async () => "null", async () => "[]", answer("codex", { primary: { usedPercent: 3 } }),
    answer("claude", null, { error: { message: "changed" } }), answer("claude", { primary: null, secondary: null }), answer("claude", { primary: { usedPercent: "8" } }), answer("claude", { primary: { usedPercent: -1 } })];
  for (const run of cases) assert.equal((await readUsage("claude", { run })).known, false);
  assert.match((await readUsage("claude", { run: failed("ENOENT") })).reason, /not installed/);
  // The tool may leave with an error code and still have printed this app's numbers.
  assert.equal((await readUsage("claude", { run: failed(1, JSON.stringify([{ provider: "claude", usage: { primary: { usedPercent: 8, windowMinutes: 300 } } }])) })).used, 8);
});

test("limits are read strictly", () => {
  assert.deepEqual(parseLimits("claude=60, codex=80%"), { claude: 60, codex: 80 });
  assert.deepEqual(parseLimits(undefined), {});
  for (const bad of ["", "claude", "claude=0", "claude=101", "claude=-5", "mail=5", "claude=60,claude=70", "claude=6e1", "claude=60,"]) assert.throws(() => parseLimits(bad), /--limit/);
});
