// What an adapter's look has read again, against a full scan: Pi's `refresh`, the others' `scan(true)`. Counted in what's
// read, never in time.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { SLOW } from "./platform.ts";
import type { Action } from "../../src/contract.ts";
import { procStart } from "../../src/claude/registry.ts";
import { system } from "./system.ts";

export const DAY = 86_400_000;
export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const ago = (path: string, ms: number) => { const at = new Date(Date.now() - ms); utimesSync(path, at, at); };
/** Holds the clock still at `at` for the rest of the test, however slow the machine: what's changed then counts as changed just now. */
export const stillAt = (t: TestContext, at: Date) => { t.mock.method(Date, "now", () => at.getTime()); };
/** A folder and those in it, and with `files` those too, as if not changed lately: what changed a moment ago is read again. */
export function settle(folder: string, files = false) {
  for (const d of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, d.name);
    if (d.isDirectory()) settle(path, files); else if (files && d.isFile() && Math.abs(Date.now() - statSync(path).mtimeMs) < 3000) ago(path, 60_000);
  }
  ago(folder, 60_000);
}

/** What the system said and what each look did, in order, for a failure on a system that isn't at hand. Names only, cut short. */
const trace: string[] = [];
let began = 0;
const say = (line: string) => { trace.push(`+${Date.now() - began} ${line}`); };
const short = (path: string) => [basename(dirname(path)), basename(path)].join("/").replaceAll(/([0-9a-f]{4})[0-9a-f-]{28,}/g, "$1…").replaceAll(/[\w-]*-(?:test|rescan)-\w+/g, "…");
const watched = (t: TestContext, watch: unknown) => { const real = fs.watch; (fs as any).watch = watch; syncBuiltinESMExports(); t.after(() => { fs.watch = real; syncBuiltinESMExports(); }); };
/** Before the adapter starts: every watch made or refused, and every event, is written down, and what `reads` gets at each look. */
export function traced(t: TestContext, reads: string[]) {
  const real = fs.watch; trace.length = 0; began = Date.now(); log = reads;
  watched(t, (path: string, options: any, listener: any) => {
    try {
      const w = real(path, options, (event, name) => { say(`event of ${short(path)}: ${event} ${name === null ? "(no name)" : short(String(name))}`); listener(event, name); });
      say(`watching ${short(path)}`); w.on("error", (e) => say(`watch of ${short(path)} failed: ${(e as NodeJS.ErrnoException).code}`)); return w;
    } catch (e) { say(`watch of ${short(path)} refused: ${(e as NodeJS.ErrnoException).code}`); throw e; }
  });
}
let log: string[] = [];
/** Runs a look, and writes down what it was and read. */
const noted = <T,>(what: (did: T) => string, look: () => T): T => { const from = log.length, did = look(); say(`${what(did)}, read ${[...new Set(log.slice(from))].map(short).join(" ") || "nothing"}`); return did; };
/** As macOS, where a watch says nothing of what happens until a moment after it's made: here none ever does. `refuse` has some not made. */
export function silent(t: TestContext) {
  const s = { listeners: new Map<string, (event: string, name: string | null) => void>(), refuse: (_path: string): boolean => false };
  watched(t, (path: string, _: unknown, listener: any) => {
    if (s.refuse(path)) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    s.listeners.set(path, listener); return { on() {}, close() { s.listeners.delete(path); } };
  });
  return s;
}

/** The adapter with what it tells and how it looked written down. `shape`: all it has of its rows, to compare. */
export function observed(adapter: any, shape: (a: any) => unknown) {
  const heard: { ids: string[]; urgent: boolean }[] = [], did = { short: 0, full: 0, told: 0 }, times: number[] = [];
  adapter.watch((ids: string[], urgent: boolean) => heard.push({ ids: [...ids].sort(), urgent }));
  const scan = adapter.scan.bind(adapter), refresh = adapter.refresh?.bind(adapter);
  const short = (look: () => boolean) => { heard.length = 0; times.push(performance.now()); const done = noted((d) => d ? "short look" : "not a short look", look); if (done) { did.short++; if (heard.length) did.told++; } return done; };
  adapter.scan = (look = false) => { if (look) short(() => { scan(true); return true; }); else { did.full++; times.push(performance.now()); scan(); say("full scan"); } };
  // One session's (`only`) isn't a look at everything, and is let through as it is.
  if (refresh) adapter.refresh = (...args: unknown[]) => args[0] === undefined ? short(refresh) : refresh(...args);
  const rows = () => JSON.stringify([shape(adapter), [...adapter.roots], adapter.refusals()], null, 1);
  return { a: adapter, heard, did, times, look: () => { if (refresh) adapter.look(); else adapter.scan(true); },
    /** The rows as they stand are what a scan of everything gives, and it has nothing more to tell. */
    same(why?: string) { const now = rows(); heard.length = 0; scan(); assert.equal(now, rows(), why); assert.deepEqual(heard, [], why); },
    /** Every event from now on is lost but the ones a test makes. */
    deaf() { for (const w of adapter.watchers.values()) w.close(); adapter.watchPaths = () => {}; clearTimeout(adapter.debounce); adapter.debounce = null; } };
}

