import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { claim } from "./agent-inbox.mjs";
import { openOrders, orderCaller, orderMessage } from "./orders.mjs";
import { parseLimits, preflight, formatPreflight, readUsage } from "./preflight.mjs";
import { openRuns, runState } from "./run-record.mjs";
import { createLoop, formatRunReport, runGit } from "./run-loop.mjs";
import { readPrivateJson } from "./private-json.mjs";
import { resolveTarget, sendToSession } from "./send-router.mjs";

const STEP_MS = 3000, HEARTBEAT_MS = 30_000, DEFAULT_LIMIT = 90;
const USE = "Use run start --repo <dir> --goal <file> --lead <app>:<id> --with <app>:<id>[,...] --check '<command>', run status <id>, run stop <id> or run resume <id>";

// The loop is not a chat: it must not carry the ids and markers of the shell it was started from.
const CHAT_MARKERS = /^(CLAUDECODE|CLAUDE_CODE_.*|CODEX_THREAD_ID|CODEX_INTERNAL_ORIGINATOR_OVERRIDE|ANTIGRAVITY_CONVERSATION_ID|OPENCODE_SESSION_ID)$/;
function launch(id, directory, entry) {
  const output = fs.openSync(path.join(directory, "log.txt"), "a", 0o600);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CHAT_MARKERS.test(name)));
  const child = spawn(process.execPath, ["--no-warnings", entry, "run", "loop", id], { detached: true, stdio: ["ignore", output, output], cwd: directory, env });
  child.unref();
  fs.closeSync(output);
  return child.pid;
}

async function loop(id, runs) {
  const run = runs.read(id), directory = runs.directoryOf(id);
  const release = claim(directory, "loop");
  // Keeps the Mac awake while this process lives. It changes no setting.
  if (process.platform === "darwin") spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" }).on("error", () => {}).unref();
  const log = text => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${text}`);
  const isLive = () => runState(runs.read(id)) === "live";
  let machine;
  const writeReport = () => fs.writeFileSync(path.join(directory, "report.md"), formatRunReport(run, machine.state()), { mode: 0o600 });
  try {
    machine = await createLoop({ run, directory, orders: openOrders(), usageOf: readUsage, isLive, log,
      send: (member, order) => sendToSession({ to: `${member.app}:${member.id}`, message: orderMessage(order), fromName: `run ${id}`, fromMode: run.fromMode }) });
    log(`run ${id} | until ${run.until} | ${machine.summary()} | stop: consessus run stop ${id} | after a crash: consessus run resume ${id}`);
    let beat = Date.now(), errorCnt = 0;
    while (true) {
      try { if (await machine.step()) break; errorCnt = 0; }
      catch (error) {
        log(`error: ${error?.message ?? error}`);
        // The step is done again from the saved state; an error that stays is not going to heal by itself.
        if (++errorCnt >= 5) throw error;
      }
      if (Date.now() - beat >= HEARTBEAT_MS) { beat = Date.now(); log(machine.summary()); writeReport(); }
      await new Promise(resolve => setTimeout(resolve, STEP_MS));
    }
    writeReport();
    runs.end(id, machine.state().reason);
    log(`done: ${machine.summary()} | report: ${path.join(directory, "report.md")}`);
  } finally { release(); }
}

export async function handleRun(args, { entry, list, runs = openRuns(), hostKind, ownerTerminal }) {
  const [, action, id] = args._;
  const print = data => console.log(JSON.stringify(data, null, 2));
  const files = directory => ({ log: path.join(directory, "log.txt"), report: path.join(directory, "report.md") });
  if (action === "loop") return loop(id, runs);
  if (action === "status") {
    const run = runs.read(id), directory = runs.directoryOf(id), state = readPrivateJson(path.join(directory, "state.json"));
    // A report that says "still running" must not hide that nothing runs any more.
    let stopped = false;
    if (runState(run) === "live") try { claim(directory, "loop")(); stopped = true; } catch {}
    if (stopped) console.log(`The process of this run is NOT running. Go on with: consessus run resume ${id}\n`);
    process.stdout.write(`${state ? formatRunReport(run, state) : "Not started yet.\n"}\nRecord: ${runState(run)}, until ${run.until}\nFollow it: tail -f '${files(directory).log}'\n`);
    return;
  }
  if (!["start", "stop", "resume"].includes(action)) throw new Error(USE);
  const by = orderCaller({ hostKind: await hostKind(), ownerTerminal: ownerTerminal() });
  if (action === "stop") { runs.end(id, "it was stopped"); return print({ run: id, state: "ended", ...files(runs.directoryOf(id)) }); }
  if (action === "resume") {
    if (runState(runs.read(id)) !== "live") throw new Error(`Run ${id} has ended. See consessus run status ${id}`);
    // A loop that still runs holds the lock; a dead one's lock is taken over.
    claim(runs.directoryOf(id), "loop")();
    return print({ run: id, pid: launch(id, runs.directoryOf(id), entry), ...files(runs.directoryOf(id)) });
  }

  for (const key of ["repo", "goal", "lead", "with", "check"]) if (typeof args[key] !== "string" || !args[key].trim()) throw new Error(USE);
  const listed = await list();
  const chats = [args.lead, ...args.with.split(",")].map(name => resolveTarget(name.trim(), listed.sessions, listed.unavailable));
  const members = [...new Map(chats.map(chat => [`${chat.app}:${chat.id}`, { app: chat.app, id: chat.id }])).values()];
  if (members.length < 2) throw new Error("A run needs at least two different chats: one writes, another reviews");
  const maxTasks = args.tasks === undefined ? 8 : Number(args.tasks);
  if (!(Number.isInteger(maxTasks) && maxTasks >= 1 && maxTasks <= 20)) throw new Error("--tasks takes a whole number from 1 to 20");
  if (members.some(member => member.app === "claude") && !["bypass", "prompting"].includes(args["from-mode"])) {
    throw new Error("Claude chats take messages from this run only if you say how it acts: add --from-mode bypass if you accept that the run acts without asking you. Consessus does not choose it for you.");
  }
  const given = parseLimits(args.limit), limits = { ...given };
  // Without a word from the owner a run still stops short of the full plan, where paid extra usage could begin.
  for (const { app } of members) if (["claude", "codex"].includes(app)) limits[app] ??= DEFAULT_LIMIT;
  const checked = await preflight(chats, { limits });
  if (!checked.ready) { process.stdout.write(formatPreflight(checked)); process.exitCode = 1; return; }
  const repo = fs.realpathSync(await runGit(path.resolve(args.repo), "rev-parse", "--show-toplevel"));
  await runGit(repo, "rev-parse", "HEAD");
  const dirty = await runGit(repo, "status", "--porcelain");
  const run = runs.record({ goal: fs.readFileSync(args.goal, "utf8"), ...(args.hours === undefined ? {} : { hours: Number(args.hours) }), by, repo, check: args.check,
    lead: `${chats[0].app}:${chats[0].id}`, members, limits, maxTasks, ...(args["from-mode"] ? { fromMode: args["from-mode"] } : {}) });
  if (dirty) console.error("Note: uncommitted changes in your checkout are not part of the run. It starts from the last commit.");
  const directory = runs.directoryOf(run.id);
  print({ run: run.id, until: run.until, limits, result: run.night, workspace: run.workspace, pid: launch(run.id, directory, entry), ...files(directory),
    follow: `tail -f '${files(directory).log}'`, stop: `consessus run stop ${run.id}`, resume: `consessus run resume ${run.id}` });
}
