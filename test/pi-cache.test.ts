// What Pi's session files were parsed to, kept for the next process (src/cache.ts, src/pi/cache.ts). Counted in entries
// parsed and bytes read, never in time, and compared with an adapter that has no cache.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { PiAdapter } from "../src/pi/adapter.ts";
import { PiSession } from "../src/pi/session.ts";
import { harness } from "./fixtures/pi/helpers.ts";
import { assertPrivate, NODE, WINDOWS } from "./fixtures/platform.ts";
import { seeded, settle } from "./fixtures/rescan.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

type Harness = ReturnType<typeof harness>;
type Options = Partial<Harness["options"]> & { only?: string; exact?: boolean };
type Session = ReturnType<Harness["session"]>;
const file = (h: Harness, dir = h.options.stateDir) => join(dir, "sessions.db");
const atRest = (h: Harness) => Buffer.concat(["", "-wal"].map((end) => file(h) + end).filter((p) => existsSync(p)).map((p) => readFileSync(p))).toString("latin1");
function rows(h: Harness): { path: string; body: string }[] {
  const db = new DatabaseSync(file(h));
  try { return db.prepare("SELECT path, body FROM transcripts").all() as { path: string; body: string }[]; } finally { db.close(); }
}
/** Runs `use` on a new adapter, as a one-shot call does, and says how many entries it parsed and bytes of sessions it read. */
async function once<T>(t: TestContext, h: Harness, use: (a: PiAdapter) => Promise<T>, options: Options = {}): Promise<{ parsed: number; bytes: number; value: T }> {
  const apply = t.mock.method(PiSession.prototype, "apply"), { readSync } = fs, a = new PiAdapter({ ...h.options, ...options });
  let bytes = 0;
  fs.readSync = ((...args: Parameters<typeof readSync>) => { const n = readSync(...args); bytes += n; return n; }) as typeof readSync; syncBuiltinESMExports();
  try { await a.start(); const value = await use(a); return { parsed: apply.mock.callCount(), bytes, value }; }
  finally { await a.close(); apply.mock.restore(); fs.readSync = readSync; syncBuiltinESMExports(); }
}
const list = (a: PiAdapter) => a.list();
/** Everything an adapter says of its sessions, in no order. */
async function all(a: PiAdapter) {
  const out: Record<string, unknown> = {};
  for (const i of await a.list()) out[i.id] = [i, await a.report(i.id), await a.firstAsk(i.id), a.personWrites(i.id), await a.replies(i.id), await a.report(i.id), a.personWrites(i.id), (await a.list()).find((j) => j.id === i.id)];
  return JSON.parse(JSON.stringify([Object.fromEntries(Object.entries(out).sort()), a.places().map((p) => p.id).sort()]));
}
const cold = (h: Harness, options: Options = {}) => ({ ...options, stateDir: join(h.root, "cold", randomUUID()) });
async function same(t: TestContext, h: Harness, why?: string, options: Options = {}) {
  const got = await once(t, h, all, options); assert.deepEqual(got.value, (await once(t, h, all, cold(h, options))).value, why); return got;
}