/** Random numbers a failure can be run again with: RESCAN_SEED, printed. */
export function seeded(t: TestContext) {
  const seed = Number(process.env.RESCAN_SEED ?? 20261226), steps = Number(process.env.RESCAN_STEPS ?? 150);
  t.diagnostic(`RESCAN_SEED=${seed}`);
  let n = seed >>> 0;
  const rnd = () => { n = n + 0x6d2b79f5 | 0; let v = Math.imul(n ^ n >>> 15, 1 | n); v = v + Math.imul(v ^ v >>> 7, 61 | v) ^ v; return ((v ^ v >>> 14) >>> 0) / 2 ** 32; };
  return { seed, steps, rnd, pick: <T,>(of: T[]) => of[Math.floor(rnd() * of.length)]! };
}
/** A working folder put away, with a link in its place to one that can't be seen; or put back. */
export function away(folder: string, hidden: string) {
  if (existsSync(folder + "-away")) { rmSync(folder); renameSync(folder + "-away", folder); } else { renameSync(folder, folder + "-away"); symlinkSync(hidden, folder, "junction"); }
}
export function git(folder: string) { const g = join(folder, ".git"); if (existsSync(g)) rmSync(g, { recursive: true }); else mkdirSync(g, { recursive: true }); }

/**
 * For random steps: from now on nothing counts as changed just now, the clock being ahead of the file system's. That has the
 * next look read everything, and would hide what a shorter one gets wrong, but for a machine slow enough. What this gives
 * waits for the file system's clock to move on (in ticks: up to 4 ms on Linux, 16 ms on Windows), so that what's written
 * next has a later time than all before it.
 */
export function settledAtOnce(t: TestContext): () => void {
  const real = Date.now, probe = join(tmpdir(), `10and2-tick-${process.pid}`), at = () => { writeFileSync(probe, "."); return statSync(probe).mtimeMs; };
  t.mock.method(Date, "now", () => real() + 5000); t.after(() => rmSync(probe, { force: true }));
  return () => { const from = at(); while (at() === from) { /* a few milliseconds */ } };
}

/**
 * After each random step, all of its events lost, a look leaves nothing for a full scan to change or tell. `changes` make
 * the steps; `before` puts back what would leave nothing listed to compare.
 */
export async function lost(t: TestContext, x: ReturnType<typeof observed>, r: ReturnType<typeof seeded>, changes: Record<string, () => unknown>, before: () => void, runs: ReturnType<typeof ours>) {
  changes = { ...changes, ...runs.steps };
  const tick = settledAtOnce(t);
  const steps: string[] = [];
  try { for (let k = 0; k < r.steps; k++) {
    tick(); if (r.rnd() < 0.7) before();
    const did = Array.from({ length: r.rnd() < 0.5 ? 1 : 2 }, () => r.pick(Object.keys(changes))); steps.push(`${k}: ${did.join(", ")}`);
    for (const c of did) { tick(); await changes[c]!(); }
    // The look an action leaves for later is this one.
    clearTimeout(x.a.debounce); x.a.debounce = null;
    await looks(x.a, () => x.look());
    runs.still(`step ${k}: ${did.join(", ")} (RESCAN_SEED=${r.seed})`); x.same(`step ${k}: ${did.join(", ")} (RESCAN_SEED=${r.seed})`);
  } } catch (e) { t.diagnostic(`The last steps: ${steps.slice(-8).join("; ")}`); throw e; }
  t.diagnostic(`${x.did.short} of ${r.steps} looks read only what changed, and ${x.did.told} of those told of it`);
}

