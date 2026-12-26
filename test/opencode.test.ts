// The OpenCode adapter against a synthetic OpenCode database (fixtures/opencode/db.ts, 1.19.5's layout) and fake
// OpenCode servers (fixtures/opencode/server.ts): a terminal UI the plugin announces on a unix socket (on Windows on
// 127.0.0.1 with a token), and Driver's own `opencode serve` (a fake command on TCP). No real OpenCode, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFile, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { OpenCodeAdapter, answersFor, openCodeCounts, sameFolder } from "../src/opencode/adapter.ts";
import { installOpenCodePlugin, openCodePluginStatus, uninstallOpenCodePlugin, MARKER, pluginSource } from "../src/opencode/plugin.ts";
import { reach, sessionRules, serveCeiling, evaluate, wildcard } from "../src/opencode/rules.ts";
import { alive, call, parseProc, pluginEndpoints, processes } from "../src/opencode/live.ts";
import { fromStorage, runSteps, withDb } from "../src/opencode/db.ts";
import { Serve } from "../src/opencode/serve.ts";
import type { Rule } from "../src/opencode/rules.ts";
import type { Policy } from "../src/policy.ts";
import type { Action, LaunchProfile, WorkItem } from "../src/contract.ts";
import { FakeDb } from "./fixtures/opencode/db.ts";
import { fakeOpenCode, AGENTS } from "./fixtures/opencode/server.ts";
import { fakeBun } from "./fixtures/opencode/bun.ts";
import { assertPrivate, NODE, nodeCommand, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";
import { Local } from "../src/local.ts";
import { ANSWERED } from "../src/util.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 3000 * SLOW) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await pause(20); }
  throw new Error("Expected condition did not arrive");
}
const ALL: Policy["actions"] = ["follow_up", "settle", "snooze", "archive", "start_work"];
const FAKE_OPENCODE = resolve(import.meta.dirname, "fixtures/opencode/fake-opencode.ts");
/** Ends a fake server a test started: its process group, or on Windows (no groups) the one Node process it is. */
const end = (pid: number) => { try { process.kill(WINDOWS ? pid : -pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* stopped */ } } };
const freePort = () => new Promise<number>((done) => {
  const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); });
});

function harness(t: TestContext, o: { v2?: boolean; policy?: Partial<Policy>; acceptanceTimeoutMs?: number; agentTimeoutMs?: number; defaultCache?: boolean; now?: () => number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "driver-opencode-test-"));
  const data = join(root, "data"), live = join(root, "live"), state = join(root, "state"), cwd = join(root, "lap-timer");
  for (const d of [data, live, state, join(cwd, ".git")]) mkdirSync(d, { recursive: true });
  const db = new FakeDb(join(data, "opencode.db"));
  const logs: string[] = [];
  // The project as a real path, as parsePolicy makes a policy's folders: macOS's $TMPDIR is under /var, a link to
  // /private/var, so a policy written with it saw nothing there.
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [realpathSync(root)], actions: ALL, maxRuntimeMode: "auto", claude: false, t3: false, codex: false, opencode: true, pi: false, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...o.policy };
  // Driver's own server: a fake `opencode` that serves the same database, scripted through a JSON file.
  const serveConfig = join(root, "fake-serve.json"), serveLog = join(root, "fake-serve.log");
  writeFileSync(serveConfig, JSON.stringify({ db: db.path, log: serveLog })); writeFileSync(serveLog, "");
  const old = process.env.FAKE_OPENCODE; process.env.FAKE_OPENCODE = serveConfig;
  const options = { policy, dataDir: data, configDir: join(root, "config"), liveDir: live, opencodeCommand: nodeCommand(o.v2 ? resolve(import.meta.dirname, "fixtures/opencode/fake-v2.ts") : FAKE_OPENCODE), db: join(root, "driver.db"), stateDir: state,
    log: (m: string) => logs.push(m), readCacheMs: o.defaultCache ? undefined : 0, scanProcesses: false, acceptanceTimeoutMs: o.acceptanceTimeoutMs ?? 1500, agentTimeoutMs: o.agentTimeoutMs, now: o.now };
  const adapter = new OpenCodeAdapter(options);
  const fakes: { close: () => Promise<void> }[] = [];
  /**
   * A terminal UI open in `dir`, as 10 & 2's plugin announces it: a fake server on its socket, or (`tcp`, and always on
   * Windows, where the plugin can't use a socket) on 127.0.0.1 with a token, and its JSON beside it.
   */
  async function tui(dir = cwd, n = 0, o: { tcp?: boolean; announce?: object } = {}) {
    const fake = fakeOpenCode(db.path);
    let where: object;
    if (o.tcp ?? WINDOWS) {
      fake.state.auth = `Bearer ${randomBytes(32).toString("hex")}`;
      where = { url: `http://127.0.0.1:${await fake.listen(0)}`, auth: fake.state.auth };
    } else {
      const socket = join(live, `${process.pid}-${n}.sock`);
      await fake.listen(socket);
      where = { socket };
    }
    writeFileSync(join(live, `${process.pid}-${n}.json`), JSON.stringify({ v: 1, pid: process.pid, kind: "tui", ...where, directory: dir, worktree: dir, projectID: "p", startedAt: Date.now(), sessions: {}, ...o.announce }));
    fakes.push(fake);
    return fake;
  }
  const serve = {
    script: (s: object) => writeFileSync(serveConfig, JSON.stringify({ db: db.path, log: serveLog, ...s })),
    log: (): any[] => readFileSync(serveLog, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)),
  };
  t.after(async () => {
    await adapter.close();
    for (const f of fakes) await f.close();
    try { end(JSON.parse(readFileSync(join(state, "serve.json"), "utf8")).pid); } catch { /* none left */ }
    for (const s of serve.log().filter((l) => l.start)) end(s.pid);
    if (old === undefined) delete process.env.FAKE_OPENCODE; else process.env.FAKE_OPENCODE = old;
    db.close(); removeDir(root);
  });
  return { root, cwd, data, live, state, db, adapter, policy, logs, tui, serve, options };
}
const follow = (itemId: string, message: string): Action => ({ kind: "follow_up", itemId, message });

test("a late first scan wakes the link when OpenCode can be listed, even with no sessions", async (t) => {
  const { adapter } = harness(t);
  let loaded = false;
  adapter.watch(() => { loaded ||= adapter.isLoaded; });
  await adapter.start();
  assert.equal(loaded, true);
});

test("writes to an open OpenCode log wake the adapter even after SQLite replaces the log", async (t) => {
  const { adapter, db, cwd } = harness(t);
  await adapter.start();
  const seen = new Set<string>();
  adapter.watch((ids) => { for (const id of ids) seen.add(id); });
  const write = async () => {
    const id = db.finished(cwd);
    await until(() => seen.has(id)); // No list or explicit read to discover the new session.
  };
  await write(); // Immediately after start(), before another I/O turn can activate a late watch on macOS.
  db.db.exec("PRAGMA journal_mode=DELETE; PRAGMA journal_mode=WAL");
  await write(); // Creates the new log.
  await write(); // Appends without closing it.
});

test("a change made before a new watch is live shows with no event, by one more scan that ends there", { skip: WINDOWS && "a Mac's folder names, as its watches" }, async (t) => {
  // As macOS, where a watch says nothing of what happens until a moment after it's made; here it never does. Only the
  // folder tells of the -shm, which reading the database changes.
  const listeners = new Map<string, (event: string, name: string | null) => void>();
  t.mock.method(fs, "watch", (path: string, _: unknown, listener: any) => { listeners.set(path, listener); return { on() {}, close() { listeners.delete(path); } }; });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); t.after(() => { Object.defineProperty(process, "platform", platform); });
  const { adapter, db, cwd, data } = harness(t), wal = db.path + "-wal", seen = new Set<string>();
  const once = (adapter as any).scanOnce; let scans = 0;
  (adapter as any).scanOnce = async (...how: unknown[]) => { scans++; await once.call(adapter, ...how); listeners.get(data)?.("change", "opencode.db-shm"); };
  adapter.watch((ids) => { for (const id of ids) seen.add(id); });
  await adapter.start();
  assert.ok(listeners.has(wal) && listeners.has(data));
  const ends = async (n: number) => { await pause(700); assert.equal(scans, n); };
  const first = db.finished(cwd);
  await until(() => seen.has(first));
  await ends(2);
  // The log replaced: the watch on the old one goes, and what's written once the new one is read, before its watch is live, shows too.
  scans = 0; listeners.get(wal)!("rename", null);
  await until(() => scans === 1 && listeners.has(wal));
  const next = db.finished(cwd);
  await until(() => seen.has(next));
  await ends(2);
});

test("lists the user's own top-level sessions from the last two weeks, in visible folders, with their titles", async (t) => {
  const h = harness(t);
  const recent = h.db.finished(h.cwd, "Add a lap counter", "Added it.", { title: "Lap counter" });
  const untitled = h.db.session({ directory: h.cwd }); h.db.user(untitled, "hello");
  h.db.session({ directory: h.cwd, parentId: recent, title: "Sub job (@general subagent)" });
  h.db.session({ directory: h.cwd, title: "Archived", archived: Date.now() });
  h.db.session({ directory: h.cwd, title: "Old", updated: Date.now() - 20 * 86_400_000 });
  h.db.session({ directory: "/somewhere/else", title: "Hidden" });
  h.db.session({ directory: h.cwd, title: "A script's run", permission: [{ permission: "question", pattern: "*", action: "deny" }, { permission: "plan_enter", pattern: "*", action: "deny" }, { permission: "plan_exit", pattern: "*", action: "deny" }] });
  await h.adapter.start();
  const items = await h.adapter.list();
  assert.deepEqual(items.map((i) => i.title).sort(), ["Lap counter", "an OpenCode session in lap-timer"]);
  const item = items.find((i) => i.id === recent)!;
  assert.equal(item.group, "lap-timer"); assert.equal(item.status, "completed"); assert.equal(item.parentId, null); assert.equal(item.pendingQuestion, false);
  assert.equal(items.find((i) => i.id === untitled)!.status, "idle", "a prompt nothing answered, with nothing running it");
  assert.deepEqual(h.adapter.places().map((p) => p.name), ["lap-timer"]);
  assert.deepEqual(openCodeCounts(h.data, h.live), { sessions: 4, open: 0 }, "top-level, unarchived, recent: a run and a hidden folder count too");
});

test("a session's state comes from its latest turn, and from the process running it", async (t) => {
  const h = harness(t);
  const failed = h.db.session({ directory: h.cwd, title: "Failed" }); h.db.assistant(failed, h.db.user(failed, "go"), { error: "APIError" });
  const cancelled = h.db.session({ directory: h.cwd, title: "Cancelled" }); h.db.assistant(cancelled, h.db.user(cancelled, "go"), { error: "MessageAbortedError" });
  const died = h.db.session({ directory: h.cwd, title: "Died", updated: Date.now() - 3600_000 }); h.db.assistant(died, h.db.user(died, "go", { at: Date.now() - 3600_000 }), { completed: false, text: "Looking", at: Date.now() - 3600_000 });
  const running = h.db.session({ directory: h.cwd, title: "Running" }); const u = h.db.user(running, "Refactor SLOW"); h.db.assistant(running, u, { completed: false, text: "Reading the code" });
  const asking = h.db.session({ directory: h.cwd, title: "Asking" }); h.db.assistant(asking, h.db.user(asking, "Pick one"), { completed: false });
  const permit = h.db.session({ directory: h.cwd, title: "Permit" }); h.db.assistant(permit, h.db.user(permit, "Write a file"), { completed: false });
  const fake = await h.tui();
  fake.state.status = { [running]: { type: "busy" }, [asking]: { type: "busy" }, [permit]: { type: "busy" } };
  fake.state.questions = [{ id: "que_1", sessionID: asking, questions: [{ question: "Which one?", header: "Pick", options: [{ label: "Alpha", description: "a" }, { label: "Beta", description: "b" }] }] }];
  fake.state.permissions = [{ id: "per_1", sessionID: permit, permission: "bash", patterns: ["rm -rf build"], metadata: { command: "rm -rf build" }, always: ["rm *"] }];
  await h.adapter.start();
  const by = Object.fromEntries((await h.adapter.list()).map((i) => [i.title, i]));
  assert.equal(by.Failed!.status, "failed"); assert.equal(by.Cancelled!.status, "cancelled");
  assert.equal(by.Died!.status, "idle", "unfinished an hour ago with nothing reachable running it: its process died");
  assert.equal(by.Running!.status, "running");
  assert.equal((await h.adapter.report(running)).progress, "Reading the code");
  assert.equal(by.Asking!.status, "waiting"); assert.equal(by.Asking!.pendingQuestion, true); assert.equal(by.Asking!.questionId, "que_1");
  assert.equal((await h.adapter.report(asking)).question, "Which one? Options: Alpha / Beta.");
  assert.equal(by.Permit!.status, "waiting"); assert.equal(by.Permit!.questionId, "per_1");
  assert.equal((await h.adapter.report(permit)).question, "OpenCode wants to run rm -rf build.");
});

