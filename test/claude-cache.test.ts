// What the transcripts were parsed to, kept for the next process (src/claude/cache.ts). Each test counts the records
// parsed (`Transcript.apply`), not time, and compares with an adapter that has no cache to read.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ClaudeAdapter } from "../src/claude/adapter.ts";
import { Transcript } from "../src/claude/transcript.ts";
import type { Policy } from "../src/policy.ts";
import { harness } from "./fixtures/claude/helpers.ts";
import { assertPrivate, NODE, WINDOWS } from "./fixtures/platform.ts";

type Harness = ReturnType<typeof harness>;
type File = ReturnType<Harness["transcript"]>;
const file = (h: Harness) => join(h.options.stateDir, "transcripts.db");
const setup = (t: TestContext) => harness(t, { adapter: { listenHooks: false } });
let at = Date.now() - 3_600_000;
/** One finished run, a second after the last: a prompt, a test run and the reply. */
function run(f: File, n: number | string) {
  const timestamp = new Date(at += 1000).toISOString();
  f.append({ timestamp, type: "user", uuid: `prompt-${n}`, promptId: `turn-${n}`, promptSource: "typed", entrypoint: "cli", permissionMode: "default", message: { content: `ASK_${n}` } });
  f.append({ timestamp, type: "assistant", uuid: `call-${n}`, message: { content: [{ type: "tool_use", id: `tool-${n}`, name: "Bash", input: { command: "npm test" } }], stop_reason: "tool_use" } });
  f.append({ timestamp, type: "user", uuid: `result-${n}`, message: { content: [{ type: "tool_result", tool_use_id: `tool-${n}`, is_error: false, content: "3 passed" }] } });
  f.append({ timestamp, type: "assistant", uuid: `reply-${n}`, message: { content: [{ type: "text", text: `REPLY_${n}` }], stop_reason: "end_turn" } });
}
const RECORDS = 4;
/** Runs `use` on a new adapter, as a one-shot call does, and says how many records it parsed. */
async function once<T>(t: TestContext, h: Harness, use: (a: ClaudeAdapter) => Promise<T>, options: object = {}): Promise<{ parsed: number; value: T }> {
  const apply = t.mock.method(Transcript.prototype, "apply"), a = new ClaudeAdapter({ ...h.options, ...options });
  try { await a.start(); const value = await use(a); return { parsed: apply.mock.callCount(), value }; }
  finally { await a.close(); apply.mock.restore(); }
}
const list = (a: ClaudeAdapter) => a.list();
/** Everything an adapter says of its sessions. */
async function all(a: ClaudeAdapter) {
  const out = [];
  for (const i of await a.list()) out.push([i, await a.report(i.id), await a.firstAsk(i.id), a.personWrites(i.id), a.docContext(i.id), await a.replies(i.id), await a.report(i.id)]);
  return JSON.parse(JSON.stringify(out));
}
/** The next process says just what one without a cache says. */
async function same(t: TestContext, h: Harness, options: object = {}) {
  const fresh = join(h.root, randomUUID());
  assert.deepEqual((await once(t, h, all, options)).value, (await once(t, h, all, { ...options, stateDir: fresh })).value);
}
function rows(h: Harness): { path: string; body: string }[] {
  const db = new DatabaseSync(file(h));
  try { return db.prepare("SELECT path, body FROM transcripts").all() as { path: string; body: string }[]; } finally { db.close(); }
}

