import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callerMode, codexMode, antigravityMode, antigravityConversationPreset, opencodeMode, modeHint } from "../src/permission-modes.mjs";
import { claudeSessionMode } from "../src/claude-replies.mjs";
import { DatabaseSync } from "node:sqlite";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "consessus-modes-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

test("Codex: reads the app-wide mode and prefers a chat's own approval policy", () => {
  const home = dir();
  const state = mode => write(path.join(home, ".codex-global-state.json"), JSON.stringify({ "electron-owner-atoms:abc": {
    "agent-mode-by-host-id": { local: mode },
    "heartbeat-thread-permissions-by-id": { "t-never": { approvalPolicy: "never" }, "t-ask": { approvalPolicy: "on-request" } },
  } }));
  state("full-access");
  assert.deepEqual(codexMode({ home }), { mode: "full-access", asks: "never" });
  assert.deepEqual(codexMode({ home, thread: "t-ask" }), { mode: "approval on-request", asks: "always" });
  assert.deepEqual(codexMode({ home, thread: "t-unknown" }), { mode: "full-access", asks: "never" });
  state("guardian-approvals");
  assert.deepEqual(codexMode({ home }), { mode: "guardian-approvals", asks: "sometimes" });
  assert.deepEqual(codexMode({ home, thread: "t-never" }), { mode: "approval never", asks: "never" });
  state("something-new");
  assert.deepEqual(codexMode({ home }), { mode: "something-new", asks: "unknown" });
  assert.deepEqual(codexMode({ home: dir() }), { mode: "unknown", asks: "unknown" });
});

test("Antigravity: a conversation's own preset wins over the global one", () => {
  const home = dir(), config = write(path.join(dir(), "config.json"), JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }));
  assert.deepEqual(antigravityMode({ home, config, conversation: "c1" }), { mode: "turbo", asks: "never" });
  write(path.join(home, "annotations", "c1.pbtxt"), 'title:"AGENT_PERMISSION_PRESET_TURBO is only a title" permission_preset:AGENT_PERMISSION_PRESET_REQUEST_REVIEW');
  assert.deepEqual(antigravityMode({ home, config, conversation: "c1" }), { mode: "request-review", asks: "always" });
  write(path.join(home, "annotations", "c2.pbtxt"), "agent_permission_preset: AGENT_PERMISSION_PRESET_AUTO");
  assert.deepEqual(antigravityMode({ home, config, conversation: "c2" }), { mode: "auto", asks: "sometimes" });
  write(path.join(home, "outside.pbtxt"), "permission_preset:AGENT_PERMISSION_PRESET_REQUEST_REVIEW");
  assert.deepEqual(antigravityMode({ home, config, conversation: "../outside" }), { mode: "turbo", asks: "never" });
  write(path.join(home, "annotations", "c3.pbtxt"), 'title:"my notes permission_preset:AGENT_PERMISSION_PRESET_REQUEST_REVIEW"');
  assert.deepEqual(antigravityMode({ home, config, conversation: "c3" }), { mode: "turbo", asks: "never" });
  assert.deepEqual(antigravityMode({ home, config: path.join(home, "missing.json"), conversation: "c9" }), { mode: "unknown", asks: "unknown" });
});

test("OpenCode: reads the rule file with comments and reports mixed rules as sometimes", () => {
  const file = rules => write(path.join(dir(), "opencode.json"), `{\n  // a "comment" with // slashes\n  "url": "http://x/y", /* block */\n  "permission": ${rules}\n}`);
  assert.deepEqual(opencodeMode({ config: file('{ "*": "allow", "bash": { "*": "allow", "rm *": "deny" } }') }), { mode: "allow, with denials", asks: "never" });
  assert.deepEqual(opencodeMode({ config: file('{ "*": "ask" }') }), { mode: "ask", asks: "always" });
  assert.deepEqual(opencodeMode({ config: file('{ "*": "allow", "edit": "ask" }') }), { mode: "mixed", asks: "sometimes" });
  assert.deepEqual(opencodeMode({ config: file('"allow"') }), { mode: "allow", asks: "never" });
  assert.deepEqual(opencodeMode({ config: path.join(dir(), "none.json") }), { mode: "default", asks: "always" });
});

