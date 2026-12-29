import { sessionMode } from "./permission-modes.mjs";
import { listLiveSessions } from "./index.mjs";
import { readProfile } from "./member-profile.mjs";
import {
  openModeOverrides,
  restoreAllModes,
  restoreSessionMode,
  setSessionMode,
} from "./permission-control.mjs";

const APPS = new Set(["claude", "codex", "antigravity", "opencode"]);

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

function resolveCaller(env = process.env) {
  if (env.CLAUDE_CODE_SESSION_ID) return `claude:${env.CLAUDE_CODE_SESSION_ID}`;
  if (env.CODEX_THREAD_ID) return `codex:${env.CODEX_THREAD_ID}`;
  if (env.ANTIGRAVITY_CONVERSATION_ID) return `antigravity:${env.ANTIGRAVITY_CONVERSATION_ID}`;
  if (env.OPENCODE_SESSION_ID) return `opencode:${env.OPENCODE_SESSION_ID}`;
  return "local-operator";
}

function printOutput(data, { json, text }) {
  process.stdout.write(json ? JSON.stringify(data, null, 2) + "\n" : text + "\n");
}

export async function handleModeCommand(args, options = {}) {
  const sub = args._[1];
  const json = args.json === true;
  const force = args.force === true;
  const by = options.by ?? resolveCaller(options.env);

  if (!sub || sub === "help") {
    printOutput(
      { usage: "consessus mode show|set|restore|list ..." },
      {
        json,
        text: [
          "Usage:",
          "  consessus mode show <app>:<id> [--json]",
          "  consessus mode set <app>:<id> <mode> [--hours <n>] [--force] [--rules <json>] [--json]",
          "  consessus mode restore (<app>:<id> | --all) [--force] [--json]",
          "  consessus mode list [--json]",
        ].join("\n"),
      },
    );
    return;
  }

  switch (sub) {
    case "show": {
      const { app, id } = parseTarget(args._[2]);
      let current = sessionMode(app, id);
      if (app === "claude") {
        const match = (await listLiveSessions()).find(session => session.sessionId === id);
        if (match?.cwd) {
          const profile = await readProfile({ app: "claude", id, path: match.cwd });
          if (profile?.mode) current = { mode: profile.mode.mode, asks: profile.mode.asks };
        }
      }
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
      const result = await setSessionMode({ app, id, mode, rules, by, hours, force, ...options });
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
      if (args.all === true) {
        const results = await restoreAllModes({ by, force, ...options });
        const failed = results.filter(entry => !entry.ok);
        const text = results.length
          ? results.map(entry => entry.ok ? `RESTORED ${entry.app}:${entry.id}` : `FAILED   ${entry.app}:${entry.id}  ${entry.error || entry.reason}`).join("\n")
          : "No active permission mode overrides to restore.";
        printOutput({ results }, { json, text });
        if (failed.length) process.exitCode = 1;
        return;
      }
      const { app, id } = parseTarget(args._[2]);
      const result = await restoreSessionMode({ app, id, by, force, ...options });
      if (!result.supported) {
        printOutput(result, {
          json,
          text: `${app}:${id}  UNSUPPORTED: ${result.reason}\n  Hint: ${result.hint}`,
        });
        process.exitCode = 1;
        return;
      }
      printOutput(result, { json, text: `${app}:${id}  restored` });
      return;
    }

    default:
      throw new Error(`Unknown mode subcommand '${sub}'. Use: show, set, restore, list`);
  }
}
