import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Reads how each app is set to treat tool approvals. This module only reads. Changing a mode is in
// permission-control.mjs (the owner's own terminal) and mode-match.mjs (after the owner turned matching on).
// `asks` is "never" | "sometimes" | "always" | "unknown".

const require = createRequire(import.meta.url);
const UNKNOWN = { mode: "unknown", asks: "unknown" };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };

// node:sqlite is optional (absent on Node 18). Returns undefined when unavailable or missing.
function openSqliteReadOnly(file) {
  if (!file || !fs.existsSync(file)) return undefined;
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return undefined;
  }
}

const CODEX_MODES = {
  "full-access": "never",
  "guardian-approvals": "sometimes",
  auto: "always",
  granular: "sometimes",
  "read-only": "always",
};
const CODEX_POLICIES = { never: "never", "on-request": "always", "on-failure": "sometimes", untrusted: "always" };

function parseCodexAtomsSqlite(file) {
  const db = openSqliteReadOnly(file);
  if (!db) return undefined;
  try {
    const rows = db.prepare(
      "SELECT key, value FROM settings WHERE scope LIKE 'electron-owner-atoms:%' AND key IN ('heartbeat-thread-permissions-by-id', 'agent-mode-by-host-id', 'permission-selection-by-host-id:local')"
    ).all();
    if (!rows.length) return undefined;
    const atoms = {};
    for (const row of rows) {
      try { atoms[row.key] = JSON.parse(row.value); } catch {}
    }
    return atoms;
  } catch {
    return undefined;
  } finally {
    try { db.close(); } catch {}
  }
}

function parseCodexThreadDb(file, thread) {
  if (typeof thread !== "string" || !thread) return undefined;
  const db = openSqliteReadOnly(file);
  if (!db) return undefined;
  try {
    const row = db.prepare("SELECT approval_mode, sandbox_policy FROM threads WHERE id = ?").get(thread);
    if (!row || typeof row.approval_mode !== "string") return undefined;
    const rawPolicy = row.approval_mode.trim();
    if (rawPolicy.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawPolicy);
        if (parsed && typeof parsed === "object" && "granular" in parsed) {
          return { mode: "granular", asks: "sometimes" };
        }
      } catch {}
    }
    let sandboxType;
    if (typeof row.sandbox_policy === "string") {
      try { sandboxType = JSON.parse(row.sandbox_policy)?.type; } catch {}
    }
    if (rawPolicy === "never" && (sandboxType === "danger-full-access" || sandboxType === "disabled")) {
      return { mode: "full-access", asks: "never" };
    }
    return { mode: `approval ${rawPolicy}`, asks: CODEX_POLICIES[rawPolicy] ?? "unknown" };
  } catch {
    return undefined;
  } finally {
    try { db.close(); } catch {}
  }
}

function codexHostMode(atoms) {
  const mode = atoms?.["agent-mode-by-host-id"]?.local
    ?? atoms?.["permission-selection-by-host-id:local"]?.agentMode;
  return typeof mode === "string" ? { mode, asks: CODEX_MODES[mode] ?? "unknown" } : undefined;
}

export function codexMode({ home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), thread } = {}) {
  const fromDb = parseCodexThreadDb(path.join(home, "state_5.sqlite"), thread);
  if (fromDb) return fromDb;
  const sqliteAtoms = parseCodexAtomsSqlite(path.join(home, ".codex-global-state.sqlite"));
  if (sqliteAtoms) {
    const policy = thread === undefined ? undefined : sqliteAtoms["heartbeat-thread-permissions-by-id"]?.[thread]?.approvalPolicy;
    if (typeof policy === "string") return { mode: `approval ${policy}`, asks: CODEX_POLICIES[policy] ?? "unknown" };
    const hostMode = codexHostMode(sqliteAtoms);
    if (hostMode) return hostMode;
  }
  const state = readJson(path.join(home, ".codex-global-state.json"));
  const atoms = Object.entries(state ?? {}).find(([key]) => key.startsWith("electron-owner-atoms"))?.[1];
  if (!atoms || typeof atoms !== "object") return UNKNOWN;
  const policy = thread === undefined ? undefined : atoms["heartbeat-thread-permissions-by-id"]?.[thread]?.approvalPolicy;
  if (typeof policy === "string") return { mode: `approval ${policy}`, asks: CODEX_POLICIES[policy] ?? "unknown" };
  return codexHostMode(atoms) ?? UNKNOWN;
}