test("the next process parses only what was added, and says the same", async (t) => {
  const h = setup(t), f = h.transcript(), other = h.transcript();
  for (const n of [1, 2, 3]) run(f, n);
  run(other, 1);
  assert.equal((await once(t, h, list)).parsed, 4 * RECORDS);
  assert.equal((await once(t, h, list)).parsed, 0);
  run(f, 4);
  const { parsed, value } = await once(t, h, (a) => a.report(f.id));
  assert.equal(parsed, RECORDS); assert.equal(value.text, "REPLY_4"); assert.equal(value.checks?.tests?.ok, true);
  assert.equal((await once(t, h, list)).parsed, 0, "the call that read them kept them as it closed");
  // A line still being written is parsed once it's whole, wherever it was cut.
  const line = JSON.stringify({ type: "assistant", version: "2.1.310", uuid: "late", timestamp: new Date(at += 1000).toISOString(), message: { content: [{ type: "text", text: "LATE 🦆" }], stop_reason: "end_turn" } }) + "\n";
  const bytes = Buffer.from(line), cut = bytes.indexOf(Buffer.from("🦆")) + 2;
  writeFileSync(f.path, bytes.subarray(0, cut), { flag: "a" });
  assert.equal((await once(t, h, list)).parsed, 0);
  writeFileSync(f.path, bytes.subarray(cut), { flag: "a" });
  assert.equal((await once(t, h, (a) => a.report(f.id))).value.text, "LATE 🦆");
  await same(t, h);
});

test("only the latest reply's words are kept; the older ones are read from the transcript when asked for", async (t) => {
  const h = setup(t), f = h.transcript(), other = h.transcript();
  for (const n of [1, 2, 3]) run(f, n);
  run(other, "other");
  await once(t, h, list);
  assertPrivate(file(h));
  assertPrivate(h.options.stateDir, 0o700);
  const kept = rows(h).find((r) => r.path === f.path)!.body;
  assert.match(kept, /REPLY_3/); assert.match(kept, /ASK_1/, "the first ask");
  assert.doesNotMatch(kept, /REPLY_[12]|ASK_[23]/);
  const { parsed, value } = await once(t, h, (a) => a.replies(f.id));
  assert.deepEqual(value.map((r) => [r.text, r.prompt]), [["REPLY_3", "ASK_3"], ["REPLY_2", "ASK_2"], ["REPLY_1", "ASK_1"]]);
  assert.equal(parsed, 3 * RECORDS, "that transcript alone, once");
});

test("a transcript that changed other than by growing is parsed from its start", async (t) => {
  const h = setup(t), f = h.transcript();
  for (const n of [1, 2, 3]) run(f, n);
  const changes: [string, () => void][] = [
    ["cut short", () => truncateSync(f.path, 700)],
    ["replaced by a longer file", () => {
      const text = readFileSync(f.path, "utf8");
      writeFileSync(f.path + ".new", text.replaceAll("REPLY_", "OTHER_") + text); renameSync(f.path + ".new", f.path);
    }],
    ["rewritten in place, longer", () => { const text = readFileSync(f.path, "utf8"); writeFileSync(f.path, text.replace("ASK_1", "ASKED_1") + text); }],
    ["rewritten at the same size, its time put back", () => {
      const { atime, mtime } = statSync(f.path);
      writeFileSync(f.path, readFileSync(f.path, "utf8").replaceAll("REPLY_", "SWAP__")); utimesSync(f.path, atime, mtime);
    }],
  ];
  for (const [what, change] of changes) {
    await once(t, h, list);
    // Windows' clock for a file's times can be coarser than the time between two writes.
    if (WINDOWS) await new Promise((r) => setTimeout(r, 50));
    change();
    // One line is lost where the file was cut short.
    const lines = readFileSync(f.path, "utf8").split("\n").filter((l) => { try { return JSON.parse(l); } catch { return false; } }).length;
    assert.equal((await once(t, h, list)).parsed, lines, what);
    await same(t, h);
  }
});

test("other checks in the policy parse again, and other projects are judged again", async (t) => {
  const h = setup(t), f = h.transcript(), away = join(h.root, "away"); mkdirSync(join(away, ".git"), { recursive: true });
  const hidden = h.transcript(undefined, away);
  run(f, 1); run(hidden, 1);
  const policy: Policy = { ...h.policy, projects: "*" };
  assert.equal((await once(t, h, list, { policy })).value.length, 2);
  const { value } = await once(t, h, list);
  assert.deepEqual(value.map((i) => i.id), [f.id]);
  assert.deepEqual(rows(h).map((r) => r.path), [f.path], "a hidden session's row is gone");
  assert.equal((await once(t, h, list)).parsed, RECORDS, "the hidden one's first records, never f's");
  const checks: Policy = { ...h.policy, checks: { "npm test": "lint" } };
  assert.equal((await once(t, h, list, { policy: checks })).parsed, 2 * RECORDS);
  await same(t, h, { policy: checks });
});