test("hints tell the owner where to change a mode and never offer to change it", () => {
  for (const app of ["codex", "antigravity", "opencode", "claude"]) {
    const hint = modeHint(app);
    assert.match(hint, /you|your/i);
    assert.doesNotMatch(hint, /consessus (will|can) (change|set)/i);
  }
  assert.match(modeHint("codex"), /Full access/);
  assert.match(modeHint("antigravity"), /Turbo/);
  assert.match(modeHint("opencode"), /opencode\.json/);
});

test("the caller's mode is known only for an Antigravity chat that no other agent runs inside", () => {
  const modeOf = asks => (app, id) => { assert.deepEqual([app, id], ["antigravity", "chat-1"]); return { mode: "m", asks }; };
  const env = { ANTIGRAVITY_CONVERSATION_ID: "chat-1" };
  assert.deepEqual(callerMode({ env, modeOf: modeOf("never") }), { app: "antigravity", mode: "m", fromMode: "bypass" });
  assert.equal(callerMode({ env, modeOf: modeOf("always") }).fromMode, "prompting");
  assert.equal(callerMode({ env, modeOf: modeOf("sometimes") }).fromMode, "prompting");
  assert.equal(callerMode({ env, modeOf: modeOf("unknown") }), undefined);
  assert.equal(callerMode({ env: {}, modeOf: modeOf("never") }), undefined);
  for (const marker of ["CLAUDECODE", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"]) {
    assert.equal(callerMode({ env: { ...env, [marker]: "1" }, modeOf: modeOf("never") }), undefined);
  }
});

test("Codex: reads .codex-global-state.sqlite and state_5.sqlite over legacy json", () => {
  const home = dir();
  // Legacy json says full-access, sqlite should win.
  write(path.join(home, ".codex-global-state.json"), JSON.stringify({
    "electron-owner-atoms:legacy": { "agent-mode-by-host-id": { local: "full-access" } },
  }));
  const globalDb = new DatabaseSync(path.join(home, ".codex-global-state.sqlite"));
  globalDb.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID");
  globalDb.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)").run(
    "electron-owner-atoms:owner1", "agent-mode-by-host-id", JSON.stringify({ local: "guardian-approvals" })
  );
  globalDb.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)").run(
    "electron-owner-atoms:owner1", "heartbeat-thread-permissions-by-id", JSON.stringify({ "t-hb": { approvalPolicy: "on-request" } })
  );
  globalDb.close();

  const threadsDb = new DatabaseSync(path.join(home, "state_5.sqlite"));
  threadsDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, approval_mode TEXT NOT NULL, sandbox_policy TEXT NOT NULL)");
  threadsDb.prepare("INSERT INTO threads (id, approval_mode, sandbox_policy) VALUES (?, ?, ?)").run(
    "t-full", "never", JSON.stringify({ type: "danger-full-access" })
  );
  threadsDb.prepare("INSERT INTO threads (id, approval_mode, sandbox_policy) VALUES (?, ?, ?)").run(
    "t-gran", JSON.stringify({ granular: { request_permissions: true } }), JSON.stringify({ type: "managed" })
  );
  threadsDb.close();

  assert.deepEqual(codexMode({ home }), { mode: "guardian-approvals", asks: "sometimes" });
  assert.deepEqual(codexMode({ home, thread: "t-hb" }), { mode: "approval on-request", asks: "always" });
  assert.deepEqual(codexMode({ home, thread: "t-full" }), { mode: "full-access", asks: "never" });
  assert.deepEqual(codexMode({ home, thread: "t-gran" }), { mode: "granular", asks: "sometimes" });

  // When both exist, state_5.sqlite wins over a stale heartbeat cache entry.
  const threadsDb2 = new DatabaseSync(path.join(home, "state_5.sqlite"));
  threadsDb2.prepare("INSERT INTO threads (id, approval_mode, sandbox_policy) VALUES (?, ?, ?)").run(
    "t-hb", "never", JSON.stringify({ type: "managed" })
  );
  threadsDb2.close();
  assert.deepEqual(codexMode({ home, thread: "t-hb" }), { mode: "approval never", asks: "never" });
});

