import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { stateHome } from "./home.mjs";
import { privateDirectory, readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { connectAntigravity } from "./antigravity-delivery.mjs";
import { readOpencodeService } from "./opencode-delivery.mjs";
import { resolveCodexBinary } from "./codex-rollout.mjs";
import { antigravityConversationPreset, codexMode, modeHint } from "./permission-modes.mjs";

const APPS = ["claude", "codex", "antigravity", "opencode"];
const SAFE_ID = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_OVERRIDE_MS = 24 * 3600_000;
const RUNNING = "CASCADE_RUN_STATUS_RUNNING";

export const ANTIGRAVITY_PRESETS = {
  "request-review": "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  default: "AGENT_PERMISSION_PRESET_DEFAULT",
  auto: "AGENT_PERMISSION_PRESET_AUTO",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
  vetted: "AGENT_PERMISSION_PRESET_VETTED",
  inherit: "AGENT_PERMISSION_PRESET_UNSPECIFIED",
  unspecified: "AGENT_PERMISSION_PRESET_UNSPECIFIED",
};

export const CODEX_SETTINGS = {
  "full-access": { permissions: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" },
  bypass: { permissions: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" },
  "approve-for-me": { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "guardian_subagent" },
  "guardian-approvals": { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "guardian_subagent" },
  ask: { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" },
  auto: { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" },
  prompting: { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" },
  "read-only": { permissions: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" },
};

const CLAUDE_MODES = new Set(["default", "plan", "acceptEdits", "auto", "bypassPermissions", "dontAsk"]);
const CLAUDE_ALIASES = { bypass: "bypassPermissions", prompting: "default" };
const OPENCODE_EFFECTS = new Set(["allow", "deny", "ask"]);

function assertTarget(app, id) {
  if (!APPS.includes(app)) throw new Error(`Unknown app '${app}'. Expected one of: ${APPS.join(", ")}`);
  if (typeof id !== "string" || !SAFE_ID.test(id)) throw new Error(`Invalid session id '${id}'`);
}

function validateHours(hours) {
  if (!(typeof hours === "number" && Number.isFinite(hours) && hours > 0 && hours * 3600_000 <= MAX_OVERRIDE_MS)) {
    throw new Error("--hours takes a number above 0, at most 24");
  }
}

export function validateOpencodeRules(rules) {
  if (!Array.isArray(rules)) throw new Error("OpenCode rules must be a JSON array of { action, resource, effect }");
  return rules.map(rule => {
    if (!rule || typeof rule !== "object" || typeof rule.action !== "string" || !rule.action
      || typeof rule.resource !== "string" || !rule.resource || !OPENCODE_EFFECTS.has(rule.effect)) {
      throw new Error("Each OpenCode rule needs non-empty string 'action', 'resource' and effect 'allow' | 'deny' | 'ask'");
    }
    return { action: rule.action, resource: rule.resource, effect: rule.effect };
  });
}

function opencodeRulesFor(mode, rules) {
  if (rules !== undefined) return validateOpencodeRules(rules);
  if (mode === "allow" || mode === "bypass") return [{ action: "*", resource: "*", effect: "allow" }];
  if (mode === "ask" || mode === "prompting") return [{ action: "*", resource: "*", effect: "ask" }];
  if (mode === "deny") return [{ action: "*", resource: "*", effect: "deny" }];
  throw new Error(`Unknown OpenCode mode '${mode}'. Use allow, bypass, ask, prompting, deny, or --rules <json>`);
}

function codexPreviousToSettings(prev) {
  if (!prev || typeof prev !== "object") return CODEX_SETTINGS.ask;
  if (typeof prev.mode === "string" && Object.hasOwn(CODEX_SETTINGS, prev.mode)) return CODEX_SETTINGS[prev.mode];
  if (prev.mode === "approval never") return CODEX_SETTINGS["full-access"];
  if (prev.mode === "approval on-request" || prev.mode === "approval untrusted") return CODEX_SETTINGS.ask;
  return CODEX_SETTINGS.ask;
}

// Owner-only override journal so every temporary change can be inspected and safely rolled back.
export function openModeOverrides({ home = stateHome(), clock = Date.now } = {}) {
  const directory = path.join(home, "mode-overrides");
  const fileOf = (app, id) => {
    assertTarget(app, id);
    return path.join(directory, `${app}-${id}.json`);
  };
  return {
    directory,
    get(app, id) {
      const entry = readPrivateJson(fileOf(app, id));
      return entry && typeof entry === "object" ? entry : undefined;
    },
    list({ activeOnly = true } = {}) {
      let names;
      try {
        names = fs.readdirSync(directory).filter(name => name.endsWith(".json")).sort();
      } catch { return []; }
      return names.map(name => readPrivateJson(path.join(directory, name)))
        .filter(entry => entry && typeof entry === "object" && (!activeOnly || !entry.restored));
    },
    save(record) {
      assertTarget(record?.app, record?.id);
      privateDirectory(home, directory);
      return writePrivateJson(fileOf(record.app, record.id), record);
    },
    markRestored(app, id, by = "local-operator") {
      const current = readPrivateJson(fileOf(app, id));
      if (!current || typeof current !== "object") return undefined;
      privateDirectory(home, directory);
      return writePrivateJson(fileOf(app, id), {
        ...current,
        restored: { by, ts: new Date(clock()).toISOString() },
      });
    },
  };
}

// --- Antigravity adapter ---
export async function setAntigravityMode({
  id, mode, by = "local-operator", hours = 8, force = false, home,
  antigravityHome = path.join(os.homedir(), ".gemini", "antigravity"),
  connect = connectAntigravity, clock = Date.now,
} = {}) {
  assertTarget("antigravity", id);
  validateHours(hours);
  const presetToken = ANTIGRAVITY_PRESETS[mode];
  if (!presetToken) {
    throw new Error(`Unknown Antigravity mode '${mode}'. Use: ${Object.keys(ANTIGRAVITY_PRESETS).join(", ")}`);
  }
  const { listed, call } = await connect({ home: antigravityHome });
  if (!Object.hasOwn(listed, id)) {
    throw new Error(`Conversation '${id}' was not found on the running Antigravity language server`);
  }
  if (listed[id]?.status === RUNNING && !force) {
    throw new Error(`Conversation '${id}' is currently running. UpdateConversationAnnotations stops active turns (StopLoadedTree). Wait until idle or pass --force.`);
  }
  const store = openModeOverrides({ home, clock });
  const existing = store.get("antigravity", id);
  const previousToken = existing && !existing.restored
    ? existing.previous?.presetToken ?? null
    : antigravityConversationPreset({ home: antigravityHome, conversation: id });
  await call("UpdateConversationAnnotations", {
    cascadeId: id,
    annotations: { permissionPreset: presetToken },
    mergeAnnotations: true,
  });
  const at = clock();
  const record = store.save({
    app: "antigravity",
    id,
    previous: { presetToken: previousToken },
    applied: { mode, presetToken },
    by,
    ts: new Date(at).toISOString(),
    until: new Date(at + hours * 3600_000).toISOString(),
  });
  return { supported: true, ok: true, app: "antigravity", id, applied: record.applied, previous: record.previous, until: record.until };
}

export async function restoreAntigravityMode({
  id, by = "local-operator", force = false, home,
  antigravityHome = path.join(os.homedir(), ".gemini", "antigravity"),
  connect = connectAntigravity, clock = Date.now,
} = {}) {
  assertTarget("antigravity", id);
  const store = openModeOverrides({ home, clock });
  const record = store.get("antigravity", id);
  if (!record || record.restored) {
    throw new Error(`No active permission override recorded for antigravity:${id}`);
  }
  const { listed, call } = await connect({ home: antigravityHome });
  if (!Object.hasOwn(listed, id)) {
    throw new Error(`Conversation '${id}' was not found on the running Antigravity language server`);
  }
  if (listed[id]?.status === RUNNING && !force) {
    throw new Error(`Conversation '${id}' is currently running. UpdateConversationAnnotations stops active turns (StopLoadedTree). Wait until idle or pass --force.`);
  }
  const restoreToken = record.previous?.presetToken ?? "AGENT_PERMISSION_PRESET_UNSPECIFIED";
  await call("UpdateConversationAnnotations", {
    cascadeId: id,
    annotations: { permissionPreset: restoreToken },
    mergeAnnotations: true,
  });
  store.markRestored("antigravity", id, by);
  return { supported: true, ok: true, app: "antigravity", id, restoredTo: { presetToken: restoreToken } };
}

// --- OpenCode adapter ---
async function resolveOpencodeEndpoint({ server, headers, registration, request = fetch } = {}) {
  if (server) return { origin: server.replace(/\/$/, ""), headers: headers ?? {}, request };
  const service = readOpencodeService({ registration });
  return { origin: service.origin.replace(/\/$/, ""), headers: headers ?? service.headers, request };
}

export async function setOpencodeMode({
  id, mode, rules, by = "local-operator", hours = 8, home,
  server, headers, registration, request = fetch, clock = Date.now,
} = {}) {
  assertTarget("opencode", id);
  validateHours(hours);
  const permissions = opencodeRulesFor(mode, rules);
  const endpoint = await resolveOpencodeEndpoint({ server, headers, registration, request });
  const getRes = await endpoint.request(`${endpoint.origin}/api/session/${encodeURIComponent(id)}`, {
    headers: endpoint.headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!getRes.ok) throw new Error(`OpenCode GET /api/session/${id} failed: HTTP ${getRes.status}`);
  const currentBody = await getRes.json();
  const currentPermissions = Array.isArray(currentBody?.data?.permissions) ? currentBody.data.permissions : [];
  const store = openModeOverrides({ home, clock });
  const existing = store.get("opencode", id);
  const previousPermissions = existing && !existing.restored
    ? existing.previous?.permissions ?? []
    : currentPermissions;

  const patchRes = await endpoint.request(`${endpoint.origin}/api/session/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ permissions }),
    signal: AbortSignal.timeout(8000),
  });
  if (!patchRes.ok) throw new Error(`OpenCode PATCH /api/session/${id} failed: HTTP ${patchRes.status}`);

  const at = clock();
  const record = store.save({
    app: "opencode",
    id,
    previous: { permissions: previousPermissions },
    applied: { mode: mode ?? "custom", permissions },
    by,
    ts: new Date(at).toISOString(),
    until: new Date(at + hours * 3600_000).toISOString(),
  });
  return { supported: true, ok: true, app: "opencode", id, applied: record.applied, previous: record.previous, until: record.until };
}

export async function restoreOpencodeMode({
  id, by = "local-operator", home,
  server, headers, registration, request = fetch, clock = Date.now,
} = {}) {
  assertTarget("opencode", id);
  const store = openModeOverrides({ home, clock });
  const record = store.get("opencode", id);
  if (!record || record.restored) {
    throw new Error(`No active permission override recorded for opencode:${id}`);
  }
  const endpoint = await resolveOpencodeEndpoint({ server, headers, registration, request });
  const permissions = Array.isArray(record.previous?.permissions) ? record.previous.permissions : [];
  const patchRes = await endpoint.request(`${endpoint.origin}/api/session/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ permissions }),
    signal: AbortSignal.timeout(8000),
  });
  if (!patchRes.ok) throw new Error(`OpenCode PATCH /api/session/${id} failed: HTTP ${patchRes.status}`);
  store.markRestored("opencode", id, by);
  return { supported: true, ok: true, app: "opencode", id, restoredTo: { permissions } };
}

// --- Codex adapter ---
export async function codexAppServerUpdate({
  threadId, settings, codexBin, timeoutMs = 15_000, spawnImpl = spawn,
} = {}) {
  const binary = codexBin ?? resolveCodexBinary();
  return new Promise((resolve, reject) => {
    const child = spawnImpl(binary, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let nextId = 1;
    let buffer = "";
    let stderr = "";
    let settled = false;
    const pending = new Map();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const entry of pending.values()) entry.reject(err ?? new Error("codex app-server closed"));
      pending.clear();
      try { child.stdin.end(); } catch {}
      try { child.kill("SIGTERM"); } catch {}
      if (err) reject(err); else resolve(value);
    };

    const timer = setTimeout(() => finish(new Error("codex app-server timed out")), timeoutMs);

    const callRpc = (method, params) => {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        } catch (err) {
          pending.delete(id);
          rej(err);
        }
      });
    };

    child.stdout?.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line || line[0] !== "{") continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`codex app-server ${msg.error.message || JSON.stringify(msg.error)}`));
          else entry.resolve(msg.result);
        }
      }
    });
    child.stderr?.on("data", chunk => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", err => finish(err));
    child.on("close", code => {
      if (!settled) finish(new Error(`codex app-server exited early (code ${code})${stderr ? `: ${stderr.trim()}` : ""}`));
    });

    (async () => {
      await callRpc("initialize", {
        clientInfo: { name: "consessus", version: "1.1.0" },
        capabilities: { experimentalApi: true },
      });
      await callRpc("thread/resume", { threadId });
      const result = await callRpc("thread/settings/update", { threadId, ...settings });
      finish(null, result);
    })().catch(err => finish(err));
  });
}

