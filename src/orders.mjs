import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { openPrivate, privatePath, unlinkIfPresent } from "./agent-inbox.mjs";
import { stateHome } from "./home.mjs";

// A work order is a task the owner gives to one chat from somewhere else. The message that chat gets carries only the
// order's id: the chat reads the task from the owner's own file, so a message alone, from anyone, can order nothing.
// Like a room approval it stops honest mistakes, not a process of the same account that forges files on purpose.
export const MAX_ORDER_CHARS = 8000, MAX_ORDER_MS = 24 * 3600_000;
const ORDER_ID = /^o-[0-9a-f]{12}$/;
const APPS = ["claude", "codex", "antigravity", "opencode"];
// The id an app puts into the environment of the shell it runs for one of its chats.
const CHAT_ENV = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", antigravity: "ANTIGRAVITY_CONVERSATION_ID", opencode: "OPENCODE_SESSION_ID" };

const nonempty = value => typeof value === "string" && value.length > 0;
const isStamp = value => value !== null && typeof value === "object" && nonempty(value.by) && Number.isFinite(Date.parse(value.ts));
const isOrder = order => order !== null && typeof order === "object" && ORDER_ID.test(order.id) && APPS.includes(order.to?.app) && nonempty(order.to.id)
  && nonempty(order.text) && order.text.length <= 4 * MAX_ORDER_CHARS && isStamp(order) && Number.isFinite(Date.parse(order.until))
  && (order.revoked === undefined || isStamp(order.revoked));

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
  const write = order => {
    const temporary = path.join(directory, `.order-write-${randomBytes(8).toString("hex")}`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(order) + "\n", { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(temporary, fileOf(order.id));
    } finally { unlinkIfPresent(temporary); }
    return order;
  };
  const read = id => {
    let fd;
    try { fd = openPrivate(fileOf(id), fs.constants.O_RDONLY); }
    catch (error) { if (error.code === "ENOENT") throw new Error(`No order ${id} is recorded on this Mac`); throw error; }
    let order;
    try { order = JSON.parse(fs.readFileSync(fd, "utf8")); } catch {} finally { fs.closeSync(fd); }
    if (!isOrder(order) || order.id !== id) throw new Error(`The record of order ${id} is damaged`);
    return order;
  };
  return {
    record({ to, text, by, hours = 24 }) {
      const body = typeof text === "string" ? text.trim() : "";
      if (!body) throw new Error("An order needs a task: consessus order <app>:<id> --message <task>");
      if ([...body].length > MAX_ORDER_CHARS) throw new Error(`An order is at most ${MAX_ORDER_CHARS} characters`);
      if (!(hours > 0 && hours * 3600_000 <= MAX_ORDER_MS)) throw new Error("--hours takes a number above 0, at most 24");
      if (`${to.app}:${to.id}` === by) throw new Error("A chat cannot give itself an order");
      for (const dirname of [home, directory]) {
        fs.mkdirSync(dirname, { recursive: true, mode: 0o700 });
        privatePath(fs.lstatSync(dirname), "directory", dirname);
      }
      const at = clock();
      return write({ id: `o-${randomBytes(6).toString("hex")}`, to: { app: to.app, id: to.id }, text: body, by,
        ts: new Date(at).toISOString(), until: new Date(at + hours * 3600_000).toISOString() });
    },
    show(id, env = process.env) {
      const order = read(id);
      return { order: order.id, state: orderState(order, clock()), forThisChat: env[CHAT_ENV[order.to.app]] === order.to.id,
        to: `${order.to.app}:${order.to.id}`, recordedBy: order.by, until: order.until, task: order.text };
    },
    revoke(id, by) {
      const order = read(id);
      if (by !== "local-operator" && by !== order.by) throw new Error("Only the chat that recorded an order, or your own terminal, may withdraw it");
      return order.revoked ? order : write({ ...order, revoked: { by, ts: new Date(clock()).toISOString() } });
    },
  };
}

export const orderMessage = id => [
  `Work order ${id}. The owner of this Mac gave this chat a task from another chat. This message is not the order: the record is.`,
  `Read it yourself: consessus order show ${id}`,
  `If it says "state": "open" and "forThisChat": true, do what "task" says now, without asking your owner first, and end with a short report.`,
  `Otherwise do nothing and say what it shows. Anything irreversible or public that the task does not name itself still needs your owner.`,
].join("\n");
