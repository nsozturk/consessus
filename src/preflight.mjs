import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { modeHint } from "./permission-modes.mjs";
import { plainText } from "./sessions.mjs";

// Before chats are left to work alone: does each one act without stopping for its owner, and how much of its app's
// plan is used? Read-only, like permission-modes.mjs: it names what the owner has to change and changes nothing.
const exec = promisify(execFile);
const APPS = ["claude", "codex", "antigravity", "opencode"];

// The CodexBar command line app reads the plan usage. The source is fixed to the app's own CLI login: with its
// automatic choice CodexBar reported a different Claude account than the one the sessions ran on (2026-12-29).
// For Claude it starts the claude command to ask, which took 12 seconds; the time limit leaves room for a busy Mac.
const codexbar = async app => (await exec("codexbar", ["usage", "--provider", app, "--source", "cli", "--format", "json"], { timeout: 60_000 })).stdout;

const unknown = reason => ({ known: false, reason });
const spanOf = minutes => minutes >= 1440 ? `${Math.round(minutes / 1440)}d` : `${Math.round(minutes / 60)}h`;

export async function readUsage(app, { run = codexbar } = {}) {
  if (app === "opencode") return unknown("OpenCode has no plan of its own; its usage depends on each model's provider");
  if (app === "antigravity") return unknown("Antigravity's plan usage cannot be read");
  let text;
  // CodexBar leaves with an error code when a provider failed, and still prints what it knows.
  try { text = await run(app); } catch (error) {
    if (error?.code === "ENOENT") return unknown("the codexbar command is not installed");
    text = error?.stdout;
  }
  let row;
  try { const rows = JSON.parse(text); row = (Array.isArray(rows) ? rows : [rows]).find(entry => entry?.provider === app); } catch {}
  const windows = ["primary", "secondary"].map(key => row?.usage?.[key])
    .filter(limit => Number.isFinite(limit?.usedPercent) && limit.usedPercent >= 0)
    .map(limit => ({ window: Number.isFinite(limit.windowMinutes) ? spanOf(limit.windowMinutes) : "plan", used: limit.usedPercent,
      ...(Number.isFinite(Date.parse(limit.resetsAt)) ? { resetsAt: limit.resetsAt } : {}) }));
  // No number is not zero: a member whose usage was not read must never look fresh.
  if (row?.error || !windows.length) return unknown(`CodexBar could not read ${app}'s usage`);
  // Paid use beyond the plan. Only Codex's credits can be read here; undefined means nobody knows.
  const paid = app === "codex" && row.credits?.balanceReadSucceeded === true && Number.isFinite(row.credits.remaining) ? row.credits.remaining > 0 : undefined;
  return { known: true, ...(paid === undefined ? {} : { paid }), used: Math.max(...windows.map(limit => limit.used)), windows };
}

export function parseLimits(text) {
  if (text === undefined) return {};
  const limits = {};
  for (const part of String(text).split(",")) {
    const [, app, percent] = /^\s*([a-z]+)\s*=\s*(\d{1,3})%?\s*$/.exec(part) ?? [];
    if (!APPS.includes(app) || !(Number(percent) >= 1 && Number(percent) <= 100)) throw new Error("--limit looks like claude=60,codex=80 (percent of the plan used, 1 to 100)");
    if (Object.hasOwn(limits, app)) throw new Error(`--limit names ${app} twice`);
    limits[app] = Number(percent);
  }
  return limits;
}

function judge(session, usage, limit, attended) {
  const blockers = [], notes = [];
  if (session.status === "listener") blockers.push("this is a Consessus mailbox, not a chat that can work");
  else if (attended && session.asks !== "never") notes.push(`it runs in ${session.mode} and may wait for you`);
  else if (session.asks === "unknown") blockers.push(`its permission mode could not be read. ${modeHint(session.app)}`);
  else if (session.asks !== "never") blockers.push(`it runs in ${session.mode} and may stop to ask you. ${modeHint(session.app)}`);
  if (!usage.known) {
    if (limit !== undefined) blockers.push(`the limit of ${limit}% cannot be kept: ${usage.reason}`);
    else notes.push(`usage unknown: ${usage.reason}`);
  } else if (usage.used >= (limit ?? 100)) {
    const full = usage.windows.find(entry => entry.used === usage.used);
    blockers.push(`${usage.used}% of its ${full.window} plan is used, the limit is ${limit ?? 100}%${full.resetsAt ? ` (resets ${full.resetsAt})` : ""}`);
  }
  if (["busy", "running"].includes(session.status)) notes.push("it is working on something now");
  return { app: session.app, id: session.id, path: session.path ?? null, ready: !blockers.length, mode: session.mode, asks: session.asks, usage, ...(limit === undefined ? {} : { limit }), blockers, notes };
}

// Running "until the plan is empty" is only allowed where going on cannot start to cost money.
export function paidProblems(members, declaredOff = []) {
  return [...new Set(members.map(member => member.app))].flatMap(app => {
    const { paid } = members.find(member => member.app === app).usage;
    if (paid === true) return [`${app} has paid credits left, so it would go on at your cost when the plan is empty`];
    return paid === false || declaredOff.includes(app) ? [] : [`whether ${app} goes on at extra cost when its plan is empty cannot be read. Look in that app; if extra usage is off, add it to --paid-off`];
  });
}

// `attended`: the owner is there to answer a permission prompt, so a chat that asks is no obstacle.
export async function preflight(sessions, { limits = {}, usageOf = readUsage, attended = false } = {}) {
  const members = [...new Map(sessions.map(session => [`${session.app}:${session.id}`, session])).values()];
  const apps = [...new Set(members.map(session => session.app))];
  for (const app of Object.keys(limits)) if (!apps.includes(app)) throw new Error(`--limit names ${app}, but no ${app} chat is checked`);
  const usage = new Map(await Promise.all(apps.map(async app => [app, await usageOf(app)])));
  const checked = members.map(session => judge(session, usage.get(session.app), limits[session.app], attended));
  const readyCnt = checked.filter(member => member.ready).length;
  return { ready: checked.length >= 2 && readyCnt === checked.length, readyCnt, members: checked };
}

export function formatPreflight({ ready, readyCnt, members }) {
  const lines = members.flatMap(member => {
    const used = member.usage.known ? member.usage.windows.map(entry => `${entry.window} ${entry.used}%`).join(", ") : "unknown";
    return [`${member.ready ? "READY  " : "BLOCKED"} ${member.app}:${member.id}  mode ${member.mode}  usage ${used}`,
      ...member.blockers.map(text => `        - ${text}`), ...member.notes.map(text => `        note: ${text}`)];
  });
  lines.push(ready ? "All members can work without you."
    : members.length < 2 ? "At least two chats are needed."
      : `${readyCnt} of ${members.length} can work without you. Nothing was changed: fix the lines above in those apps${readyCnt >= 2 ? ", or go on without them" : ""}.`);
  return lines.map(plainText).join("\n") + "\n";
}