test("reads the last reply and every finished turn's reply with its prompt, skipping steps that handed over to a tool", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Two turns" });
  const u1 = h.db.user(id, "First ask", { at: Date.now() - 5000 });
  h.db.assistant(id, u1, { text: "Let me look.", finish: "tool-calls", at: Date.now() - 4900 });
  const a1 = h.db.assistant(id, u1, { text: "First answer", at: Date.now() - 4800 });
  const u2 = h.db.user(id, "Second ask", { at: Date.now() - 3000, synthetic: "(file attached)" });
  const a2 = h.db.assistant(id, u2, { text: "Second answer", at: Date.now() - 2900 });
  await h.adapter.start();
  const report = await h.adapter.report(id);
  assert.equal(report.text, "Second answer"); assert.equal(report.question, null);
  assert.equal(report.reply!.messageId, a2.id); assert.equal(report.reply!.runId, u2);
  const replies = await h.adapter.replies(id);
  assert.deepEqual(replies.map((r) => [r.text, r.prompt]), [["Second answer", "Second ask"], ["First answer", "First ask"]]);
  assert.equal(replies[1]!.messageId, a1.id);
  const item = (await h.adapter.list())[0]!;
  assert.equal(item.lastRunAt, report.reply!.at); assert.ok(item.wroteAt);
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = harness(t), one = h.db.finished(h.cwd), more = h.db.finished(h.cwd);
  const ask = (n: number) => { const at = Date.now() - 50_000 + n * 1234; h.db.assistant(more, h.db.user(more, `Ask ${n}`, { at }), { text: `Reply ${n}`, at: at + 100 }); };
  ask(1); ask(2);
  await h.adapter.start();
  await countsEarlier(h.adapter, one, 0); await countsEarlier(h.adapter, more, 2);
  for (let n = 3; n < 13; n++) ask(n);
  await countsEarlier(h.adapter, more, 9);
});

test("a session's start is its time_created, and its first ask the user's first words, not what OpenCode added", async (t) => {
  const h = harness(t), start = Date.now() - 10_000;
  const id = h.db.session({ directory: h.cwd, title: "Screenshots", created: start });
  h.db.user(id, "", { at: start + 1000, synthetic: "(file attached)" });
  h.db.assistant(id, h.db.user(id, "  Improve the screenshot stuff.\n", { at: start + 2000 }), { text: "Done.", at: start + 3000 });
  h.db.user(id, "Now the tests.", { at: start + 4000 });
  const quiet = h.db.session({ directory: h.cwd, title: "Quiet" });
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.get(id)?.createdAt, new Date(start).toISOString());
  assert.deepEqual(await h.adapter.firstAsk(id), { text: "Improve the screenshot stuff.", at: new Date(start + 2000).toISOString(), complete: true });
  assert.equal(await h.adapter.firstAsk(quiet), null);
  await assert.rejects(h.adapter.firstAsk("ses_missing"), /isn't visible/);
});

test("a follow-up to a session open in a terminal goes to that terminal's OpenCode, idle or busy, once per key", async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd);
  const fake = await h.tui();
  await h.adapter.start();
  assert.equal(await h.adapter.check(follow(id, "x")), null);
  assert.deepEqual(await h.adapter.execute(follow(id, "Now add a reset button"), "idle"), { ok: true });
  const sent = fake.writes();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.path, `/session/${id}/prompt_async`);
  assert.deepEqual(sent[0]!.body, { parts: [{ type: "text", text: "Now add a reset button" }] });
  assert.equal(sent[0]!.directory, h.cwd);
  assert.deepEqual(await h.adapter.execute(follow(id, "Now add a reset button"), "idle"), { ok: true }, "the same key repeats its outcome");
  assert.deepEqual(await h.adapter.execute(follow(id, "Other words"), "idle"), { ok: false, error: "That operation key was already used for different words or settings." });
  assert.equal(fake.writes().length, 1, "and never sends again");
  // Busy: OpenCode queues it (no reply yet), and the user message is the evidence.
  fake.state.status = { [id]: { type: "busy" } }; fake.state.reply = null;
  assert.deepEqual(await h.adapter.execute(follow(id, "Also keep the laps"), "busy"), { ok: true });
  assert.equal(fake.writes().length, 2);
  assert.equal((await h.adapter.list())[0]!.status, "running");
});

test("with steering off, a session open in OpenCode is refused in words and nothing is sent", async (t) => {
  const h = harness(t, { policy: { steer: false } });
  const id = h.db.finished(h.cwd);
  const fake = await h.tui();
  await h.adapter.start();
  const why = "It's open in OpenCode, and this computer doesn't let 10 & 2 send to open sessions.";
  assert.equal(await h.adapter.check(follow(id, "x")), why);
  assert.deepEqual(h.adapter.refusals()[id], { follow_up: why });
  assert.deepEqual(await h.adapter.execute(follow(id, "x"), "k"), { ok: false, error: why });
  assert.equal(fake.writes().length, 0);
});

test("a session nothing has open is continued in 10 & 2's own OpenCode server, started once under the ceiling, with a password", async (t) => {
  const h = harness(t);
  const a = h.db.finished(h.cwd), b = h.db.finished(h.cwd, "Other", "Done", { title: "Other" });
  await h.adapter.start();
  assert.equal(await h.adapter.check(follow(a, "x")), null);
  assert.deepEqual(await h.adapter.execute(follow(a, "Continue with the tests"), "c1"), { ok: true });
  // The plugin inside it announces it too, marked as Driver's own (its pid may be a launcher's, as with Scoop's shims):
  // that's never taken for a terminal the user has open.
  const own = await h.tui(h.cwd, 0, { announce: { driverServe: JSON.parse(readFileSync(join(h.state, "serve.json"), "utf8")).mark } });
  assert.deepEqual(await h.adapter.execute(follow(b, "And this one"), "c2"), { ok: true });
  assert.equal(own.writes().length, 0);
  const log = h.serve.log(), starts = log.filter((l) => l.start);
  assert.equal(starts.length, 1, "one server, reused");
  assert.equal(starts[0].password, true); assert.equal(starts[0].user, "opencode");
  assert.deepEqual(JSON.parse(starts[0].permission), JSON.parse(serveCeiling("auto")!), "every agent there runs within this machine's ceiling");
  const prompts = log.filter((l) => l.path?.endsWith("/prompt_async"));
  assert.deepEqual(prompts.map((p) => [p.path, p.directory, p.auth, p.body.parts[0].text]), [[`/session/${a}/prompt_async`, h.cwd, true, "Continue with the tests"], [`/session/${b}/prompt_async`, h.cwd, true, "And this one"]]);
  const saved = JSON.parse(readFileSync(join(h.state, "serve.json"), "utf8"));
  assert.equal(saved.dirs[0], h.cwd);
  assert.ok(!h.logs.some((l) => l.includes(saved.password)), "the password is never logged");
  await h.adapter.close();
  await until(() => !existsSync(join(h.state, "serve.json")));
});

// What a real 1.19.6 prints, exiting with 1, when something holds its database's lock as it starts.
const DB_LOCKED = "\u001b[91m\u001b[1mError: \u001b[0mUnexpected error\n\ndatabase is locked";
// And when something else has its port.
const PORT_TAKEN = "\u001b[91m\u001b[1mError: \u001b[0mUnexpected error\n\nServeError";

test("an OpenCode that finds its database locked, or its port taken, as it starts is started again; two sends share that, and each goes once", async (t) => {
  const h = harness(t);
  const a = h.db.finished(h.cwd), b = h.db.finished(h.cwd, "Other", "Done", { title: "Other" });
  h.serve.script({ quits: [DB_LOCKED, PORT_TAKEN] });
  await h.adapter.start();
  assert.deepEqual(await Promise.all([h.adapter.execute(follow(a, "One"), "k1"), h.adapter.execute(follow(b, "Two"), "k2")]), [{ ok: true }, { ok: true }]);
  const log = h.serve.log(), starts = log.filter((l) => l.start);
  assert.equal(starts.length, 3);
  assert.deepEqual(starts.map((s) => alive(s.pid)), [false, false, true], "one server is left");
  assert.deepEqual(log.filter((l) => l.path?.endsWith("/prompt_async")).map((p) => p.body.parts[0].text).sort(), ["One", "Two"]);
  assert.deepEqual(h.logs.filter((l) => l.includes("starting it again")), ["its database was locked", "its port was taken"].map((why) => `opencode: ${why} as the background OpenCode server started; starting it again`));
});

test("an OpenCode that can't start is reported with why: a lock that stays after three starts, anything else after one, quoting none of its settings", async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd);
  await h.adapter.start();
  const starts = async (quits: string[], key: string) => {
    const before = h.serve.log().length;
    h.serve.script({ quits: [...Array(before).fill(""), ...quits] });
    assert.deepEqual(await h.adapter.execute(follow(id, "Go on"), key), { ok: false, error: "10 & 2 couldn't start OpenCode on this computer." });
    return h.serve.log().length - before;
  };
  assert.equal(await starts(Array(9).fill(DB_LOCKED), "k1"), 3);
  assert.equal(h.logs.at(-1), "opencode: OpenCode couldn't start (its database was locked)");
  assert.equal(await starts(Array(9).fill('Error: Config file at /p/opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{ "apiKey": "sk-made-up", oops'), "k2"), 1);
  assert.equal(h.logs.at(-1), "opencode: OpenCode couldn't start (exited 1, its settings have a mistake; what it said is in serve.log)");
  assert.equal(await starts(Array(9).fill("Something new, with sk-made-up"), "k3"), 1);
  assert.equal(h.logs.at(-1), "opencode: OpenCode couldn't start (exited 1; what it said is in serve.log)");
  assert.ok(!h.logs.some((l) => l.includes("sk-made-up")));
  assert.ok(h.serve.log().every((l) => l.start), "nothing was sent");
});

test("a start of 10 & 2's own server that's stopped, as it comes up or before its next try, doesn't come back", async (t) => {
  const h = harness(t);
  const logs: string[] = [], serve = new Serve({ command: nodeCommand(FAKE_OPENCODE), stateDir: h.state, log: (m) => logs.push(m), permission: null });
  const started = () => h.serve.log().filter((l) => l.start);
  h.serve.script({ silent: true });
  const coming = assert.rejects(serve.ensure(), /stopped/);
  await until(() => started().length === 1);
  await serve.stop(); await coming;
  await until(() => !alive(started()[0].pid));
  h.serve.script({ quits: ["", DB_LOCKED] });
  const waiting = assert.rejects(serve.ensure(), /stopped/);
  await until(() => logs.some((l) => l.includes("starting it again")));
  await serve.stop(); await waiting;
  await pause(400);
  assert.equal(started().length, 2, "not started again");
  assert.equal(serve.running, false); assert.equal(existsSync(join(h.state, "serve.json")), false);
});

test("a server that hangs is replaced once: a call that waited for it longer doesn't stop the next one", { skip: WINDOWS && "a hung server isn't stopped there" }, async (t) => {
  const h = harness(t);
  const opts = { command: nodeCommand(FAKE_OPENCODE), stateDir: h.state, log: () => {}, permission: null };
  const { pid: hung } = await new Serve(opts).ensure();
  // Suspended, it keeps every call to it waiting, also once it's told to end.
  process.kill(hung, "SIGSTOP"); t.after(() => { try { process.kill(hung, "SIGKILL"); } catch { /* gone */ } });
  const serve = new Serve(opts); // Another connector, to which it isn't one just started.
  const first = serve.ensure();
  await pause(700);
  const [one, two] = await Promise.all([first, serve.ensure()]);
  assert.notEqual(one.pid, hung);
  assert.equal(two.pid, one.pid); assert.equal(serve.pid, one.pid);
  assert.equal(h.serve.log().filter((l) => l.start).length, 2);
});