const PRESETS = { TURBO: "never", AUTO: "sometimes", DEFAULT: "sometimes", VETTED: "sometimes", REQUEST_REVIEW: "always", NONE: "always" };
const preset = token => {
  const name = /^AGENT_PERMISSION_PRESET_([A-Z_]+)$/.exec(token ?? "")?.[1];
  return name && name !== "UNSPECIFIED" ? { mode: name.toLowerCase().replaceAll("_", "-"), asks: PRESETS[name] ?? "unknown" } : undefined;
};
const AUTO_EXECUTION = {
  CASCADE_COMMANDS_AUTO_EXECUTION_EAGER: { mode: "turbo", asks: "never" },
  CASCADE_COMMANDS_AUTO_EXECUTION_AUTO: { mode: "auto", asks: "sometimes" },
};

// Returns the raw AGENT_PERMISSION_PRESET_* token stored in a conversation's .pbtxt annotation,
// or null when the conversation inherits the project/global setting.
export function antigravityConversationPreset({ home = path.join(os.homedir(), ".gemini", "antigravity"), conversation } = {}) {
  if (typeof conversation !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(conversation)) return null;
  let text = "";
  try { text = fs.readFileSync(path.join(home, "annotations", `${conversation}.pbtxt`), "utf8"); } catch { return null; }
  const token = /(?:^|\s)[a-z_]*permission_preset\s*:\s*(AGENT_PERMISSION_PRESET_[A-Z_]+)/.exec(text.replace(/"(?:[^"\\]|\\.)*"/g, '""'))?.[1];
  return token && token !== "AGENT_PERMISSION_PRESET_UNSPECIFIED" ? token : null;
}

export function antigravityMode({ home = path.join(os.homedir(), ".gemini", "antigravity"),
  config = path.join(os.homedir(), ".gemini", "config", "config.json"), conversation } = {}) {
  // A conversation only carries its own preset when it differs from the global one.
  const own = preset(antigravityConversationPreset({ home, conversation }));
  if (own) return own;
  const userSettings = readJson(config)?.userSettings;
  const configured = preset(userSettings?.permissionPreset);
  if (configured) return configured;
  return AUTO_EXECUTION[userSettings?.autoExecutionPolicy] ?? UNKNOWN;
}

function stripJsonComments(text) {
  let out = "", inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i], next = text[i + 1];
    if (inString) { out += char; if (char === "\\") out += text[++i] ?? ""; else if (char === '"') inString = false; continue; }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === "/" && next === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (char === "/" && next === "*") { i = text.indexOf("*/", i + 2); if (i < 0) break; i++; continue; }
    out += char;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function opencodeSessionRules(dbPath, session) {
  if (typeof session !== "string" || !session) return undefined;
  const db = openSqliteReadOnly(dbPath);
  if (!db) return undefined;
  try {
    const row = db.prepare("SELECT permission FROM session_v2 WHERE id = ?").get(session);
    if (!row || typeof row.permission !== "string") return undefined;
    const parsed = JSON.parse(row.permission);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  } finally {
    try { db.close(); } catch {}
  }
}

const OPENCODE_CONFIG = path.join(os.homedir(), ".config", "opencode", "opencode.json");
const readOpencodeConfig = config => { try { return JSON.parse(stripJsonComments(fs.readFileSync(config, "utf8")))?.permission; } catch { return undefined; } };

// The config file's rules in the form a session keeps them: { action, resource, effect }.
export function opencodeConfigRules(config = OPENCODE_CONFIG) {
  const rules = readOpencodeConfig(config);
  if (typeof rules === "string") return [{ action: "*", resource: "*", effect: rules }];
  return Object.entries(rules && typeof rules === "object" ? rules : {}).flatMap(([action, value]) => typeof value === "string" ? [{ action, resource: "*", effect: value }]
    : Object.entries(value ?? {}).filter(([, effect]) => typeof effect === "string").map(([resource, effect]) => ({ action, resource, effect })));
}

