import { sessionMode } from "./permission-modes.mjs";
import { openModeOverrides, restoreAllModes, restoreSessionMode, setSessionMode } from "./permission-control.mjs";
import { openMatching, readChatMode } from "./mode-match.mjs";
import { orderCaller } from "./orders.mjs";
import { createRoomIdentity } from "./room-identity.mjs";
import { hasOwnerTty } from "./room-cli.mjs";

const APPS = new Set(["claude", "codex", "antigravity", "opencode"]);

// Runs before a send. A mode that could not be matched is said, and never stops the message itself.
export async function matchBefore({ targets, ...options }, { matching = openMatching(), identity = createRoomIdentity(), ownerTerminal = hasOwnerTty, note = text => console.error(text) } = {}) {
  if (!matching.enabled()) return undefined;
  let result;
  try {
    let caller;
    try { caller = orderCaller({ hostKind: await identity.callerApp(), ownerTerminal: ownerTerminal() }); } catch {}
    result = await matching.match({ targets: targets.filter(target => APPS.has(target.app)), caller, ...options });
  } catch (error) { result = { chats: [], reason: `nothing more was changed: ${error.message}` }; }
  if (result.reason) note(`Mode matching: ${result.reason}`);
  for (const { chat, status, mode, reason } of result.chats) if (status !== "same") note(`Mode matching: ${chat} ${status}${status === "changed" ? ` to ${mode}, like ${result.reference}` : `. ${reason}`}`);
  for (const { app, id, ok, kept, error } of result.returned ?? []) note(`Mode matching: the time of ${app}:${id} is over: ${ok ? kept ? "left as you set it" : "its earlier mode is back" : error}`);
  return result;
}

// Gives the chats of a run back what they had before it.
export const endRunModes = (members, options = {}) => restoreAllModes({ by: "run", ...options,
  only: entry => entry.scope === "run" && members.some(member => member.app === entry.app && member.id === entry.id) });

function parseTarget(spec) {
  if (typeof spec !== "string") throw new Error("Expected target <app>:<id>");
  const sep = spec.indexOf(":");
  if (sep <= 0 || sep === spec.length - 1) throw new Error(`Invalid target '${spec}'. Expected <app>:<id>`);
  const app = spec.slice(0, sep);
  const id = spec.slice(sep + 1);
  if (!APPS.has(app)) throw new Error(`Unknown app '${app}'. Expected one of: claude, codex, antigravity, opencode`);
  return { app, id };
}

function parseHoursArg(value) {
  if (value === undefined) return 8;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > 24) {
    throw new Error("--hours takes a number above 0, at most 24");
  }
  return num;
}

function printOutput(data, { json, text }) {
  process.stdout.write(json ? JSON.stringify(data, null, 2) + "\n" : text + "\n");
}