test("10 & 2's own server outlives a connector that stops mid-turn, and the next connector picks it up instead of starting another", async (t) => {
  const h = harness(t);
  const a = h.db.finished(h.cwd), b = h.db.finished(h.cwd, "Other", "Done", { title: "Other" });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(a, "Long job"), "c1"), { ok: true });
  h.serve.script({ status: { [a]: { type: "busy" } } });
  await until(async () => (await h.adapter.list()).find((i) => i.id === a)!.status === "running");
  await h.adapter.close();
  const saved = JSON.parse(readFileSync(join(h.state, "serve.json"), "utf8"));
  process.kill(saved.pid, 0); // still running its turn
  const next = new OpenCodeAdapter(h.options);
  t.after(() => next.close());
  await next.start();
  assert.equal((await next.list()).find((i) => i.id === a)!.status, "running", "its busy session is seen through it");
  assert.deepEqual(await next.execute(follow(b, "Meanwhile this"), "c2"), { ok: true });
  assert.equal(h.serve.log().filter((l) => l.start).length, 1, "the same server");
  h.serve.script({});
  await until(async () => (await next.list()).find((i) => i.id === a)!.status === "completed");
  await next.close();
  await until(() => !existsSync(join(h.state, "serve.json")));
});

test("a session whose own rules allow more than the ceiling isn't continued", async (t) => {
  const h = harness(t, { policy: { maxRuntimeMode: "approval-required" } });
  const id = h.db.session({ directory: h.cwd, title: "Full access", permission: [{ permission: "*", pattern: "*", action: "allow" }] });
  h.db.assistant(id, h.db.user(id, "go"), { text: "done" });
  await h.adapter.start();
  const why = "That session may do more than this computer lets 10 & 2 run, so 10 & 2 won't send to it.";
  assert.equal(await h.adapter.check(follow(id, "x")), why);
  assert.deepEqual(await h.adapter.execute(follow(id, "x"), "k"), { ok: false, error: why });
  assert.equal(h.serve.log().length, 0, "no server was started");
});

test("new work starts in 10 & 2's own server, or in a terminal open in that project, with the profile's agent and rules", async (t) => {
  const h = harness(t);
  h.db.finished(h.cwd);
  await h.adapter.start();
  const place = h.adapter.places()[0]!.id;
  const profile: LaunchProfile = { name: "Normal", workspace: "root", runtimeMode: "auto-accept-edits", interactionMode: "default" };
  const start = (key: string, p: LaunchProfile, title?: string) => h.adapter.execute({ kind: "start_work", placeId: place, message: "Add a dark mode", profile: p, ...(title ? { title } : {}) }, key);
  const made = await start("s1", profile, "Dark mode");
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = (made as { itemId: string }).itemId;
  assert.match(id, /^ses_/);
  const created = h.serve.log().find((l) => l.method === "POST" && l.path === "/session");
  assert.equal(created.directory, h.cwd); assert.equal(created.body.title, "Dark mode"); assert.equal(created.body.agent, "build");
  assert.deepEqual(created.body.permission.filter((r: Rule) => r.action === "ask").map((r: Rule) => r.permission), ["bash", "task", "webfetch", "websearch", "external_directory", "doom_loop"]);
  assert.equal(reach([...AGENTS()[0]!.permission as Rule[], ...created.body.permission]), "auto-accept-edits");
  assert.deepEqual(await start("s1", profile, "Dark mode"), made, "once per key");
  await until(async () => (await h.adapter.list()).some((i) => i.id === id && i.title === "Dark mode"));
  // A plan, in a terminal that's open in the project: made there, with the plan agent.
  const fake = await h.tui();
  await h.adapter.check({ kind: "start_work", placeId: place, message: "x", profile });
  const plan = await start("s2", { ...profile, interactionMode: "plan", runtimeMode: "approval-required" });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const there = fake.writes().find((w) => w.path === "/session")!;
  assert.equal(there.body.agent, "plan"); assert.equal(there.body.title, undefined, "no title: OpenCode names it");
  assert.equal(fake.writes().find((w) => w.path.endsWith("/prompt_async"))!.body.agent, "plan");
  // Refused in words: more than the ceiling, and a model (it lists none to 10 & 2 yet).
  assert.equal(await h.adapter.check({ kind: "start_work", placeId: place, message: "x", profile: { ...profile, runtimeMode: "full-access" } }), "The Normal profile (full-access) asks for more access than this machine allows (permission ceiling: auto). Raise `maxRuntimeMode` in this computer's policy file to allow it.");
  assert.deepEqual(h.adapter.places()[0]!.models, []);
  assert.equal(await h.adapter.check({ kind: "start_work", placeId: place, message: "x", profile, model: "anthropic/claude-opus-5-5" }), "OpenCode can't start on a chosen model through 10 & 2 yet.");
});

test("10 & 2's own server, answering nothing as it starts (its first look installs what plugins need), is waited for and never replaced; still starting, new work is refused in words", { timeout: 60_000 }, async (t) => {
  const profile: LaunchProfile = { name: "Normal", workspace: "root", runtimeMode: "auto-accept-edits", interactionMode: "default" };
  for (const agentTimeoutMs of [undefined, 500]) {
    const h = harness(t, { agentTimeoutMs });
    h.db.finished(h.cwd);
    h.serve.script({ busyMs: 2500 });
    await h.adapter.start();
    const place = h.adapter.places()[0]!.id;
    const start = (key: string) => h.adapter.execute({ kind: "start_work", placeId: place, message: "Add a dark mode", profile }, key);
    if (agentTimeoutMs === undefined) {
      // Two at once: the second, once it's listening, finds it not answering, and waits for it too.
      const first = start("s1");
      await until(() => h.logs.some((l) => /started a background OpenCode server/.test(l)));
      const [a, b] = await Promise.all([first, start("s2")]);
      assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(b.ok, true, JSON.stringify(b));
    } else {
      assert.deepEqual(await start("s1"), { ok: false, error: "OpenCode is still starting up on this computer, so nothing was started. Try again in a minute." });
      await until(async () => (await start(`s-${Date.now()}`)).ok, 10_000);
    }
    assert.equal(h.serve.log().filter((l) => l.start).length, 1, "one server, never replaced");
    assert.ok(!h.logs.some((l) => /stopped the background OpenCode server/.test(l)), h.logs.join("\n"));
  }
});

test("OpenCode's own question is answered with the option the user named, through the process asking it", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Asking" }); h.db.assistant(id, h.db.user(id, "Pick one"), { completed: false });
  const fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  fake.state.questions = [{ id: "que_9", sessionID: id, questions: [{ question: "Which one?", header: "Pick", options: [{ label: "Alpha", description: "a" }, { label: "Beta", description: "b" }] }] }];
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(id, "Beta, please"), "a1"), { ok: true });
  assert.deepEqual(fake.writes().map((w) => [w.path, w.body]), [["/question/que_9/reply", { answers: [["Beta"]] }]]);
  // With answering off, it's refused.
  const off = harness(t, { policy: { answer: false } });
  const q = off.db.session({ directory: off.cwd, title: "Asking" }); off.db.assistant(q, off.db.user(q, "Pick"), { completed: false });
  const f2 = await off.tui();
  f2.state.status = { [q]: { type: "busy" } }; f2.state.questions = [{ id: "que_2", sessionID: q, questions: [{ question: "Which?", options: [] }] }];
  await off.adapter.start();
  assert.equal(await off.adapter.check(follow(q, "x")), "It's asking you a question in OpenCode, and this computer doesn't let 10 & 2 answer questions.");
});

test("a question OpenCode holds is input, its own options its choices, and a tap answers it; a permission is an approval, with none", async (t) => {
  const h = harness(t);
  const asking = h.db.session({ directory: h.cwd, title: "Asking" }); h.db.assistant(asking, h.db.user(asking, "Pick one"), { completed: false });
  const open = h.db.session({ directory: h.cwd, title: "Open" }); h.db.assistant(open, h.db.user(open, "Ask me"), { completed: false });
  const permit = h.db.session({ directory: h.cwd, title: "Permit" }); h.db.assistant(permit, h.db.user(permit, "Clean up"), { completed: false });
  const done = h.db.finished(h.cwd);
  const fake = await h.tui();
  fake.state.status = { [asking]: { type: "busy" }, [open]: { type: "busy" }, [permit]: { type: "busy" } };
  fake.state.questions = [
    { id: "que_1", sessionID: asking, questions: [{ question: "Which one?", header: "Pick", options: [{ label: "C++", description: "a" }, { label: "C#", description: "b" }] }] },
    { id: "que_2", sessionID: open, questions: [{ question: "What should it be called?", options: [] }] },
  ];
  fake.state.permissions = [{ id: "per_1", sessionID: permit, permission: "bash", patterns: ["rm -rf build"], metadata: { command: "rm -rf build" } }];
  await h.adapter.start();
  const by = Object.fromEntries((await h.adapter.list()).map((i) => [i.id, i]));
  assert.deepEqual([asking, open, permit, done].map((id) => by[id]!.questionKind), ["input", "input", "approval", undefined]);
  assert.deepEqual((await h.adapter.report(asking)).choices, ["C++", "C#"]);
  assert.equal((await h.adapter.report(open)).choices, null, "an open question: no options to tap");
  assert.equal((await h.adapter.report(permit)).choices, null);
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: asking, message: "C#", questionId: "que_1" }, "tap"), { ok: true });
  assert.deepEqual(fake.writes().map((w) => [w.path, w.body]), [["/question/que_1/reply", { answers: [["C#"]] }]]);
});

test("a tap answers only the question it was for: one asked instead, or none, while Local's check awaited sends nothing", async (t) => {
  for (const asksAgain of [true, false]) {
    const h = harness(t);
    const asking = h.db.session({ directory: h.cwd, title: "Asking" }); h.db.assistant(asking, h.db.user(asking, "Pick one"), { completed: false });
    const fake = await h.tui();
    const options = [{ label: "C++", description: "a" }, { label: "C#", description: "b" }];
    fake.state.status = { [asking]: { type: "busy" } };
    fake.state.questions = [{ id: "que_1", sessionID: asking, questions: [{ question: "Which one?", header: "Pick", options }] }];
    await h.adapter.start();
    const local = new Local([{ prefix: "", adapter: h.adapter }], h.policy);
    // After Local looked, while the adapter's check yields: OpenCode asks another question instead, or none and works on.
    const check = h.adapter.check.bind(h.adapter);
    let moved = false;
    h.adapter.check = async (a) => {
      const why = await check(a);
      if (!moved) { moved = true; fake.state.questions = asksAgain ? [{ id: "que_2", sessionID: asking, questions: [{ question: "Delete production?", header: "Sure", options }] }] : []; }
      return why;
    };
    assert.deepEqual(await local.execute({ kind: "follow_up", itemId: asking, message: "C#", questionId: "que_1" }, "old-tap"), { ok: false, error: ANSWERED });
    assert.deepEqual(fake.writes(), [], asksAgain ? "never the answer to the question asked since" : "never sent as a message");
  }
});

test("an answer is the option named (each one, when several may be chosen), else the user's own words", () => {
  const q = [{ question: "Seconds or milliseconds?", options: ["Seconds", "Milliseconds"], multiple: false }];
  assert.deepEqual(answersFor(q, "milliseconds, please."), [["Milliseconds"]]);
  assert.deepEqual(answersFor(q, "Neither: show both"), [["Neither: show both"]]);
  assert.deepEqual(answersFor([{ question: "Which?", options: ["Lint", "Tests", "Types"], multiple: true }], "lint and tests"), [["Lint", "Tests"]]);
});

test("a permission request is never granted by a follow-up: it's refused, saying what OpenCode wants", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Permit" }); h.db.assistant(id, h.db.user(id, "Clean up"), { completed: false });
  const fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  fake.state.permissions = [{ id: "per_1", sessionID: id, permission: "bash", patterns: ["rm -rf build"], metadata: { command: "rm -rf build" } }];
  await h.adapter.start();
  const why = "It's waiting for your OK in OpenCode to run rm -rf build. 10 & 2 doesn't give that; answer it in OpenCode.";
  assert.equal(await h.adapter.check(follow(id, "yes, allow it")), why);
  assert.deepEqual(await h.adapter.execute(follow(id, "yes, allow it"), "p"), { ok: false, error: why });
  assert.equal(fake.writes().length, 0, "nothing sent, and no permission reply");
});

