import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  openModeOverrides,
  restoreAllModes,
  restoreAntigravityMode,
  restoreCodexMode,
  restoreOpencodeMode,
  setAntigravityMode,
  setClaudeMode,
  setCodexMode,
  setOpencodeMode,
  setSessionMode,
} from "../src/permission-control.mjs";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "consessus-mode-ctrl-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

test("Antigravity: sets mode, blocks running conversation without force, and restores cleanly", async () => {
  const home = dir();
  const agHome = dir();
  const calls = [];
  let status = "CASCADE_RUN_STATUS_IDLE";
  const connect = async () => ({
    listed: { "conv-1": { status }, "conv-2": { status: "CASCADE_RUN_STATUS_IDLE" } },
    call: async (method, body) => { calls.push({ method, body }); return {}; },
  });

  // conv-1 inherits global (no .pbtxt preset)
  const setRes = await setAntigravityMode({ id: "conv-1", mode: "turbo", home, antigravityHome: agHome, connect });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.previous.presetToken, null);
  assert.deepEqual(calls.at(-1), {
    method: "UpdateConversationAnnotations",
    body: { cascadeId: "conv-1", annotations: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" }, mergeAnnotations: true },
  });

  // Busy guard refuses when running
  status = "CASCADE_RUN_STATUS_RUNNING";
  await assert.rejects(() => restoreAntigravityMode({ id: "conv-1", home, antigravityHome: agHome, connect }), /StopLoadedTree/);
  // Force allows restore to UNSPECIFIED (clear override)
  const restoreRes = await restoreAntigravityMode({ id: "conv-1", force: true, home, antigravityHome: agHome, connect });
  assert.equal(restoreRes.restoredTo.presetToken, "AGENT_PERMISSION_PRESET_UNSPECIFIED");
  assert.deepEqual(calls.at(-1).body.annotations, { permissionPreset: "AGENT_PERMISSION_PRESET_UNSPECIFIED" });

  // conv-2 had an explicit prior preset in .pbtxt
  write(path.join(agHome, "annotations", "conv-2.pbtxt"), "permission_preset: AGENT_PERMISSION_PRESET_REQUEST_REVIEW");
  await setAntigravityMode({ id: "conv-2", mode: "auto", home, antigravityHome: agHome, connect });
  const restored2 = await restoreAntigravityMode({ id: "conv-2", home, antigravityHome: agHome, connect });
  assert.equal(restored2.restoredTo.presetToken, "AGENT_PERMISSION_PRESET_REQUEST_REVIEW");
});

test("OpenCode: snapshots GET /api/session/:id, PATCHes new rules, and restores previous ruleset", async () => {
  const home = dir();
  let sessionPermissions = [{ action: "read", resource: "*", effect: "allow" }];
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({ data: { id: "ses_1", permissions: sessionPermissions } }));
      } else if (req.method === "PATCH") {
        sessionPermissions = body.permissions;
        res.end(JSON.stringify({ data: { id: "ses_1", permissions: sessionPermissions } }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const res1 = await setOpencodeMode({ id: "ses_1", mode: "allow", home, server: origin });
    assert.equal(res1.ok, true);
    assert.deepEqual(sessionPermissions, [{ action: "*", resource: "*", effect: "allow" }]);

    // Custom rules preserve original snapshot (not overwritten by intermediate override)
    const custom = [{ action: "bash", resource: "npm test", effect: "allow" }];
    await setOpencodeMode({ id: "ses_1", rules: custom, home, server: origin });
    assert.deepEqual(sessionPermissions, custom);

    const rest = await restoreOpencodeMode({ id: "ses_1", home, server: origin });
    assert.deepEqual(rest.restoredTo.permissions, [{ action: "read", resource: "*", effect: "allow" }]);
    assert.deepEqual(sessionPermissions, [{ action: "read", resource: "*", effect: "allow" }]);
    assert.equal(seen.some(r => r.url.includes("permission/saved")), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("Codex: updates via thread/settings/update RPC and restores prior settings", async () => {
  const home = dir();
  const codexHome = dir();
  write(path.join(codexHome, ".codex-global-state.json"), JSON.stringify({
    "electron-owner-atoms:abc": { "agent-mode-by-host-id": { local: "full-access" } },
  }));
  const calls = [];
  const rpc = async (method, params) => { calls.push({ method, params }); return {}; };

  const setRes = await setCodexMode({ id: "thread-1", mode: "approve-for-me", home, codexHome, rpc });
  assert.equal(setRes.ok, true);
  assert.deepEqual(calls.at(-1), {
    method: "thread/settings/update",
    params: { threadId: "thread-1", permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "guardian_subagent" },
  });

  const restRes = await restoreCodexMode({ id: "thread-1", home, rpc });
  assert.deepEqual(restRes.restoredTo.settings, { permissions: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" });
  assert.deepEqual(calls.at(-1).params, {
    threadId: "thread-1",
    permissions: ":danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "user",
  });
});

test("Claude: returns truthful unsupported result with --permission-mode launchArgs", async () => {
  const res = await setSessionMode({ app: "claude", id: "sess-1", mode: "bypass" });
  assert.equal(res.supported, false);
  assert.equal(res.ok, false);
  assert.deepEqual(res.launchArgs, ["--permission-mode", "bypassPermissions"]);
  assert.throws(() => setClaudeMode({ id: "sess-1", mode: "not-a-mode" }), /Unknown Claude Code mode/);
});

test("override store: private 0600 files, restoreAllModes, and invalid id rejection", async () => {
  const home = dir();
  const store = openModeOverrides({ home });
  assert.throws(() => store.get("codex", "../escape"), /Invalid session id/);

  const calls = [];
  const rpc = async (method, params) => { calls.push({ method, params }); return {}; };
  await setCodexMode({ id: "t-all-1", mode: "read-only", home, codexHome: dir(), rpc });

  const file = path.join(store.directory, "codex-t-all-1.json");
  const stat = fs.statSync(file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(store.list().length, 1);

  const results = await restoreAllModes({ home, rpc });
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(store.list().length, 0);
});
