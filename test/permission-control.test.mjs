import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { openModeOverrides, restoreAllModes, restoreExpired, restoreSessionMode, setSessionMode } from "../src/permission-control.mjs";
import { handleModeCommand } from "../src/mode-cli.mjs";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "consessus-mode-ctrl-"));

// One Codex app-server: it remembers its settings the way Codex answers them.
function codexServer(settings, { locked = false } = {}) {
  const seen = [];
  let alive = 0;
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { setTimeout(() => { alive--; child.emit("close", 0); }, 20); } });
    assert.equal(alive++, 0, "the earlier Codex process is gone before the next one starts");
    child.stdin.on("data", chunk => chunk.toString().trim().split("\n").forEach(line => {
      const { id, method, params } = JSON.parse(line);
      seen.push(method);
      let result = {}, error;
      if (method === "thread/resume") { if (locked) error = { message: "thread t1 already has an active writer" }; else result = { ...settings, activePermissionProfile: settings.permissions ? { id: settings.permissions } : null }; }
      if (method === "thread/settings/update") { const { threadId, ...wanted } = params; assert.equal(threadId, "t1"); delete settings.permissions; delete settings.sandbox; Object.assign(settings, wanted); if (wanted.sandboxPolicy) { settings.sandbox = wanted.sandboxPolicy; delete settings.sandboxPolicy; } }
      child.stdout.write(JSON.stringify({ id, ...(error ? { error } : { result }) }) + "\n");
    }));
    return child;
  };
  return { settings, seen, options: { codexBin: "codex", spawnImpl } };
}

test("Codex: restore gives back exactly the sandbox, policy and reviewer from before, never full access", async () => {
  const home = dir(), before = { approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: ["/x"] } };
  const codex = codexServer(structuredClone(before)), chat = { app: "codex", id: "t1", home, ...codex.options };
  await setSessionMode({ ...chat, mode: "read-only" });
  assert.equal(codex.settings.permissions, ":read-only");
  await setSessionMode({ ...chat, mode: "full-access" });
  await restoreSessionMode(chat);
  assert.deepEqual(codex.settings, before);
});

test("Codex: a chat that Codex has open is refused and nothing is written", async () => {
  const home = dir(), codex = codexServer({ approvalPolicy: "never", permissions: ":workspace" }, { locked: true });
  await assert.rejects(setSessionMode({ app: "codex", id: "t1", home, mode: "ask", ...codex.options }), /only you can change its mode there/);
  assert.equal(codex.seen.includes("thread/settings/update"), false);
  assert.equal(openModeOverrides({ home }).list().length, 0);
});

test("Antigravity: a working chat is left alone, inherit and a preset both come back", async () => {
  const home = dir(), antigravityHome = dir(), file = path.join(antigravityHome, "annotations", "c1.pbtxt");
  fs.mkdirSync(path.dirname(file));
  let status = "CASCADE_RUN_STATUS_IDLE";
  const connect = async () => ({ listed: { c1: { status } }, call: async (method, body) => { assert.equal(method, "UpdateConversationAnnotations"); fs.writeFileSync(file, `permission_preset: ${body.annotations.permissionPreset}`); } });
  const chat = { app: "antigravity", id: "c1", home, antigravityHome, connect };
  await setSessionMode({ ...chat, mode: "turbo" });
  assert.match(fs.readFileSync(file, "utf8"), /PRESET_TURBO/);
  status = "CASCADE_RUN_STATUS_RUNNING";
  await assert.rejects(restoreSessionMode(chat), /would stop that turn/);
  assert.equal(openModeOverrides({ home }).list().length, 1);
  status = "CASCADE_RUN_STATUS_IDLE";
  await restoreSessionMode(chat);
  assert.match(fs.readFileSync(file, "utf8"), /PRESET_UNSPECIFIED/);
});