test("a message OpenCode took without recording it is unknown, and never sent again", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 300 });
  const id = h.db.finished(h.cwd);
  const fake = await h.tui();
  fake.state.accept = false;
  await h.adapter.start();
  const unknown = await h.adapter.execute(follow(id, "Did it arrive?"), "u");
  assert.deepEqual(unknown, { ok: false, unknown: true, error: "I can't tell whether OpenCode received that. 10 & 2 won't send it again." });
  assert.deepEqual(await h.adapter.execute(follow(id, "Did it arrive?"), "u"), unknown);
  assert.equal(fake.writes().length, 1);
  // One OpenCode refused outright was never sent: said so, not unknown.
  fake.state.accept = 400;
  assert.deepEqual(await h.adapter.execute(follow(id, "Again"), "r"), { ok: false, error: "OpenCode didn't take the message. 10 & 2 won't send it again." });
  // A socket nobody answers on (a crashed terminal) isn't a way in: continued in Driver's own server instead.
  await fake.close();
  await h.adapter.check(follow(id, "x"));
  assert.deepEqual(await h.adapter.execute(follow(id, "After the crash"), "after"), { ok: true });
  assert.equal(h.serve.log().filter((l) => l.path?.endsWith("/prompt_async")).length, 1);
});

test("a message OpenCode recorded while this process was frozen past the deadline is sent, not unknown", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 300 });
  const id = h.db.finished(h.cwd), fake = await h.tui();
  fake.state.accept = false; // Taken, and recorded only below.
  await h.adapter.start();
  const sent = h.adapter.execute(follow(id, "While frozen"), "frozen");
  await until(() => fake.writes().length === 1);
  await pause(50);
  h.db.user(id, "While frozen");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  assert.deepEqual(await sent, { ok: true });
  assert.equal(fake.writes().length, 1);
});

test("settle, snooze and archive are kept by 10 & 2; archive hides it here and changes nothing in OpenCode", async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd);
  const fake = await h.tui();
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: id }, "s"), { ok: true });
  assert.equal((await h.adapter.list())[0]!.settled, true);
  const until_ = new Date(Date.now() + 3600_000).toISOString();
  assert.deepEqual(await h.adapter.execute({ kind: "snooze", itemId: id, until: until_ }, "z"), { ok: true });
  assert.equal((await h.adapter.list())[0]!.snoozedUntil, until_);
  assert.deepEqual(await h.adapter.execute({ kind: "archive", itemId: id }, "a"), { ok: true });
  assert.deepEqual(await h.adapter.list(), []);
  assert.equal(fake.writes().length, 0);
  assert.equal((h.db.db.prepare("SELECT time_archived FROM session WHERE id = ?").get(id) as any).time_archived, null);
});

test("the plugin installs into OpenCode's plugins folder, replaces only its own file, and uninstalls", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "driver-opencode-plugin-")), config = join(root, "opencode");
  t.after(() => removeDir(root));
  const path = join(config, "plugins", "10and2.js"), shipped = readFileSync(pluginSource(), "utf8");
  assert.equal(shipped.split(/\r?\n/)[0], MARKER);
  assert.deepEqual(await openCodePluginStatus(config), { installed: false, current: false, path });
  assert.deepEqual(await installOpenCodePlugin(config), { installed: true, current: true, path });
  assert.equal(readFileSync(path, "utf8"), shipped);
  writeFileSync(path, MARKER + "\n// an older version\n");
  assert.deepEqual(await openCodePluginStatus(config), { installed: true, current: false, path });
  await installOpenCodePlugin(config);
  assert.equal(readFileSync(path, "utf8"), shipped, "its own older file is replaced");
  mkdirSync(join(config, "plugin"), { recursive: true }); writeFileSync(join(config, "plugin", "10and2.js"), MARKER + "\n");
  await installOpenCodePlugin(config);
  assert.equal(existsSync(join(config, "plugin", "10and2.js")), false, "a copy in the singular folder would load twice");
  await uninstallOpenCodePlugin(config);
  assert.equal(existsSync(path), false);
  writeFileSync(path, "export const Mine = async () => ({});\n");
  await assert.rejects(installOpenCodePlugin(config), /someone else's file/);
  await uninstallOpenCodePlugin(config);
  assert.equal(readFileSync(path, "utf8"), "export const Mine = async () => ({});\n", "a file of the user's own stays");
});

test("permission rules: OpenCode's last-match-wins, what a ruleset amounts to, and new sessions' rules only ever ask", () => {
  const build = AGENTS()[0]!.permission as Rule[], plan = AGENTS()[1]!.permission as Rule[];
  assert.equal(reach(build), "auto", "build asks only outside the project");
  assert.equal(reach(plan), "auto", "plan denies edits, but runs commands");
  assert.equal(evaluate(build, "read", "app/.env"), "ask");
  assert.equal(evaluate([{ permission: "bash", pattern: "git *", action: "allow" }], "bash", "git"), "allow", "a trailing ' *' also matches nothing");
  for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) {
    const rules = sessionRules(mode, build, false);
    assert.ok(rules.every((r) => r.action === "ask" || (r.permission === "external_directory" && r.pattern !== "*")));
    assert.equal(reach([...build, ...rules]), mode);
  }
  assert.equal(reach([...build, ...sessionRules("full-access", build, false)]), "full-access");
  assert.deepEqual(sessionRules("full-access", plan, true), [], "a plan keeps the plan agent's rules");
  assert.equal(evaluate([...build, ...sessionRules("auto", build, false)], "external_directory", "/home/u/.local/share/opencode/tool-output/x"), "allow", "OpenCode's own folders stay allowed");
  assert.equal(serveCeiling("full-access"), null);
});

test("ps lines: terminal UIs (with --port or a project path) are told from serve, run and attach", () => {
  assert.deepEqual(parseProc(1, "opencode", "/p"), { pid: 1, kind: "tui", port: null, host: "127.0.0.1", directory: "/p" });
  assert.deepEqual(parseProc(2, "/usr/local/bin/opencode --port 4097", "/p"), { pid: 2, kind: "tui", port: 4097, host: "127.0.0.1", directory: "/p" });
  assert.equal(parseProc(3, "opencode ../other -m mock/mock-model", "/w/p")!.directory, "/w/other", "ps's paths are POSIX's, whatever this system is");
  assert.equal(parseProc(4, "opencode serve --port 4096", "/")!.kind, "serve");
  assert.equal(parseProc(5, "opencode run hello", "/")!.kind, "run");
  assert.equal(parseProc(6, "opencode attach http://127.0.0.1:4096", "/")!.kind, "other");
  assert.equal(parseProc(7, "node /usr/lib/node_modules/opencode-ai/bin/opencode --port=5000", "/p")!.port, 5000);
  assert.equal(parseProc(8, "vim opencode.json", "/"), null);
  // Windows' own paths.
  assert.deepEqual(parseProc(9, "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\OpenCode.exe --port 4097", "C:\\p"), { pid: 9, kind: "tui", port: 4097, host: "127.0.0.1", directory: "C:\\p" });
  assert.equal(parseProc(10, "opencode.exe ..\\other", "C:\\w\\p")!.directory, "C:\\w\\other");
  assert.equal(parseProc(11, "C:\\Program-Files\\nodejs\\node.exe C:\\npm\\opencode serve", "C:\\")!.kind, "serve");
});

test("on Windows: OpenCode's stored folders read back as Windows writes them, and folders match whatever their case or slashes", () => {
  assert.equal(fromStorage("C:/Users/Me/proj", "win32"), "C:\\Users\\Me\\proj");
  assert.equal(fromStorage("//server/share/proj", "win32"), "\\\\server\\share\\proj");
  assert.equal(fromStorage("C:\\Users\\Me\\proj", "win32"), "C:\\Users\\Me\\proj", "an older row, already Windows'");
  assert.equal(fromStorage("/", "win32"), "/", "the global project");
  assert.equal(fromStorage("C:/Users/Me/proj", "linux"), "C:/Users/Me/proj", "elsewhere it's as stored");
  assert.equal(sameFolder("C:\\Users\\Me\\Proj", "c:/users/me/proj/", "win32"), true);
  assert.equal(sameFolder("C:\\Users\\Me\\Proj", "C:\\Users\\Me\\Other", "win32"), false);
  assert.equal(sameFolder("/home/me/Proj", "/home/me/proj", "linux"), false, "Linux's folders keep their case");
  assert.equal(sameFolder(null, "C:\\p", "win32"), false);
});

test("on Windows: permission rules match as OpenCode's do there, without case and either slash, and a drive-wide allow is full access", () => {
  assert.equal(wildcard("C:\\Users\\Me\\proj\\a.ts", "c:/users/me/*", "win32"), true);
  assert.equal(wildcard("C:\\Users\\Me\\proj\\a.ts", "c:/users/me/*", "linux"), false, "Linux's case counts");
  assert.equal(wildcard("src\\a.ts", "src/*", "linux"), true, "\\ is / to OpenCode everywhere");
  assert.equal(evaluate([{ permission: "edit", pattern: "SRC/*", action: "allow" }], "edit", "src\\a.ts", "win32"), "allow");
  const build = AGENTS()[0]!.permission as Rule[];
  for (const pattern of ["C:/*", "C:\\*", "c:/*"]) {
    const rules: Rule[] = [...build, { permission: "external_directory", pattern, action: "allow" }];
    assert.equal(reach(rules, "win32"), "full-access", `${pattern} on Windows`);
    assert.equal(reach(rules, "linux"), "auto", `${pattern} isn't a folder elsewhere`);
  }
  assert.equal(reach(build, "win32"), "auto", "build still asks outside the project");
});

