import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_ORDER_CHARS, openOrders, orderCaller, orderMessage } from "../src/orders.mjs";

// A trial run in the same shell may have renamed the command.
delete process.env.CONSESSUS_COMMAND;
const HOUR = 3600_000, by = "claude:session-1", to = { app: "codex", id: "thread-1" };
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "consessus-orders-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const time = { now: Date.parse("2026-12-29T20:00:00Z") };
  return { time, fileOf: id => path.join(home, "orders", `${id}.json`), orders: openOrders({ home: path.join(home), clock: () => time.now }) };
}

test("an order is open only for the chat it names, until its time ends or it is withdrawn", t => {
  const { orders, time } = fixture(t);
  const { id } = orders.record({ to, text: " build it ", by, hours: 2 });
  const shown = orders.show(id, { CODEX_THREAD_ID: "thread-1" });
  assert.deepEqual([shown.state, shown.forThisChat, shown.task, shown.recordedBy, shown.to], ["open", true, "build it", by, "codex:thread-1"]);
  // Another chat, another app's chat with the same id, and a shell without a chat id are not the addressee.
  for (const env of [{ CODEX_THREAD_ID: "thread-2" }, { OPENCODE_SESSION_ID: "thread-1" }, {}]) assert.equal(orders.show(id, env).forThisChat, false);
  time.now += 2 * HOUR - 1;
  assert.equal(orders.show(id, {}).state, "open");
  time.now += 1;
  assert.equal(orders.show(id, {}).state, "expired");
  const second = orders.record({ to, text: "again", by });
  assert.throws(() => orders.revoke(second.id, "codex:thread-1"), /Only the chat that recorded/);
  assert.equal(orders.show(second.id, {}).state, "open");
  orders.revoke(second.id, "local-operator");
  assert.equal(orders.show(second.id, {}).state, "revoked");
});

test("the message names the order and never carries the task, so a forged one has nothing to point at", t => {
  const { orders } = fixture(t);
  const { id } = orders.record({ to, text: "secret plan", by });
  assert.match(orderMessage(id), new RegExp(`consessus order show ${id}`));
  assert.doesNotMatch(orderMessage(id), /secret plan/);
  assert.throws(() => orders.show("o-aaaaaaaaaaaa"), /No order/);
  for (const bad of [undefined, "p1", "../approved", "o-1", `${id}/..`]) assert.throws(() => orders.show(bad), /looks like/);
});

test("a record changed by hand is not a live order", t => {
  const { orders, fileOf } = fixture(t);
  const { id } = orders.record({ to, text: "build it", by });
  const saved = JSON.parse(fs.readFileSync(fileOf(id), "utf8"));
  const put = change => fs.writeFileSync(fileOf(id), JSON.stringify({ ...saved, ...change }));
  put({ until: "2027-06-01T00:00:00Z" });
  assert.equal(orders.show(id, {}).state, "expired");
  put({ ts: "2026-12-30T10:00:00Z", until: "2026-12-30T11:00:00Z" });
  assert.equal(orders.show(id, {}).state, "expired");
  for (const change of [{ text: "" }, { to: { app: "mail", id: "x" } }, { by: "" }, { until: "soon" }, { id: "o-bbbbbbbbbbbb" }]) {
    put(change);
    assert.throws(() => orders.show(id, {}), /damaged/);
  }
  put({});
  fs.chmodSync(fileOf(id), 0o644);
  assert.throws(() => orders.show(id, {}), /private/);
});

test("an order needs a task, a sane length and time, and somebody else to do it", t => {
  const { orders } = fixture(t);
  assert.throws(() => orders.record({ to, text: "  ", by }), /needs a task/);
  assert.throws(() => orders.record({ to, by }), /needs a task/);
  assert.throws(() => orders.record({ to, text: "x".repeat(MAX_ORDER_CHARS + 1), by }), /at most/);
  for (const hours of [0, -1, 25, NaN]) assert.throws(() => orders.record({ to, text: "x", by, hours }), /--hours/);
  assert.throws(() => orders.record({ to, text: "x", by: "codex:thread-1" }), /itself/);
});

test("only an identified chat or the owner's terminal records an order", () => {
  const env = { CODEX_THREAD_ID: "t", CLAUDE_CODE_SESSION_ID: "c" };
  assert.equal(orderCaller({ hostKind: "codex", env }), "codex:t");
  assert.equal(orderCaller({ hostKind: "claude", env }), "claude:c");
  assert.equal(orderCaller({ hostKind: null, ownerTerminal: true, env: {} }), "local-operator");
  // The variable alone proves nothing, and an app's shell is never the owner's terminal.
  assert.throws(() => orderCaller({ hostKind: null, env }), /identified/);
  assert.throws(() => orderCaller({ hostKind: "antigravity", ownerTerminal: true, env }), /identified/);
});
