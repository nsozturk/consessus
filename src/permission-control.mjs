import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { spawn } from "node:child_process";
import { stateHome } from "./home.mjs";
import { privateDirectory, readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { connectAntigravity } from "./antigravity-delivery.mjs";
import { readOpencodeService } from "./opencode-delivery.mjs";
import { resolveCodexBinary } from "./codex-rollout.mjs";
import { antigravityConversationPreset, modeHint, opencodeConfigRules } from "./permission-modes.mjs";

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

// Owner-only journal: what each changed chat had before, written before the change is made, so it can always go back.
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
      // A damaged record must not be read as "never changed": the way back would be lost without a word.
      if (entry === null) throw new Error(`The permission record of ${app}:${id} is damaged. Check that chat's mode in the app`);
      return entry;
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
    markRestored(app, id, by, how) {
      return this.save({ ...this.get(app, id), restored: { by, how, ts: new Date(clock()).toISOString() } });
    },
  };
}

export class ChatBusy extends Error {}

// Each app opens one chat as { read, write, close? }. `read` gives exactly what `write` takes back.
async function openAntigravity({ id, force, antigravityHome = path.join(os.homedir(), ".gemini", "antigravity"), connect = connectAntigravity }) {
  const { listed, call } = await connect({ home: antigravityHome });
  if (!Object.hasOwn(listed, id)) throw new Error(`Conversation '${id}' was not found on the running Antigravity language server`);
  if (listed[id]?.status === RUNNING && !force) {
    throw new ChatBusy(`Conversation '${id}' is working, and changing its mode now would stop that turn. Wait until it is idle, or stop the turn with --force.`);
  }
  return {
    read: () => antigravityConversationPreset({ home: antigravityHome, conversation: id }) ?? ANTIGRAVITY_PRESETS.inherit,
    write: permissionPreset => call("UpdateConversationAnnotations", { cascadeId: id, annotations: { permissionPreset }, mergeAnnotations: true }),
  };
}

async function openOpencode({ id, server, headers, registration, request = fetch }) {
  const service = server ? { origin: server, headers: headers ?? {} } : readOpencodeService({ registration });
  const url = `${service.origin.replace(/\/$/, "")}/api/session/${encodeURIComponent(id)}`;
  const ask = async (method, body) => {
    const response = await request(url, { method, signal: AbortSignal.timeout(8000),
      headers: { ...(headers ?? service.headers), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`OpenCode ${method} /api/session/${id} failed: HTTP ${response.status}`);
    return response;
  };
  return {
    async read() {
      const session = (await (await ask("GET")).json())?.data;
      if (!session || typeof session !== "object" || !(session.permissions === undefined || Array.isArray(session.permissions))) throw new Error("OpenCode did not say which permission rules this session has");
      return session.permissions ?? [];
    },
    write: permissions => ask("PATCH", { permissions }),
  };
}

// Codex names one reviewer in two ways.
const reviewer = name => name === "auto_review" ? "guardian_subagent" : name;

// Codex itself refuses a second writer while a chat is loaded in the desktop app. That lock protects the chat's
// file, so it is respected: such a chat is changed only in the app.
async function openCodex({ id, codexBin, timeoutMs = 15_000, spawnImpl = spawn }) {
  const child = spawnImpl(codexBin ?? resolveCodexBinary(), ["app-server"], { stdio: ["pipe", "pipe", "ignore"], shell: false });
  const pending = new Map();
  let buffer = "", nextId = 1, failure;
  const fail = error => {
    failure ??= error;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  };
  // Codex frees the chat only when this process is gone, so the next reader has to wait for that.
  const gone = new Promise(resolve => { child.on("close", resolve); child.on("error", resolve); });
  const close = async () => {
    fail(new Error("codex app-server closed"));
    clearTimeout(timer);
    try { child.stdin.end(); child.kill("SIGTERM"); } catch {}
    let late;
    await Promise.race([gone, new Promise(resolve => { late = setTimeout(resolve, 3000); })]);
    clearTimeout(late);
  };
  const timer = setTimeout(() => { fail(new Error("codex app-server timed out")); void close(); }, timeoutMs);
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("close", code => fail(new Error(`codex app-server ended early (code ${code})`)));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(end + 1)) {
      let message;
      try { message = JSON.parse(buffer.slice(0, end)); } catch { continue; }
      const call = pending.get(message?.id);
      if (!call) continue;
      pending.delete(message.id);
      if (message.error) call.reject(new Error(`codex: ${message.error.message ?? "refused"}`)); else call.resolve(message.result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    pending.set(nextId, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) + "\n");
  });
  const resume = () => call("thread/resume", { threadId: id, excludeTurns: true });
  let opened;
  try {
    await call("initialize", { clientInfo: { name: "consessus", version: "1" }, capabilities: { experimentalApi: true } });
    opened = await resume();
  } catch (error) {
    await close();
    if (/active writer/.test(error.message)) throw new ChatBusy(`Codex has this chat open, so only you can change its mode there. ${modeHint("codex")}`);
    throw error;
  }
  return {
    read() {
      const { approvalPolicy, approvalsReviewer, sandbox, activePermissionProfile } = opened ?? {};
      if (!approvalPolicy || !(activePermissionProfile?.id || sandbox?.type)) throw new Error("Codex did not say which permissions this chat has");
      // A named profile and a sandbox policy exclude each other in the update call.
      return { ...(activePermissionProfile?.id ? { permissions: activePermissionProfile.id } : { sandboxPolicy: sandbox }), approvalPolicy, approvalsReviewer: reviewer(approvalsReviewer) ?? "user" };
    },
    write: settings => call("thread/settings/update", { threadId: id, ...settings }),
    close,
  };
}