test("on Windows the plugin serves OpenCode on 127.0.0.1 behind a token (elsewhere on a private socket), and announces it", async (t) => {
  // A short name: on macOS the temporary folder alone is ~49 characters, and a socket's path must fit in 104 bytes there.
  const root = mkdtempSync(join(tmpdir(), "oc-live-")), dir = join(root, "proj");
  const bun = fakeBun(await freePort());
  // Under `bun test` the plugin serves with Bun's own serve, as it does in OpenCode: Bun can't be replaced there, and
  // the fake's Node http is made with that serve. Each server it makes is stopped with the test.
  const g = globalThis as any, serve: ((o: object) => { stop(force?: boolean): void }) | undefined = g.Bun?.serve, served: { stop(force?: boolean): void }[] = [];
  t.after(async () => { for (const s of served) s.stop(true); await bun.close(); removeDir(root); });
  const seen: Request[] = [];
  const client = { _client: { getConfig: () => ({ baseUrl: "http://opencode.internal", fetch: async (req: Request) => { seen.push(req); return Response.json({ ses_1: { type: "busy" } }); } }) } };
  /** The plugin as OpenCode loads it on `platform` (which this process pretends to be while it loads), started in `dir`. */
  async function load(platform: NodeJS.Platform, live: string, mark?: string) {
    const env = { TENANDTWO_OPENCODE_DIR: process.env.TENANDTWO_OPENCODE_DIR, TENANDTWO_OPENCODE_SERVE: process.env.TENANDTWO_OPENCODE_SERVE };
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    process.env.TENANDTWO_OPENCODE_DIR = live;
    if (mark) process.env.TENANDTWO_OPENCODE_SERVE = mark; else delete process.env.TENANDTWO_OPENCODE_SERVE;
    try {
      Object.defineProperty(process, "platform", { ...real, value: platform });
      if (serve) g.Bun.serve = (o: object) => { const s = serve.call(g.Bun, o); served.push(s); return s; }; else g.Bun = bun.Bun;
      // The shipped file's source, a fresh module for each platform: Bun keeps one module per file, whatever its URL's
      // query, and its first import of a file under a /tmp with many files took 0.4 s (it reads the folder).
      const source = `${readFileSync(pluginSource(), "utf8")}\n// ${platform}\n`;
      const { TenAndTwo } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
      assert.notDeepEqual(await TenAndTwo({ client, directory: dir, worktree: dir, project: { id: "prj_1" } }), {}, "it started");
    } finally {
      Object.defineProperty(process, "platform", real);
      if (serve) g.Bun.serve = serve; else delete g.Bun;
      for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    return JSON.parse(readFileSync(join(live, `${process.pid}-0.json`), "utf8"));
  }

  const win = await load("win32", join(root, "live-win"), "m1");
  assert.equal(win.socket, undefined);
  assert.match(win.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(win.auth, /^Bearer [0-9a-f]{64}$/);
  assert.equal(win.driverServe, "m1", "Driver's own server says so");
  const [ep] = pluginEndpoints(join(root, "live-win"));
  assert.deepEqual([ep!.url, ep!.auth, ep!.directory, ep!.driverServe], [win.url, win.auth, dir, "m1"]);
  const r = await call(ep!, "GET", "/session/status");
  assert.deepEqual([r.status, r.body], [200, { ses_1: { type: "busy" } }]);
  assert.equal(seen[0]!.headers.get("authorization"), null, "the token stops at the plugin");
  assert.equal(seen[0]!.headers.get("x-opencode-directory"), encodeURIComponent(dir));
  for (const auth of [undefined, `Bearer ${"0".repeat(64)}`, win.auth + "0"]) {
    assert.equal((await call({ ...ep!, auth }, "GET", "/session/status")).status, 401, `refused with ${auth}`);
  }
  assert.equal(seen.length, 1, "nothing refused reached OpenCode");
  assert.deepEqual(pluginEndpoints(join(root, "live-win"), "win32").length, 1);

  if (WINDOWS) return; // Node can't serve a unix socket there.
  const unix = await load(process.platform, join(root, "live"));
  assert.equal(unix.socket, join(root, "live", `${process.pid}-0.sock`));
  assert.equal(unix.url, undefined); assert.equal(unix.auth, undefined); assert.equal(unix.driverServe, undefined);
  assertPrivate(unix.socket);
  const [sock] = pluginEndpoints(join(root, "live"));
  assert.equal((await call(sock!, "GET", "/session/status")).status, 200);
  assert.deepEqual(pluginEndpoints(join(root, "live"), "win32"), [], "a socket file is no way in on Windows");
});

test("an announce reached at an address must be 127.0.0.1 with a token", (t) => {
  const live = mkdtempSync(join(tmpdir(), "driver-opencode-announce-"));
  t.after(() => removeDir(live));
  const announce = (n: number, a: object) => writeFileSync(join(live, `${process.pid}-${n}.json`), JSON.stringify({ v: 1, pid: process.pid, kind: "tui", directory: "/p", sessions: {}, ...a }));
  announce(0, { url: "http://127.0.0.1:4100", auth: "Bearer abc" });
  announce(1, { url: "http://example.com:4100", auth: "Bearer abc" });
  announce(2, { url: "http://127.0.0.1:4100" });
  announce(3, { url: "http://127.0.0.1:4100", auth: "Bearer abc\r\nX-Other: 1" });
  assert.deepEqual(pluginEndpoints(live).map((e) => e.url), ["http://127.0.0.1:4100"]);
});

test("on Windows an announce whose pid is another account's (it refuses the check) is an OpenCode that's gone", (t) => {
  // The system's first process is one, unless these tests run as an administrator or in a sandbox whose first is theirs.
  const foreign = [1, 4].find((pid) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
  if (foreign === undefined) return t.skip("no process here refuses the check");
  const live = mkdtempSync(join(tmpdir(), "driver-opencode-foreign-"));
  t.after(() => removeDir(live));
  writeFileSync(join(live, `${foreign}-0.json`), JSON.stringify({ v: 1, pid: foreign, kind: "tui", url: "http://127.0.0.1:4100", auth: "Bearer abc", directory: "/p", sessions: {} }));
  assert.deepEqual(pluginEndpoints(live, "win32"), []);
  assert.equal(alive(foreign, "win32"), false);
  assert.equal(pluginEndpoints(live, "linux").length, 1, "elsewhere it's still running");
});

test("on Windows 10 & 2's own server is known by its password, and stopped with what it started (taskkill /T)", async (t) => {
  const h = harness(t);
  const ran: string[][] = [], logs: string[] = [];
  const opts = { command: nodeCommand(FAKE_OPENCODE), stateDir: join(h.root, "serve-win"), log: (m: string) => logs.push(m), permission: null, platform: "win32" as const,
    run: async (command: string, args: string[]) => { ran.push([command, ...args]); try { process.kill(Number(args[1])); } catch { /* gone */ } return true; } };
  const first = new Serve(opts);
  const ep = await first.ensure();
  const kept = JSON.parse(readFileSync(join(opts.stateDir, "serve.json"), "utf8"));
  assert.equal(h.serve.log().find((l) => l.start).mark, kept.mark, "started with the mark its plugin announces");
  // A connector that restarted picks it up: it answers with its password.
  const again = new Serve(opts);
  assert.equal(again.pid, kept.pid);
  assert.deepEqual(await again.ensure(), ep);
  assert.equal(h.serve.log().filter((l) => l.start).length, 1, "the same server");
  // A record whose server doesn't know its password (a pid now someone else's) is forgotten, and nothing is ended.
  writeFileSync(join(opts.stateDir, "serve.json"), JSON.stringify({ ...kept, password: "not-its-password" }));
  await new Serve(opts).stop();
  assert.deepEqual(ran, []);
  assert.ok(alive(kept.pid));
  assert.equal(existsSync(join(opts.stateDir, "serve.json")), false);
  assert.ok(logs.some((l) => l.includes(`process ${kept.pid}`)), "the process left running is named in the log");
  // Its own is ended as a tree.
  await again.stop();
  assert.deepEqual(ran, [["taskkill", "/pid", String(kept.pid), "/T", "/F"]]);
  await until(() => !alive(kept.pid));
});

test("on Windows 10 & 2's own server from an earlier run that's slow to answer is asked again before it's let go, except at shutdown", async (t) => {
  // A stand-in for that server: busy for every other health check, answering the next.
  let asked = 0;
  const server = createHttpServer((req, res) => { if (asked++ % 2) res.end(JSON.stringify({ healthy: true })); });
  const port = await new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
  const stateDir = mkdtempSync(join(tmpdir(), "driver-opencode-slow-"));
  t.after(() => { server.closeAllConnections(); server.close(); removeDir(stateDir); });
  // Its record names this test's own process, which stands in for the server's: what's run to end it is only watched.
  const record = JSON.stringify({ pid: process.pid, port, password: "p", ceiling: null, startedAt: Date.now(), dirs: [] });
  writeFileSync(join(stateDir, "serve.json"), record);
  const ran: string[][] = [], logs: string[] = [];
  const opts = { command: ["opencode"], stateDir, log: (m: string) => logs.push(m), permission: null, platform: "win32" as const, run: async (command: string, args: string[]) => { ran.push([command, ...args]); return true; } };
  const serve = new Serve(opts);
  assert.equal(serve.pid, process.pid);
  await serve.stop();
  assert.equal(asked, 2);
  assert.deepEqual(ran, [["taskkill", "/pid", String(process.pid), "/T", "/F"]], "it's its own, and is ended");
  // The connector stopping isn't patient: one check, or the supervisor's 5 s grace runs out. It's left running then.
  writeFileSync(join(stateDir, "serve.json"), record);
  const started = Date.now();
  await new Serve(opts).stop(false);
  assert.equal(asked, 3, "asked once");
  assert.ok(Date.now() - started < 4000, "well within the supervisor's grace");
  assert.equal(ran.length, 1, "nothing more is ended");
  assert.ok(logs.some((l) => l.includes(`left process ${process.pid} running`)));
});

test("on Windows a terminal in the same folder, spelled with other case, has the session", { skip: !WINDOWS && "Windows' folders only" }, async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd);
  const fake = await h.tui(h.cwd.toUpperCase());
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(id, "Same folder"), "k"), { ok: true });
  assert.equal(fake.writes().length, 1);
  assert.equal(h.serve.log().length, 0, "not continued in 10 & 2's own server");
});

// Receipts (docs/launch/spikes/run-receipts.md): the reply's turn's checks, from its bash parts' exits
// (`state.metadata.exit`) and edits, read from OpenCode's database: only the command and the exit, never the output.
test("receipts: a report carries its turn's checks from bash parts' exits; an edit after the last test run makes it stale", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Billing" });
  const u1 = h.db.user(id, "Earlier", { at: Date.now() - 9000 });
  const old = h.db.assistant(id, u1, { finish: "tool-calls", at: Date.now() - 8900 });
  h.db.tool(id, old.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: "", metadata: { exit: 1 } });
  h.db.assistant(id, u1, { text: "Earlier answer", at: Date.now() - 8800 });
  const u2 = h.db.user(id, "Fix the test", { at: Date.now() - 5000 });
  const step = h.db.assistant(id, u2, { finish: "tool-calls", at: Date.now() - 4900 });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "cd SECRET_DIR && go test ./...", description: "SECRET" }, output: "SECRET_OUTPUT\nFAIL\tSECRET_PKG\t0.01s\n", metadata: { exit: 1, output: "SECRET_OUTPUT\nFAIL\tSECRET_PKG\t0.01s\n" } });
  h.db.tool(id, step.id, "edit", { status: "completed", input: { filePath: "/SECRET_PATH" }, output: "", metadata: {} });
  // Run again where it failed: a run elsewhere isn't at least as broad as the failing one (checks.ts `receipts`).
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "cd SECRET_DIR && go test ./..." }, output: "ok", metadata: { exit: 0 } });
  h.db.tool(id, step.id, "bash", { status: "error", input: { command: "go vet ./..." }, error: "aborted" });
  h.db.tool(id, step.id, "write", { status: "completed", input: { filePath: "/SECRET_PATH2" }, output: "", metadata: {} });
  h.db.assistant(id, u2, { text: "Fixed; tests pass.", at: Date.now() - 4000 });
  await h.adapter.start();
  const report = await h.adapter.report(id);
  assert.equal(report.text, "Fixed; tests pass.");
  assert.deepEqual(report.checks, { tests: { ok: true, runs: 2, failed: 1, label: "go test", stale: true, edited: true } });
  assert.doesNotMatch(JSON.stringify(report), /SECRET/);
});

// The skeptic on 5828b30370cf: OpenCode's bash runs in its `workdir` (from the session's folder) when it's given one. A
// failing run in api, then a passing one in the session's folder, isn't the tests passing.
test("receipts: a bash part's workdir is where it ran; a pass in another folder never covers a failure", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Api" });
  const u = h.db.user(id, "Fix api's test", { at: Date.now() - 5000 });
  const step = h.db.assistant(id, u, { finish: "tool-calls", at: Date.now() - 4900 });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./...", workdir: "api" }, output: "FAIL", metadata: { exit: 1 } });
  h.db.tool(id, step.id, "edit", { status: "completed", input: { filePath: "/x" }, output: "", metadata: {} });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: "ok", metadata: { exit: 0 } });
  h.db.assistant(id, u, { text: "Fixed.", at: Date.now() - 4000 });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.report(id)).checks, { tests: { ok: false, runs: 1, failed: 1, label: "go test", stale: true } }, "was a pass");
  // The same folder, by its workdir or a cd, is.
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "cd api && go test ./..." }, output: "ok", metadata: { exit: 0 } });
  h.db.assistant(id, u, { text: "Fixed, really.", at: Date.now() - 3000 });
  assert.deepEqual((await h.adapter.report(id)).checks, { tests: { ok: true, runs: 2, failed: 1, label: "go test", edited: true } });
});

// "Call me when the tests pass" mid-run (the skeptic, 16 November): a busy session's turn still going, its checks so far.
test("receipts: a busy session's unfinished turn carries its checks so far as running", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Flaky" });
  const u = h.db.user(id, "Fix the flaky test");
  const step = h.db.assistant(id, u, { finish: "tool-calls" });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: "FAIL", metadata: { exit: 1 } });
  h.db.tool(id, step.id, "edit", { status: "completed", input: { filePath: "/x" }, output: "", metadata: {} });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: "ok", metadata: { exit: 0 } });
  h.db.assistant(id, u, { completed: false, text: "Checking the other packages" });
  const fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  await h.adapter.start();
  const report = await h.adapter.report(id);
  assert.equal(report.progress, "Checking the other packages");
  assert.deepEqual(report.running, { tests: { ok: true, runs: 2, failed: 1, label: "go test", edited: true } });
  assert.equal(report.runningId, u, "its run, as its reply will carry it (F6)");
});

// The Skeptic on 3.10: an answer to OpenCode's question is no message at all, so the Ledger drops its record of it
// (`sendLeftOut`); a message to a session is written as the user's, and its record takes it.
test("an answer to OpenCode's question is never a person's message (sendLeftOut); a message is", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Asking" }); h.db.assistant(id, h.db.user(id, "Pick one"), { completed: false });
  const fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  fake.state.questions = [{ id: "que_9", sessionID: id, questions: [{ question: "Which one?", header: "Pick", options: [{ label: "Alpha", description: "a" }, { label: "Beta", description: "b" }] }] }];
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(id, "Beta"), "a1"), { ok: true });
  assert.equal(h.adapter.sendLeftOut(follow(id, "Beta"), "a1"), true);
  assert.equal(h.adapter.sendLeftOut(follow(id, "Beta"), "a1"), false, "asked once");
  assert.equal(h.adapter.sendLeftOut(follow(id, "Carry on"), "m1"), false);
});