test("a session rewritten in place, longer, is read again from its start by the process that had read it; one that grew isn't", async (t) => {
  const h = harness(t), s = h.completed(), parsed = t.mock.method(PiSession.prototype, "apply").mock, a = h.reopen() as any; await a.start();
  parsed.resetCalls(); s.user("ASK two"); s.assistant("Two."); a.scan(); assert.equal(parsed.callCount(), 2, "only what's new");
  assert.deepEqual((await a.replies(s.id)).map((r: any) => r.text), ["Two.", "Synthetic answer."]);
  // Another conversation under the same header: its first entry has no parent, and the next go on from it.
  const [header, ...entries] = readFileSync(s.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const again = entries.map((e: any) => ({ ...e, id: `new-${e.id}`, parentId: e.parentId && `new-${e.parentId}`, ...(e.message?.role === "assistant" ? { message: { ...e.message, content: [{ type: "text", text: `New. ${"x".repeat(2000)}` }] } } : {}) }));
  writeFileSync(s.path, [header, ...again].map((e) => JSON.stringify(e) + "\n").join("")); a.scan();
  assert.deepEqual(await all(a), (await once(t, h, all, cold(h))).value);
});

test("the next process parses only what was added, and says the same", async (t) => {
  const h = harness(t), s = h.completed(), other = h.completed();
  s.user("ASK two"); s.assistant("Two."); assert.equal((await once(t, h, list)).parsed, 8);
  assert.equal((await once(t, h, list)).parsed, 0);
  s.user("ASK three"); s.assistant("Working.", "toolUse"); s.add({ type: "message", message: { role: "toolResult", content: [] } });
  const now = await once(t, h, (a) => a.report(s.id)); assert.equal(now.parsed, 3); assert.equal(now.value.text, "Two.");
  s.assistant("Three."); s.add({ type: "session_info", name: "Renamed" }); await same(t, h);
  const last = await once(t, h, async (a) => [(await a.list()).find((i) => i.id === s.id)!.title, (await a.report(s.id)).text]);
  assert.deepEqual(last, { parsed: 0, bytes: last.bytes, value: ["Renamed", "Three."] });
  // The older replies wait in the file: that one is read whole when they're asked for.
  const { parsed, value } = await once(t, h, (a) => a.replies(s.id)); assert.equal(parsed, 10);
  assert.deepEqual(value.map((r) => [r.text, r.prompt]), [["Three.", "ASK three"], ["Two.", "ASK two"], ["Synthetic answer.", "Synthetic request."]]);
  // Half an entry, wherever it was cut, is read again once it's whole.
  const line = Buffer.from(JSON.stringify({ type: "message", id: "late", parentId: "00000009", message: { role: "user", content: "LATE 🦆" }, timestamp: new Date(h.clock.now).toISOString() }) + "\n"), cut = line.indexOf(Buffer.from("🦆")) + 2;
  appendFileSync(other.path, line.subarray(0, cut)); assert.equal((await once(t, h, list)).parsed, 0);
  appendFileSync(other.path, line.subarray(cut)); await same(t, h);
});

test("after a restart a report still says when the replies before its own finished, and reads none of them for it", async (t) => {
  const h = harness(t), s = h.completed(), ask = (n: number) => { s.user(`Ask ${n}`); s.assistant(`Reply ${n}`); };
  ask(2); ask(3); await once(t, h, list);
  assert.equal((await once(t, h, (a) => a.report(s.id))).parsed, 0); await once(t, h, (a) => countsEarlier(a, s.id, 2));
  // Another reply since, and another process after that.
  ask(4); await once(t, h, (a) => countsEarlier(a, s.id, 3));
  for (let n = 5; n < 14; n++) { ask(n); await once(t, h, list); }
  assert.equal((await once(t, h, (a) => a.report(s.id))).parsed, 0); await once(t, h, (a) => countsEarlier(a, s.id, 9)); await same(t, h);
});

test("no words of a session are kept, and one Driver may not see is known by its header alone", async (t) => {
  const h = harness(t), away = join(h.root, "away"); mkdirSync(away);
  const s = h.session(), named = h.session(), hidden = h.completed(undefined, away);
  s.user("SECRET first"); s.assistant("SECRET reply"); s.user("SECRET second"); s.assistant("SECRET progress", "toolUse");
  named.user("SECRET ask"); named.add({ type: "session_info", name: "SECRET name" }); named.add({ type: "custom", data: "SECRET" });
  appendFileSync(hidden.path, JSON.stringify({ type: "message", id: "big", parentId: null, message: { role: "user", content: "SECRET ".repeat(50_000) } }) + "\n");
  const first = await once(t, h, all);
  assert.doesNotMatch(atRest(h), /SECRET|Synthetic/); assertPrivate(file(h)); assertPrivate(h.options.stateDir, 0o700);
  assert.doesNotMatch(rows(h).find((r) => r.path === hidden.path)!.body, /"(ids|run|first|reply)"/);
  const next = await once(t, h, list); assert.equal(next.parsed, 0); assert.ok(next.bytes < 3000, `${next.bytes} bytes`); assert.deepEqual((await once(t, h, all)).value, first.value);
  // It can be seen now, and not after.
  const seen = { policy: { ...h.policy, projects: "*" as const } };
  assert.equal((await once(t, h, list, seen)).value.length, 3); await same(t, h, "seen", seen); assert.equal((await once(t, h, list)).value.length, 2); await same(t, h);
});

test("an entry on another branch, one with an earlier one's id, and a reply from before the newest have the session read whole", async (t) => {
  const h = harness(t), entry = (f: Session, id: string, parentId: string | null, at: number, role: string, text: string) => appendFileSync(f.path, JSON.stringify({ type: "message", id, parentId, timestamp: new Date(h.clock.now + at).toISOString(), message: { role, content: text, ...(role === "assistant" ? { stopReason: "stop" } : {}) } }) + "\n");
  const more: Record<string, (f: Session) => void> = {
    "goes on": (f) => { entry(f, "a", "00000004", 1, "user", "More?"); entry(f, "b", "a", 2, "assistant", "More."); },
    "another branch": (f) => { entry(f, "a", "00000002", 1, "user", "Instead?"); entry(f, "b", "a", 2, "assistant", "Instead."); },
    "from the start": (f) => entry(f, "a", null, 1, "user", "Afresh."), "an unknown parent": (f) => entry(f, "a", "nothing", 1, "user", "From where?"),
    "an earlier id": (f) => entry(f, "00000001", "00000004", 1, "user", "Again."), "its own id twice": (f) => { entry(f, "a", "00000004", 1, "user", "One."); entry(f, "a", "a", 2, "assistant", "Two."); },
    "a clock that went back": (f) => entry(f, "a", "00000004", -3_600_000, "assistant", "Before."), "the same time": (f) => { entry(f, "a", "00000004", 5, "assistant", "First."); entry(f, "b", "a", 5, "assistant", "Second."); },
  };
  for (const [what, add] of Object.entries(more)) {
    const f = h.completed(); f.user("Second?"); f.assistant("Second."); await once(t, h, list); add(f);
    await same(t, h, what); add(f); await same(t, h, what + ", again");
  }
});

test("copies, other names and other folders: a session is its header's, and a call about one reads no other", async (t) => {
  const h = harness(t), s = h.completed(), others = Array.from({ length: 5 }, () => h.completed()); for (const o of others) for (let n = 0; n < 200; n++) o.user("x".repeat(1000));
  const copy = join(dirname(s.path), "copy.jsonl"), elsewhere = join(h.root, "elsewhere", "x.jsonl"), far = h.completed(); mkdirSync(dirname(elsewhere));
  renameSync(far.path, elsewhere); await h.live(far.id, "idle", { sessionFile: elsewhere });
  copyFileSync(s.path, copy); s.path = copy; s.user("In the copy."); s.assistant("Copied.");
  await same(t, h); const { value } = await once(t, h, all); assert.equal(value[0][s.id][1].text, "Copied."); assert.ok(value[0][far.id]); assert.equal((await once(t, h, list)).parsed, 0);
  for (const exact of [false, true]) {
    const one = { only: s.id, exact }, warm = await once(t, h, (a) => a.report(s.id), one);
    assert.equal(warm.value.text, "Copied."); assert.equal(warm.parsed, 0); assert.ok(warm.bytes < 5000, `${warm.bytes}`);
    await same(t, h, "one session", one); assert.deepEqual((await once(t, h, list)).parsed, 0, "it dropped nobody else's row");
    // One it has to look at every file for: none is named for it, and it's too old now, or not there.
    await same(t, h, "no session", { only: randomUUID(), exact }); assert.equal((await once(t, h, list)).parsed, 0);
  }
  // Without a cache a call about one reads only headers, and keeps none of them as if that was all.
  rmSync(file(h)); await once(t, h, (a) => a.report(s.id), { only: s.id, exact: true }); assert.equal(rows(h).length, 2); await same(t, h);
});

test("a cache that's corrupt, locked, altered or can't be made is as if there were none", async (t) => {
  const h = harness(t), s = h.completed(), edit = (sql: string) => { const db = new DatabaseSync(file(h)); db.exec(sql); db.close(); };
  const damage: Record<string, () => void> = {
    "not a database": () => writeFileSync(file(h), "garbage".repeat(2000)), "pages lost": () => { const b = readFileSync(file(h)); b.fill(0xff, 4096); writeFileSync(file(h), b); }, empty: () => writeFileSync(file(h), ""),
    altered: () => edit("UPDATE transcripts SET body=replace(body,'completed','failed')"), cut: () => edit("UPDATE transcripts SET body=substr(body,1,200)"), "another version's": () => edit("UPDATE transcripts SET seal='x'"), "another table": () => edit("DROP TABLE transcripts; CREATE TABLE transcripts (x)"),
  };
  for (const [what, harm] of Object.entries(damage)) { rmSync(file(h), { force: true }); await once(t, h, list); harm(); await same(t, h, what); }
  rmSync(file(h), { force: true }); await once(t, h, list); assert.equal((await once(t, h, list)).parsed, 0);
  const lock = new DatabaseSync(file(h)); try { lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN IMMEDIATE"); s.user("Locked?"); s.assistant("Locked."); await same(t, h, "locked"); } finally { lock.close(); }
  for (const end of ["", "-wal", "-shm"]) rmSync(file(h) + end, { force: true });
  mkdirSync(file(h)); await same(t, h, "a folder in its place"); rmSync(file(h), { recursive: true });
  if (WINDOWS || process.getuid?.() === 0) return;
  chmodSync(h.options.stateDir, 0o500); try { await same(t, h, "a folder that can't be written"); } finally { chmodSync(h.options.stateDir, 0o700); }
});

test("rows go with their files, and one that streams isn't written at every look", async (t) => {
  const h = harness(t), s = h.completed(), gone = h.completed(), old = h.completed(), save = t.mock.method(PiSession.prototype, "save");
  await h.adapter.start(); assert.equal(save.mock.callCount(), 3);
  for (let n = 0; n < 30; n++) { s.user(`${n}`); s.assistant("Yes."); await h.adapter.list(); } assert.equal(save.mock.callCount(), 3);
  s.add({ type: "custom", data: "x".repeat(1100 * 1024) }); await h.adapter.list(); assert.equal(save.mock.callCount(), 4);
  s.user("Last?"); await h.adapter.list(); await h.adapter.close(); assert.equal(save.mock.callCount(), 5); save.mock.restore();
  assert.equal((await once(t, h, list)).parsed, 0);
  rmSync(gone.path); const month = new Date(h.clock.now - 30 * 86_400_000); fs.utimesSync(old.path, month, month);
  await once(t, h, list); assert.deepEqual(rows(h).map((r) => r.path), [s.path]);
});

test("processes that share the cache, one killed as it saves, all end right", async (t) => {
  const h = harness(t), files = Array.from({ length: 30 }, () => h.completed()), script = join(h.root, "start.mjs"), at = (p: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "../src/pi", p)).href);
  writeFileSync(script, `import { PiAdapter } from ${at("adapter.ts")}; import { PiSession } from ${at("session.ts")};
    const save = PiSession.prototype.save; let n = 0; if (process.argv[3]) PiSession.prototype.save = function (s) { if (++n === 20) process.kill(process.pid, "SIGKILL"); return save.call(this, s); };
    const a = new PiAdapter({ ...JSON.parse(process.argv[2]), log: () => {} }); await a.start(); console.log((await a.list()).length); await a.close();`);
  const { log: _log, now: _now, ...options } = h.options;
  const start = (die = "") => new Promise<{ code: number | null; out: string }>((done) => { const c = spawn(NODE, ["--no-warnings", script, JSON.stringify(options), die], { stdio: ["ignore", "pipe", "inherit"] }); let out = ""; c.stdout.on("data", (b) => { out += b; }); c.on("close", (code) => done({ code, out: out.trim() })); });
  assert.notEqual((await start("die")).code, 0); assert.equal(rows(h).length, 19);
  for (const f of files.slice(0, 5)) { f.user("More?"); f.assistant("More."); }
  assert.deepEqual(await Promise.all([start(), start(), start()]), Array(3).fill({ code: 0, out: "30" }));
  assert.equal((await once(t, h, list)).parsed, 0); await same(t, h);
});

