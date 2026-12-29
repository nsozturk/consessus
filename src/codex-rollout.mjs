import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { bounded } from "./codex-replies.mjs";

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Codex splits a long chat over several files: the later ones are named <chat id>_<segment id>.
const ROLLOUT_RE = /^rollout-.*?-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?\.jsonl$/i;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_SCAN_FILES = 200;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

// Resolves the `codex` executable directly from PATH so we never invoke a user's login shell
// wrapper (which may inject permission/sandbox flags such as --dangerously-bypass-approvals-and-sandbox).
export function resolveCodexBinary(envPath = process.env.PATH || "") {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.resolve(dir, "codex");
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error("codex executable not found on PATH");
}

function isRegularOwnedFile(file, uid = process.getuid?.()) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid);
  } catch { return false; }
}

function readHeadLine(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    if (n <= 0) return null;
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    return nl === -1 ? text : text.slice(0, nl);
  } finally { fs.closeSync(fd); }
}

function readTailLines(file, maxBytes = TAIL_BYTES) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return { size: 0, lines: [] };
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    const text = buf.subarray(0, n).toString("utf8");
    const parts = text.split("\n");
    // Drop a potentially split first line when we started mid-file.
    if (start > 0 && parts.length > 1) parts.shift();
    return { size, lines: parts };
  } finally { fs.closeSync(fd); }
}

function readAppendedLines(file, fromOffset, maxBytes = 2 * 1024 * 1024) {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    if (size <= fromOffset) return { size, lines: [] };
    const start = Math.max(fromOffset, size - maxBytes);
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    const text = buf.subarray(0, n).toString("utf8");
    const lines = text.split("\n");
    if (start > fromOffset && lines.length > 1) lines.shift();
    return { size, lines };
  } finally { fs.closeSync(fd); }
}

function recentDateDirs(sessionsDir, recentMs, nowMs) {
  const dirs = [];
  const seen = new Set();
  const days = Math.max(1, Math.ceil(recentMs / 86_400_000)) + 1;
  for (let d = 0; d <= days; d++) {
    const dt = new Date(nowMs - d * 86_400_000);
    // Check both local date and UTC date folders because rollout dirs use local calendar dates.
    for (const [y, m, day] of [
      [dt.getFullYear(), dt.getMonth() + 1, dt.getDate()],
      [dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()],
    ]) {
      const rel = path.join(String(y), String(m).padStart(2, "0"), String(day).padStart(2, "0"));
      if (seen.has(rel)) continue;
      seen.add(rel);
      const full = path.join(sessionsDir, rel);
      try {
        const stat = fs.lstatSync(full);
        if (stat.isDirectory() && !stat.isSymbolicLink()) dirs.push(full);
      } catch {}
    }
  }
  return dirs;
}

function jsonStringField(text, key) {
  const match = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(text);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

function parseRolloutMeta(file) {
  const first = readHeadLine(file);
  if (!first) return null;
  let parsed;
  try { parsed = JSON.parse(first); } catch {}
  if (parsed?.type === "session_meta" && parsed.payload && typeof parsed.payload === "object") {
    const p = parsed.payload;
    const id = typeof p.id === "string" ? p.id : typeof p.session_id === "string" ? p.session_id : null;
    if (!id || !UUID_RE.test(id)) return null;
    return {
      id,
      cwd: typeof p.cwd === "string" && path.isAbsolute(p.cwd) ? p.cwd : null,
      originator: typeof p.originator === "string" ? p.originator : "",
      source: typeof p.source === "string" ? p.source : "",
      cliVersion: typeof p.cli_version === "string" ? p.cli_version : "",
    };
  }
  // If session_meta exceeds HEAD_BYTES (e.g. large embedded base_instructions), read the leading fields safely.
  const prefix = first.slice(0, 8192);
  if (jsonStringField(prefix, "type") !== "session_meta") return null;
  const id = jsonStringField(prefix, "id") ?? jsonStringField(prefix, "session_id");
  if (!id || !UUID_RE.test(id)) return null;
  const cwd = jsonStringField(prefix, "cwd");
  return {
    id,
    cwd: typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : null,
    originator: jsonStringField(prefix, "originator") ?? "",
    source: jsonStringField(prefix, "source") ?? "",
    cliVersion: jsonStringField(prefix, "cli_version") ?? "",
  };
}

function inspectRolloutState(file) {
  const { lines } = readTailLines(file);
  let status = "idle";
  let statusFound = false;
  let model;
  let effort;
  for (let i = lines.length - 1; i >= 0 && (!statusFound || model === undefined); i--) {
    const line = lines[i];
    if (!line || line[0] !== "{") continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!statusFound && row?.type === "event_msg") {
      const kind = row.payload?.type;
      if (kind === "task_started") { status = "busy"; statusFound = true; }
      else if (kind === "task_complete" || kind === "turn_aborted") { status = "idle"; statusFound = true; }
    }
    if (model === undefined && row?.type === "turn_context" && typeof row.payload?.model === "string") {
      model = row.payload.model;
      if (typeof row.payload?.effort === "string") effort = row.payload.effort;
    }
  }
  return { status, model, effort };
}