// The review's finding on 3.10: a database locked as the checks are read said nothing of them, which the brain took for
// "no test ran". It says so (`checksUnread`).
test("receipts: a database that can't be opened as its checks are read says they weren't read, not that none ran", async (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Billing" });
  const u = h.db.user(id, "Fix the test", { at: Date.now() - 5000 });
  const step = h.db.assistant(id, u, { finish: "tool-calls", at: Date.now() - 4900 });
  h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: "FAIL", metadata: { exit: 1 } });
  h.db.assistant(id, u, { text: "Fixed; tests pass.", at: Date.now() - 4000 });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.report(id)).checks, { tests: { ok: false, runs: 1, failed: 1, label: "go test" } });
  // The session as last scanned (no scan due), and the checks' own read can't open the database.
  const adapter = h.adapter as any, real = adapter.dbPath;
  adapter.scannedAt = Date.now() + 60_000;
  adapter.dbPath = real + ".unreadable";
  const report = await h.adapter.report(id);
  adapter.dbPath = real;
  assert.equal(report.text, "Fixed; tests pass.");
  assert.equal(report.checks, undefined);
  assert.equal(report.checksUnread, true);
});

test("setup reads OpenCode's database again and refuses an old reply if it is unreadable", async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd, "Ask", "Canary");
  await h.adapter.start();
  const local = new Local([{ prefix: "opencode", adapter: h.adapter }], h.policy);
  const check = () => local.checkReply("opencode:" + id);
  assert.equal(await check(), "read");
  const adapter = h.adapter as any, real = adapter.dbPath;
  adapter.scannedAt = Date.now() + 60_000;
  adapter.dbPath = join(h.root, "unreadable.db");
  writeFileSync(adapter.dbPath, "not a database");
  assert.equal((await h.adapter.report(id)).text, "Canary");
  assert.equal(await check(), "failed");
  adapter.dbPath = real;
  assert.equal(await check(), "read");
  assert.deepEqual(h.serve.log(), []);
});

test("a finished parent session with a busy or asking child subagent stays running or waiting", async (t) => {
  const h = harness(t);
  const parent = h.db.finished(h.cwd, "Design the game", "Delegated to workers.", { title: "Game design" });
  const sub = h.db.session({ directory: h.cwd, parentId: parent, title: "Balance pass (@general subagent)" });
  const nested = h.db.session({ directory: h.cwd, parentId: sub, title: "Wave simulator" });
  const fake = await h.tui();
  fake.state.status = { [nested]: { type: "busy" } };
  await h.adapter.start();
  const running = (await h.adapter.list()).find((i) => i.id === parent)!;
  assert.equal(running.status, "running");
  const rep = await h.adapter.report(parent);
  assert.equal(rep.text, "Delegated to workers.");
  assert.match(rep.progress ?? "", /Waiting on subagent: Wave simulator/);

  // A child subagent asking a question surfaces as waiting on the parent.
  fake.state.questions = [{ id: "que_sub", sessionID: nested, questions: [{ question: "Hard mode?", header: "Difficulty", options: [{ label: "Yes", description: "y" }, { label: "No", description: "n" }] }] }];
  const waiting = (await h.adapter.list()).find((i) => i.id === parent)!;
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.pendingQuestion, true);
  assert.equal(waiting.questionId, "que_sub");
  assert.equal((await h.adapter.report(parent)).question, "Hard mode? Options: Yes / No.");

  // Once the subagent clears, the parent returns to completed.
  fake.state.status = {};
  fake.state.questions = [];
  const done = (await h.adapter.list()).find((i) => i.id === parent)!;
  assert.equal(done.status, "completed");
  assert.equal((await h.adapter.report(parent)).progress, null);
});

test("stop aborts a busy OpenCode session and refuses an idle one", async (t) => {
  const h = harness(t);
  const id = h.db.finished(h.cwd);
  const fake = await h.tui();
  await h.adapter.start();
  assert.match((await h.adapter.check({ kind: "stop", itemId: id })) ?? "", /isn't running/);
  assert.equal((await h.adapter.execute({ kind: "stop", itemId: id }, "stop-idle")).ok, false);

  fake.state.status = { [id]: { type: "busy" } };
  await h.adapter.list();
  assert.equal(await h.adapter.check({ kind: "stop", itemId: id }), null);
  assert.deepEqual(await h.adapter.execute({ kind: "stop", itemId: id }, "stop-busy"), { ok: true });
  assert.equal(fake.writes().at(-1)?.path, `/session/${id}/abort`);
  assert.equal((await h.adapter.list())[0]!.status, "completed");
});

/** Freezes this process for `ms` in a file's callback, as a slow disk or a sleeping computer does: its timers then run before it reads its sockets. */
const freeze = (ms: number) => readFile(import.meta.filename, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));

test("a reply that came while this process was frozen past the timeout is read, a long one whole; one that never comes still times out", async (t) => {
  // Its own process, so it answers meanwhile: at once, with as many KB as asked, or never.
  const server = spawn(NODE, ["-e", `require("node:http").createServer((q, r) => { if (q.url !== "/never") setTimeout(() => r.end(JSON.stringify("x".repeat(1024 * q.url.slice(1)))), 30); })
    .listen(0, "127.0.0.1", function () { console.log(this.address().port); })`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { server.kill(); });
  const port = await new Promise((r) => server.stdout.once("data", r));
  const ep = { via: "port", kind: "tui", pid: 1, url: `http://127.0.0.1:${String(port).trim()}`, directory: null, sessions: {}, startedAt: 0 } as const;
  for (const kb of [1, 8000]) {
    const reply = call(ep, "GET", `/${kb}`, { timeoutMs: 300 });
    setTimeout(() => freeze(700), 25);
    assert.equal((await reply).body.length, kb * 1024);
  }
  const never = call(ep, "GET", "/never", { timeoutMs: 300 });
  setTimeout(() => freeze(700), 25);
  await assert.rejects(never, /timed out/);
});

test("no call goes out on a connection kept from the last, which OpenCode may be closing: it would be lost, and a send's outcome unknown", async (t) => {
  // Closes a kept connection just as it's used again, as a server whose idle time runs out then does.
  const taken: string[] = [];
  const server = createServer((c) => {
    let used = false;
    c.on("error", () => {});
    c.on("data", (d) => {
      if (used) return void c.destroy();
      used = true; taken.push(String(d).split(" ", 1)[0]!);
      c.write("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: keep-alive\r\n\r\ntrue");
    });
  });
  const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port)));
  t.after(() => { server.close(); });
  const ep = { via: "port", kind: "tui", pid: 1, url: `http://127.0.0.1:${port}`, directory: null, sessions: {}, startedAt: 0 } as const;
  for (const method of ["GET", "GET", "POST"]) {
    assert.equal((await call(ep, method, "/")).body, true);
    await pause(5); // Time for a connection to be kept.
  }
  assert.deepEqual(taken, ["GET", "GET", "POST"]);
});

test("a `ps` that ended while this process was frozen past its timeout is still read", { skip: WINDOWS && "no ps there" }, async (t) => {
  const h = harness(t), bin = join(h.root, "bin"), path = process.env.PATH;
  mkdirSync(bin); writeFileSync(join(bin, "ps"), `#!/bin/sh\nsleep 0.1\necho "${process.ppid} opencode ${h.cwd}"\n`); chmodSync(join(bin, "ps"), 0o755);
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${bin}:${path}`;
  const found = processes();
  setTimeout(() => freeze(3200), 25);
  assert.deepEqual((await found)?.map((p) => p.pid), [process.ppid]);
});

/** Makes a fake OpenCode hang: what it's asked from now on is kept in `open`, unanswered, until `resume`; `lost` leaves those unanswered for good. */
function hang(fake: Awaited<ReturnType<ReturnType<typeof harness>["tui"]>>) {
  const [answer] = fake.server.listeners("request") as ((req: IncomingMessage, res: ServerResponse) => void)[];
  const open: [IncomingMessage, ServerResponse][] = [];
  fake.server.removeAllListeners("request");
  fake.server.on("request", (req, res) => { open.push([req, res]); });
  return { open, resume: (lost = false) => {
    fake.server.removeAllListeners("request"); fake.server.on("request", answer!);
    if (!lost) for (const [req, res] of open) answer!(req, res);
  } };
}
const question = (id: string, sessionID: string) => ({ id, sessionID, questions: [{ question: "Which one?", header: "Pick", options: [{ label: "Alpha", description: "a" }, { label: "Beta", description: "b" }] }] });

test("an OpenCode that answers nothing is waited for once; other folders go on without it, and it counts as soon as it answers", async (t) => {
  const h = harness(t), other = join(h.root, "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  const here = h.db.finished(h.cwd), there = h.db.finished(other, "Pick one", "Asked.", { title: "There" });
  const good = await h.tui(h.cwd, 0), stuck = await h.tui(other, 1);
  stuck.state.questions = [question("que_1", there)];
  const status = async () => (await h.adapter.list()).find((i) => i.id === there)!.status;
  await h.adapter.start();
  assert.equal(await status(), "waiting");
  const held = hang(stuck);
  assert.equal(await status(), "completed", "waited for, then left out: only what the database says is known");
  await until(() => held.open.length === 4); // The scan's three questions, and the one left open.
  for (let i = 0; i < 5; i++) assert.equal(await status(), "completed");
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: there }, "settle"), { ok: true });
  assert.deepEqual(await h.adapter.execute(follow(here, "Carry on"), "here"), { ok: true });
  assert.equal(good.writes().length, 1);
  assert.equal(held.open.length, 4, "nothing more is asked of it, or waited for");
  // Back: its question is told of at once, with nothing listed.
  const urgent: string[] = [];
  h.adapter.watch((ids, now) => { if (now) urgent.push(...ids); });
  held.resume();
  await until(() => urgent.includes(there));
  assert.equal(await status(), "waiting");
  assert.deepEqual(await h.adapter.execute(follow(there, "Beta"), "answer"), { ok: true });
  assert.deepEqual(stuck.writes().map((w) => [w.path, w.body]), [["/question/que_1/reply", { answers: [["Beta"]] }]]);
});

test("a send or a stop always asks the silent OpenCode that has the session, by its folder or as one it ran, and never goes past it", async (t) => {
  const h = harness(t), other = join(h.root, "other"), third = join(h.root, "third");
  for (const d of [other, third]) mkdirSync(join(d, ".git"), { recursive: true });
  const mine = h.db.finished(other, "One", "Done.", { title: "Mine" }), ran = h.db.finished(third, "Two", "Done.", { title: "Ran" });
  const stuck = await h.tui(other, 1, { announce: { sessions: { [ran]: Date.now() } } });
  let held = hang(stuck);
  await h.adapter.start();
  for (const [id, act] of [[mine, follow(mine, "Go on")], [ran, follow(ran, "Go on")], [ran, { kind: "stop", itemId: ran }]] as [string, Action][]) {
    // It answers again, but the question left open to it is lost: only being asked again finds it.
    held.resume(true);
    if (act.kind === "stop") stuck.state.status = { [id]: { type: "busy" } };
    assert.deepEqual(await h.adapter.execute(act, `${act.kind}-${id}`), { ok: true });
    assert.equal(stuck.writes().at(-1)!.path, `/session/${id}/${act.kind === "stop" ? "abort" : "prompt_async"}`);
    held = hang(stuck);
    await h.adapter.list();
  }
  // Still silent: asked and waited for before each one, with today's answer.
  await until(() => held.open.length === 4);
  assert.match((await h.adapter.check({ kind: "stop", itemId: ran })) ?? "", /isn't running/);
  assert.equal(held.open.length, 7);
  assert.equal(h.serve.log().length, 0, "10 & 2's own server was never started for them");
});

test("two sends at once each wait for the silent OpenCode that has their own session", async (t) => {
  const h = harness(t), dirs = ["one", "two"].map((n) => join(h.root, n));
  const ids = dirs.map((d) => { mkdirSync(join(d, ".git"), { recursive: true }); return h.db.finished(d, "Go", "Done.", { title: d }); });
  const fakes = [await h.tui(dirs[0], 0), await h.tui(dirs[1], 1)], held = fakes.map(hang);
  await h.adapter.start();
  for (const f of held) f.resume(true);
  assert.deepEqual(await Promise.all(ids.map((id, i) => h.adapter.execute(follow(id, "Go on"), `k${i}`))), [{ ok: true }, { ok: true }]);
  assert.deepEqual(fakes.map((f) => f.writes().length), [1, 1]);
});

test("closing never waits for a silent OpenCode, and leaves no question open to it", async (t) => {
  const h = harness(t);
  h.db.finished(h.cwd);
  const held = hang(await h.tui());
  await h.adapter.start();
  await until(() => held.open.length === 4);
  const last = held.open.at(-1)![1];
  assert.equal(last.destroyed, false);
  await h.adapter.close();
  await until(() => last.destroyed);
});

test("an OpenCode suspended, resumed, suspended again and killed shows as it did each time, then and once its pid is another program's", { skip: WINDOWS && "no signals to suspend it with", timeout: 60_000 }, async (t) => {
  const h = harness(t), other = join(h.root, "other"), port = await freePort(), config = join(h.root, "tui.json"), log = join(h.root, "tui.log");
  mkdirSync(join(other, ".git"), { recursive: true });
  const there = h.db.finished(other);
  writeFileSync(config, JSON.stringify({ db: h.db.path, log, status: { [there]: { type: "busy" } } })); writeFileSync(log, "");
  const [bin, ...args] = nodeCommand(FAKE_OPENCODE);
  const tui = spawn(bin!, [...args, "serve", "--port", String(port)], { env: { ...process.env, FAKE_OPENCODE: config }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { tui.kill("SIGKILL"); });
  await new Promise((r) => tui.stdout!.once("data", r));
  writeFileSync(join(h.live, `${tui.pid}-0.json`), JSON.stringify({ v: 1, pid: tui.pid, kind: "tui", url: `http://127.0.0.1:${port}`, auth: "Bearer x", directory: other, startedAt: Date.now(), sessions: {} }));
  const status = async () => (await h.adapter.list())[0]!.status;
  await h.adapter.start();
  for (let round = 0; round < 2; round++) {
    assert.equal(await status(), "running");
    tui.kill("SIGSTOP");
    for (let i = 0; i < 3; i++) assert.equal(await status(), "completed");
    tui.kill("SIGCONT");
    await until(async () => await status() === "running");
  }
  tui.kill("SIGSTOP");
  assert.equal(await status(), "completed");
  tui.kill("SIGKILL");
  await new Promise((r) => tui.once("exit", r));
  assert.equal(await status(), "completed");
  // Its pid is another program's now, and nothing listens where it said.
  writeFileSync(join(h.live, `${tui.pid}-0.json`), JSON.stringify({ v: 1, pid: process.pid, kind: "tui", url: `http://127.0.0.1:${port}`, auth: "Bearer x", directory: other, startedAt: Date.now(), sessions: {} }));
  assert.equal(await status(), "completed");
  assert.equal(await h.adapter.check(follow(there, "x")), null);
});

