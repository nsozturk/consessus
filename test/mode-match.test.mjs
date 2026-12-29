import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openMatching } from "../src/mode-match.mjs";
import { openModeOverrides } from "../src/permission-control.mjs";

const NAMES = { codex: { "full-access": "full-access", "approve-for-me": "approval on-request", ask: "approval on-request", "read-only": "approval on-request" } };
const chat = name => ({ app: name.split(":")[0], id: name.split(":")[1] });
function setUp(modes, { on = true, busy = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "consessus-match-")), sets = [];
  let now = 1_800_000_000_000;
  const clock = () => now;
  const matching = openMatching({ home, clock, giveBack: async () => [], readMode: async ({ app, id }) => modes[`${app}:${id}`],
    setMode: async ({ app, id, mode, reference, hours, scope }) => {
      if (busy.includes(`${app}:${id}`)) throw new Error("it is working");
      sets.push(`${app}:${id}=${mode}`); modes[`${app}:${id}`] = NAMES[app]?.[mode] ?? mode;
      openModeOverrides({ home }).save({ app, id, applied: { mode }, state: "applied", reference, scope });
      return { until: hours };
    } });
  if (on) matching.turn(true, "local-operator");
  const match = (caller, targets, more) => matching.match({ caller, targets: targets.map(chat), ...more });
  return { match, sets, modes, later: ms => { now += ms; } };
}

test("nothing happens until the owner turns matching on", async () => {
  const { match, sets } = setUp({ "claude:a": "bypassPermissions", "antigravity:b": "auto" }, { on: false });
  assert.equal(await match("claude:a", ["antigravity:b"]), undefined);
  assert.deepEqual(sets, []);
});

test("every member gets the equivalent of the lead's mode, up or down", async () => {
  for (const [mode, ...expected] of [
    ["bypassPermissions", "codex:c=full-access", "antigravity:g=turbo", "opencode:o=allow"],
    ["auto", "codex:c=approve-for-me", "antigravity:g=auto", "opencode:o=ask"],
    ["default", "codex:c=ask", "antigravity:g=request-review", "opencode:o=ask"],
    ["plan", "codex:c=read-only", "antigravity:g=request-review", "opencode:o=ask"],
  ]) {
    const { match, sets } = setUp({ "claude:lead": mode, "codex:c": "granular", "antigravity:g": "vetted", "opencode:o": "mixed" });
    await match("claude:lead", ["claude:lead", "codex:c", "antigravity:g", "opencode:o"], { lead: "claude:lead" });
    assert.deepEqual(sets, expected);
    await match("claude:lead", ["codex:c", "antigravity:g", "opencode:o"], { lead: "claude:lead" });
    assert.equal(sets.length, expected.length, "a second message sets nothing again");
  }
});

test("a lead whose mode is unknown or has no equivalent changes nobody", async () => {
  for (const mode of [undefined, "unknown", "mixed", "allow, with denials", "constructor"]) {
    const { match, sets } = setUp({ "opencode:lead": mode, "antigravity:g": "turbo" });
    assert.match((await match("opencode:lead", ["antigravity:g"], { lead: "opencode:lead" })).reason, /nothing was changed/);
    assert.deepEqual(sets, []);
  }
});

test("OpenCode denials are no reason to set a chat again, and a chat that may do nothing is not freed", async () => {
  const { match, sets } = setUp({ "claude:lead": "bypassPermissions", "opencode:keeps": "allow, with denials", "opencode:shut": "deny" });
  await match("claude:lead", ["opencode:keeps", "opencode:shut"], { lead: "claude:lead" });
  assert.deepEqual(sets, []);
});

test("without a lead the first sender counts, also when the other one answers", async () => {
  const { match, sets, modes, later } = setUp({ "antigravity:first": "turbo", "opencode:second": "ask" });
  await match("antigravity:first", ["opencode:second"]);
  modes["opencode:second"] = "allow"; modes["antigravity:first"] = "request-review";
  await match("opencode:second", ["antigravity:first"]);
  assert.deepEqual(sets, ["opencode:second=allow"]);
  later(25 * 3600_000);
  await match("opencode:second", ["antigravity:first"]);
  assert.deepEqual(sets.slice(1), ["antigravity:first=turbo"]);
});

test("a chat that asks cannot free others in the name of a lead that does not ask, the owner can", async () => {
  const { match, sets } = setUp({ "claude:lead": "bypassPermissions", "codex:asks": "approval on-request", "opencode:o": "ask" });
  assert.match((await match("codex:asks", ["opencode:o"], { lead: "claude:lead" })).reason, /cannot start this/);
  assert.match((await match(undefined, ["opencode:o"], { lead: "claude:lead" })).reason, /could not be proven/);
  assert.deepEqual(sets, []);
  await match("local-operator", ["opencode:o"], { lead: "claude:lead" });
  assert.deepEqual(sets, ["opencode:o=allow"]);
});

test("a follower stays with its first reference until a lead takes it; Claude and busy chats are named", async () => {
  const { match, sets } = setUp({ "claude:a": "default", "claude:b": "bypassPermissions", "opencode:o": "allow", "antigravity:busy": "auto" }, { busy: ["antigravity:busy"] });
  await match("claude:a", ["opencode:o"]);
  assert.match((await match("claude:b", ["opencode:o"])).chats[0].reason, /already follows claude:a/);
  const { chats } = await match("claude:b", ["claude:a", "antigravity:busy", "opencode:o"], { lead: "claude:b" });
  assert.deepEqual(chats.map(({ status }) => status), ["not changed", "not changed", "changed"]);
  assert.deepEqual(sets, ["opencode:o=ask", "opencode:o=allow"]);
});
