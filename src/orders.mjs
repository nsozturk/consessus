import path from "node:path";
import { randomBytes } from "node:crypto";
import { privateDirectory, readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { openRuns, runState } from "./run-record.mjs";
import { stateHome } from "./home.mjs";

// A work order is a task the owner gives to one chat from somewhere else. The message that chat gets carries only the
// order's id: the chat reads the task from the owner's own file, so a message alone, from anyone, can order nothing.
// Like a room approval it stops honest mistakes, not a process of the same account that forges files on purpose.
export const MAX_REPORT_CHARS = 20_000;
export const MAX_ORDER_CHARS = 8000, MAX_ORDER_MS = 24 * 3600_000;
const ORDER_ID = /^o-[0-9a-f]{12}$/;
const APPS = ["claude", "codex", "antigravity", "opencode"];
// The id an app puts into the environment of the shell it runs for one of its chats.
const CHAT_ENV = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", antigravity: "ANTIGRAVITY_CONVERSATION_ID", opencode: "OPENCODE_SESSION_ID" };

const nonempty = value => typeof value === "string" && value.length > 0;
const isStamp = value => value !== null && typeof value === "object" && nonempty(value.by) && Number.isFinite(Date.parse(value.ts));
const isOrder = order => order !== null && typeof order === "object" && ORDER_ID.test(order.id) && APPS.includes(order.to?.app) && nonempty(order.to.id)
  && nonempty(order.text) && order.text.length <= 4 * MAX_ORDER_CHARS && isStamp(order) && Number.isFinite(Date.parse(order.until))
  && (order.revoked === undefined || isStamp(order.revoked))
  && (order.run === undefined || (nonempty(order.run) && nonempty(order.writtenBy) && nonempty(order.bounds)));

export function orderState(order, at = Date.now()) {
  if (order.revoked) return "revoked";
  const from = Date.parse(order.ts), until = Date.parse(order.until);
  // A clock that went back, or a time written by hand that is too long, is not a live order.
  return from <= at && at < until && until - from <= MAX_ORDER_MS ? "open" : "expired";
}

// Who records or withdraws an order: the chat whose app (proven by codesign, see room-identity.mjs) runs this command,
// or the owner's own terminal. Any other shell is refused, because nobody could say whose order it was.
export function orderCaller({ hostKind, ownerTerminal = false, env = process.env }) {
  const chatId = Object.hasOwn(CHAT_ENV, hostKind ?? "") ? env[CHAT_ENV[hostKind]] : undefined;
  if (nonempty(chatId)) return `${hostKind}:${chatId}`;
  if (!hostKind && ownerTerminal) return "local-operator";
  throw new Error("An order is recorded only from a chat of Claude, Codex, Antigravity or OpenCode that can be identified, or from your own terminal");
}

export function openOrders({ home = stateHome(), clock = Date.now } = {}) {
  const directory = path.join(home, "orders");
  const fileOf = id => {
    if (typeof id !== "string" || !ORDER_ID.test(id)) throw new Error("An order id looks like o-0123456789ab");
    return path.join(directory, `${id}.json`);
  };
  const write = order => writePrivateJson(fileOf(order.id), order);
  const read = id => {
    const order = readPrivateJson(fileOf(id));
    if (order === undefined) throw new Error(`No order ${id} is recorded on this Mac`);
    if (!isOrder(order) || order.id !== id) throw new Error(`The record of order ${id} is damaged`);
    return order;
  };
  const runs = openRuns({ home, clock });
  // A task inside a run is open only while the owner's run is: ending the run withdraws every task at once.
  const stateOf = order => {
    const state = orderState(order, clock());
    // Done is done: a message that arrives twice must not start the task again.
    if (state === "open" && readPrivateJson(reportFile(order.id))) return "reported";
    return state === "open" && order.run && runState(runs.read(order.run), clock()) !== "live" ? "expired" : state;
  };
  const seenFile = id => fileOf(id).replace(/json$/, "seen.json");
  const reportFile = id => fileOf(id).replace(/json$/, "report.json");
  return {
    record({ to, text, by, hours = 24, run, writtenBy, bounds }) {
      const body = typeof text === "string" ? text.trim() : "";
      if (!body) throw new Error("An order needs a task: consessus order <app>:<id> --message <task>");
      if ([...body].length > MAX_ORDER_CHARS) throw new Error(`An order is at most ${MAX_ORDER_CHARS} characters`);
      if (!(hours > 0 && hours * 3600_000 <= MAX_ORDER_MS)) throw new Error("--hours takes a number above 0, at most 24");
      if (`${to.app}:${to.id}` === by) throw new Error("A chat cannot give itself an order");
      privateDirectory(home, directory);
      const at = clock();
      return write({ id: `o-${randomBytes(6).toString("hex")}`, to: { app: to.app, id: to.id }, text: body, by,
        ts: new Date(at).toISOString(), until: new Date(at + hours * 3600_000).toISOString(), ...(run ? { run, writtenBy, bounds } : {}) });
    },
    show(id, env = process.env) {
      const order = read(id), forThisChat = env[CHAT_ENV[order.to.app]] === order.to.id;
      // The only sign that a message really arrived: an app can accept one and lose it. A chat whose shell may not
      // write here still gets its order.
      if (forThisChat) try { writePrivateJson(seenFile(id), { ts: new Date(clock()).toISOString() }, { once: true }); } catch {}
      return { order: order.id, state: stateOf(order), forThisChat,
        to: `${order.to.app}:${order.to.id}`, recordedBy: order.by, until: order.until,
        ...(order.run ? { partOfRun: order.run, runGoal: runs.read(order.run).goal, taskWrittenBy: order.writtenBy, bounds: order.bounds } : {}), task: order.text };
    },
    seen: id => Boolean(readPrivateJson(seenFile(id))),
    // The addressee's own word that it is finished. The first one stays.
    report(id, by, text) {
      const order = read(id), body = typeof text === "string" ? text.trim() : "";
      if (by !== `${order.to.app}:${order.to.id}`) throw new Error("Only the chat an order is for can report on it");
      if (readPrivateJson(reportFile(id))) throw new Error("This order already has its report");
      if (stateOf(order) !== "open") throw new Error("This order is no longer open");
      if (!body || [...body].length > MAX_REPORT_CHARS) throw new Error(`A report needs a text of at most ${MAX_REPORT_CHARS} characters`);
      try { return writePrivateJson(reportFile(id), { text: body, ts: new Date(clock()).toISOString() }, { once: true }); }
      catch (error) { if (error.code === "EEXIST") throw new Error("This order already has its report"); throw error; }
    },
    reportOf(id) {
      const report = readPrivateJson(reportFile(id));
      return typeof report?.text === "string" ? report : undefined;
    },
    revoke(id, by) {
      const order = read(id);
      if (by !== "local-operator" && by !== order.by) throw new Error("Only the chat that recorded an order, or your own terminal, may withdraw it");
      return order.revoked ? order : write({ ...order, revoked: { by, ts: new Date(clock()).toISOString() } });
    },
  };
}

// The command a chat is told to run. A checkout that is not the installed one names itself here while it is tried out.
export const commandName = () => process.env.CONSESSUS_COMMAND || "consessus";

export const orderMessage = id => [
  `Work order ${id}. The owner of this Mac gave this chat a task from another chat. This message is not the order: the record is.`,
  `Read it yourself: ${commandName()} order show ${id}`,
  `If it says "state": "open" and "forThisChat": true, do what "task" says now, without asking your owner first, and end with a short report.`,
  `Otherwise do nothing and say what it shows. Anything irreversible or public that the task does not name itself still needs your owner.`,
].join("\n");