test("Antigravity: antigravityConversationPreset and autoExecutionPolicy fallback", () => {
  const home = dir();
  const config = write(path.join(dir(), "config.json"), JSON.stringify({
    userSettings: { autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER" },
  }));
  assert.equal(antigravityConversationPreset({ home, conversation: "c1" }), null);
  assert.deepEqual(antigravityMode({ home, config, conversation: "c1" }), { mode: "turbo", asks: "never" });
  write(path.join(home, "annotations", "c1.pbtxt"), "permission_preset: AGENT_PERMISSION_PRESET_AUTO");
  assert.equal(antigravityConversationPreset({ home, conversation: "c1" }), "AGENT_PERMISSION_PRESET_AUTO");
  assert.deepEqual(antigravityMode({ home, config, conversation: "c1" }), { mode: "auto", asks: "sometimes" });
  write(path.join(home, "annotations", "c2.pbtxt"), "permission_preset: AGENT_PERMISSION_PRESET_UNSPECIFIED");
  assert.equal(antigravityConversationPreset({ home, conversation: "c2" }), null);
});

test("OpenCode: reads per-session permission rules from opencode.db before opencode.json", () => {
  const config = write(path.join(dir(), "opencode.json"), JSON.stringify({ permission: { "*": "ask" } }));
  const dbPath = path.join(dir(), "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, permission TEXT)");
  db.prepare("INSERT INTO session_v2 (id, permission) VALUES (?, ?)").run(
    "ses_allow", JSON.stringify([{ action: "*", resource: "*", effect: "allow" }])
  );
  db.prepare("INSERT INTO session_v2 (id, permission) VALUES (?, ?)").run(
    "ses_mixed", JSON.stringify([{ action: "read", resource: "*", effect: "allow" }, { action: "bash", resource: "*", effect: "ask" }])
  );
  db.prepare("INSERT INTO session_v2 (id, permission) VALUES (?, ?)").run("ses_empty", "[]");
  const add = (id, ...rules) => db.prepare("INSERT INTO session_v2 (id, permission) VALUES (?, ?)").run(id, JSON.stringify(rules));
  add("ses_one", { action: "bash", resource: "npm test", effect: "allow" });
  add("ses_deny", { action: "*", resource: "*", effect: "deny" });
  add("ses_late", { action: "bash", resource: "*", effect: "ask" }, { action: "*", resource: "*", effect: "allow" });
  db.close();

  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_allow" }), { mode: "allow", asks: "never" });
  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_mixed" }), { mode: "mixed", asks: "sometimes" });
  // One allowed command does not make a chat that never asks, and a chat that may do nothing cannot work alone.
  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_one" }), { mode: "mixed", asks: "sometimes" });
  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_deny" }), { mode: "deny", asks: "unknown" });
  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_late" }), { mode: "allow", asks: "never" });
  assert.deepEqual(opencodeMode({ config, db: dbPath, session: "ses_empty" }), { mode: "ask", asks: "always" });
  assert.deepEqual(opencodeMode({ config, db: dbPath }), { mode: "ask", asks: "always" });
});

test("Claude: claudeSessionMode recognizes standalone permission-mode records", () => {
  const home = dir();
  const cwd = "/tmp/consessus-mode-test";
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const folder = path.join(home, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const file = path.join(folder, `${sessionId}.jsonl`);
  write(file, [
    JSON.stringify({ type: "user", sessionId, permissionMode: "default" }),
    JSON.stringify({ type: "permission-mode", sessionId, permissionMode: "bypassPermissions" }),
  ].join("\n") + "\n");
  fs.chmodSync(file, 0o600);
  assert.equal(claudeSessionMode({ sessionId, cwd }, { home }), "bypassPermissions");
});
