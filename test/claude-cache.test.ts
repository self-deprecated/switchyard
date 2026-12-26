// What the transcripts were parsed to, kept for the next process (src/claude/cache.ts). Each test counts the records
// parsed (`Transcript.apply`) and the bytes read, not time, and compares with an adapter that has no cache to read.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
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
/** Runs `use` on a new adapter, as a one-shot call does, and says how many records it parsed and bytes of transcripts it read. */
async function once<T>(t: TestContext, h: Harness, use: (a: ClaudeAdapter) => Promise<T>, options: object = {}): Promise<{ parsed: number; bytes: number; value: T }> {
  const apply = t.mock.method(Transcript.prototype, "apply"), a = new ClaudeAdapter({ ...h.options, ...options }), { readSync } = fs;
  let bytes = 0;
  fs.readSync = ((...args: Parameters<typeof readSync>) => { const n = readSync(...args); bytes += n; return n; }) as typeof readSync;
  syncBuiltinESMExports();
  try { await a.start(); const value = await use(a); return { parsed: apply.mock.callCount(), bytes, value }; }
  finally { await a.close(); apply.mock.restore(); fs.readSync = readSync; syncBuiltinESMExports(); }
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
/** Everything the cache's files hold. */
const atRest = (h: Harness) => Buffer.concat(["", "-wal"].map((end) => file(h) + end).filter((p) => existsSync(p)).map((p) => readFileSync(p)));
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

test("no words of a session are kept, only where they are: each is read from the transcript, and nothing else is", async (t) => {
  const h = setup(t), f = h.transcript(), hidden = h.transcript(undefined, join(h.root, "away"));
  mkdirSync(join(h.root, "away"));
  for (const n of [1, 2, 3]) run(f, n);
  run(hidden, "HIDDEN");
  // Words everywhere the reader takes them from, in a run that's still going.
  const say = (record: object) => f.append({ timestamp: new Date(at += 1000).toISOString(), ...record });
  const call = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
  say({ type: "ai-title", aiTitle: "SECRET title" });
  say({ type: "queue-operation", operation: "enqueue", content: "SECRET queued" });
  say({ type: "user", uuid: "p", promptId: "turn-4", promptSource: "typed", message: { content: "SECRET prompt" } });
  say({ type: "assistant", uuid: "a1", message: { content: [{ type: "text", text: "SECRET progress" }, call("w", "Write", { file_path: "/x/SECRET.md", content: "SECRET" }), call("b1", "Bash", { command: "npm test -- SECRET" })] } });
  say({ type: "user", uuid: "r1", message: { content: [{ type: "tool_result", tool_use_id: "b1", is_error: true, content: "Exit code 1\nSECRET 1 failed" }] } });
  say({ type: "assistant", uuid: "a2", message: { content: [call("b2", "Bash", { command: "npm -w SECRET test" })] } });
  say({ type: "assistant", uuid: "a3", message: { content: [call("q", "AskUserQuestion", { questions: [{ question: "SECRET question?", options: [{ label: "SECRET a" }, { label: "SECRET b" }] }] })] } });
  h.registry(f.id, "waiting");
  const cold = await once(t, h, async (a) => { await a.list(); return a.report(f.id); });
  assertPrivate(file(h)); assertPrivate(h.options.stateDir, 0o700);
  assert.doesNotMatch(atRest(h).toString("latin1"), /SECRET|ASK_|REPLY_|HIDDEN/);
  assert.equal(cold.value.text, "REPLY_3"); assert.match(cold.value.question!, /SECRET question\? Options: SECRET a/);
  const { parsed, bytes, value } = await once(t, h, async (a) => [await a.report(f.id), (await a.list())[0]!.title, await a.firstAsk(f.id), a.docContext(f.id)!.extraPaths, await a.replies(f.id)] as const);
  assert.deepEqual(value.slice(0, 4), [cold.value, "SECRET title", { ...value[2], text: "ASK_1" }, ["/x/SECRET.md"]]);
  assert.deepEqual(value[4].map((r) => [r.text, r.prompt]), [["REPLY_3", "ASK_3"], ["REPLY_2", "ASK_2"], ["REPLY_1", "ASK_1"]]);
  assert.equal(parsed, 0, "not one record is parsed again but those");
  assert.ok(bytes < statSync(f.path).size, `${bytes}`);
  await same(t, h);
  // What comes next in the run is told apart from what was restored as it would be without a restart: the queued prompt is
  // dated by its queueing, and the same failing command passing settles it.
  say({ type: "user", uuid: "r2", message: { content: [{ type: "tool_result", tool_use_id: "b2", is_error: false, content: "1 passed" }] } });
  say({ type: "assistant", uuid: "a4", message: { content: [call("b3", "Bash", { command: "npm test -- SECRET" })] } });
  say({ type: "user", uuid: "r3", message: { content: [{ type: "tool_result", tool_use_id: "b3", is_error: false, content: "1 passed" }] } });
  say({ type: "assistant", uuid: "a5", message: { content: [{ type: "text", text: "REPLY_4" }], stop_reason: "end_turn" } });
  say({ type: "user", uuid: "p5", promptId: "turn-5", promptSource: "queued", message: { content: "SECRET queued" } });
  await same(t, h);
});

test("an edit in what was parsed is seen though the file grew since, unless it's as long and says nothing 10 & 2 repeats", async (t) => {
  const h = setup(t), f = h.transcript(), fill = "x".repeat(100_000);
  run(f, 1);
  for (let n = 0; n < 30; n++) f.append({ type: "progress", n: 1000 + n, fill });
  run(f, 2);
  for (let n = 0; n < 5; n++) f.append({ type: "progress", n: 2000 + n, fill });
  const start = readFileSync(f.path, "utf8"), grown = async (text: string, use: (a: ClaudeAdapter) => Promise<unknown> = all) => {
    writeFileSync(f.path, start); rmSync(file(h), { force: true });
    await once(t, h, list);
    writeFileSync(f.path, text); run(f, 3);
    const got = await once(t, h, use), fresh = await once(t, h, use, { stateDir: join(h.root, randomUUID()) });
    assert.deepEqual(got.value, fresh.value);
    return got;
  };
  const { parsed, bytes } = await grown(start, list);
  assert.equal(parsed, RECORDS); assert.ok(bytes < 250_000, `${bytes} bytes read of ${start.length}`);
  // As long as it was, in a reply only asked for later; a word more, anywhere; and as long as it was, in a sampled block.
  await grown(start.replace("REPLY_1", "REPLY_9"));
  await grown(start.replace("ASK_2", "ASK_9"), (a) => a.replies(f.id));
  // Another reply in one's place: its words with the other's id would be a reply nobody gave.
  await grown(start.replace("reply-2", "reply-7").replace("REPLY_2", "REPLY_7"), (a) => a.replies(f.id));
  await grown(start.replace('"n":1003', '"n":10033'));
  const block = Math.floor(9 * (start.length - 4096) / 17) + 100;
  assert.ok((await grown(start.slice(0, block) + "y" + start.slice(block + 1), list)).parsed > RECORDS);
});

test("a transcript that isn't listed is remembered as that, and judged again", async (t) => {
  const h = setup(t), away = join(h.root, "away"), big = "x".repeat(200_000); mkdirSync(join(away, ".git"), { recursive: true });
  const [listed, t3, late, sdk, old, side, hidden] = Array.from({ length: 7 }, (_, n) => h.transcript(undefined, n === 6 ? away : h.cwd));
  const more = (f: File) => { for (let n = 0; n < 4; n++) f.append({ type: "progress", big }); };
  const mark = { type: "user", isMeta: true, message: { content: "<t3_code_orchestration> x" } };
  run(listed!, 1);
  t3!.append(mark); run(t3!, 2); more(t3!);
  run(late!, 3); more(late!); late!.append(mark);
  sdk!.append({ type: "user", entrypoint: "sdk-ts", message: { content: "APP" } }); more(sdk!);
  const month = new Date(h.clock.now - 30 * 86_400_000).toISOString();
  old!.append({ type: "user", timestamp: month, message: { content: "OLD" } }); for (let n = 0; n < 4; n++) old!.append({ type: "progress", timestamp: month, big });
  side!.append({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "SIDE" }] } });
  run(hidden!, 7); more(hidden!);
  const ids = async (options: object = {}) => { const { value, ...rest } = await once(t, h, list, options); return { ...rest, ids: value.map((i) => i.id).sort() }; };
  assert.deepEqual((await ids()).ids, [listed!.id]);
  assert.equal(rows(h).length, 7);
  assert.doesNotMatch(atRest(h).toString("latin1"), /APP|OLD|SIDE|t3_code|REPLY|ASK/);
  for (const r of rows(h)) if (![listed, old].some((f) => f!.path === r.path)) assert.doesNotMatch(r.body, /"(past|firstAt|writes|from)"/, "only why it's left out");
  const again = await ids();
  assert.deepEqual(again.ids, [listed!.id]); assert.equal(again.parsed, 0);
  assert.ok(again.bytes < 5000, `${again.bytes} bytes, of the listed one`);
  // More of them is told from its first records or read on from where it was, never from the start.
  for (const f of [t3!, late!, sdk!]) f.append({ type: "progress", more: true });
  const grown = await ids(); assert.deepEqual(grown.ids, [listed!.id]);
  assert.equal(grown.parsed, 1, "the late one's new record"); assert.ok(grown.bytes < 4 * 72 * 1024 * 2, `${grown.bytes}`);
  // Another policy, a run of Driver's own, and a file that's another one now.
  assert.deepEqual((await ids({ policy: { ...h.policy, projects: "*" } })).ids, [listed!.id, hidden!.id].sort());
  assert.deepEqual((await ids()).ids, [listed!.id]);
  await once(t, h, async (a) => { (a as any).store.markStarted(sdk!.id); });
  run(side!, 8); writeFileSync(late!.path, ""); run(late!, 9);
  assert.deepEqual((await ids()).ids, [listed!.id, sdk!.id, side!.id, late!.id].sort());
  await same(t, h);
});