test("what's been written since the last look, and is read as the older replies are asked for, still shows", async (t) => {
  const h = harness(t), s = h.completed(); s.user("ASK two"); s.assistant("Two."); settle(join(h.agent, "sessions")); await once(t, h, list);
  // A name alone: nothing of the turns says that more was read.
  const a = h.reopen({ readCacheMs: 1e9 }); await a.start(); s.add({ type: "session_info", name: "Renamed" });
  assert.equal((await a.replies(s.id)).length, 2); (a as any).look(); assert.equal((await a.list())[0]!.title, "Renamed");
});

test("after any changes, a restart says what a process with no cache does", async (t) => {
  const h = harness(t), { seed, rnd, pick } = seeded(t), steps = Number(process.env.RESCAN_STEPS ?? 50), int = (n: number) => Math.floor(rnd() * n), hidden = join(h.root, "hidden"), cwds = [h.cwd, h.cwd, join(h.cwd, "inner"), hidden]; for (const c of cwds) mkdirSync(c, { recursive: true });
  type File = { path: string; ids: string[]; last: string | null; half: string }; const files: File[] = []; let n = 0, clock = h.clock.now - 3_600_000;
  const words = () => `W0RDS ${n} ` + (rnd() < 0.05 ? "z".repeat(int(200_000)) : "W0RDS ".repeat(int(20))), stamp = () => new Date(clock += int(4000) - (rnd() < 0.1 ? 9000 : 0)).toISOString();
  /** One entry, mostly after the last; `f` as it is then. */
  const entry = (f: File): string => {
    const id = rnd() < 0.02 && f.ids.length ? pick(f.ids) : `e${++n}`, parentId = rnd() < 0.05 ? (rnd() < 0.2 ? null : f.ids.length ? pick(f.ids) : "none") : f.last, kind = int(20);
    const message = (role: string, extra = {}) => ({ type: "message", message: { role, content: rnd() < 0.5 ? words() : [{ type: "text", text: words() }, { type: "image", data: "W0RDS" }], ...extra } });
    const e: any = kind < 6 ? message("user") : kind < 12 ? message("assistant", { stopReason: pick(["stop", "stop", "stop", "length", "error", "aborted"]) }) : kind < 15 ? message("assistant", { stopReason: "toolUse" }) : kind < 17 ? message("toolResult")
      : kind === 17 ? { type: "session_info", name: rnd() < 0.2 ? " " : words() } : kind === 18 ? { type: "custom", data: words() } : { type: "message", message: { role: "user", content: "<skill name=\"W0RDS\" location=\"/x\">\nW0RDS\n</skill>\n\nW0RDS go" } };
    f.ids.push(id); f.last = id;
    if (rnd() < 0.02) return "W0RDS not json\n";
    return JSON.stringify({ ...e, id, ...(rnd() < 0.02 ? {} : { parentId }), ...(rnd() < 0.03 ? {} : { timestamp: stamp() }) }) + "\n";
  };
  const some = (f: File, k = 1 + int(6)) => Array.from({ length: k }, () => entry(f)).join("");
  const header = (id: string, cwd = pick(cwds)) => JSON.stringify(rnd() < 0.03 ? { type: "W0RDS" } : { type: "session", version: 3, id, cwd, timestamp: stamp() }) + "\n";
  const fill = (f: File, id: string, k?: number) => { f.ids = []; f.last = null; f.half = ""; return header(id) + some(f, k); };
  const add = () => { const s = h.session(), f: File = { path: s.path, ids: [], last: null, half: "" }; writeFileSync(f.path, fill(f, s.id, int(12))); files.push(f); return f; };
  const there = () => { const now = files.filter((f) => existsSync(f.path)); return now.length ? pick(now) : add(); }, size = (f: File) => statSync(f.path).size, idOf = (f: File) => { try { return JSON.parse(readFileSync(f.path, "utf8").split("\n", 1)[0]!).id ?? randomUUID(); } catch { return randomUUID(); } };
  const changes: Record<string, () => void> = {
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`write ${i}`, () => { const f = there(); appendFileSync(f.path, f.half + some(f)); f.half = ""; }])),
    half: () => { const f = there(), e = Buffer.from(f.half + entry(f)), cut = int(e.length); appendFileSync(f.path, e.subarray(0, cut)); f.half = e.subarray(cut).toString("latin1"); if (Buffer.from(f.half, "latin1").length) { appendFileSync(f.path, ""); f.half = rnd() < 0.5 ? f.half : "\n"; } },
    truncate: () => { const f = there(); truncateSync(f.path, int(size(f))); f.half = "\n"; }, empty: () => { const f = there(); truncateSync(f.path); f.half = ""; },
    longer: () => { const f = there(), id = idOf(f), was = size(f); let text = fill(f, id); while (text.length <= was) text += some(f); writeFileSync(f.path, text); },
    // What was read first is as it was, and what came after isn't.
    tail: () => { const f = there(), text = readFileSync(f.path, "utf8"), keep = text.slice(0, text.lastIndexOf("\n", int(text.length)) + 1); let next = keep || header(randomUUID()); while (next.length <= text.length) next += some(f); writeFileSync(f.path, next); f.half = ""; },
    again: () => { const f = there(); writeFileSync(f.path, readFileSync(f.path, "utf8").replace("W0RDS", "WORD5")); }, replace: () => { const f = there(), id = idOf(f); writeFileSync(f.path + ".new", fill(f, id)); renameSync(f.path + ".new", f.path); },
    copy: () => { const f = there(), to = join(dirname(f.path), `copy ${n++}.jsonl`); copyFileSync(f.path, to); files.push({ ...f, ids: [...f.ids], path: to }); }, moved: () => { const f = there(), to = join(h.agent, "sessions", `moved-${n++}.jsonl`); renameSync(f.path, to); f.path = to; },
    remove: () => rmSync(there().path), add: () => { add(); }, another: () => { add(); },
    old: () => { const f = there(), at = new Date(h.clock.now - 40 * 86_400_000); fs.utimesSync(f.path, at, at); }, touch: () => { const f = there(), at = new Date(h.clock.now - int(9) * 86_400_000); fs.utimesSync(f.path, at, at); },
    projects: () => { h.policy.projects = pick<any>([[h.cwd], [hidden], "*", [join(h.cwd, "inner")]]); },
  };
  const open = async () => { const a = new PiAdapter(h.options); await a.start(); return a; };
  for (let i = 0; i < 8; i++) add();
  let host = await open(), restored = 0, listed = 0;
  try {
    for (let k = 0; k < steps; k++) {
      if (rnd() < 0.7) h.policy.projects = [h.cwd];
      const did = Array.from({ length: 1 + int(3) }, () => pick(Object.keys(changes))); for (const c of did) changes[c]!();
      if (rnd() < 0.6) await host.list(); if (rnd() < 0.2) await all(host).catch((e) => assert.match(e.message, /isn't visible/, "one rewritten under it, which its replies found out"));
      if (rnd() < 0.5) continue;
      const step = `step ${k}: ${did.join(", ")} (RESCAN_SEED=${seed})`; await host.close();
      // A call about one session between two hosts; then the next host.
      if (rnd() < 0.4 && files.length) { const one = { only: idOf(there()), exact: rnd() < 0.5 }; await same(t, h, `${step}, one session`, one); }
      host = await open(); restored += [...(host as any).readers.values()].filter((s: any) => s.base).length;
      const { value } = await once(t, h, all, cold(h)), got = await all(host); listed += Object.keys(value[0]).length; assert.deepEqual(got, value, step);
      assert.doesNotMatch(atRest(h), /W0RDS|WORD5/, step);
    }
  } finally { await host.close(); }
  t.diagnostic(`${restored} sessions restored, ${listed} compared`); assert.ok(restored >= steps / 2 && listed >= steps / 2, `${restored}, ${listed}`);
});