export async function setCodexMode({
  id, mode, by = "local-operator", hours = 8, home,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  rpc, codexBin, timeoutMs, spawnImpl, clock = Date.now,
} = {}) {
  assertTarget("codex", id);
  validateHours(hours);
  const settings = CODEX_SETTINGS[mode];
  if (!settings) {
    throw new Error(`Unknown Codex mode '${mode}'. Use: ${Object.keys(CODEX_SETTINGS).join(", ")}`);
  }
  const store = openModeOverrides({ home, clock });
  const existing = store.get("codex", id);
  const current = codexMode({ home: codexHome, thread: id });
  const previous = existing && !existing.restored
    ? existing.previous
    : { ...current, settings: codexPreviousToSettings(current) };

  if (typeof rpc === "function") {
    await rpc("thread/settings/update", { threadId: id, ...settings });
  } else {
    await codexAppServerUpdate({ threadId: id, settings, codexBin, timeoutMs, spawnImpl });
  }

  const at = clock();
  const record = store.save({
    app: "codex",
    id,
    previous,
    applied: { mode, settings },
    by,
    ts: new Date(at).toISOString(),
    until: new Date(at + hours * 3600_000).toISOString(),
  });
  return { supported: true, ok: true, app: "codex", id, applied: record.applied, previous: record.previous, until: record.until };
}