test("a long session is judged by the folder its start was in, however far it was parsed before", async (t) => {
  const h = setup(t), f = h.transcript(), away = join(h.root, "away"); mkdirSync(join(away, ".git"), { recursive: true });
  const policy: Policy = { ...h.policy, projects: "*" }, fill = "x".repeat(200_000);
  run(f, 1);
  await once(t, h, list);
  // It works in the hidden folder as the first 512 KB end, then comes back.
  for (let n = 0; n < 4; n++) f.append({ type: "progress", cwd: away, fill });
  run(f, 2);
  assert.equal((await once(t, h, list)).value.length, 0, "a short session kept as listed is judged again once it's long");
  assert.equal((await once(t, h, list, { policy })).value.length, 1);
  assert.equal((await once(t, h, list)).value.length, 0);
  // The same when one process followed it all the way.
  const live = h.transcript(); run(live, 1);
  await once(t, h, async (a) => {
    await a.list();
    for (let n = 0; n < 4; n++) live.append({ type: "progress", cwd: away, fill });
    run(live, 2); await a.list();
  });
  assert.equal((await once(t, h, list)).value.length, 0);
});

test("sessions that are gone, archived, too old or T3's leave no row", async (t) => {
  const h = setup(t);
  const [stay, gone, archived, old, t3] = [1, 2, 3, 4, 5].map((n) => { const f = h.transcript(); run(f, n); return f; });
  await once(t, h, list);
  assert.equal(rows(h).length, 5);
  rmSync(gone!.path);
  t3!.append({ type: "user", isMeta: true, message: { content: "<t3_code_orchestration> x" } });
  const past = new Date(h.clock.now - 30 * 86_400_000); utimesSync(old!.path, past, past);
  await once(t, h, async (a) => { await a.execute({ kind: "archive", itemId: archived!.id }, "archive-1"); });
  assert.deepEqual(rows(h).map((r) => r.path), [stay!.path]);
  const bytes = Buffer.concat(["", "-wal"].map((end) => file(h) + end).filter((p) => existsSync(p)).map((p) => readFileSync(p)));
  assert.equal(bytes.includes("REPLY_3"), false, "nor its words in the file");
  assert.equal((await once(t, h, list)).parsed, RECORDS + 1, "an archived session isn't read at all, only T3's");
  await same(t, h);
});

test("a read of one session leaves the other sessions' rows for the next list, and still drops its own once archived", async (t) => {
  const h = setup(t), f = h.transcript(), other = h.transcript();
  run(f, 1); run(other, 2);
  assert.equal((await once(t, h, list)).parsed, 2 * RECORDS);
  const read = await once(t, h, (a) => a.report(f.id), { only: f.id });
  assert.equal(read.value.text, "REPLY_1"); assert.equal(read.parsed, 0);
  assert.equal((await once(t, h, list)).parsed, 0, "the read before it dropped nothing");
  await once(t, h, (a) => a.execute({ kind: "archive", itemId: f.id }, "gone"), { only: f.id });
  await once(t, h, list, { only: f.id });
  assert.deepEqual(rows(h).map((r) => r.path), [other.path]);
});

