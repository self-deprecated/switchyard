// What an adapter's look has read again, against a full scan: Pi's `refresh`, the others' `scan(true)`. Counted in what's
// read, never in time.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { SLOW } from "./platform.ts";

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
  if (refresh) adapter.refresh = () => short(refresh);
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
 * After each random step, all of its events lost, a look leaves nothing for a full scan to change or tell. `changes` make
 * the steps; `rest` has what changed look like a while ago (`settle`); `before` puts back what would leave nothing listed to compare.
 */
export function lost(t: TestContext, x: ReturnType<typeof observed>, r: ReturnType<typeof seeded>, rest: () => void, changes: Record<string, () => void>, before: () => void) {
  for (let k = 0; k < r.steps; k++) {
    if (r.rnd() < 0.7) before();
    const did = Array.from({ length: r.rnd() < 0.5 ? 1 : 2 }, () => r.pick(Object.keys(changes)));
    for (const c of did) changes[c]!();
    x.look(); x.same(`step ${k}: ${did.join(", ")} (RESCAN_SEED=${r.seed})`);
    // What changed a moment ago is read again at the next look: as if it was a while ago, to try one that reads less.
    if (k % 2) { rest(); x.a.scan(); }
  }
  t.diagnostic(`${x.did.short} of ${r.steps} looks read only what changed, and ${x.did.told} of those told of it`);
  assert.ok(x.did.told >= r.steps / 20, `the short look found changes (${x.did.told} of ${r.steps})`);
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