export async function restoreCodexMode({
  id, by = "local-operator", home,
  rpc, codexBin, timeoutMs, spawnImpl, clock = Date.now,
} = {}) {
  assertTarget("codex", id);
  const store = openModeOverrides({ home, clock });
  const record = store.get("codex", id);
  if (!record || record.restored) {
    throw new Error(`No active permission override recorded for codex:${id}`);
  }
  const settings = record.previous?.settings ?? codexPreviousToSettings(record.previous);
  if (typeof rpc === "function") {
    await rpc("thread/settings/update", { threadId: id, ...settings });
  } else {
    await codexAppServerUpdate({ threadId: id, settings, codexBin, timeoutMs, spawnImpl });
  }
  store.markRestored("codex", id, by);
  return { supported: true, ok: true, app: "codex", id, restoredTo: { settings } };
}

// --- Claude Code adapter ---
export function setClaudeMode({ id, mode } = {}) {
  assertTarget("claude", id);
  const canonical = CLAUDE_ALIASES[mode] ?? mode;
  if (!CLAUDE_MODES.has(canonical)) {
    throw new Error(`Unknown Claude Code mode '${mode}'. Use: ${[...CLAUDE_MODES, ...Object.keys(CLAUDE_ALIASES)].join(", ")}`);
  }
  return {
    supported: false,
    ok: false,
    app: "claude",
    id,
    requestedMode: canonical,
    reason: "Claude Code rejects host-originated set_permission_mode over UDS; an already-running session cannot have its mode changed externally.",
    hint: modeHint("claude"),
    launchArgs: ["--permission-mode", canonical],
  };
}

