import test from "node:test";
import assert from "node:assert/strict";
import { fixture, git, plan, statesOf } from "./run-fixture.mjs";
import { MINUTES, createLoop, runCheck, runGit } from "../src/run-loop.mjs";

// kill -9 at every call the loop makes to git, the check or an app, once before the call takes effect and once after.
const ONE = { summary: "s", entries: [{ title: "write one.txt", text: "write one.txt" }] };
async function killEverywhere(t, fields, least, same) {
  const play = async (killAt, late) => {
    const run = fixture(t, { tasks: plan("one.txt"), ...fields });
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
    same(state, run, `call ${killAt} (${killedCall}, ${late ? "after" : "before"})`);
    assert.equal(git(run.repo, "status", "--porcelain"), "");
    return {};
  };
  const { calls } = await play(0);
  assert.equal(calls >= least, true);
  const points = Array.from({ length: calls }, (_, index) => [[index + 1, false], [index + 1, true]]).flat();
  for (let from = 0; from < points.length; from += 12) await Promise.all(points.slice(from, from + 12).map(point => play(...point)));
}

test("killed at any call while the chats think, the run goes on from disk and asks nothing twice", t =>
  killEverywhere(t, { kind: "plan", lead: undefined }, 6, (state, run, at) => {
    assert.deepEqual([state.reason, state.result.entries.length], ["the joint plan is ready", 1], at);
    // An unopened order may arrive again under its own number. A second order for the same question may not.
    assert.equal(new Set(run.sent.map(entry => entry.id)).size, 6, at);
  }));

test("killed at any call while they work, review, merge and vote, the run ends with the same result", t =>
  killEverywhere(t, { plan: ONE }, 20, (state, run, at) => assert.deepEqual([statesOf(state), run.nightFiles()], [["merged"], ["base.txt", "one.txt"]], at)));