test("a cache that's corrupt, locked or can't be made is as if there were none", async (t) => {
  const h = setup(t), f = h.transcript(); run(f, 1); run(f, 2);
  const works = async (what: string) => { assert.equal((await once(t, h, (a) => a.report(f.id))).value.text, "REPLY_2", what); };
  const edit = (sql: string) => { const db = new DatabaseSync(file(h)); db.exec(sql); db.close(); };
  const damage: [string, () => void][] = [
    ["not a database", () => writeFileSync(file(h), "garbage".repeat(2000))],
    ["pages lost", () => { const bytes = readFileSync(file(h)); bytes.fill(0xff, 4096); writeFileSync(file(h), bytes); }],
    ["empty", () => writeFileSync(file(h), "")],
    ["a word changed", () => edit("UPDATE transcripts SET body=replace(body,'REPLY_2','REPLY_9')")],
    ["cut", () => edit("UPDATE transcripts SET body=substr(body,1,200)")],
    ["another version's", () => edit("UPDATE transcripts SET seal='other'")],
    ["another table", () => edit("DROP TABLE transcripts; CREATE TABLE transcripts (x)")],
  ];
  for (const [what, harm] of damage) {
    rmSync(file(h), { force: true });
    await works("before: " + what); harm(); await works(what);
  }
  rmSync(file(h), { force: true });
  await works("new"); await works("kept");
  assert.equal((await once(t, h, list)).parsed, 0, "and it's used again after");
  const lock = new DatabaseSync(file(h));
  try { lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE"); run(f, 3); run(f, 2); await works("locked"); } finally { lock.close(); }
  for (const end of ["", "-wal", "-shm"]) rmSync(file(h) + end, { force: true });
  mkdirSync(file(h)); await works("a folder in its place"); rmSync(file(h), { recursive: true });
  if (WINDOWS || process.getuid?.() === 0) return;
  chmodSync(h.options.stateDir, 0o500);
  try { await works("a state folder that can't be written"); assert.equal(existsSync(file(h)), false); } finally { chmodSync(h.options.stateDir, 0o700); }
});

test("a host doesn't rewrite the cache on every scan while a session streams", async (t) => {
  const h = setup(t), f = h.transcript(); run(f, 1);
  const save = t.mock.method(Transcript.prototype, "save");
  await h.adapter.start();
  assert.equal(save.mock.callCount(), 1);
  for (let n = 2; n < 30; n++) { run(f, n); await h.adapter.list(); }
  assert.equal(save.mock.callCount(), 1, "little enough to parse again");
  f.append({ type: "progress", fill: "x".repeat(1100 * 1024) }); await h.adapter.list();
  assert.equal(save.mock.callCount(), 2);
  run(f, 30); await h.adapter.list(); await h.adapter.close();
  assert.equal(save.mock.callCount(), 3, "and what's left as it closes");
  save.mock.restore();
  assert.equal((await once(t, h, (a) => a.report(f.id))).parsed, 0);
});

test("processes that share the cache, one killed as it saves, all end right", async (t) => {
  const h = setup(t), files = Array.from({ length: 40 }, () => h.transcript());
  for (const f of files) for (const n of [1, 2, 3]) run(f, n);
  const script = join(h.root, "start.mjs");
  writeFileSync(script, `import { ClaudeAdapter } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../src/claude/adapter.ts")).href)};
    import { Transcript } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../src/claude/transcript.ts")).href)};
    const options = JSON.parse(process.argv[2]), save = Transcript.prototype.save; let n = 0;
    // Killed inside a save, with some transcripts already kept.
    if (process.argv[3]) Transcript.prototype.save = function () { if (++n === 20) process.kill(process.pid, "SIGKILL"); return save.call(this); };
    const a = new ClaudeAdapter({ ...options, log: () => {} });
    await a.start(); console.log((await a.list()).length); await a.close();`);
  const { log: _log, now: _now, ...options } = h.options;
  const start = (die = "") => new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(NODE, ["--no-warnings", script, JSON.stringify(options), die], { stdio: ["ignore", "pipe", "inherit"] });
    let out = ""; child.stdout.on("data", (b) => { out += b; }); child.on("close", (code) => done({ code, out: out.trim() }));
  });
  assert.notEqual((await start("die")).code, 0);
  assert.equal(rows(h).length, 19, "what it had parsed is kept");
  for (const f of files.slice(0, 5)) run(f, 4);
  assert.deepEqual(await Promise.all([start(), start(), start()]), Array(3).fill({ code: 0, out: "40" }));
  assert.equal((await once(t, h, list)).parsed, 0);
  await same(t, h);
});