test("OpenCode: rules go over the service and come back whole", async () => {
  const home = dir(), config = path.join(dir(), "opencode.json"),
    before = [{ action: "read", resource: "*", effect: "allow" }, { action: "bash", resource: "rm *", effect: "deny" }];
  fs.writeFileSync(config, JSON.stringify({ permission: { "*": "ask", edit: { "/etc/*": "deny" } } }));
  let permissions = before;
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    // The real service answers a change with an empty body.
    if (req.method === "PATCH") { ({ permissions } = JSON.parse(body)); return res.writeHead(204).end(); }
    res.end(JSON.stringify({ data: { id: "ses_1", permissions } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  try {
    const chat = { app: "opencode", id: "ses_1", home, config, server: `http://127.0.0.1:${server.address().port}` };
    await setSessionMode({ ...chat, mode: "allow" });
    assert.deepEqual(permissions, [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "/etc/*", effect: "deny" }, { action: "bash", resource: "rm *", effect: "deny" }]);
    await restoreSessionMode(chat);
    assert.deepEqual(permissions, before);
  } finally { await new Promise(done => server.close(done)); }
});

const fake = (state, { broken = false } = {}) => async () => ({ read: async () => state.value, write: async value => { if (broken) throw new Error("connection lost"); state.value = value; } });

test("the way back is on disk before the change, private, and a mode the owner set since stays", async () => {
  const home = dir(), state = { value: [] }, store = openModeOverrides({ home }), chat = { app: "opencode", id: "ses_1", home, config: "/none" };
  await assert.rejects(setSessionMode({ ...chat, mode: "allow", open: fake(state, { broken: true }) }), /connection lost/);
  assert.deepEqual([store.get("opencode", "ses_1").state, store.get("opencode", "ses_1").previous], ["pending", []]);
  assert.equal(fs.statSync(path.join(store.directory, "opencode-ses_1.json")).mode & 0o777, 0o600);
  await setSessionMode({ ...chat, mode: "allow", open: fake(state) });
  state.value = [{ action: "bash", resource: "*", effect: "ask" }];
  assert.equal((await restoreSessionMode({ ...chat, open: fake(state) })).kept, true);
  assert.equal(state.value[0].action, "bash");
  assert.throws(() => store.get("codex", "../escape"), /Invalid session id/);
  const unwritable = path.join(dir(), "file"), untouched = { value: [] };
  fs.writeFileSync(unwritable, "");
  await assert.rejects(setSessionMode({ ...chat, home: unwritable, mode: "allow", open: fake(untouched) }));
  assert.deepEqual(untouched.value, []);
});

test("a change whose time is over goes back, others stay", async () => {
  const home = dir(), short = { value: [] }, long = { value: [] };
  await setSessionMode({ app: "opencode", id: "ses_short", home, config: "/none", mode: "allow", hours: 1, clock: () => 0, open: fake(short) });
  await setSessionMode({ app: "opencode", id: "ses_long", home, config: "/none", mode: "allow", hours: 3, clock: () => 0, open: fake(long) });
  const open = async ({ id }) => fake(id === "ses_short" ? short : long)();
  assert.equal((await restoreExpired({ home, clock: () => 2 * 3600_000, open })).length, 1);
  assert.deepEqual([short.value, long.value.length], [[], 1]);
  assert.equal((await restoreAllModes({ home, open })).length, 1);
  assert.deepEqual(long.value, []);
});

test("only the owner's own terminal sets, restores or turns matching on; Claude is never changed from outside", async () => {
  const home = dir();
  for (const words of [["set", "opencode:ses_1", "allow"], ["restore", "--all"], ["match", "on"]]) {
    await assert.rejects(handleModeCommand({ _: ["mode", ...words] }, { home, owner: false }), /Only the owner changes a permission mode/);
  }
  assert.equal(fs.existsSync(path.join(home, "mode-match.json")), false);
  const claude = await setSessionMode({ app: "claude", id: "s1", mode: "bypass", home });
  assert.deepEqual([claude.ok, claude.launchArgs], [false, ["--permission-mode", "bypassPermissions"]]);
});

test("the command says the version of its package", async () => {
  const { execFileSync } = await import("node:child_process"), root = new URL("../", import.meta.url);
  assert.equal(execFileSync(process.execPath, [new URL("bin/consessus.mjs", root).pathname, "--version"], { encoding: "utf8" }).trim(), JSON.parse(fs.readFileSync(new URL("package.json", root), "utf8")).version);
});
