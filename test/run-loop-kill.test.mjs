import test from "node:test";
import assert from "node:assert/strict";
import { fixture, git, plan, statesOf } from "./run-fixture.mjs";
import { MINUTES, createLoop, runCheck, runGit } from "../src/run-loop.mjs";

// kill -9 at every call the loop makes to git, the check or an app, once before the call takes effect and once after.
test("killed at any call, the run goes on from disk, sends nothing twice and ends with the same result", async t => {
  const play = async (killAt, late) => {
    const run = fixture(t, { tasks: plan("one.txt") });
    let calls = 0, kill, killedCall;
    const killed = new Promise(resolve => { kill = () => resolve("killed"); });
    const guard = (name, call) => async (...args) => {
      if (++calls !== killAt) return call(...args);
      killedCall = name;
      if (late) await call(...args).catch(() => {});
      kill();
      return new Promise(() => {});
    };
    const loop = createLoop({ ...run.base, git: guard("git", runGit), check: guard("check", runCheck), send: guard("send", run.base.send) });
    const first = await Promise.race([loop.then(machine => run.drive(machine)), killed]);
    if (first !== "killed") return { calls };
    run.time.now += killedCall === "send" && !late ? (MINUTES.seen + 1) * 60_000 : 5000;
    const state = await run.drive(await run.start());
    const works = run.sent.filter(entry => entry.kind === "work").length;
    assert.equal(works <= 1, true, `call ${killAt} (${killedCall}): ${works} work orders`);
    assert.deepEqual([statesOf(state), run.nightFiles()], [["merged"], ["base.txt", "one.txt"]], `call ${killAt} (${killedCall}, ${late ? "after" : "before"})`);
    assert.equal(git(run.repo, "status", "--porcelain"), "");
    return {};
  };
  const { calls } = await play(0);
  assert.equal(calls > 15, true);
  const points = Array.from({ length: calls }, (_, index) => [[index + 1, false], [index + 1, true]]).flat();
  for (let from = 0; from < points.length; from += 12) await Promise.all(points.slice(from, from + 12).map(point => play(...point)));
});