/**
 * Random `steps` where a run of 10 & 2's own begins, its process one no listing has yet where a command lists them, and
 * ends. `still`: while it goes on, no look has taken it for ended, whatever a listing says or fails to. `mine`: whether a
 * session has one, which no other step may then end.
 */
export function ours(store: any, there: () => { id: string }) {
  const going = new Map<string, number>(); let k = 0;
  const begin = () => { const { id } = there(); if (store.run(id) || !store.begin(`ours-${++k}`, "h", id)) return; const pid = system?.run() ?? process.pid; store.started(id, pid, k % 3 ? procStart(pid) : null); going.set(id, pid); };
  const end = (told: boolean) => { const [id, pid] = [...going][0] ?? []; if (!id) return; going.delete(id); system?.end(pid!); if (told || !system) store.ended(id, pid); };
  return { steps: { "a run begins": begin, "another begins": begin, "a run ends": () => end(true), "a run is killed": () => end(false) }, mine: (id: string) => going.has(id),
    still(why: string) { for (const [id, pid] of going) assert.equal(store.run(id)?.pid, pid, `${why}: a run that goes on was taken for ended`); } };
}

/** While `during` runs, the system refuses to open anything whose path has `part` in it, as Windows can while a scanner has it. */
export function refused(part: string, during: () => void) {
  const { openSync, readFileSync } = fs, no = (path: unknown) => { if (String(path).includes(part)) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); };
  (fs as any).openSync = (path: any, ...a: any[]) => { no(path); return (openSync as any)(path, ...a); };
  (fs as any).readFileSync = (path: any, ...a: any[]) => { no(path); return (readFileSync as any)(path, ...a); };
  syncBuiltinESMExports();
  try { during(); } finally { Object.assign(fs, { openSync, readFileSync }); syncBuiltinESMExports(); }
}

/** Waits for `seen` with nothing but the system's own events to show it, then compares with a full scan. */
export async function shown(t: TestContext, x: ReturnType<typeof observed>, what: string, change: () => void, seen: () => boolean) {
  const at = Date.now(), from = trace.length; say(`-- ${what}`); change();
  while (!seen()) { if (Date.now() - at > 5_000 * SLOW) assert.fail(`${what}: no event showed it. From the start:\n${trace.join("\n")}`); await pause(15); }
  t.diagnostic(`${what}: ${Date.now() - at} ms: ${trace.slice(from + 1).join("; ")}`); x.same(what);
}

/**
 * Started with no watch that ever says anything (`silent`): what's changed just after a look that made a watch shows by one
 * more look, which has no full scan made and is the last. `make`: a session where nothing is watched yet; `rest`: `settle`.
 */
export async function follows<S>(x: ReturnType<typeof observed>, quiet: ReturnType<typeof silent>, on: { one: S; make: () => S; say: (f: S, words: string) => void; seen: (f: S, words?: string) => boolean; rest: () => void }) {
  const { a, did, times } = x, shows = async (f: S, words?: string) => { for (const end = Date.now() + 3000 * SLOW; !on.seen(f, words);) { assert.ok(Date.now() < end, `${words ?? "a new session"}: no look showed it`); await pause(10); } };
  /** Nothing is due, and nothing comes. */
  const ended = async (short: number, full: number) => { assert.equal(a.debounce, null); await pause(400); assert.deepEqual([did.short, did.full], [short, full]); did.short = did.full = 0; };
  const { debounce: due } = a; assert.ok(due, "one follows the first scan"); assert.equal(due.hasRef(), false, "and keeps no process running");
  on.say(on.one, "At once."); await shows(on.one, "At once."); await ended(1, 0);
  // A look that makes no watch has none follow; one that does, by an event, has one.
  x.look(); await ended(1, 0);
  const made = on.make(); on.rest(); x.look(); assert.ok(a.debounce); assert.ok(on.seen(made));
  const first = did.short + did.full, full = did.full; on.say(made, "Its second."); await shows(made, "Its second."); assert.equal(did.short + did.full, first + 1); await ended(did.short, full);
  // One already due would come too soon: it's put off.
  a.schedule(); await pause(150); on.make(); on.rest(); x.look(); const at = times.at(-1)!, before = times.length;
  for (const end = Date.now() + 3000 * SLOW; times.length === before && Date.now() < end;) await pause(10);
  assert.ok(times.at(-1)! - at >= 240, `${times.at(-1)! - at} ms`); did.short = did.full = 0; await ended(0, 0);
  // Folders that can't be watched are tried at each look, and have none follow.
  quiet.refuse = () => true; on.make(); on.rest(); x.look(); assert.equal(a.debounce, null); x.look(); assert.equal(a.debounce, null); x.same();
}