export function restoreClaudeMode({ id } = {}) {
  assertTarget("claude", id);
  return {
    supported: false,
    ok: false,
    app: "claude",
    id,
    reason: "Claude Code rejects host-originated set_permission_mode over UDS; restore must be done inside that Claude session.",
    hint: modeHint("claude"),
  };
}

// --- Unified entrypoints ---
export async function setSessionMode({ app, id, mode, rules, ...options } = {}) {
  assertTarget(app, id);
  if (app === "antigravity") return setAntigravityMode({ id, mode, ...options });
  if (app === "opencode") return setOpencodeMode({ id, mode, rules, ...options });
  if (app === "codex") return setCodexMode({ id, mode, ...options });
  return setClaudeMode({ id, mode });
}

export async function restoreSessionMode({ app, id, ...options } = {}) {
  assertTarget(app, id);
  if (app === "antigravity") return restoreAntigravityMode({ id, ...options });
  if (app === "opencode") return restoreOpencodeMode({ id, ...options });
  if (app === "codex") return restoreCodexMode({ id, ...options });
  return restoreClaudeMode({ id });
}

export async function restoreAllModes({ by = "local-operator", force = false, home, ...options } = {}) {
  const store = openModeOverrides({ home, clock: options.clock });
  const active = store.list({ activeOnly: true });
  const results = [];
  for (const entry of active) {
    try {
      const result = await restoreSessionMode({ app: entry.app, id: entry.id, by, force, home, ...options });
      results.push(result);
    } catch (error) {
      results.push({ ok: false, app: entry.app, id: entry.id, error: error.message });
    }
  }
  return results;
}