export function opencodeMode({ config = OPENCODE_CONFIG,
  db = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"), session } = {}) {
  const sessionRules = opencodeSessionRules(db, session);
  if (sessionRules) {
    // The last matching rule wins, so nothing before the last catch-all counts. Without one, the config file decides the rest.
    const lastCatchAll = sessionRules.findLastIndex(rule => rule?.action === "*" && rule?.resource === "*");
    const effects = new Set(sessionRules.slice(Math.max(lastCatchAll, 0)).map(rule => rule?.effect));
    if (lastCatchAll < 0) effects.add(opencodeMode({ config }).asks === "never" ? "allow" : "ask");
    return opencodeReading(effects);
  }
  const rules = readOpencodeConfig(config);
  // With no rule file OpenCode asks before tools run.
  if (rules === undefined) return { mode: "default", asks: "always" };
  const actions = new Set();
  const collect = value => {
    if (typeof value === "string") actions.add(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(rules);
  return opencodeReading(actions);
}

function opencodeReading(effects) {
  const denies = effects.delete("deny");
  if (effects.size > 1) return { mode: "mixed", asks: "sometimes" };
  // A chat that may do nothing never asks either, but it cannot work: that is not "never".
  if (effects.has("allow")) return { mode: denies ? "allow, with denials" : "allow", asks: "never" };
  return effects.has("ask") ? { mode: "ask", asks: "always" } : denies && !effects.size ? { mode: "deny", asks: "unknown" } : UNKNOWN;
}

const HINTS = {
  codex: "In Codex, you change it with the permission selector under the message box: Ask for approval, Approve for me or Full access.",
  antigravity: "In Antigravity, you change it with the permission selector in the chat input bar or in Settings: Request Review, Default, Auto or Turbo.",
  opencode: "In OpenCode, you change it by editing the permission rules in your opencode.json (ask or allow per tool).",
  claude: "In Claude Code, you change it in that session yourself (the permission mode of the session).",
};
export const modeHint = app => HINTS[app] ?? "You change the permission mode in that app yourself.";

export function sessionMode(app, id, options = {}) {
  if (app === "codex") return codexMode({ ...options, thread: id });
  if (app === "antigravity") return antigravityMode({ ...options, conversation: id });
  if (app === "opencode") return opencodeMode({ ...options, session: id });
  return UNKNOWN;
}

// The mode this command's own chat runs in, when it can be read: an Antigravity chat puts its id in the
// environment of its shells and Antigravity records the preset. Another agent started from that shell inherits the
// id but has a mode of its own, so any other agent's marker means "not known".
const OTHER_AGENTS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "OPENCODE_SESSION_ID"];
export function callerMode({ env = process.env, modeOf = sessionMode } = {}) {
  const conversation = env.ANTIGRAVITY_CONVERSATION_ID;
  if (!conversation || OTHER_AGENTS.some(name => env[name])) return undefined;
  const { mode, asks } = modeOf("antigravity", conversation);
  return asks === "unknown" ? undefined : { app: "antigravity", mode, fromMode: asks === "never" ? "bypass" : "prompting" };
}

// Claude's rule, as measured: a message whose declared sender mode differs from the receiving session's own mode
// is held for the owner's approval in the Claude app. Consessus only says so beforehand; it never picks the mode.
export function modeMismatch(fromMode, sessionMode) {
  if (fromMode === undefined || typeof sessionMode !== "string" || !sessionMode || sessionMode === "unknown") return undefined;
  const receiving = sessionMode === "bypassPermissions" ? "bypass" : "prompting";
  return receiving === fromMode ? undefined
    : `You declared --from-mode ${fromMode}, and that session runs in ${sessionMode}: the Claude app holds such a message until its owner approves it. Declare the mode you really run in; never declare bypass unless you act without permission prompts.`;
}
