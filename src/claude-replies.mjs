import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { bounded } from "./codex-replies.mjs";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_STEP = 8 * 1024 * 1024, MAX_HELD = 256 * 1024;

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

// Claude Code keeps one transcript per session, in a folder named after the session's directory with
// every character that is not a letter or digit turned into "-".
export function claudeTranscript({ sessionId, cwd, home = claudeHome() }) {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw new Error("A full Claude session id is required");
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("The Claude session's directory is required");
  return path.join(home, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

// The permission mode of the session's last prompt. Long sessions put that prompt far from the end of the file
// (28 MB was measured), so the file is read backwards in steps until it is found.
const MAX_MODE_SCAN = 512 * 1024 * 1024;
export function claudeSessionMode({ sessionId, cwd }, { home = claudeHome(), uid = process.getuid(), stepBytes = MAX_STEP } = {}) {
  let fd;
  try {
    fd = fs.openSync(claudeTranscript({ sessionId, cwd, home }), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return undefined;
    let position = stat.size, lineRest = Buffer.alloc(0);
    while (position > 0 && stat.size - position < MAX_MODE_SCAN) {
      const start = Math.max(0, position - stepBytes);
      const chunk = Buffer.alloc(position - start);
      const read = fs.readSync(fd, chunk, 0, chunk.length, start);
      const block = Buffer.concat([chunk.subarray(0, read), lineRest]);
      // The first piece may be the end of a line that starts in the step before this one.
      const lineStart = start === 0 ? 0 : block.indexOf(0x0a) + 1;
      position = start;
      if (start > 0 && lineStart === 0) { lineRest = block; continue; }
      lineRest = block.subarray(0, lineStart);
      const lines = block.subarray(lineStart).toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"permissionMode"')) continue;
        let row;
        try { row = JSON.parse(lines[i]); } catch { continue; }
        if ((row?.type === "user" && row.isSidechain !== true || row?.type === "permission-mode")
          && row.sessionId === sessionId && typeof row.permissionMode === "string") return row.permissionMode;
      }
    }
  } catch {}
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return undefined;
}

// Reads whole lines from `offset` on; a negative offset counts back from the end of the file.
// Only the owner's own regular file is read, never through a link.
function readFrom(file, offset, uid) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return undefined;
    if (offset < 0) offset = Math.max(0, stat.size + offset);
    if (stat.size < offset) return { lines: [], offset: stat.size };
    const chunk = Buffer.alloc(Math.min(stat.size - offset, MAX_STEP));
    const read = fs.readSync(fd, chunk, 0, chunk.length, offset);
    // A line still being written has no newline yet: it is left for the next read.
    const end = chunk.subarray(0, read).lastIndexOf(0x0a);
    if (end === -1) return { lines: [], offset: read === MAX_STEP ? offset + read : offset };
    return { lines: chunk.subarray(0, end).toString("utf8").split("\n"), offset: offset + end + 1, from: offset };
  } catch { return undefined; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// The whole lines in the last `bytes` of a session's transcript, under the same file checks. A read that
// starts inside the file starts inside a line, so its first piece is dropped.
export function readClaudeTail(session, bytes, { home = claudeHome(), uid = process.getuid() } = {}) {
  if (!(bytes > 0 && bytes <= MAX_STEP)) throw new Error("bytes must be a positive number within the read limit");
  const step = readFrom(claudeTranscript({ ...session, home }), -bytes, uid);
  if (!step) return undefined;
  return step.from > 0 ? step.lines.slice(1) : step.lines;
}

// The size of the transcript now, taken before a send so the search for our message starts there.
export function claudeTranscriptMark(session, uid = process.getuid()) {
  try {
    const stat = fs.lstatSync(claudeTranscript(session));
    return stat.isFile() && stat.uid === uid ? stat.size : 0;
  } catch { return 0; }
}

// Waits for the turn that answered OUR message and returns its final text. `after.msgId` is the id the
// frame carried; the transcript records it on the user line, so nothing before that line is ever looked
// at and a message from someone else is never taken for ours. The turn is over at the "turn_duration"
// line Claude Code writes after every finished turn. Reasoning, tool calls and tool results are never read.
export async function readClaudeReply({ sessionId, cwd, after, timeoutMs = 120_000, pollMs = 500, signal,
  home = claudeHome(), uid = process.getuid() } = {}) {
  const file = claudeTranscript({ sessionId, cwd, home });
  if (typeof after?.msgId !== "string" || !after.msgId) throw new Error("after.msgId must be the id of the message that was sent");
  if (!(timeoutMs >= 0) || !(pollMs > 0)) throw new Error("timeoutMs and pollMs must be positive numbers");
  const deadline = performance.now() + timeoutMs;
  let offset = Number.isSafeInteger(after.offset) && after.offset > 0 ? after.offset : 0;
  let ours = false, answer = { id: undefined, text: "" };
  for (;;) {
    const step = readFrom(file, offset, uid);
    if (!step) return { status: "unavailable", reason: "the session's transcript could not be read" };
    offset = step.offset;
    for (const line of step.lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== "object" || row.sessionId !== sessionId || row.isSidechain === true) continue;
      if (!ours) {
        ours = row.type === "user" && row.origin?.kind === "peer" && row.origin.msg_id === after.msgId;
        continue;
      }
      if (row.type === "assistant" && Array.isArray(row.message?.content)) {
        const text = row.message.content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n");
        if (!text) continue;
        // Only the last assistant message of the turn is the answer; earlier ones are notes between tool calls.
        answer = row.message.id === answer.id ? { id: answer.id, text: `${answer.text}\n${text}` } : { id: row.message.id, text };
        if (answer.text.length > MAX_HELD) answer.text = answer.text.slice(0, MAX_HELD);
      } else if (row.type === "system" && row.subtype === "turn_duration") {
        return answer.text.trim() ? { status: "replied", ...bounded(answer.text) } : { status: "no-reply" };
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { status: "timeout" };
    // More lines may already be waiting after a full read; otherwise wait for the session to write.
    if (!step.lines.length) await sleep(Math.min(pollMs, remaining), undefined, { signal });
  }
}

// Was our message recorded by the session? Claude Code writes an incoming peer message into the transcript: as the
// user line of a new turn when the session was idle, or as an attachment when it arrived during a turn. A message
// that is held for approval there, refused or lost is not written. Only the id is looked for, never the text.
export async function confirmClaudeDelivery({ sessionId, cwd, msgId, offset = 0, waitMs = 4000, pollMs = 250, home = claudeHome(), uid = process.getuid() } = {}) {
  let file;
  try { file = claudeTranscript({ sessionId, cwd, home }); } catch { return "unknown"; }
  if (typeof msgId !== "string" || !msgId) return "unknown";
  const deadline = performance.now() + waitMs;
  let from = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  for (;;) {
    const step = readFrom(file, from, uid);
    if (!step) return "unknown";
    from = step.offset;
    for (const line of step.lines) {
      if (!line.includes(msgId)) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.sessionId !== sessionId) continue;
      if (row.origin?.msg_id === msgId) return "recorded";
      if (row.type === "attachment" && JSON.stringify(row.attachment ?? "").includes(msgId)) return "recorded";
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return "unconfirmed";
    if (!step.lines.length) await sleep(Math.min(pollMs, remaining));
  }
}