/** The kinds that only write 10 & 2's own record of a session: nothing is sent to its agent. */
export const QUIET = ["settle", "unsettle", "snooze", "unsnooze", "archive"] as const;
export const quiet = (kind: typeof QUIET[number], itemId: string, now: number): Action => kind === "snooze" ? { kind, itemId, until: new Date(now + 3000).toISOString() } : { kind, itemId };
/** How often everything is read (`full`), everything is looked at (`whole`), and one session is (`one`), from now on. */
export function counting(a: any) {
  const n = { full: 0, whole: 0, one: 0 }, { scan, refresh, one } = a;
  a.scan = (look = false) => { n[look ? "whole" : "full"]++; return scan.call(a, look); };
  if (refresh) a.refresh = (...args: unknown[]) => { n[args[0] === undefined ? "whole" : "one"]++; return refresh.apply(a, args); };
  if (one) a.one = (...args: unknown[]) => { n.one++; return one.apply(a, args); };
  return n;
}
/**
 * One of those, amid random steps whose events are lost. Its check says what it says once everything has been read, and
 * its own row and what's told of it are at once as reading everything would have them. `rnd` leaves out either at times, for
 * the next look to meet things as the action left them.
 */
export async function acts(a: any, action: Action & { itemId: string }, key: string, heard: { ids: string[] }[], rnd: () => number, why: string) {
  const { itemId: id } = action, row = () => JSON.stringify([a.rows.get(id)?.item ?? null, a.keys.get(id) ?? null]);
  if (rnd() < 0.3) { const said = await a.check(action); a.scan(); assert.equal(said, await a.check(action), `${why}: ${action.kind} refused as ever`); }
  const before = a.rows.get(id)?.item, receipt = await a.execute(action, key), now = row();
  if (receipt.ok) assert.equal(a.rows.has(id), action.kind !== "archive", why);
  if (rnd() < 0.5) { heard.length = 0; a.scan(); assert.equal(now, row(), `${why}: ${action.kind} its row, after ${JSON.stringify(before)}`); assert.ok(!heard.some((h) => h.ids.includes(id)), `${why}: ${action.kind} told at once`); }
  return receipt;
}
/** Has `write` happen in another process just as adapter `a` writes, after it has looked: its next look must still see that. */
export function meanwhile(a: any, write: () => void) {
  const complete = a.store.completeOverlay;
  a.store.completeOverlay = function (...args: unknown[]) { a.store.completeOverlay = complete; write(); return complete.apply(this, args); };
}
/**
 * Counted for each kind: those that send nothing look at their one session and read nothing in full, however many come in a
 * row, with one look at everything after them all; any other has everything read before it goes. `ids`: five or more sessions,
 * settled down. `refused`: other kinds, each refused by its check. `looks`: how often `execute` checks.
 */
