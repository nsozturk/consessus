import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProcStart } from "../src/index.mjs";

// A `ps` earlier on PATH (a sandbox shim, a procps build) that ignores `-o lstart=` must not change the start time
// a session registers: the room's liveness check compares it with /bin/ps and would call every member dead.
test("the process start time comes from the system ps, not whichever ps is first on PATH", { skip: process.platform !== "darwin" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "consessus-ps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "ps"), "#!/bin/sh\nprintf '%s\\t??\\tR\\t0:00.00\\tnode\\n' \"$$\"\n", { mode: 0o755 });
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = `${dir}:${saved}`;
  assert.match(getProcStart(process.pid) ?? "", /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/);
});