export async function handleModeCommand(args, options = {}) {
  const sub = args._[1];
  const json = args.json === true;
  const force = args.force === true;
  const by = "local-operator";
  // A chat could otherwise free itself or another chat. The owner's terminal is one that no AI app runs.
  const ownerOnly = async () => {
    if (options.owner ?? (hasOwnerTty() && !await createRoomIdentity().isAgentCaller())) return;
    throw new Error("Only the owner changes a permission mode: run this yourself in a terminal outside the AI apps, for example the Mac's Terminal app");
  };

  if (!sub || sub === "help") {
    printOutput(
      { usage: "consessus mode show|set|restore|list|match ..." },
      {
        json,
        text: [
          "Usage:",
          "  consessus mode show <app>:<id> [--json]",
          "  consessus mode set <app>:<id> <mode> [--hours <n>] [--force] [--rules <json>] [--json]",
          "  consessus mode restore (<app>:<id> | --all) [--force] [--json]",
          "  consessus mode list [--json]",
          "  consessus mode match [on|off]        Chats that work together take the mode of the lead, or of the chat that wrote first",
          "set, restore and match on|off work only in your own terminal, outside the AI apps.",
        ].join("\n"),
      },
    );
    return;
  }

  switch (sub) {
    case "show": {
      const { app, id } = parseTarget(args._[2]);
      let current = sessionMode(app, id);
      if (app === "claude") current = { mode: await readChatMode({ app, id }) ?? "unknown", asks: "see the session" };
      const override = openModeOverrides({ home: options.home }).get(app, id);
      const payload = {
        app,
        id,
        ...current,
        override: override && !override.restored ? override : null,
      };
      const lines = [`${app}:${id}  mode ${current.mode}  asks ${current.asks}`];
      if (payload.override) {
        lines.push(`  override active until ${payload.override.until} (by ${payload.override.by})`);
      }
      printOutput(payload, { json, text: lines.join("\n") });
      return;
    }

    case "list": {
      const active = openModeOverrides({ home: options.home }).list({ activeOnly: true });
      const text = active.length
        ? active.map(entry => `${entry.app}:${entry.id}  applied ${entry.applied?.mode ?? "custom"}  until ${entry.until}  by ${entry.by}`).join("\n")
        : "No active permission mode overrides.";
      printOutput({ overrides: active }, { json, text });
      return;
    }

    case "match": {
      const matching = openMatching({ home: options.home }), wanted = args._[2];
      if (wanted !== undefined && !["on", "off"].includes(wanted)) throw new Error("Use mode match, mode match on or mode match off");
      if (wanted) { await ownerOnly(); matching.turn(wanted === "on", by); }
      const on = matching.enabled();
      printOutput({ matching: on }, { json, text: `Mode matching is ${on ? "on: chats that work together take the mode of the lead, or of the chat that wrote first" : "off"}${wanted === "off" ? ". What was already changed goes back with: consessus mode restore --all" : ""}` });
      return;
    }

    case "set": {
      const { app, id } = parseTarget(args._[2]);
      const mode = args._[3];
      let rules;
      if (typeof args.rules === "string") {
        try { rules = JSON.parse(args.rules); } catch {
          throw new Error("--rules must be valid JSON array of { action, resource, effect }");
        }
      }
      if (!mode && rules === undefined) {
        throw new Error("Usage: consessus mode set <app>:<id> <mode> [--hours <n>] [--force] [--rules <json>]");
      }
      const hours = parseHoursArg(args.hours);
      await ownerOnly();
      const result = await setSessionMode({ app, id, mode, rules, by, hours, force, home: options.home, open: options.open });
      if (!result.supported) {
        printOutput(result, {
          json,
          text: `${app}:${id}  UNSUPPORTED: ${result.reason}\n  Hint: ${result.hint}${result.launchArgs ? `\n  Launch with: claude ${result.launchArgs.join(" ")}` : ""}`,
        });
        process.exitCode = 1;
        return;
      }
      printOutput(result, {
        json,
        text: `${app}:${id}  set to ${result.applied.mode ?? "custom"} (until ${result.until})`,
      });
      return;
    }

    case "restore": {
      await ownerOnly();
      if (args.all === true) {
        const results = await restoreAllModes({ by, force, home: options.home, open: options.open });
        const failed = results.filter(entry => !entry.ok);
        const text = results.length
          ? results.map(entry => entry.ok ? `RESTORED ${entry.app}:${entry.id}` : `FAILED   ${entry.app}:${entry.id}  ${entry.error || entry.reason}`).join("\n")
          : "No active permission mode overrides to restore.";
        printOutput({ results }, { json, text });
        if (failed.length) process.exitCode = 1;
        return;
      }
      const { app, id } = parseTarget(args._[2]);
      const result = await restoreSessionMode({ app, id, by, force, home: options.home, open: options.open });
      if (!result.supported) {
        printOutput(result, {
          json,
          text: `${app}:${id}  UNSUPPORTED: ${result.reason}\n  Hint: ${result.hint}`,
        });
        process.exitCode = 1;
        return;
      }
      printOutput(result, { json, text: `${app}:${id}  ${result.kept ? "left as it is: you set another mode there since" : "restored"}` });
      return;
    }

    default:
      throw new Error(`Unknown mode subcommand '${sub}'. Use: show, set, restore, list, match`);
  }
}