// Lists recent Codex sessions recorded in ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
// that are not already owned by the Codex desktop socket (for example VS Code extension or terminal CLI sessions).
export function discoverCodexRollouts({ home = codexHome(), recentMs = 12 * 3600_000, nowMs = Date.now(),
  excludeIds = new Set(), maxFiles = MAX_SCAN_FILES, uid = process.getuid?.() } = {}) {
  const sessionsDir = path.join(home, "sessions");
  const candidates = [];
  for (const dir of recentDateDirs(sessionsDir, recentMs, nowMs)) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      const match = ROLLOUT_RE.exec(name);
      if (!match) continue;
      const id = match[1];
      if (excludeIds.has(id)) continue;
      const full = path.join(dir, name);
      if (!isRegularOwnedFile(full, uid)) continue;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (nowMs - stat.mtimeMs > recentMs) continue;
      candidates.push({ id, file: full, mtimeMs: stat.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const byId = new Map();
  for (const item of candidates.slice(0, maxFiles)) {
    if (byId.has(item.id)) continue;
    let meta;
    try { meta = parseRolloutMeta(item.file); } catch { continue; }
    if (!meta || meta.id !== item.id) continue;
    let state = { status: "idle" };
    try { state = inspectRolloutState(item.file); } catch {}
    byId.set(item.id, {
      id: item.id,
      path: meta.cwd,
      status: state.status,
      title: "",
      transport: "queue",
      rolloutPath: item.file,
      source: meta.source || meta.originator || "cli",
      ...(state.model ? { model: state.model, ...(state.effort ? { effort: state.effort } : {}) } : {}),
    });
  }
  return [...byId.values()];
}

export function findCodexRollout(threadId, { home = codexHome(), lookbackDays = 7, nowMs = Date.now(), uid = process.getuid?.() } = {}) {
  if (typeof threadId !== "string" || !UUID_RE.test(threadId)) return null;
  const sessionsDir = path.join(home, "sessions");
  // Only the file written last still grows: a reply never appears in an earlier segment.
  let newest = null, newestMs = -Infinity;
  for (const dir of recentDateDirs(sessionsDir, lookbackDays * 86_400_000, nowMs)) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (ROLLOUT_RE.exec(name)?.[1].toLowerCase() !== threadId.toLowerCase()) continue;
      const full = path.join(dir, name);
      if (!isRegularOwnedFile(full, uid)) continue;
      let mtimeMs;
      try { mtimeMs = fs.statSync(full).mtimeMs; } catch { continue; }
      if (mtimeMs > newestMs) { newest = full; newestMs = mtimeMs; }
    }
  }
  return newest;
}

// Sends a message to a Codex thread via the native `codex queue` subcommand.
// Always spawns the binary directly (never a shell) with stdin closed and zero permission flags.
export function queueCodexMessage({ threadId, text, codexBin, timeoutMs = 15_000, spawnImpl = spawn } = {}) {
  if (typeof threadId !== "string" || !UUID_RE.test(threadId)) {
    return Promise.reject(new TypeError("Codex queue requires a valid thread UUID"));
  }
  if (typeof text !== "string" || !text.trim()) {
    return Promise.reject(new TypeError("Codex queue requires a non-empty message"));
  }
  const binary = codexBin ?? resolveCodexBinary();
  return new Promise((resolve, reject) => {
    const child = spawnImpl(binary, ["queue", "--thread", threadId, "--message", text], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "", stderr = "", settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      finish(new Error("codex queue timed out; inspect destination before retrying"));
    }, timeoutMs);
    child.stdout?.on("data", chunk => { if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", chunk => { if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString("utf8"); });
    child.on("error", err => finish(err));
    child.on("close", (code, signal) => {
      if (code !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 300);
        finish(new Error(`codex queue failed (${signal ? `signal ${signal}` : `exit ${code}`})${detail ? `: ${detail}` : ""}`));
        return;
      }
      const queueId = stdout.match(/Queued message ([\w-]+)/)?.[1] ?? null;
      finish(null, { status: "queued", queueId });
    });
  });
}

// Polls a Codex rollout JSONL file for the next `event_msg` with `payload.type === "task_complete"`
// appended after the message was queued. Never retries on timeout; returns `{ status: "timeout" }`.
export async function readCodexRolloutReply({ thread, rolloutPath, afterMs = Date.now(), afterSize = 0,
  timeoutMs = 120_000, pollMs = 500, signal, home = codexHome(), uid = process.getuid?.() } = {}) {
  if (typeof thread !== "string" || !UUID_RE.test(thread)) throw new Error("A Codex thread id is required");
  const file = rolloutPath ?? findCodexRollout(thread, { home, uid });
  if (!file || !isRegularOwnedFile(file, uid)) {
    return { status: "unavailable", reason: "the Codex rollout file could not be opened" };
  }
  const deadline = performance.now() + timeoutMs;
  let cursor = Number.isFinite(afterSize) && afterSize >= 0 ? afterSize : 0;
  for (;;) {
    let stat;
    try { stat = fs.lstatSync(file); } catch { return { status: "unavailable", reason: "the Codex rollout file disappeared" }; }
    if (!stat.isFile() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
      return { status: "unavailable", reason: "the Codex rollout file is not a regular owned file" };
    }
    if (stat.size > cursor) {
      const { lines } = readAppendedLines(file, cursor);
      for (const line of lines) {
        if (!line || line[0] !== "{") continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.type !== "event_msg") continue;
        const kind = row.payload?.type;
        const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        if (Number.isFinite(ts) && ts + 1000 < afterMs) continue;
        if (kind === "turn_aborted") return { status: "interrupted" };
        if (kind === "task_complete") {
          const msg = row.payload?.last_agent_message;
          return typeof msg === "string" && msg.trim() ? { status: "replied", ...bounded(msg) } : { status: "no-reply" };
        }
      }
      // Advance only past complete newline-terminated bytes so a torn last line is re-read next poll.
      const lastNewlineCheck = readAppendedLines(file, Math.max(0, stat.size - 1));
      if (lastNewlineCheck.lines.length >= 2) cursor = stat.size;
    }
    if (performance.now() >= deadline) return { status: "timeout" };
    await sleep(Math.min(pollMs, Math.max(1, deadline - performance.now())), undefined, { signal });
  }
}