export async function countsScans(a: any, ids: string[], now: () => number, refused: Action[], looks = 2) {
  const heard: { ids: string[]; urgent: boolean }[] = []; a.watch((ids: string[], urgent: boolean) => heard.push({ ids, urgent }));
  const n = counting(a), reset = () => { heard.length = n.full = n.whole = n.one = 0; }; let k = 0;
  const due = async () => { for (const end = Date.now() + 3000 * SLOW; a.debounce && Date.now() < end;) await pause(10); };
  a.look ? a.look() : a.scan(true); await due(); reset();
  const [first, ...rest] = ids as [string, ...string[]], item = () => a.rows.get(first)?.item;
  for (const kind of QUIET) {
    const action = quiet(kind, first, now());
    assert.equal(await a.check(action), null); assert.deepEqual(n, { full: 0, whole: 0, one: 1 }, `${kind}: its check`); reset();
    assert.deepEqual(await a.execute(action, `count-${++k}`), { ok: true }); assert.deepEqual(n, { full: 0, whole: 0, one: looks }, kind);
    assert.deepEqual([item()?.settled, !!item()?.snoozedUntil], kind === "settle" ? [true, false] : kind === "snooze" ? [false, true] : kind === "archive" ? [undefined, false] : [false, false], kind);
    assert.deepEqual(heard, [{ ids: [first], urgent: false }], `${kind}: told at once`);
    assert.deepEqual(await a.execute(action, `count-${k}`), { ok: true }, "and only once for its key"); assert.equal(n.one, looks);
    // Everything is looked at once after, for the others; it finds nothing more of this one.
    assert.ok(a.debounce); await due(); assert.deepEqual([n.full, n.whole], [0, 1], `${kind}: after it`); assert.equal(heard.length, 1); reset();
  }
  assert.match(await a.check(quiet("settle", first, now())), /isn't visible/); await due(); reset();
  for (const id of rest) assert.deepEqual(await a.execute(quiet("archive", id, now()), `count-${++k}`), { ok: true });
  assert.deepEqual([n.full, n.whole], [0, 0]); assert.deepEqual(heard, rest.map((id) => ({ ids: [id], urgent: false }))); assert.equal(a.rows.size, 0); assert.equal(a.roots.size, 0, "nor their projects");
  await due(); assert.deepEqual([n.full, n.whole], [0, 1], "one look after them all"); reset();
  for (const action of refused) {
    assert.ok(await a.check(action)); assert.deepEqual(n, { full: 1, whole: 0, one: 0 }, `${action.kind}: its check`); reset();
    assert.equal((await a.execute(action, `count-${++k}`)).ok, false); assert.ok(n.full >= 1 && !n.one, action.kind); reset();
  }
}

/**
 * A session looked at early (work.ts `Soon`) amid random steps whose events are lost. What it tells is what reading
 * everything would, and that has nothing more to tell of it; what it doesn't tell, it leaves as it was.
 */
export async function early(a: any, id: string, heard: { ids: string[] }[], why: string) {
  const all = () => JSON.stringify([a.rows.get(id)?.item ?? null, a.keys.get(id) ?? null]), key = a.keys.get(id); heard.length = 0;
  await listed(a); try { a.soon.look(id); } catch { /* left to the look that's due */ } await listed(a);
  if (!heard.some((h) => h.ids.includes(id))) { assert.equal(a.keys.get(id), key, `${why}: told nobody of a change`); return false; }
  const now = all(), w = a.rows.get(id).item; assert.ok(w.pendingQuestion || ["completed", "failed", "cancelled"].includes(w.status), `${why}: told of ${w.status}, which may not last`);
  heard.length = 0; a.scan(); assert.equal(now, all(), why); assert.ok(!heard.some((h) => h.ids.includes(id)), `${why}: told twice`); return true;
}
/** How often it's said anew, from now on, which processes' ends are to be noticed (work.ts `whenEnded`). */
export function watches(a: any) { let n = 0; const { watchHeld } = a; a.watchHeld = () => { n++; watchHeld.call(a); }; return () => n; }
/** While `during` runs, time passes only as it says (`pass`), starting with nothing due. */
export async function ticking(t: TestContext, a: any, during: (pass: (ms: number) => Promise<void>) => Promise<void>) {
  await listed(a); clearTimeout(a.debounce); a.debounce = null; a.soon.stop(); t.mock.timers.enable({ apis: ["setTimeout"] });
  // The adapter is closed by real ones.
  try { await during(async (ms) => { for (let n = 0; n < ms; n++) { t.mock.timers.tick(1); await listed(a); } }); } finally { clearTimeout(a.debounce); a.debounce = null; a.soon.stop(); t.mock.timers.reset(); }
}
/**
 * Where a command lists what runs (macOS, Windows), a look waits for a listing that's due (listing.ts): until every look
 * begun so far has had its own, however long that takes and whatever a test does to the clock. At once on Linux.
 */
export async function listed(a: any): Promise<void> {
  if (!a.waits) return;
  let under = waited.get(a);
  if (!under) {
    waited.set(a, under = new Set()); const of = a.waits.of, { ready } = of, all = under;
    of.ready = () => { const wait = ready(); if (wait) { const p = wait.then(() => {}, () => {}); all.add(p); void p.then(() => all.delete(p)); } return wait; };
  }
  while (under.size) { await Promise.all(under); await new Promise((r) => setImmediate(r)); }
}
const waited = new WeakMap<object, Set<Promise<void>>>();
/** `look`, as one by an event is: once a listing that's due is made. */
export async function looks(a: any, look: () => void) { if (!a.waits) return look(); await listed(a); a.waits.soon(look); await listed(a); }
