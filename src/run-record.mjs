import path from "node:path";
import { randomBytes } from "node:crypto";
import { privateDirectory, readPrivateJson, writePrivateJson } from "./private-json.mjs";
import { stateHome } from "./home.mjs";

// What the owner approved for one unattended run: the goal, who works, where, and until when. Tasks written by a
// model during the run borrow their authority from this record and end with it (see orders.mjs).
export const MAX_RUN_MS = 24 * 3600_000, MAX_GOAL_CHARS = 3000;
// "plan" and "brainstorm" end with a joint result and change nothing.
export const RUN_KINDS = ["build", "plan", "brainstorm"];
const RUN_ID = /^r-[0-9a-f]{8}$/;
const nonempty = value => typeof value === "string" && value.length > 0;
const isRun = run => run !== null && typeof run === "object" && RUN_ID.test(run.id) && nonempty(run.goal) && nonempty(run.by)
  && [run.ts, run.until].every(time => Number.isFinite(Date.parse(time))) && nonempty(run.repo) && path.isAbsolute(run.repo)
  && nonempty(run.night) && nonempty(run.workspace) && (run.kind === undefined || RUN_KINDS.includes(run.kind)) && ((run.kind ?? "build") !== "build" || nonempty(run.check)) && Array.isArray(run.members) && run.members.length >= 2
  && run.members.every(member => nonempty(member?.app) && nonempty(member.id)) && (run.ended === undefined || nonempty(run.ended.reason));

export function runState(run, at = Date.now()) {
  if (run.ended) return "ended";
  const from = Date.parse(run.ts), until = Date.parse(run.until);
  return from <= at && at < until && until - from <= MAX_RUN_MS ? "live" : "expired";
}

export function openRuns({ home = stateHome(), clock = Date.now } = {}) {
  const directoryOf = id => {
    if (typeof id !== "string" || !RUN_ID.test(id)) throw new Error("A run id looks like r-01234567");
    return path.join(home, "runs", id);
  };
  const read = id => {
    const run = readPrivateJson(path.join(directoryOf(id), "run.json"));
    if (run === undefined) throw new Error(`No run ${id} is recorded on this Mac`);
    if (!isRun(run) || run.id !== id) throw new Error(`The record of run ${id} is damaged`);
    return run;
  };
  return {
    directoryOf, read,
    record({ goal, hours = 8, ...fields }) {
      const text = typeof goal === "string" ? goal.trim() : "";
      if (!text || [...text].length > MAX_GOAL_CHARS) throw new Error(`A run needs a goal of at most ${MAX_GOAL_CHARS} characters`);
      if (!(hours > 0 && hours * 3600_000 <= MAX_RUN_MS)) throw new Error("--hours takes a number above 0, at most 24");
      const id = `r-${randomBytes(4).toString("hex")}`, at = clock();
      const run = { id, goal: text, ts: new Date(at).toISOString(), until: new Date(at + hours * 3600_000).toISOString(),
        night: `consessus/${id}/night`, workspace: `${fields.repo}-${id}`, ...fields };
      if (!isRun(run)) throw new Error("The run is incomplete");
      privateDirectory(home, path.join(home, "runs"), directoryOf(id));
      return writePrivateJson(path.join(directoryOf(id), "run.json"), run);
    },
    end(id, reason) {
      const run = read(id);
      return run.ended ? run : writePrivateJson(path.join(directoryOf(id), "run.json"), { ...run, ended: { reason, ts: new Date(clock()).toISOString() } });
    },
  };
}