test("a terminal on a port that answers nothing is asked for its health once, and is refused as unreachable until it answers", { skip: WINDOWS && "no ps there" }, async (t) => {
  const h = harness(t), bin = join(h.root, "bin"), other = join(h.root, "other");
  mkdirSync(bin); mkdirSync(other);
  const mine = h.db.finished(h.cwd);
  const fake = fakeOpenCode(h.db.path), port = await fake.listen(0), held = hang(fake), path = process.env.PATH;
  // A `ps` that knows only this one: what else runs on this computer is never looked at.
  writeFileSync(join(bin, "ps"), `#!/bin/sh\necho "${process.ppid} opencode ${h.cwd} --port ${port}"\n`); chmodSync(join(bin, "ps"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  const adapter = new OpenCodeAdapter({ ...h.options, scanProcesses: true });
  t.after(async () => { process.env.PATH = path; await adapter.close(); await fake.close(); });
  await adapter.start();
  for (let i = 0; i < 5; i++) assert.equal((await adapter.list()).length, 1);
  await until(() => held.open.length === 2);
  assert.deepEqual(held.open.map(([req]) => req.url), ["/global/health", "/global/health"], "once, and the question left open");
  assert.match((await adapter.check(follow(mine, "x"))) ?? "", /can't reach/);
  held.resume();
  await until(() => !adapter.refusals()[mine]);
  assert.deepEqual(await adapter.execute(follow(mine, "Go on"), "k"), { ok: true });
  assert.equal(fake.writes().length, 1);
});

/** Which sessions each scan reads the messages and parts of, from here on: "all", or their ids. */
function countReads(t: TestContext) {
  const all = StatementSync.prototype.all, reads: (string[] | "all")[] = [];
  t.mock.method(StatementSync.prototype, "all", function (this: any, ...args: any[]) {
    if (/AS p\s+FROM session s/.test(this.sourceSQL)) reads.push(args[2] ? "all" : JSON.parse(args[3]));
    return (all as any).apply(this, args);
  });
  return reads;
}

test("a report reads its own session's rows and no other's, and sees any edit or deletion there", async (t) => {
  const h = harness(t), at = Date.now() - 3600_000;
  const ids = [1, 2, 3].map((n) => h.db.finished(h.cwd, `Ask ${n}`, `Reply ${n}`, { title: `S${n}`, at: at - n }));
  await h.adapter.start();
  assert.equal((await h.adapter.list()).length, 3);
  const reads = countReads(t), id = ids[1]!;
  assert.equal((await h.adapter.report(id)).text, "Reply 2");
  // As a program can through OpenCode's server: an old part edited in place, moving no time of the session's.
  h.db.db.prepare(`UPDATE part SET data = json_set(data, '$.text', 'Edited'), time_updated = ? WHERE session_id = ? AND data LIKE '%Reply 2%'`).run(Date.now(), id);
  assert.equal((await h.adapter.report(id)).text, "Edited");
  assert.equal((await h.adapter.replies(id))[0]!.text, "Edited");
  h.db.db.prepare("DELETE FROM part WHERE session_id = ?").run(id); h.db.db.prepare("DELETE FROM message WHERE session_id = ?").run(id);
  assert.equal(await h.adapter.firstAsk(id), null);
  assert.ok(reads.length >= 4 && reads.every((l) => l !== "all" && l.length === 1 && l[0] === id), JSON.stringify(reads));
  h.db.db.prepare("UPDATE session SET time_archived = 1 WHERE id = ?").run(id);
  await assert.rejects(h.adapter.report(id), /isn't visible/);
  assert.equal((await h.adapter.list()).length, 2);
  assert.equal(reads.at(-1), "all", "a list reads them all");
});

test("a row rewritten with its time left as it was is told once its session is asked for five minutes after it was last read whole", async (t) => {
  let skew = 0;
  const h = harness(t, { defaultCache: true, now: () => Date.now() + skew }), adapter = h.adapter;
  const ids = [1, 2, 3].map((n) => h.db.finished(h.cwd, `Ask ${n}`, `Reply ${n}`)), [quiet, busy] = ids as [string, string];
  await adapter.start();
  // The first turn's reply.
  const rewrite = (id: string, text: string) => h.db.db.prepare(`UPDATE part SET data = json_set(data, '$.text', ?)
    WHERE id = (SELECT id FROM part WHERE session_id = ? AND json_extract(data, '$.text') IS NOT NULL ORDER BY id LIMIT 1 OFFSET 1)`).run(text, id);
  // Which sessions' parts are read, and whether all of them.
  const read: string[] = [], all = StatementSync.prototype.all;
  t.mock.method(StatementSync.prototype, "all", function (this: any, ...args: any[]) {
    if (/FROM part\s+WHERE session_id = \? AND time_updated >= \?/.test(this.sourceSQL)) read.push(`${ids.indexOf(args[0]) + 1}${args[1] ? "" : " whole"}`);
    return (all as any).apply(this, args);
  });

  // Nothing more is ever written in it, so not even its newest time changes. A list just before doesn't stand in for the read.
  rewrite(quiet, "Rewritten"); skew = 6 * 60_000;
  await adapter.list();
  assert.deepEqual(read, [], "a list reads no session again for its age");
  assert.equal((await adapter.report(quiet)).text, "Rewritten");
  await adapter.report(quiet); await adapter.replies(quiet);
  assert.deepEqual(read, ["1 whole"], "once, and no other session");
  // The clock set back an hour, past that read.
  rewrite(quiet, "Again"); skew -= 3600_000;
  assert.equal((await adapter.replies(quiet))[0]!.text, "Again");

  // One that's written all along has its rows kept, and each write read by its time.
  // Each a millisecond after the last: a fast computer writes two in one, which look like no change.
  let at = Date.now(); const write = async () => { h.db.user(busy, "And then?", { at: ++at }); await (adapter as any).scan(); };
  skew = 0; await adapter.report(busy); await write(); rewrite(busy, "Rewritten"); read.length = 0;
  for (let i = 0; i < 3; i++) { skew += 2 * 60_000; await write(); }
  assert.deepEqual(read, ["2", "2", "2"], "only what was written since");
  assert.equal((await adapter.report(busy)).text, "Rewritten");
  assert.deepEqual(read.slice(3), ["2 whole"]);
});

test("while OpenCode writes, all sessions are read every 3 s and only those with new rows in between; whatever that leaves out is told within 3 s, and there it ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const h = harness(t), adapter = h.adapter as any, old = Date.now() - 3 * 3600_000;
  const [a, b, c] = [1, 2, 3].map((n) => h.db.finished(h.cwd, `Ask ${n}`, `Reply ${n}`, { title: `S${n}`, at: old - n * 1000 })) as [string, string, string];
  t.mock.method(adapter, "watchPaths", () => {});
  await h.adapter.start();
  const told: string[] = [], reads = countReads(t);
  h.adapter.watch((ids) => { told.push(...ids); });
  const pass = async (ms: number) => { t.mock.timers.tick(ms); while (adapter.scanning) await adapter.scanning; };
  /** A file event, looked into 250 ms later. */
  const event = () => { adapter.schedule(); return pass(250); };
  h.db.user(a, "More", { at: Date.now() });
  await event(); assert.deepEqual([reads.splice(0), told.splice(0)], [[[a]], [a]]);
  // Edited in place, or renamed: no new row, so nothing yet, though the one with new rows is still read each time.
  h.db.db.prepare("UPDATE part SET data = json_set(data, '$.text', 'Edited'), time_updated = ? WHERE session_id = ? AND data LIKE '%Reply 2%'").run(Date.now(), b);
  h.db.db.prepare("UPDATE session SET title = 'Renamed' WHERE id = ?").run(c);
  await event(); await event(); assert.deepEqual([reads.splice(0), told.splice(0)], [[[a], [a]], []]);
  await pass(2249); assert.equal(reads.length, 0);
  await pass(1); assert.deepEqual([reads.splice(0), told.splice(0).sort()], [["all"], [b, c].sort()], "3 s after the last whole one");
  await pass(29_000); assert.equal(reads.length, 0, "and there it ends");
  // An event a while later reads them all itself. One a list has already seen to brings no more.
  await event(); assert.deepEqual(reads.splice(0), ["all"]);
  await event(); await pass(10); await h.adapter.list(); assert.equal(reads.splice(0).at(-1), "all");
  await pass(10_000); assert.equal(reads.length, 0);
  // Written to without a pause, 4 times a second for 21 s.
  for (let i = 0; i < 84; i++) await event();
  assert.equal(reads.filter((r) => r === "all").length, 7);
  assert.ok(reads.length <= 84 + 7, "one read a look, and the whole ones that fell due");
  // Who's running what has changed, or the newest row seen is gone (a restored database): it may be any session.
  await pass(10_000); await event(); const fake = await h.tui(); fake.state.status = { [b]: { type: "busy" } };
  reads.length = 0; await event(); assert.deepEqual(reads.splice(0), ["all"]);
  h.db.db.prepare("DELETE FROM part WHERE rowid = (SELECT max(rowid) FROM part)").run();
  await event(); assert.deepEqual(reads, ["all"]);
});

test("tables without row numbers, as another OpenCode could make them, are read whole each time", async (t) => {
  const h = harness(t), id = h.db.finished(h.cwd);
  const made = h.db.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'part'").get() as { sql: string };
  h.db.db.exec(`ALTER TABLE part RENAME TO was; ${made.sql} WITHOUT ROWID; INSERT INTO part SELECT * FROM was; DROP TABLE was`);
  await h.adapter.start();
  const looks = countReads(t);
  assert.equal((await h.adapter.list()).length, 1); assert.equal((await h.adapter.report(id)).text, "Added the lap counter.");
  h.db.user(id, "Another"); await (h.adapter as any).look();
  assert.equal((await h.adapter.list())[0]!.status, "idle");
  assert.ok(looks.length >= 4 && looks.every((l) => l === "all"));
});

test("reads share a listing of processes for 10 s; a check before a send takes its own, a terminal closed since is gone at once, and a listing that fails isn't kept", { skip: WINDOWS && "no ps there" }, async (t) => {
  const h = harness(t), bin = join(h.root, "bin"), calls = join(h.root, "calls"), path = process.env.PATH, id = h.db.finished(h.cwd);
  const terminal = spawn(NODE, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); t.after(() => { terminal.kill("SIGKILL"); });
  mkdirSync(bin); writeFileSync(calls, "");
  const ps = (does: string) => { writeFileSync(join(bin, "ps"), `#!/bin/sh\necho x >> "${calls}"\n${does}\n`); chmodSync(join(bin, "ps"), 0o755); };
  const count = () => readFileSync(calls, "utf8").length / 2, shown = `echo "${terminal.pid} opencode ${h.cwd}"`;
  ps("exit 1"); process.env.PATH = `${bin}:${path}`;
  const adapter = new OpenCodeAdapter({ ...h.options, scanProcesses: true });
  t.after(async () => { process.env.PATH = path; await adapter.close(); });
  await adapter.start(); await adapter.list(); assert.equal(count(), 2, "one that failed is asked again");
  ps(shown);
  for (let i = 0; i < 4; i++) { await adapter.list(); await adapter.report(id); }
  assert.equal(count(), 3);
  assert.match(adapter.refusals()[id]!.follow_up!, /can't reach/);
  assert.match((await adapter.check(follow(id, "x"))) ?? "", /can't reach/); assert.equal(count(), 4);
  terminal.kill("SIGKILL"); await new Promise((r) => terminal.once("exit", r));
  await adapter.list(); assert.deepEqual(adapter.refusals(), {}); assert.equal(count(), 4);
});

test("OpenCode 2 starts and interrupts Driver's own turn, leaving other sessions alone", async (t) => {
  const h = harness(t, { v2: true, policy: { maxRuntimeMode: "full-access" } });
  h.db.project(h.cwd);
  h.db.db.exec(`
    DROP TABLE part; DROP TABLE message; DROP TABLE session;
    CREATE TABLE session_v2(id,project_id,directory,title,agent,time_created,time_updated,version,parent_id,time_archived);
    CREATE TABLE session_message(id,session_id,type,seq,time_created,time_updated,data);
    CREATE TABLE session_part(session_id,message_id,ordinal,type,time_updated,data);`);
  h.db.db.prepare("INSERT INTO session_v2 VALUES ('ses_other','p',?,'other','build',?,?,'2.6.4',NULL,NULL)").run(h.cwd, Date.now(), Date.now());
  await h.adapter.start();
  assert.deepEqual(await h.adapter.list(), []);
  const placeId = h.adapter.places()[0]!.id;
  const profile: LaunchProfile = { name: "Build", workspace: "root", runtimeMode: "full-access", interactionMode: "default" };
  const action: Action = { kind: "start_work", placeId, profile, title: "Laps", message: "Add a lap counter" };
  assert.match(await h.adapter.check({ ...action, profile: { ...profile, runtimeMode: "auto" } }) ?? "", /can't enforce/);
  assert.deepEqual(await h.adapter.execute(action, "start"), { ok: true, itemId: "ses_test" });
  assert.deepEqual((await h.adapter.list()).map((w) => [w.title, w.status]), [["Laps", "running"]]);
  assert.equal((await h.adapter.report("ses_test")).progress, "partial");
  const stop: Action = { kind: "stop", itemId: "ses_test" };
  assert.deepEqual(await h.adapter.execute(stop, "stop"), { ok: true });
  assert.deepEqual(await h.adapter.execute(stop, "stop"), { ok: true });
  assert.match(await h.adapter.check(stop) ?? "", /isn't running/);
  assert.equal((await h.adapter.list())[0]?.status, "cancelled");
  assert.deepEqual(await h.adapter.replies("ses_test"), []);
  assert.equal(h.serve.log().filter((l) => l.path.endsWith("/interrupt")).length, 1);
  h.policy.maxRuntimeMode = "auto";
  assert.match(await h.adapter.check(follow("ses_test", "again")) ?? "", /more than/);
  // Three more turns, as OpenCode 2 keeps them.
  const said = h.db.db.prepare("INSERT INTO session_message VALUES (?,'ses_test',?,?,?,?,?)"), part = h.db.db.prepare("INSERT INTO session_part VALUES ('ses_test',?,0,'text',?,?)"), now = Date.now();
  for (const n of [1, 2, 3]) {
    const at = now + n * 1234;
    said.run(`msg_u${n}`, "user", 1000 + n * 2, at, at, JSON.stringify({ text: `Ask ${n}` }));
    said.run(`msg_a${n}`, "assistant", 1001 + n * 2, at, at + 100, JSON.stringify({ finish: "stop", time: { completed: at + 100 } })); part.run(`msg_a${n}`, at + 100, JSON.stringify({ text: `Reply ${n}` }));
  }
  await countsEarlier(h.adapter, "ses_test", 2);
});

test("receipts: only the turn's own parts are looked at, and only a check's output is taken", (t) => {
  const h = harness(t);
  const id = h.db.session({ directory: h.cwd, title: "Long" });
  const turn = (words: string, exit: number) => {
    const u = h.db.user(id, words), step = h.db.assistant(id, u, { finish: "tool-calls" });
    h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "cat big.log" }, output: "NOISE".repeat(1000), metadata: { exit: 0 } });
    h.db.tool(id, step.id, "read", { status: "completed", input: { filePath: "/x" }, output: "NOISE" });
    h.db.tool(id, step.id, "bash", { status: "completed", input: { command: "go test ./..." }, output: exit ? "FAIL\tpkg\t0.01s\n" : "ok", metadata: { exit } });
    return u;
  };
  turn("Earlier", 1);
  const last = turn("Fix it", 0);
  let read = ""; const sql: string[] = [];
  const all = StatementSync.prototype.all, get = StatementSync.prototype.get, prepare = DatabaseSync.prototype.prepare;
  t.mock.method(StatementSync.prototype, "all", function (this: StatementSync, ...a: any[]) { const r = all.apply(this, a as any); read += JSON.stringify(r); return r; });
  t.mock.method(StatementSync.prototype, "get", function (this: StatementSync, ...a: any[]) { const r = get.apply(this, a as any); read += JSON.stringify(r); return r; });
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, q: string) { sql.push(q); return prepare.call(this, q); });
  const steps = withDb(h.db.path, (db) => runSteps(db, id, last));
  t.mock.restoreAll();
  assert.deepEqual(steps.map((s) => s === "edit" ? s : [s.label, s.ok]), [["go test", true]]);
  assert.doesNotMatch(read, /NOISE/);
  const parts = sql.find((q) => /FROM message m|FROM part p/.test(q))!;
  const plan = (h.db.db.prepare(`EXPLAIN QUERY PLAN ${parts}`).all(id, last) as { detail: string }[]).map((r) => r.detail).join("; ");
  assert.match(plan, /p USING INDEX part_message_id_id_idx/, plan);
});

// What a terminal does is told as it changes, with the cache a host has (the tests above have none). Nothing here lists
// or reads by itself, which would look again: only the adapter's own looks count. Without them the next is the 30 s
// rescan, so the wait can be long enough for a slow machine.
const TOLD_MS = 12_000;
/** Makes `change` just as `wait` ms have passed since OpenCode was last asked, and waits until a listener finds `ok`. */
async function tells(h: ReturnType<typeof harness>, id: string, what: string, wait: number, change: () => unknown, ok: (i: WorkItem) => boolean) {
  await h.adapter.check({ kind: "settle", itemId: id }); // Asks it now; settles nothing.
  await pause(wait);
  let found = false;
  const stop = h.adapter.watch(() => { void h.adapter.list().then((items) => { found ||= items.some((i) => i.id === id && ok(i)); }); });
  await change();
  try { await until(() => found, TOLD_MS); } catch { assert.fail(`${what}, ${wait} ms after OpenCode was asked, was never told`); } finally { stop(); }
}
const asks = (fake: { seen: { path: string }[] }) => fake.seen.filter((s) => s.path === "/session/status").length;
const QUESTION = (id: string) => ({ id: `que_${id}`, sessionID: id, questions: [{ question: "Which?", header: "Which", options: [{ label: "A", description: "" }] }] });

test("a turn's start, its end, an error, a question and a permission are told at once, however lately OpenCode was asked", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd), fake = await h.tui();
  await h.adapter.start(); await until(() => fake.streams.size === 1);
  const busy = () => { fake.state.status = { [id]: { type: "busy" } }; fake.say("session.status"); };
  const running = (i: WorkItem) => i.status === "running", done = (i: WorkItem) => i.status === "completed";
  await tells(h, id, "a turn's start", 0, busy, running);
  await tells(h, id, "its end", 300, () => { fake.state.status = {}; fake.say("session.idle"); }, done);
  await tells(h, id, "a second turn's start", 600, busy, running);
  await tells(h, id, "a question", 100, () => { fake.state.questions = [QUESTION(id)]; fake.say("question.asked"); }, (i) => i.questionKind === "input");
  await tells(h, id, "its answer", 500, () => { fake.state.questions = []; fake.say("question.replied"); }, running);
  await tells(h, id, "a permission", 200, () => { fake.state.permissions = [{ id: "per_1", sessionID: id, permission: "bash", patterns: ["ls"], metadata: {} }]; fake.say("permission.asked"); }, (i) => i.questionKind === "approval");
  await tells(h, id, "an error", 400, () => { fake.state.permissions = []; fake.state.status = {}; fake.say("session.error"); }, done);
});

