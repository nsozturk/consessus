import path from "node:path";
import { createHash } from "node:crypto";
import { stateHome } from "./home.mjs";
import { privateDirectory, readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { listLiveSessions } from "./index.mjs";
import { readProfile } from "./member-profile.mjs";
import { sessionMode } from "./permission-modes.mjs";
import { openModeOverrides, restoreExpired, setSessionMode } from "./permission-control.mjs";

// Chats that work together run in the same permission mode: the one of the lead, or, without a lead, of the chat that
// wrote the first message. The owner turns this on once, in their own terminal; until then nothing here changes a mode.
// The reference's mode is read from its app's own record. What a message or a flag says about it counts for nothing.
const STEPS = ["read", "ask", "auto", "full"];
const STEP_OF = {
  claude: { bypassPermissions: "full", auto: "auto", acceptEdits: "ask", default: "ask", plan: "read" },
  codex: { "full-access": "full", "guardian-approvals": "auto", "approval on-request": "ask", "approval untrusted": "ask", auto: "ask", "read-only": "read" },
  antigravity: { turbo: "full", auto: "auto", default: "ask", vetted: "ask", "request-review": "ask" },
  opencode: { allow: "full", ask: "ask", default: "ask" },
};
// Where an app has no such step, it gets the next one that asks more, never one that asks less.
const EQUIVALENT = {
  full: { codex: "full-access", antigravity: "turbo", opencode: "allow" },
  auto: { codex: "approve-for-me", antigravity: "auto", opencode: "ask" },
  ask: { codex: "ask", antigravity: "request-review", opencode: "ask" },
  read: { codex: "read-only", antigravity: "request-review", opencode: "ask" },
};
// The name an app records for a mode that Consessus sets under another name.
const SAME_NAME = { codex: { "approval on-request": "ask", "guardian-approvals": "approve-for-me" }, opencode: { default: "ask", "allow, with denials": "allow" } };
const FIRST_MS = 24 * 3600_000;

const lookUp = (table, key) => Object.hasOwn(table ?? {}, key ?? "") ? table[key] : undefined;
const nameOf = chat => `${chat.app}:${chat.id}`;
const chatOf = name => { const cut = name.indexOf(":"); return { app: name.slice(0, cut), id: name.slice(cut + 1) }; };

export async function readChatMode({ app, id, path: folder }) {
  if (app !== "claude") return sessionMode(app, id).mode;
  const cwd = folder ?? (await listLiveSessions()).find(session => session.sessionId === id)?.cwd;
  return cwd ? (await readProfile({ app, id, path: cwd }))?.mode?.mode : undefined;
}

export function openMatching({ home = stateHome(), clock = Date.now, readMode = readChatMode, setMode = setSessionMode, giveBack = restoreExpired } = {}) {
  const switchFile = path.join(home, "mode-match.json"), firstDirectory = path.join(home, "mode-first");
  const enabled = () => readPrivateJson(switchFile)?.on === true;

  // Who wrote first in this conversation. It holds for a day, so a later answer cannot turn the direction around.
  function firstSpeaker(conversation, speaker) {
    const file = path.join(firstDirectory, `${createHash("sha256").update(conversation).digest("hex").slice(0, 32)}.json`), earlier = readPrivateJson(file);
    const age = clock() - Date.parse(earlier?.ts);
    if (typeof earlier?.first === "string" && age >= 0 && age < FIRST_MS) return earlier.first;
    privateDirectory(home, firstDirectory);
    return writePrivateJson(file, { first: speaker, ts: new Date(clock()).toISOString() }).first;
  }

  return {
    enabled,
    turn(on, by) {
      privateDirectory(home);
      return writePrivateJson(switchFile, { on, by, ts: new Date(clock()).toISOString() });
    },
    // `caller`: the proven chat or "local-operator" that runs the command. `lead`: a room's or run's lead.
    // Returns undefined when matching is off, so a caller can leave it out of its answer.
    async match({ targets, caller, lead, conversation, hours = 8, scope }) {
      if (!enabled()) return undefined;
      const returned = await giveBack({ home, clock });
      const outcome = { ...(returned.length ? { returned } : {}), chats: [] };
      const nothing = reason => ({ ...outcome, reason });
      if (!caller) return nothing("nothing was changed: it could not be proven which chat runs this command");
      const others = targets.filter(target => nameOf(target) !== caller);
      const reference = lead ?? (caller === "local-operator" ? undefined
        : firstSpeaker(conversation ?? [caller, nameOf(others[0] ?? targets[0])].sort().join(" "), caller));
      if (!reference || !lookUp(STEP_OF, chatOf(reference).app)) return nothing("nothing was changed: there is no lead and no chat that wrote first");
      const known = name => { const { app, id } = chatOf(name); return targets.find(target => nameOf(target) === name) ?? { app, id }; };
      const stepOf = async name => lookUp(STEP_OF[chatOf(name).app], await readMode(known(name)));
      const step = await stepOf(reference);
      outcome.reference = reference;
      if (!step) return nothing(`nothing was changed: the mode of ${reference} could not be read or has no equivalent`);
      // A chat that asks more than the lead must not use the lead's name to free other chats.
      if (caller !== "local-operator" && caller !== reference) {
        const own = await stepOf(caller);
        if (!own || STEPS.indexOf(own) < STEPS.indexOf(step)) return nothing(`nothing was changed: ${caller} asks its owner more often than ${reference}, so it cannot start this`);
      }
      const overrides = openModeOverrides({ home, clock });
      for (const target of targets) {
        const { app, id } = target, chat = nameOf(target), say = (status, more = {}) => outcome.chats.push({ chat, status, ...more });
        if (chat === reference) continue;
        try {
          const now = await readMode(target);
          if (app === "claude") {
            if (lookUp(STEP_OF.claude, now) === step) say("same"); else say("not changed", { mode: now ?? "unknown", reason: "Consessus has no way to change a Claude Code session's mode. You can, in that session, or in the Claude desktop app by asking one of your Claude chats to switch it" });
            continue;
          }
          if (app === "opencode" && now === "deny") { say("not changed", { reason: "you denied everything there" }); continue; }
          const mode = EQUIVALENT[step][app], record = overrides.get(app, id), active = record && !record.restored ? record : undefined;
          if ((lookUp(SAME_NAME[app], now) ?? now) === mode) { say("same", { mode }); continue; }
          // Some apps record a mode under a wider name. What was set and still reads the same is not set again.
          if (active?.state === "applied" && active.applied.mode === mode && active.after === now) { say("same", { mode }); continue; }
          // A chat already following somebody stays with them until a lead takes it.
          if (!lead && active?.reference && active.reference !== reference) { say("not changed", { reason: `it already follows ${active.reference}` }); continue; }
          const set = await setMode({ app, id, mode, by: caller, reference, hours, scope, home, clock });
          overrides.save({ ...overrides.get(app, id), after: await readMode(target) });
          say("changed", { from: now, mode, until: set.until });
        } catch (error) { say("not changed", { reason: error.message }); }
      }
      return outcome;
    },
  };
}