const denials = (current, config) => {
  const found = [...opencodeConfigRules(config), ...current].filter(rule => rule.effect === "deny" && !(rule.action === "*" && rule.resource === "*"));
  return [...new Map(found.map(rule => [`${rule.action} ${rule.resource}`, rule])).values()];
};

const OPENERS = { antigravity: openAntigravity, opencode: openOpencode, codex: openCodex };

function valueFor(app, mode, rules) {
  if (app === "opencode") return opencodeRulesFor(mode, rules);
  const table = app === "codex" ? CODEX_SETTINGS : ANTIGRAVITY_PRESETS;
  if (!Object.hasOwn(table, mode ?? "")) throw new Error(`Unknown ${app} mode '${mode}'. Use: ${Object.keys(table).join(", ")}`);
  return table[mode];
}

const claudeRefusal = (id, mode) => ({ supported: false, ok: false, app: "claude", id, ...(mode ? { requestedMode: mode, launchArgs: ["--permission-mode", mode] } : {}),
  reason: "Consessus has no way to change a Claude Code session's mode. You can, in that session, or in the Claude desktop app by asking one of your Claude chats to switch it.", hint: modeHint("claude") });

export async function setSessionMode({ app, id, mode, rules, by = "local-operator", hours = 8, force = false, reference, scope, home, clock = Date.now, open, ...options } = {}) {
  assertTarget(app, id);
  if (app === "claude") {
    const canonical = CLAUDE_ALIASES[mode] ?? mode;
    if (!CLAUDE_MODES.has(canonical)) throw new Error(`Unknown Claude Code mode '${mode}'. Use: ${[...CLAUDE_MODES, ...Object.keys(CLAUDE_ALIASES)].join(", ")}`);
    return claudeRefusal(id, canonical);
  }
  validateHours(hours);
  const wanted = valueFor(app, mode, rules), store = openModeOverrides({ home, clock }), earlier = store.get(app, id);
  const chat = await (open ?? OPENERS[app])({ id, force, ...options });
  try {
    const current = await chat.read();
    // What the owner forbade in OpenCode stays forbidden: a later rule wins there, so the denials come last.
    const value = app === "opencode" && rules === undefined && mode !== "deny" ? [...wanted, ...denials(current, options.config)] : wanted;
    // A second change keeps the first way back, unless the owner has set another mode by hand since.
    const ours = earlier && !earlier.restored && [earlier.applied.value, earlier.previous].some(known => isDeepStrictEqual(known, current));
    const at = clock();
    const record = store.save({ app, id, previous: ours ? earlier.previous : current, applied: { mode: mode ?? "custom", value }, by, ...(reference ? { reference } : {}), ...(scope ? { scope } : {}),
      state: "pending", ts: new Date(at).toISOString(), until: new Date(at + hours * 3600_000).toISOString() });
    await chat.write(value);
    store.save({ ...record, state: "applied" });
    return { supported: true, ok: true, app, id, applied: record.applied, previous: record.previous, until: record.until };
  } finally { await chat.close?.(); }
}

export async function restoreSessionMode({ app, id, by = "local-operator", force = false, home, clock = Date.now, open, ...options } = {}) {
  assertTarget(app, id);
  if (app === "claude") return claudeRefusal(id);
  const store = openModeOverrides({ home, clock }), record = store.get(app, id);
  if (!record || record.restored) throw new Error(`No active permission change is recorded for ${app}:${id}`);
  const chat = await (open ?? OPENERS[app])({ id, force, ...options });
  try {
    const current = await chat.read();
    if (![record.applied.value, record.previous].some(known => isDeepStrictEqual(known, current))) {
      store.markRestored(app, id, by, "left as the owner set it");
      return { supported: true, ok: true, app, id, kept: true };
    }
    await chat.write(record.previous);
    store.markRestored(app, id, by, "restored");
    return { supported: true, ok: true, app, id, restoredTo: record.previous };
  } finally { await chat.close?.(); }
}

// `only` picks the records: all of them, those whose time is over, or those of one run.
export async function restoreAllModes({ only = () => true, home, clock = Date.now, ...options } = {}) {
  const results = [];
  for (const entry of openModeOverrides({ home, clock }).list().filter(only)) {
    try { results.push(await restoreSessionMode({ app: entry.app, id: entry.id, home, clock, ...options })); }
    catch (error) { results.push({ ok: false, app: entry.app, id: entry.id, error: error.message }); }
  }
  return results;
}

// There is no timer: the next Consessus command that sends something gives back what is over its time.
export const restoreExpired = ({ clock = Date.now, ...options } = {}) =>
  restoreAllModes({ ...options, clock, by: "expiry", only: entry => !(clock() < Date.parse(entry.until)) });