test("a terminal killed mid-turn is told at once, from its event stream's end", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd), fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  await h.adapter.start(); await until(() => fake.streams.size === 1);
  assert.equal((await h.adapter.list())[0]!.status, "running");
  await tells(h, id, "its end", 200, () => fake.close(), (i) => i.status === "completed");
});

test("a change that comes while OpenCode is being asked is told, not lost with the answer from before it", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd), fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  await h.adapter.start(); await until(() => fake.streams.size === 1);
  await tells(h, id, "its end", 0, async () => {
    let answer = () => {}; fake.state.hold = new Promise((r) => { answer = r; });
    const before = asks(fake), check = h.adapter.check({ kind: "settle", itemId: id });
    await until(() => asks(fake) > before);
    fake.state.status = {}; fake.say("session.idle");
    await pause(400); // The look it starts comes meanwhile, and waits for the one that's asking.
    fake.state.hold = null; answer(); await check;
  }, (i) => i.status === "completed");
});

test("news OpenCode sent no event of is told once its last answer is a second old, and then it's left alone", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd), other = h.db.finished(h.cwd), fake = await h.tui();
  await h.adapter.start(); await until(() => fake.streams.size === 1);
  // A write in the database starts a look that goes by the answer from just before.
  await tells(h, id, "a turn's start", 0, () => { fake.state.status = { [id]: { type: "busy" } }; h.db.user(other, "Hello"); }, (i) => i.status === "running");
  const second = await h.tui(h.cwd, 1); second.state.status = { [other]: { type: "busy" } };
  await until(() => second.streams.size === 1, TOLD_MS); // Its announcement did the same.
  // What was still to be looked at is, and then nothing is asked: a look that led to the next would come within 2 s.
  let n = asks(fake), since = Date.now();
  await until(() => { if (asks(fake) !== n) { n = asks(fake); since = Date.now(); } return Date.now() - since > 2500; }, TOLD_MS);
});

test("a streaming reply has OpenCode asked at most once a second, and its end is still told", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd), fake = await h.tui();
  fake.state.status = { [id]: { type: "busy" } };
  await h.adapter.start(); await until(() => fake.streams.size === 1);
  await pause(1100);
  const from = asks(fake), at = Date.now(), u = h.db.user(id, "Go on");
  while (Date.now() - at < 3500) { h.db.assistant(id, u, { text: "More" }); fake.say("message.updated"); fake.say("message.part.updated"); await pause(20); }
  const n = asks(fake) - from, most = Math.floor((Date.now() - at) / 1000) + 1;
  assert.ok(n >= 1 && n <= most, `asked ${n} times, at most ${most}`);
  await tells(h, id, "its end", 50, () => { h.db.assistant(id, u, { text: "Done" }); fake.state.status = {}; fake.say("session.idle"); }, (i) => i.status === "completed");
});

test("10 & 2's own server: a turn's start, a question and its end are told at once too", async (t) => {
  const h = harness(t, { defaultCache: true }), id = h.db.finished(h.cwd);
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(id, "More"), "own-news"), { ok: true });
  await h.adapter.check({ kind: "settle", itemId: id });
  await until(() => h.serve.log().some((l) => l.path === "/global/event"));
  const status = { [id]: { type: "busy" } };
  await tells(h, id, "a turn's start", 0, () => h.serve.script({ status, say: "session.status" }), (i) => i.status === "running");
  await tells(h, id, "a question", 300, () => h.serve.script({ status, questions: [QUESTION(id)], say: "question.asked" }), (i) => i.pendingQuestion);
  await tells(h, id, "its end", 100, () => h.serve.script({ say: "session.idle" }), (i) => i.status === "completed");
});
