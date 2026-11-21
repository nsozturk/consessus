import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countMarkers, codexBundleCheck, probeChannels, CODEX_MARKERS } from "../src/compat.mjs";

const scratch = fileURLToPath(new URL("../tmp/agent-compat/", import.meta.url));
fs.mkdirSync(scratch, { recursive: true });

test("markers are counted once each, across chunk edges, and an absent one counts zero", t => {
  const dir = fs.mkdtempSync(path.join(scratch, "m-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "blob");
  fs.writeFileSync(file, "xxthread-follower-start-turnyy thread-follower-start-turn initializing-client");
  for (const size of [3, 7, 16, 29, 1024]) {
    assert.deepEqual(countMarkers(file, ["thread-follower-start-turn", "initializing-client", "absent"], size),
      { "thread-follower-start-turn": 2, "initializing-client": 1, absent: 0 }, `chunk ${size}`);
  }
});

test("a Codex bundle without the IPC messages is reported missing; a full one ok; no bundle not found", t => {
  const dir = fs.mkdtempSync(path.join(scratch, "b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bundle = (name, text) => { const app = path.join(dir, `${name}.app`); fs.mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true }); fs.writeFileSync(path.join(app, "Contents", "Resources", "app.asar"), text); return app; };
  assert.equal(codexBundleCheck(bundle("old", CODEX_MARKERS.join(" "))).status, "ok");
  const newer = codexBundleCheck(bundle("new", "app-server-control.sock initializing-client"));
  assert.equal(newer.status, "missing");
  assert.deepEqual(newer.missing, CODEX_MARKERS.filter(marker => marker !== "initializing-client"));
  assert.equal(codexBundleCheck(path.join(dir, "none.app")).status, "not found");
});

test("each app's channel is reachable with its session count, or unavailable with the reason", async () => {
  const rows = await probeChannels({ list: async () => ({ sessions: [{ app: "claude" }, { app: "claude" }, { app: "opencode" }],
    unavailable: [{ app: "codex", reason: "Codex desktop is not running or its local socket is unavailable" }] }) });
  assert.deepEqual(rows, [{ app: "claude", status: "reachable", sessions: 2 },
    { app: "codex", status: "unavailable", reason: "Codex desktop is not running or its local socket is unavailable" },
    { app: "antigravity", status: "reachable", sessions: 0 }, { app: "opencode", status: "reachable", sessions: 1 }]);
});