test("a first start lets other work run between transcripts, lists nothing until it has them all, and stops when closed", async (t) => {
  const h = setup(t);
  for (let n = 0; n < 12; n++) run(h.transcript(), n);
  // Every look at the clock is 30 ms after the last, as if each transcript took that long.
  let now = 0, turns = 0, early = 0, done = false;
  t.mock.method(performance, "now", () => now += 30);
  const a = new ClaudeAdapter(h.options), opened = t.mock.method(a as any, "open");
  const others = () => { if (done) return; if (opened.mock.callCount()) turns++; if (!a.isLoaded && (a as any).rows.size) early++; setImmediate(others); };
  setImmediate(others);
  try { await a.start(); assert.equal((await a.list()).length, 12); } finally { done = true; await a.close(); }
  assert.ok(turns >= 10, `${turns}`); assert.equal(early, 0);
  const b = new ClaudeAdapter({ ...h.options, stateDir: join(h.root, "other") }), reads = t.mock.method(b as any, "open");
  const starting = b.start();
  while (reads.mock.callCount() < 3) await new Promise((r) => setImmediate(r));
  await b.close();
  await assert.rejects(starting, /closed/); assert.ok(reads.mock.callCount() < 12);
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
  assert.doesNotMatch(rows(h).find((r) => r.path === hidden.path)!.body, /"(past|firstAt|writes|from)"/, "of a hidden session, only its folder");
  assert.equal((await once(t, h, list)).parsed, 0);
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

test("sessions that are gone, archived or too old leave no row", async (t) => {
  const h = setup(t);
  const [stay, gone, archived, old, t3] = [1, 2, 3, 4, 5].map((n) => { const f = h.transcript(); run(f, n); return f; });
  await once(t, h, list);
  assert.equal(rows(h).length, 5);
  rmSync(gone!.path);
  t3!.append({ type: "user", isMeta: true, message: { content: "<t3_code_orchestration> x" } });
  const past = new Date(h.clock.now - 30 * 86_400_000); utimesSync(old!.path, past, past);
  await once(t, h, async (a) => { await a.execute({ kind: "archive", itemId: archived!.id }, "archive-1"); });
  assert.deepEqual(rows(h).map((r) => r.path).sort(), [stay!.path, t3!.path].sort());
  assert.equal((await once(t, h, list)).parsed, 0, "an archived session isn't read at all");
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
    ["a word changed", () => edit("UPDATE transcripts SET body=replace(body,'reply-2','reply-9')")],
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
  // Its folders as if nothing had been made in them lately: a full scan, which saves, looks at new ones again.
  const old = new Date(Date.now() - 60_000);
  for (const folder of [dirname(f.path), dirname(dirname(f.path))]) utimesSync(folder, old, old);
  const save = t.mock.method(Transcript.prototype, "save");
  await h.adapter.start();
  assert.equal(save.mock.callCount(), 1);
  for (let n = 2; n < 30; n++) { run(f, n); await h.adapter.list(); }
  assert.equal(save.mock.callCount(), 1, "little enough to parse again");
  // Reads and file events save nothing: the full scan every 30 s does. A crash before it has the next start parse again
  // what was written since, a few ms of work.
  f.append({ type: "progress", fill: "x".repeat(1100 * 1024) }); await h.adapter.list(); assert.equal(save.mock.callCount(), 1);
  (h.adapter as any).scan();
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

test("a transcript rewritten in place, longer, at any step is right after a restart, as is one that grew past half a line", async (t) => {
  const h = setup(t), T3 = "<t3_code_orchestration> x", steps = 6;
  let n = 0;
  const line = (words: string, record: object = {}) => JSON.stringify({ type: "assistant", version: "2.1.310", cwd: h.cwd, timestamp: new Date(at += 1000).toISOString(), uuid: `u${++n}`, message: { content: [{ type: "text", text: `${words} ${n}` }], stop_reason: "end_turn" }, ...record }) + "\n";
  const turn = () => line("", { type: "user", promptSource: "typed", promptId: `p${n}`, message: { content: `ask ${n}` } }) + line("OLD");
  // What each starts with, and what it ends in at every look: nothing, half a line, or half of one longer than a block.
  const starts: Record<string, () => string> = { empty: () => "", "a turn": turn, "T3's": () => line("", { type: "user", isMeta: true, message: { content: T3 } }) + turn(), big: () => turn() + line("x".repeat(100_000)) };
  const ends: Record<string, () => string> = { "whole lines": () => "", "half a line": () => line("OLD"), "a long half line": () => line("OLD " + "y".repeat(12_000)) };
  // How it's rewritten: `first` is what the first start read, `now` what's there, `half` the line it ends in the start of.
  type Was = { first: string; now: string; half: string };
  const ways: Record<string, (was: Was) => string> = {
    grown: ({ now, half }) => now + (half ? half.slice(half.length / 2) : "") + turn(),
    "all of it": ({ now }) => { let text = turn(); while (text.length <= now.length) text += line("NEW " + "z".repeat(now.length / 4)); return text + turn(); },
    "made T3's": ({ now }) => line("", { type: "user", isMeta: true, message: { content: T3 + "z".repeat(now.length) } }) + turn(),
    "after its first part": ({ first, now }) => first.slice(0, first.lastIndexOf("\n") + 1) + line("NEW " + "z".repeat(now.length)) + turn(),
    "but for its half line": ({ now, half }) => now.replace(/OLD \d/g, (w) => w.replace("OLD", "NEW")) + (half ? half.slice(half.length / 2) : "") + turn(),
  };
  const files = Object.entries(starts).flatMap(([s, start]) => Object.entries(ends).flatMap(([e, end]) => Object.entries(ways).flatMap(([w, way]) =>
    Array.from({ length: steps }, (_, step) => { const f = h.transcript(), half = end(), first = start() + half.slice(0, half.length / 2); writeFileSync(f.path, first); return { name: `${s}, ${e}, ${w}, at step ${step}`, f, end, way, step, was: { first, now: first, half } }; }))));
  /** What one process and the next do; before each, every transcript grows, and those whose step it is are rewritten. */
  const change = (step: number) => { for (const { f, end, way, step: when, was } of files) {
    if (step === when) { was.now = way(was); was.half = ""; } else if (step < when) { was.now = ways.grown!(was); was.half = end(); was.now += was.half.slice(0, was.half.length / 2); } else was.now += turn();
    writeFileSync(f.path, was.now);
  } };
  const names = new Map<string, string>(files.map((x) => [x.f.id, x.name]));
  const said = async (a: ClaudeAdapter) => new Map(await Promise.all((await a.list()).map(async (i) => [names.get(i.id)!, JSON.stringify([i, a.personWrites(i.id), await a.report(i.id), await a.replies(i.id)])] as const)));
  const right = async (a: ClaudeAdapter, when: string) => {
    const { value: want } = await once(t, h, said, { stateDir: join(h.root, randomUUID()), readCacheMs: 1e9 }), got = await said(a);
    assert.deepEqual([...names.values()].filter((name) => got.get(name) !== want.get(name)), [], when);
  };
  const host = async (first: number, start: string) => {
    const a = new ClaudeAdapter({ ...h.options, readCacheMs: 1e9 }) as any; await a.start();
    if (start) await right(a, start);
    change(first); a.scan();
    // As when it has grown enough to be saved while the host runs.
    change(first + 1); a.scan(); for (const r of a.readers.values()) a.cache.save(r, () => a.ruledOut(r, r.path), true);
    change(first + 2); await a.close();
  };
  await host(0, ""); await host(3, "the second start");
  await once(t, h, (a) => right(a, "the third start"), { readCacheMs: 1e9 });
});

test("a transcript rewritten in place, longer, is read again from its start by the process that had read it; one that grew isn't", async (t) => {
  const h = setup(t), f = h.transcript(), fill = "x".repeat(100_000);
  run(f, 1); for (let n = 0; n < 20; n++) f.append({ type: "progress", n, fill }); run(f, 2);
  const parsed = t.mock.method(Transcript.prototype, "apply").mock, a = h.reopen() as any; await a.start();
  parsed.resetCalls(); run(f, 3); a.scan();
  assert.equal(parsed.callCount(), RECORDS, "only what's new");
  const said = async (b: ClaudeAdapter) => (await b.replies(f.id)).map((r) => r.text);
  assert.deepEqual(await said(a), ["REPLY_3", "REPLY_2", "REPLY_1"]);
  writeFileSync(f.path, ""); run(f, 8); for (let n = 0; n < 30; n++) f.append({ type: "progress", n, fill }); run(f, 9); a.scan();
  assert.deepEqual(await said(a), ["REPLY_9", "REPLY_8"], "nothing of what was there before");
  assert.deepEqual(await all(a), (await once(t, h, all, { stateDir: join(h.root, randomUUID()) })).value);
});

test("a session's newest transcript counts though it's restored only as ruled out", async (t) => {
  const h = setup(t), f = h.transcript(), inner = join(h.cwd, "inner"); mkdirSync(inner); run(f, 1);
  // The same session in another folder, only an agent's records: written to later, so there's nothing to list.
  const copy = h.transcript(f.id, inner); copy.append({ type: "user", isSidechain: true, message: { content: "AGENT" } });
  // Too old to be read before who has it open is known.
  const days = (n: number) => new Date(h.clock.now - n * 86_400_000);
  utimesSync(f.path, days(30), days(30)); utimesSync(copy.path, days(20), days(20)); h.registry(f.id, "idle");
  for (const start of ["first", "from the cache"]) assert.deepEqual((await once(t, h, list, { readCacheMs: 1e9 })).value, [], start);
  assert.equal(rows(h).length, 2);
});
