// What a file event has read again (adapter.ts `update`): only the transcripts that changed, and the same rows and notices
// as reading them all gives. Counted in reads, never in time.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ClaudeAdapter } from "../src/claude/adapter.ts";
import { procStart } from "../src/claude/registry.ts";
import { Transcript, projectFolder } from "../src/claude/transcript.ts";
import type { Policy } from "../src/policy.ts";
import { harness, pause, until } from "./fixtures/claude/helpers.ts";
import { acts, counting, countsScans, early, looks, meanwhile, ours, QUIET, quiet, settledAtOnce, silent, ticking, watches } from "./fixtures/rescan.ts";
import { SLOW, WINDOWS } from "./fixtures/platform.ts";
import { system } from "./fixtures/system.ts";

type Session = { id: string; path: string; append: (record: any) => void };
const DAY = 86_400_000;
const reply = (f: Session, text: string, extra: any = {}) => f.append({ type: "assistant", uuid: text, message: { content: [{ type: "text", text }], stop_reason: "end_turn" }, ...extra });
let settled = 0;
/**
 * The folders changed just now as if that was an hour ago, each at a time of its own. One changed a moment ago has the
 * next look read everything, whatever else it missed; a slower computer, or the next second, doesn't have that.
 */
const settle = (config: string) => {
  const projects = join(config, "projects");
  for (const d of [...fs.readdirSync(projects).map((d) => join(projects, d)), projects]) {
    if (statSync(d).mtimeMs > Date.now() - 600_000) { const at = new Date(Date.now() - 3_600_000 + ++settled * 7); utimesSync(d, at, at); }
  }
};
/** A hook's end of its connection: `close` is it going away. */
const hookEnd = () => { const s: any = Object.assign(new EventEmitter(), { destroyed: false, writable: true, setTimeout() {}, destroy() { s.end(); }, end() { if (!s.destroyed) { s.destroyed = true; setImmediate(() => s.emit("close")); } } }); return s; };
const QUESTION = { tool: "AskUserQuestion", questions: [{ question: "Tabs?", options: [{ label: "Yes" }, { label: "No" }] }] };
/** Every transcript read, by path, for the adapter observed last. Not a mock, which would keep every call. */
let log: string[] = [];
const read = Transcript.prototype.read;
Transcript.prototype.read = function (limit) { log.push(this.path); return read.call(this, limit); };
/** The adapter with what it reads and tells written down, and its rows compared with a full scan's. */
function observed(h: ReturnType<typeof harness>, adapter = h.adapter) {
  const a = adapter as any, heard: { ids: string[]; urgent: boolean }[] = [], reads: string[] = [];
  log = reads;
  adapter.watch((ids, urgent) => heard.push({ ids, urgent }));
  /** The rows as they stand are what a scan of everything gives, and it has nothing more to tell. */
  const same = (why?: string) => {
    const rows = () => JSON.stringify([[...a.rows].map(([id, r]: any) => [id, r.item, r.cwd, r.live, r.transcript.path, r.transcript.reply, r.transcript.writes]), [...a.roots], adapter.refusals()], null, 1);
    const now = rows(); heard.length = 0; a.scan();
    assert.equal(now, rows(), why); assert.deepEqual(heard, [], why);
  };
  return { a, heard, reads, same };
}
/** The next process on the same records and cache, its events all lost too. */
async function restarted(h: ReturnType<typeof harness>, from: any) {
  await from.close(); const adapter = h.reopen(); await adapter.start();
  const x = observed(h, adapter); for (const w of x.a.watchers.values()) w.close();
  return x;
}
/** Every row as another process would have it: a restored reply's prompt waits in the transcript until it's asked for. */
const listed = (a: any) => JSON.stringify([[...a.rows].map(([id, r]: any) => [id, r.item, r.cwd, r.transcript.path, r.transcript.reply?.text, r.transcript.writes, r.transcript.progress]), [...a.roots]], null, 1);
/** What the cache has of each transcript: how far it's kept, and whether only as ruled out. */
function cached(h: ReturnType<typeof harness>): Record<string, { offset: number; stub: boolean }> {
  const db = new DatabaseSync(join(h.root, "state", "transcripts.db"), { readOnly: true });
  try { return Object.fromEntries((db.prepare("SELECT path, body FROM transcripts").all() as any[]).map((r: any) => { const { state } = JSON.parse(r.body); return [r.path, { offset: state.offset, stub: state.stub }]; })); } finally { db.close(); }
}
/** Six finished sessions whose file events are all lost but the ones a test makes: `look` is one, of any file. */
async function six(t: TestContext, opts: Parameters<typeof harness>[1] = {}) {
  const h = harness(t, { ...opts, adapter: { listenHooks: false, ...opts.adapter } }), s: Session[] = Array.from({ length: 6 }, () => h.completed());
  settle(h.config); await h.adapter.start();
  const x = observed(h);
  for (const w of x.a.watchers.values()) w.close();
  const look = async () => {
    x.reads.length = x.heard.length = 0; x.a.schedule(); await until(() => !x.a.debounce);
    return { reads: [...new Set(x.reads)].sort(), heard: [...x.heard] };
  };
  return { ...x, h, s, look, all: s.map((f) => f.path).sort() };
}

test("sessions that write are read alone, and give the rows and notices reading them all does", async (t) => {
  const x = await six(t), [one, two, three] = x.s as [Session, Session, Session];
  reply(one, "More."); reply(two, "More.");
  const r = await x.look();
  assert.deepEqual(r.reads, [one.path, two.path].sort());
  assert.equal(r.heard.length, 1); assert.deepEqual([...r.heard[0]!.ids].sort(), [one.id, two.id].sort()); assert.equal(r.heard[0]!.urgent, false);
  x.same();
  // Only progress: read, and nothing to tell.
  three.append({ type: "cost-state", timestamp: undefined });
  assert.deepEqual(await x.look(), { reads: [three.path], heard: [] }); x.same();
  assert.deepEqual(await x.look(), { reads: [], heard: [] }, "nothing changed, nothing read");
});

/**
 * What the system says of files, and what each look makes of it, for a system that isn't at hand: every event (which watch,
 * its kind, how it names the file), and every look, short or full and why. Base names only. Before the adapter starts.
 */
function traced(t: TestContext) {
  const real = fs.watch, lines: string[] = [], began = Date.now(), say = (line: string) => { lines.push(`+${Date.now() - began} ${line}`); };
  const short = (path: string) => basename(path).replace(/^([0-9a-f]{4})[0-9a-f-]{32}/, "$1…").replace(/^.*-driver-claude-test-\w+-/, "…");
  (fs as any).watch = (path: string, options: any, listener: any) => real(path, options, (event, name) => {
    say(`${path.endsWith(".jsonl") ? "file" : "folder"} watch ${short(path)}: ${event} ${name === null ? "(no name)" : name === basename(path) ? "itself" : short(name)}`); listener(event, name);
  });
  syncBuiltinESMExports(); t.after(() => { fs.watch = real; syncBuiltinESMExports(); });
  return { lines, short, looks: (a: any) => {
    const refresh = a.refresh.bind(a), scan = a.scan.bind(a);
    a.refresh = (only?: string) => {
      const from = log.length, did = refresh(only);
      if (did) { say(`short look, read ${[...new Set(log.slice(from))].map(short).join(" ") || "nothing"}`); return did; }
      const folders = [...a.folders].filter(([f, at]: any) => statSync(f, { throwIfNoEntry: false })?.mtimeMs !== at).map(([f, at]: any) => `${short(f)} ${Number.isNaN(at) ? "changed as it was scanned" : "changed"}`);
      say(`full look, as ${!a.held ? "the last left nothing to compare with" : a.holders().held !== a.held ? "who has what open differs" : folders.length ? `folder ${folders.join(", ")}` : "a session's row or age differs"}`);
      return did;
    };
    a.scan = () => { say("full scan"); scan(); };
  } };
}

test("on a real file system, by the events the system really sends, each change shows as a scan of everything shows it", async (t) => {
  const trace = traced(t), h = harness(t, { adapter: { listenHooks: false } }), s: Session[] = Array.from({ length: 6 }, () => h.completed());
  settle(h.config); await h.adapter.start();
  const { a, reads, same } = observed(h), [one, two, three, four, five, six] = s as [Session, Session, Session, Session, Session, Session];
  // Only events may show it: nothing here reads the adapter, and its own full scan every 30 s is off.
  clearInterval(a.rescan); trace.looks(a);
  const text = (f: Session) => a.rows.get(f.id)?.transcript.reply?.text;
  const said = (f: Session, words: string) => a.rows.get(f.id)?.transcript.replies().some((r: any) => r.text === words);
  /** Each transcript by its path, by an open file, and as last read: where a system is late to say it grew, these differ. */
  const sizes = () => s.filter((f) => existsSync(f.path)).map((f) => {
    const fd = openSync(f.path, "r"); try { return `${trace.short(f.path)} ${statSync(f.path).size}/${fs.fstatSync(fd).size}/${a.readers.get(f.path)?.offset}`; } finally { closeSync(fd); }
  }).join(", ");
  const shows = async (what: string, change: () => void, seen: () => boolean) => {
    const at = Date.now(); reads.length = trace.lines.length = 0; change();
    await until(seen, 5_000 * SLOW).catch(() => assert.fail(`${what}: no event showed it.\nSizes by path/open file/last read: ${sizes()}\n${trace.lines.join("\n") || "No event, and no look."}`));
    t.diagnostic(`${what}: ${Date.now() - at} ms: ${trace.lines.join("; ")}`);
    const read = [...new Set(reads)].sort(), why = `${what}\n${trace.lines.join("\n")}`; same(why); return { read, why };
  };
  /** That no other is read, on any system. */
  const alone = ({ read, why }: { read: string[]; why: string }, ...files: Session[]) => assert.deepEqual(read, files.map((f) => f.path).sort(), why);
  alone(await shows("append", () => reply(one, "Appended."), () => text(one) === "Appended."), one);
  // Windows says nothing of a file while the program writing it keeps it open: its folder's entry is updated as it's closed.
  // So nothing can show it at once there, but the next look at anything does, and closing it.
  const fd = openSync(two.path, "a"), last = readFileSync(two.path, "utf8").trimEnd().split("\n").at(-1)!;
  const write = (words: string) => { writeSync(fd, last.replace("Synthetic answer.", words).replace("reply-1", words).replace("turn-1", words) + "\n"); };
  try {
    if (WINDOWS) {
      trace.lines.length = 0; write("Kept open."); await pause(1500);
      t.diagnostic(`append to a file kept open, after 1500 ms: ${trace.lines.join("; ") || "no event"}; sizes by path/open file/last read: ${sizes()}`);
    } else alone(await shows("append to a file kept open", () => write("Kept open."), () => said(two, "Kept open.")), two);
    alone(await shows("another's append, with that file open", () => { write("Still open."); reply(six, "Beside it."); }, () => text(six) === "Beside it." && said(two, "Still open.")), two, six);
    write("As it closes.");
  } finally { closeSync(fd); }
  await shows("that file closed", () => {}, () => said(two, "As it closes."));
  await shows("truncate", () => { writeFileSync(three.path, ""); reply(three, "Begun again."); }, () => text(three) === "Begun again.");
  await shows("replace by rename", () => { const next = { ...four, path: four.path + ".new" }; copyFileSync(five.path, next.path); appendFileSync(next.path, readFileSync(five.path, "utf8").replaceAll("Synthetic answer.", "Replaced.").replaceAll(/20\d\d-/g, "2999-")); renameSync(next.path, four.path); }, () => text(four) === "Replaced.");
  await shows("append to the replaced", () => reply(four, "After it.", { timestamp: "2999-12-31T00:00:00.000Z" }), () => a.rows.get(four.id)?.transcript.replies().some((r: any) => r.text === "After it."));
  await shows("delete", () => rmSync(five.path), () => !a.rows.has(five.id));
  let made!: Session, inner!: Session; const folder = join(h.cwd, "inner"); mkdirSync(folder);
  await shows("new file", () => { made = h.completed(); }, () => a.rows.has(made.id));
  await shows("new folder", () => { inner = h.completed(randomUUID(), folder); }, () => a.rows.has(inner.id));
  await shows("append in the new folder", () => reply(inner, "There too."), () => text(inner) === "There too.");
  await shows("a session opened", () => { h.registry(one.id, "waiting"); }, () => a.rows.get(one.id).item.status === "waiting");
  await shows("and closed", () => rmSync(join(h.config, "sessions", `${process.pid}.json`)), () => a.rows.get(one.id).item.status === "completed");
});

test("a change whose event was lost shows at the next event of any session", async (t) => {
  const x = await six(t), [one, two, three, four] = x.s as [Session, Session, Session, Session], last = x.s[5]!;
  // An append, a new session, a deletion, and one replaced by a file of the same size and time.
  reply(one, "Lost."); assert.deepEqual(await x.look(), { reads: [one.path], heard: [{ ids: [one.id], urgent: false }] }); x.same();
  const made = x.h.completed(); assert.deepEqual((await x.look()).heard, [{ ids: [made.id], urgent: false }]); x.same();
  settle(x.h.config); x.a.scan(); rmSync(two.path); assert.deepEqual((await x.look()).heard, [{ ids: [two.id], urgent: false }]); x.same();
  settle(x.h.config); x.a.scan();
  const st = statSync(three.path); writeFileSync(three.path + ".new", readFileSync(three.path, "utf8").replace("Synthetic answer.", "Different answer."));
  utimesSync(three.path + ".new", st.atime, st.mtime); renameSync(three.path + ".new", three.path);
  assert.equal(statSync(three.path).size, st.size); await x.look();
  assert.equal(x.a.rows.get(three.id).transcript.reply.text, "Different answer."); x.same();
  // One too old to list is written to again, and a new project's folder is made.
  const past = new Date(Date.now() - 40 * DAY); utimesSync(four.path, past, past); await x.look(); assert.equal(x.a.rows.has(four.id), false); x.same();
  settle(x.h.config); x.a.scan(); reply(four, "Back."); assert.deepEqual((await x.look()).heard, [{ ids: [four.id], urgent: false }]); x.same();
  const folder = join(x.h.cwd, "inner"); mkdirSync(folder); const inner = x.h.completed(randomUUID(), folder);
  assert.deepEqual((await x.look()).heard, [{ ids: [inner.id], urgent: false }]); x.same();
  // A session made in the same second as the scan before it, where the system keeps whole seconds.
  const kept = dirname(one.path), second = new Date(Math.floor(Date.now() / 1000) * 1000); utimesSync(kept, second, second); x.a.scan();
  const next = x.h.completed(); utimesSync(kept, second, second); assert.deepEqual((await x.look()).heard, [{ ids: [next.id], urgent: false }]); x.same();
  settle(x.h.config); x.a.scan(); reply(last, "One again."); assert.deepEqual((await x.look()).reads, [last.path]);
});

test("what no file event tells is seen at the next event of any session", async (t) => {
  const x = await six(t, { policy: { actions: ["settle", "snooze", "archive", "start_work"] } }), [writer, other] = x.s as [Session, Session];
  const heard = async () => (await x.look()).heard;
  // A live session's state; then its end.
  x.h.registry(other.id, "waiting"); assert.deepEqual(await heard(), [{ ids: [other.id], urgent: true }]); x.same();
  assert.deepEqual((await x.look()).reads, [], "a live session doesn't have the rest read");
  rmSync(join(x.h.config, "sessions", `${process.pid}.json`)); assert.deepEqual(await heard(), [{ ids: [other.id], urgent: false }]); x.same();
  // A snooze that ended.
  await x.h.adapter.execute({ kind: "snooze", itemId: other.id, until: new Date(x.h.clock.now + 1000).toISOString() }, "s1");
  assert.deepEqual((await x.look()).reads, []);
  x.h.clock.now += 2000; assert.deepEqual(await heard(), [{ ids: [other.id], urgent: false }]); x.same();
  // Settled by another process with the same records.
  const beside = x.h.reopen() as any; beside.store.apply(other.id, "settle", new Date(x.h.clock.now + 60_000).toISOString());
  assert.deepEqual(await heard(), [{ ids: [other.id], urgent: false }]); x.same();
  // A session's folder leads outside what 10 & 2 may see, and then is back.
  const folder = join(x.h.cwd, "inner"); mkdirSync(folder); const inner = x.h.completed(randomUUID(), folder); await x.look(); settle(x.h.config); x.a.scan();
  const outside = join(x.h.root, "outside"); mkdirSync(outside);
  renameSync(folder, folder + "-away"); symlinkSync(outside, folder, "junction"); assert.deepEqual(await heard(), [{ ids: [inner.id], urgent: false }]); x.same();
  rmSync(folder); renameSync(folder + "-away", folder); assert.deepEqual(await heard(), [{ ids: [inner.id], urgent: false }]); x.same();
  // A new place to start work in, trusted in Claude Code since.
  mkdirSync(join(folder, ".git")); writeFileSync(join(x.h.config, ".claude.json"), JSON.stringify({ projects: { [folder]: { hasTrustDialogAccepted: true } } }));
  assert.equal(x.h.adapter.places().length, 1); await x.look(); assert.equal(x.h.adapter.places().length, 2); x.same();
  const idle = join(x.h.cwd, "idle"); mkdirSync(join(idle, ".git"), { recursive: true }); writeFileSync(join(x.h.config, ".claude.json"), JSON.stringify({ projects: { [folder]: { hasTrustDialogAccepted: true }, [idle]: { hasTrustDialogAccepted: true } } }));
  assert.deepEqual((await x.look()).reads, []); assert.equal(x.h.adapter.places().length, 3); x.same();
  // The project's repository is gone, so its sessions' group and places are others.
  renameSync(join(x.h.cwd, ".git"), join(x.h.cwd, "was-git")); mkdirSync(join(x.h.root, ".git"));
  await x.look(); assert.equal(x.a.rows.get(other.id).item.group, basename(x.h.root)); x.same();
  // The fourteen days pass for one last active then, though its file was touched since.
  const quiet = x.h.transcript(); quiet.append({ type: "user", message: { content: "Long ago." }, timestamp: new Date(x.h.clock.now - 14 * DAY + 60_000).toISOString() });
  assert.deepEqual(await heard(), [{ ids: [quiet.id], urgent: false }]); settle(x.h.config); x.a.scan();
  x.h.clock.now += 120_000; assert.deepEqual(await heard(), [{ ids: [quiet.id], urgent: false }]); x.same();
  // The fourteen days pass for every session but the one that writes.
  x.h.clock.now += 14 * DAY + 60_000; reply(writer, "Still here."); utimesSync(writer.path, new Date(x.h.clock.now), new Date(x.h.clock.now));
  await x.look(); assert.deepEqual([...x.a.rows.keys()], [writer.id]); x.same();
});

test("what hooks hold, and what this process records itself, shows at the next look though no file changed", async (t) => {
  const x = await six(t, { policy: { actions: ["follow_up", "settle", "snooze", "archive"] } }), [one, two, three] = x.s as [Session, Session, Session], a = x.a;
  const looks: Record<string, () => Promise<void>> = { "an event": async () => { await x.look(); }, "a list": async () => { x.heard.length = 0; await x.h.adapter.list(); }, "its own report": async () => { x.heard.length = 0; await x.h.adapter.report(one.id); } };
  const item = (f: Session) => a.rows.get(f.id)?.item;
  x.h.registry(one.id, "waiting"); a.scan(); settle(x.h.config); a.scan();
  for (const [what, look] of Object.entries(looks)) {
    // As the test above it all rests on: a question the hook takes, and lets go.
    const hook = hookEnd(); assert.equal(a.hold(one.id, hook, QUESTION), true); await look();
    assert.equal(item(one).questionKind, "input", what); assert.deepEqual(x.heard, [{ ids: [one.id], urgent: false }], what); x.same(what);
    assert.deepEqual((await x.h.adapter.report(one.id)).choices, ["Yes", "No"], what);
    hook.emit("close"); await look(); assert.equal(item(one).questionKind, undefined, what); assert.deepEqual(x.heard, [{ ids: [one.id], urgent: false }], what); x.same(what);
    // Its own records, with no scan of its own after them.
    a.store.apply(one.id, "settle", new Date(x.h.clock.now + 60_000).toISOString()); await look(); assert.equal(item(one).settled, true, what); x.same(what);
    a.store.apply(one.id, "unsettle", ""); await look(); assert.equal(item(one).settled, false, what); x.same(what);
  }
  const held = hookEnd(); await a.holdGate(two.id, held, "npm publish", "npm publish"); await x.look(); assert.equal(item(two).gate.command, "npm publish"); x.same();
  held.emit("close"); await x.look(); assert.equal(item(two).gate, undefined); x.same();
  a.store.begin("K", "h", three.id); a.store.started(three.id, process.pid, procStart(process.pid, process.platform, a.images)); await x.look(); assert.equal(item(three).status, "running"); x.same();
  a.store.ended(three.id); await x.look(); assert.equal(item(three).status, "completed"); x.same();
  const sdk = x.h.transcript(); sdk.append({ type: "user", uuid: "s", entrypoint: "sdk-cli", message: { content: "Its run." } }); settle(x.h.config); a.scan(); assert.equal(a.rows.has(sdk.id), false);
  a.store.markStarted(sdk.id); await x.look(); assert.ok(a.rows.has(sdk.id)); x.same();
  // A snooze begins again when the clock is set back.
  a.store.apply(two.id, "snooze", new Date(x.h.clock.now).toISOString(), new Date(x.h.clock.now + 1000).toISOString()); x.h.clock.now += 5000; await x.look(); assert.equal(item(two).snoozedUntil, null);
  x.h.clock.now -= 5000; await x.look(); assert.ok(item(two).snoozedUntil); x.same();
});

test("all that a row, its notice and a report are made from is looked at for changes", () => {
  // What each reads of the adapter's own. Something new here must be compared in `holders`, or looked at in `refresh`,
  // before it's added: else a row stays as it was until the next full scan.
  const reads = (method: string) => {
    const code = (ClaudeAdapter.prototype as any)[method].toString().replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    return [...new Set([...code.matchAll(/this\.((?:opts|store|gates|asks)\.\w+|\w+)/g)].map((m: any) => m[1]))].sort();
  };
  assert.deepEqual(Object.fromEntries(["rowOf", "announce", "askingIn", "report", "tooOld", "cutoff", "leftOut", "ruledOut"].map((m) => [m, reads(m)])), {
    rowOf: ["asks.has", "gates.get", "now", "opts.policy", "store.overlay", "store.run", "store.startedByDriver"],
    announce: ["askingIn", "asks.has", "keys", "listeners", "questions", "watchHeld"],
    // Of the row's own transcript and holders, compared as rowOf's are, and the policy, asked again each time.
    askingIn: ["opts"],
    report: ["askingIn", "asks.get", "fresh", "gates.get", "leftOut", "row"],
    tooOld: ["store.runs"], cutoff: ["now", "opts.days"], leftOut: ["opts.policy", "store.startedByDriver"], ruledOut: ["leftOut"],
  });
});

test("a policy that changes shows at the next event, whichever session's it is", async (t) => {
  const x = await six(t), mine = x.h.policy as Policy, projects = mine.projects;
  const told = async () => { const ids = (await x.look()).heard[0]?.ids.length; x.same(); return ids; };
  mine.projects = []; assert.equal(await told(), 6); mine.projects = projects; assert.equal(await told(), 6);
  mine.claude = false; assert.equal(await told(), 6); mine.claude = true; assert.equal(await told(), 6);
});

test("a transcript left out on its first records is never read when it's written to", async (t) => {
  const x = await six(t), sdk = x.h.transcript();
  sdk.append({ type: "user", uuid: "s1", entrypoint: "sdk-ts", message: { content: "An app's prompt." } });
  settle(x.h.config); x.a.scan(); reply(sdk, "An app's.");
  assert.deepEqual(await x.look(), { reads: [], heard: [] });
});

test("a session with a transcript in two folders shows the newest, whichever is written to", async (t) => {
  const x = await six(t), f = x.s[0]!, sub = join(x.h.cwd, "sub"), second = join(x.h.config, "projects", projectFolder(sub)!, `${f.id}.jsonl`);
  mkdirSync(sub); mkdirSync(dirname(second)); copyFileSync(f.path, second); settle(x.h.config); x.a.scan();
  for (const [n, path] of [f.path, second, f.path].entries()) {
    const at = new Date(x.h.clock.now + n * 5000 + 5000);
    appendFileSync(path, JSON.stringify({ type: "assistant", version: "2.1.310", cwd: x.h.cwd, uuid: `c${n}`, timestamp: at.toISOString(), message: { content: [{ type: "text", text: `Copy ${n}.` }], stop_reason: "end_turn" } }) + "\n");
    utimesSync(path, at, at);
    assert.deepEqual((await x.look()).reads, [path]); assert.equal(x.a.rows.get(f.id).transcript.path, path); x.same();
  }
});

test("a held question answered in the terminal is let go by the session's own write, and the next event reads everything", async (t) => {
  const x = await six(t), f = x.s[0]!;
  f.append({ type: "assistant", uuid: "ask", message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Tabs?", options: [] }] } }], stop_reason: "tool_use" } });
  x.h.registry(f.id, "waiting");
  let ended = false;
  x.a.asks.set(f.id, { socket: { end: () => { ended = true; } }, questions: [], heldAt: new Date(x.h.clock.now).toISOString() });
  x.a.scan(); assert.equal(ended, false);
  f.append({ type: "user", timestamp: new Date(x.h.clock.now + 1000).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "Yes" }] } });
  const r = await x.look();
  assert.deepEqual(r.reads, [f.path]); assert.equal(ended, true); assert.deepEqual(r.heard, [{ ids: [f.id], urgent: false }]);
  assert.deepEqual((await x.look()).reads, x.all);
});

test("a change made before a new watch is live shows with no event, by one more look that costs no full scan and ends there", async (t) => {
  // As macOS, where a watch says nothing of what happens until a moment after it's made; here it never does.
  const listeners = new Map<string, (event: string, name: string | null) => void>();
  t.mock.method(fs, "watch", (path: string, _: unknown, listener: any) => { listeners.set(path, listener); return { on() {}, close() { listeners.delete(path); } }; });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const h = harness(t, { adapter: { listenHooks: false } }), s: Session[] = Array.from({ length: 6 }, () => h.completed()); settle(h.config);
  const a = h.adapter as any, looks: { full: boolean; at: number }[] = [], refresh = a.refresh.bind(a), scan = a.scan.bind(a);
  a.refresh = (...only: any[]) => { const at = performance.now(), did = refresh(...only); if (did) looks.push({ full: false, at }); return did; };
  a.scan = () => { looks.push({ full: true, at: performance.now() }); scan(); };
  const text = (f: Session) => a.rows.get(f.id)?.transcript.reply?.text;
  await h.adapter.start(); clearInterval(a.rescan); const { same } = observed(h);
  reply(s[0]!, "At once."); assert.deepEqual(looks.map((l) => l.full), [true]); const due = a.debounce;
  await until(() => text(s[0]!) === "At once."); assert.deepEqual(looks.map((l) => l.full), [true, false], "a short look"); assert.equal(due.hasRef(), false, "it kept no process running");
  // Nothing was watched anew, so nothing follows.
  assert.equal(a.debounce, null); await pause(600); assert.equal(looks.length, 2);
  // A session made since: its own watch is as new.
  const made = h.completed(), folder = dirname(made.path); settle(h.config); looks.length = 0;
  listeners.get(folder)!("rename", basename(made.path)); await until(() => a.rows.has(made.id)); assert.ok(listeners.has(made.path));
  reply(made, "Its second."); await until(() => text(made) === "Its second."); assert.deepEqual(looks.map((l) => l.full), [true, false]);
  assert.equal(a.debounce, null); same();
  // A look already due would come too soon: it's put off.
  a.schedule(); await pause(150); h.completed(); settle(h.config); looks.length = 0; a.scan();
  await until(() => looks.length === 2); assert.ok(looks[1]!.at - looks[0]!.at >= 240, `${looks[1]!.at - looks[0]!.at} ms`);
});

test("a watch the system refuses, or one on something replaced, costs no more than its own events", async (t) => {
  const real = fs.watch, listeners = new Map<string, (event: string, name: string | null) => void>(); let refuse = true;
  t.mock.method(fs, "watch", (path: string, _: unknown, listener: any) => {
    if (refuse && path.endsWith(".jsonl")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    listeners.set(path, listener); return { on() {}, close() { if (listeners.get(path) === listener) listeners.delete(path); } };
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); assert.equal(fs.watch, real); });
  const h = harness(t, { adapter: { listenHooks: false } }), s: Session[] = Array.from({ length: 6 }, () => h.completed()), folder = dirname(s[0]!.path);
  settle(h.config); await h.adapter.start();
  const { a, reads, same } = observed(h);
  const event = async (path: string, ...said: [string, string | null]) => { reads.length = 0; listeners.get(path)!(...said); await until(() => !a.debounce); return [...new Set(reads)]; };
  // Every way a system words it: named, unnamed, as a rename.
  for (const [n, said] of ([["change", basename(s[1]!.path)], ["change", null], ["rename", basename(s[1]!.path)], ["change", "another"]] as [string, string | null][]).entries()) {
    reply(s[1]!, `Unwatched ${n}.`); assert.deepEqual(await event(folder, ...said), [s[1]!.path]); same();
  }
  assert.equal(listeners.has(s[1]!.path), false); refuse = false;
  await event(folder, "change", null); assert.ok(listeners.has(s[1]!.path), "tried again at each event");
  const before = listeners.get(folder); await event(folder, "rename", basename(folder));
  assert.ok(listeners.has(folder)); assert.notEqual(listeners.get(folder), before, "what's there now is watched");
});

test("a list after a second looks at everything, a report only at its own session, and neither reads what hasn't changed", async (t) => {
  const x = await six(t, { adapter: { readCacheMs: 300 } }), [one, two, three] = x.s as [Session, Session, Session], a = x.h.adapter;
  const stats: string[] = [], real = fs.statSync; t.mock.method(fs, "statSync", (path: string, o: any) => { if (path.endsWith(".jsonl")) stats.push(path); return (real as any)(path, o); });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const later = async () => { await pause(320); if (x.a.debounce) await until(() => !x.a.debounce); await pause(320); x.reads.length = x.heard.length = stats.length = 0; };
  await later(); await a.list(); assert.deepEqual(x.reads, []); assert.deepEqual([...new Set(stats)].sort(), x.all, "each is looked at");
  stats.length = 0; await a.list(); await a.report(one.id); assert.deepEqual(stats, [], "not again within the time a look is good for");
  // Their events were lost.
  await later(); reply(one, "Its own."); reply(two, "Another's.");
  assert.equal((await a.report(one.id)).text, "Its own."); assert.deepEqual([...new Set(stats)], [one.path]); assert.deepEqual([...new Set(x.reads)], [one.path]);
  assert.deepEqual(x.heard, [{ ids: [one.id], urgent: false }]);
  await until(() => x.heard.length === 2); assert.deepEqual(x.heard[1], { ids: [two.id], urgent: false }, "the others are looked at right after");
  await later(); reply(two, "Another's again."); await a.report(one.id); await a.list();
  assert.deepEqual(x.heard, [{ ids: [two.id], urgent: false }], "a look at one is no look at the others");
  await later(); reply(three, "Newest."); assert.equal((await a.replies(three.id))[0]!.text, "Newest."); assert.deepEqual([...new Set(x.reads)], [three.path]);
  await later(); assert.equal((await a.firstAsk(two.id))?.text, "Synthetic request."); assert.deepEqual(x.reads, []); x.same();
});

test("a read of one session is right when only something beside its transcript says so", async (t) => {
  const x = await six(t), [one, two, three] = x.s as [Session, Session, Session], a = x.h.adapter, hidden = /isn't visible/;
  const quiet = async () => { settle(x.h.config); x.a.scan(); };
  // Too old to be listed, then written to again.
  const past = new Date(Date.now() - 40 * DAY); utimesSync(one.path, past, past); await assert.rejects(a.report(one.id), hidden); await quiet();
  reply(one, "Back."); assert.equal((await a.report(one.id)).text, "Back."); x.same();
  // A newer copy in another folder.
  const folder = join(x.h.config, "projects", "-elsewhere"); mkdirSync(folder); await quiet();
  const copy = join(folder, basename(two.path)); copyFileSync(two.path, copy); utimesSync(copy, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  appendFileSync(copy, JSON.stringify({ type: "assistant", version: "2.1.310", cwd: x.h.cwd, uuid: "c", timestamp: new Date(x.h.clock.now).toISOString(), message: { content: [{ type: "text", text: "The copy." }], stop_reason: "end_turn" } }) + "\n");
  utimesSync(copy, new Date(Date.now() + 5000), new Date(Date.now() + 5000)); assert.equal((await a.report(two.id)).text, "The copy."); x.same(); await quiet();
  // Then the copy is too old to look at, until it's written to again.
  utimesSync(copy, past, past); await quiet(); assert.notEqual((await a.report(two.id)).text, "The copy.");
  utimesSync(copy, new Date(Date.now() + 9000), new Date(Date.now() + 9000)); assert.equal((await a.report(two.id)).text, "The copy."); x.same(); await quiet();
  // Open now, and waiting; then its folder can't be seen, and the policy hides them all.
  x.h.registry(three.id, "waiting"); assert.match((await a.report(three.id)).question!, /needs your input/); x.same(); await quiet();
  reply(three, "Then its mark."); three.append({ type: "system", text: "## T3 Code orchestration" }); await assert.rejects(a.report(three.id), hidden); x.same(); await quiet();
  x.h.policy.projects = []; await assert.rejects(a.report(two.id), hidden); await assert.rejects(a.replies(two.id), hidden); await assert.rejects(a.firstAsk(two.id), hidden); x.same();
});

test("a session that streams isn't written to the cache at each look, and all that was read is there at close", async (t) => {
  const x = await six(t), f = x.s[0]!, side = x.h.transcript(); side.append({ type: "user", isSidechain: true, message: { content: "Its agent's." } });
  settle(x.h.config); x.a.scan();
  const written = () => (x.a.cache.db.prepare("SELECT total_changes() AS n").get() as any).n, before = written();
  for (let n = 0; n < 5; n++) { reply(f, `Streamed ${n}.`); side.append({ type: "assistant", isSidechain: true, message: { content: [] } }); assert.deepEqual((await x.look()).reads, [f.path, side.path].sort()); }
  assert.equal(written(), before);
  await x.a.close();
  for (const [path, stub] of [[f.path, false], [side.path, true]] as const) assert.deepEqual(cached(x.h)[path], { offset: statSync(path).size, stub });
});

test("sessions restored from the cache, listed or only known as ruled out, are looked at like any other", async (t) => {
  const first = await six(t), h = first.h, folder = join(h.cwd, "inner"), outside = join(h.root, "outside"); mkdirSync(folder); mkdirSync(outside);
  const side = h.transcript(), inner = h.completed(randomUUID(), folder); side.append({ type: "user", isSidechain: true, message: { content: "Its agent's." } });
  // Its folder can't be seen once it's been listed, so it's kept as ruled out.
  first.a.scan(); renameSync(folder, folder + "-away"); symlinkSync(outside, folder, "junction"); first.a.scan(); settle(h.config); first.a.scan();
  const now = listed(first.a), x = await restarted(h, first.a), one = first.s[0]!;
  assert.equal(listed(x.a), now); assert.equal(x.a.readers.get(side.path).stub, true);
  const look = () => { x.reads.length = x.heard.length = 0; x.a.update(); return [...new Set(x.reads)]; };
  assert.deepEqual(look(), [], "what the cache had needs no reading"); x.same();
  reply(one, "After a restart."); assert.deepEqual(look(), [one.path]); assert.deepEqual(x.heard, [{ ids: [one.id], urgent: false }]); x.same();
  // Ruled out no longer: it has records of its own.
  reply(side, "Its own."); look(); assert.equal(x.a.rows.get(side.id).transcript.reply.text, "Its own."); x.same();
  rmSync(folder); renameSync(folder + "-away", folder); look(); x.same();
  assert.equal(x.a.rows.get(inner.id)?.transcript.reply.text, x.a.readers.has(inner.path) ? "Synthetic answer." : undefined);
});

test("a stub that becomes a session's newest transcript is read whole before it's listed", async (t) => {
  const first = await six(t), h = first.h, f = first.s[0]!, inner = join(h.cwd, "inner"), outside = join(h.root, "outside"), second = join(h.config, "projects", projectFolder(inner)!, basename(f.path));
  for (const d of [inner, outside, dirname(second)]) mkdirSync(d);
  // Long enough to be let in on its first records, then in a folder that can't be seen.
  const line = (record: any) => JSON.stringify({ version: "2.1.310", cwd: h.cwd, timestamp: new Date(h.clock.now).toISOString(), ...record }) + "\n";
  writeFileSync(second, line({ type: "file", content: "x".repeat(600 * 1024) }) + line({ type: "assistant", cwd: inner, uuid: "s", message: { content: [{ type: "text", text: "The second." }], stop_reason: "end_turn" } }));
  const minutesAgo = (path: string, n: number) => { const at = new Date(Date.now() - n * 60_000); utimesSync(path, at, at); };
  minutesAgo(second, 10); renameSync(inner, inner + "-away"); symlinkSync(outside, inner, "junction"); settle(h.config); first.a.scan();
  const x = await restarted(h, first.a); assert.equal(x.a.readers.get(second).stub, true); assert.equal(x.a.rows.get(f.id).transcript.path, f.path);
  // Its folder is back, unnoticed since another is listed; then that one's time moves behind it.
  rmSync(inner); renameSync(inner + "-away", inner); minutesAgo(f.path, 20); x.a.update();
  assert.equal(x.a.rows.get(f.id).transcript.reply?.text, "The second."); x.same();
});

test("a host of one session (`only`) looks at no other, and leaves the others' cache as it was", async (t) => {
  const first = await six(t), h = first.h, [one, two] = first.s as [Session, Session]; await first.a.close();
  const before = cached(h); assert.equal(Object.keys(before).length, 6);
  (h.options as any).only = one.id; const x = await restarted(h, first.a);
  reply(two, "Another's."); reply(one, "Its own."); x.reads.length = 0; x.a.update();
  assert.deepEqual([...new Set(x.reads)], [one.path]); assert.deepEqual([...x.a.rows.keys()], [one.id]); x.same();
  await x.a.close(); assert.deepEqual(cached(h), { ...before, [one.path]: { offset: statSync(one.path).size, stub: false } });
});

test("a turn that ends, and a question a hook holds, are told 20 ms after Claude Code says so, once, and anything that may not last as ever", async (t) => {
  const quiet = silent(t), h = harness(t, { adapter: { listenHooks: false, background: false } }), s = Array.from({ length: 4 }, () => h.completed()) as [Session, Session, Session, Session], [one, two, three] = s; settle(h.config);
  h.registry(one.id, "idle"); await h.adapter.start(); const a = h.adapter as any; clearInterval(a.rescan); a.scan();
  const x = observed(h), n = counting(a), heard = () => x.heard.splice(0).map(({ ids }) => ids), item = (f: Session) => a.rows.get(f.id).item, sessions = join(h.config, "sessions"), none = () => { n.full = n.whole = n.one = 0; };
  let at = h.clock.now;
  await ticking(t, a, async (pass) => {
  const says = (status: string) => { h.registry(one.id, status, { statusUpdatedAt: at += 10 }); quiet.listeners.get(sessions)!("rename", `${process.pid}.json`); };
  const writes = (f: Session, ...records: any[]) => { for (const r of records) f.append(r); quiet.listeners.get(f.path)!("change", basename(f.path)); };
  const prompt = (words: string) => ({ type: "user", promptId: words, uuid: words, promptSource: "typed", timestamp: new Date(at += 10).toISOString(), message: { content: words } }), end = (words: string) => ({ type: "assistant", uuid: words, timestamp: new Date(at += 10).toISOString(), message: { content: [{ type: "text", text: words }], stop_reason: "end_turn" } });
  // Its start isn't told early: its words may still be on their way.
  none(); says("busy"); await pass(249); assert.deepEqual(heard(), []); writes(one, prompt("Go.")); await pass(1); assert.deepEqual(heard(), [[one.id]]); assert.equal(item(one).status, "running"); assert.deepEqual([n.full, n.whole], [0, 1], "a state that changes has nothing read in full"); await pass(300); x.heard.length = 0; none();
  // Its end is, once both say so, by a look at that session; the look at everything, still due, has nothing more to tell.
  writes(one, end("Done.")); says("idle"); await pass(19); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), [[one.id]]); assert.deepEqual([item(one).status, a.rows.get(one.id).transcript.reply.text], ["completed", "Done."]); assert.deepEqual(n, { full: 0, whole: 0, one: 1 });
  await pass(229); assert.equal(n.whole, 0); await pass(1); assert.equal(n.whole, 1, "the look that was due comes when it was"); assert.deepEqual(heard(), []); x.same(); await pass(300); none();
  // Whichever is written first, half of it is never told: the look at everything tells it all.
  says("busy"); writes(one, prompt("Again.")); await pass(300); x.heard.length = 0; says("idle"); await pass(100); assert.deepEqual(heard(), []); assert.equal(item(one).status, "running", "nor shown"); writes(one, end("Late.")); await pass(149); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), [[one.id]]); assert.equal(item(one).status, "completed"); x.same(); await pass(300);
  // Words typed meanwhile wait: its end isn't the end.
  says("busy"); writes(one, prompt("More.")); await pass(300); x.heard.length = 0; writes(one, { type: "queue-operation", operation: "enqueue", content: "And then?", timestamp: new Date(at += 10).toISOString() }, end("So far.")); says("idle"); none(); await pass(249); assert.deepEqual(heard(), []); await pass(300); assert.deepEqual([n.full, n.whole], [0, 1], "what was read and not told costs no full scan");
  writes(one, { type: "queue-operation", operation: "remove", content: "And then?", timestamp: new Date(at += 10).toISOString() }); await pass(300); x.heard.length = 0;
  // A question only a hook tells of, whichever comes first; a tool's permission, whose call may still be being written, waits.
  says("waiting"); await pass(100); assert.deepEqual(heard(), []); await pass(200); says("busy"); await pass(300); x.heard.length = 0;
  says("busy"); await pass(300); const hook = hookEnd(); a.hold(one.id, hook, QUESTION); await pass(50); x.heard.length = 0; says("waiting"); await pass(20); assert.deepEqual(x.heard.splice(0), [{ ids: [one.id], urgent: true }]); assert.equal(item(one).questionKind, "input"); await pass(300); assert.deepEqual(heard(), []); x.same(); hook.emit("close"); says("busy"); await pass(300); x.heard.length = 0;
  // (Holding it has everything read at once, as ever; then that it can be answered is told.)
  says("waiting"); a.hold(one.id, hookEnd(), QUESTION); assert.deepEqual(x.heard.splice(0), [{ ids: [one.id], urgent: true }]); await pass(20); assert.deepEqual(x.heard.splice(0), [{ ids: [one.id], urgent: false }]); await pass(300); assert.deepEqual(heard(), []); x.same();
  // Driver's own run of another: at its end.
  const run = (f: Session) => { assert.ok(a.store.begin(`k-${f.id}-${at}`, "h", f.id)); a.store.started(f.id, process.pid, procStart(process.pid, process.platform, a.images)); };
  await run(two); writes(two, prompt("Yours.")); await pass(300); x.heard.length = 0; assert.equal(item(two).status, "running"); none(); two.append(end("Mine.")); const held = watches(a); a.over(two.id, process.pid); await pass(20); assert.equal(held(), 1, "its process is asked about no more"); assert.deepEqual(heard(), [[two.id]]); assert.equal(item(two).status, "completed"); assert.deepEqual(n, { full: 0, whole: 0, one: 1 }); await pass(300); assert.deepEqual(heard(), []); x.same();
  // Something else written to the records as it ended: left to the look at everything, which reads it all.
  await run(three); writes(three, prompt("Yours.")); await pass(300); x.heard.length = 0; const beside = h.reopen() as any; beside.store.apply(s[3].id, "settle", new Date(at + 60_000).toISOString()); three.append(end("Mine.")); a.over(three.id, process.pid); await pass(249); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard().flat().sort(), [three.id, s[3].id].sort()); x.same();
  });
});

test("a session that streams is looked at no more often than before, and the look after a new watch keeps its time", async (t) => {
  const quiet = silent(t), h = harness(t, { adapter: { listenHooks: false, background: false } }), one = h.completed(); settle(h.config); h.registry(one.id, "busy"); await h.adapter.start();
  const a = h.adapter as any; clearInterval(a.rescan); a.scan(); const x = observed(h), n = counting(a);
  await ticking(t, a, async (pass) => {
  for (let ms = 0; ms < 10_000; ms += 100) { reply(one, `Word ${ms}.`, { message: { content: [{ type: "text", text: `Word ${ms}.` }], stop_reason: null } }); quiet.listeners.get(one.path)!("change", basename(one.path)); await pass(100); }
  // Every 250 ms from the first event since the last look: each 300 ms here.
  assert.deepEqual([n.full, n.one], [0, 0]); assert.ok(n.whole >= 33 && n.whole <= 34, `${n.whole} looks`); await pass(300); assert.equal(a.debounce, null); x.same();
  // A new watch is live only a moment after it's made: the look that waits for that isn't brought forward.
  const made = h.completed(); settle(h.config); n.whole = 0; a.update(); assert.ok(a.watchers.has(made.path)); h.registry(one.id, "idle"); quiet.listeners.get(join(h.config, "sessions"))!("rename", `${process.pid}.json`);
  const { whole } = n; await pass(249); assert.equal(n.whole, whole); await pass(1); assert.equal(n.whole, whole + 1);
  });
});

test("an action that sends nothing looks at its own session, and one that sends has everything read", async (t) => {
  const x = await six(t, { policy: { actions: ["follow_up", "settle", "snooze", "archive"] }, adapter: { background: false } }), [one, two] = x.s as [Session, Session];
  // One that's gone, or was archived by another process, is refused as ever; one another process settled meanwhile keeps that.
  rmSync(two.path); assert.match(await x.a.check({ kind: "settle", itemId: two.id }), /isn't visible/); settle(x.h.config); x.a.scan();
  const beside = x.h.reopen() as any, at = new Date(x.h.clock.now + 60_000).toISOString(), three = x.s[2]!, four = x.s[3]!; beside.store.apply(three.id, "archive", at); assert.match(await x.a.check({ kind: "settle", itemId: three.id }), /isn't visible/);
  meanwhile(x.a, () => beside.store.apply(four.id, "settle", at)); assert.deepEqual(await x.a.execute({ kind: "snooze", itemId: one.id, until: at }, "k1"), { ok: true }); await x.look(); assert.equal(x.a.rows.get(four.id).item.settled, true); x.same();
  // One whose transcript can't be seen now, by a look at it alone: what that read, and then left, isn't lost on the next.
  const five = x.s[4]!; five.append({ type: "system", text: "## T3 Code orchestration" }); assert.match(await x.a.check({ kind: "settle", itemId: five.id }), /isn't visible/); x.same();
  const ids = [one.id, ...[...x.a.rows.keys()].filter((id) => id !== one.id)]; x.a.look(); await countsScans(x.a, ids, () => x.h.clock.now, [{ kind: "follow_up", itemId: one.id, message: "Go on." }, { kind: "stop", itemId: one.id }, { kind: "start_work", placeId: "none", message: "Go.", profile: { name: "n", runtimeMode: "auto", workspace: "root", interactionMode: "default" } } as any]);
});

test("after any changes, all of their events lost, a scan of everything changes nothing and tells nobody, nor does a restart", async (t) => {
  const seed = Number(process.env.RESCAN_SEED ?? 20261226), steps = Number(process.env.RESCAN_STEPS ?? 120);
  t.diagnostic(`RESCAN_SEED=${seed}`);
  let n = seed >>> 0;
  const rnd = () => { n = n + 0x6d2b79f5 | 0; let v = Math.imul(n ^ n >>> 15, 1 | n); v = v + Math.imul(v ^ v >>> 7, 61 | v) ^ v; return ((v ^ v >>> 14) >>> 0) / 2 ** 32; };
  const int = (k: number) => Math.floor(rnd() * k), pick = <T,>(of: T[]) => of[int(of.length)]!;
  const x: any = await six(t, { policy: { actions: ["follow_up", "settle", "snooze", "archive", "start_work"] }, adapter: { background: false } }), h: ReturnType<typeof harness> = x.h; let a = x.a;
  const cwds = [h.cwd, join(h.cwd, "one"), join(h.cwd, "two"), join(h.root, "hidden")]; for (const c of cwds) mkdirSync(c, { recursive: true });
  const visible = h.policy.projects, beside = h.reopen() as any, files = [...x.s];
  const there = () => { const f = files.filter((f) => existsSync(f.path)); return f.length ? pick(f) : (files.push(h.completed()), files.at(-1)!); };
  const ago = (days: number) => new Date(Date.now() - days * DAY); let k = 0;
  const write = () => reply(there(), `r${k}`, { timestamp: new Date(h.clock.now + k * 10).toISOString() });
  const hooks: any[] = [], hook = () => { const end = hookEnd(); hooks.push(end); return end; };
  /** The session that's open, or else one that now is, waiting. */
  const waiting = () => { const now = [...a.rows.values()].find((r: any) => r.live.length)?.item.id; if (now) return now; const f = there(); h.registry(f.id, "waiting", { statusUpdatedAt: h.clock.now + k }); return f.id; };
  const act = async (kind: string) => { const itemId = a.rows.size ? pick([...a.rows.keys()]) : there().id; await a.execute({ kind, itemId, ...(kind === "snooze" ? { until: new Date(h.clock.now + 3000).toISOString() } : kind === "follow_up" ? { message: "Carry on." } : {}) }, `act-${k}-${kind}`); return itemId; };
  const runs = ours(beside.store, there);
  const own = (id: string) => pick<() => void>(runs.mine(id) ? [() => {}] : [
    () => a.store.apply(id, pick(["settle", "snooze", "unsettle", "unsnooze"]), new Date(h.clock.now).toISOString(), new Date(h.clock.now + 3000).toISOString()), () => a.store.markStarted(id),
    () => { if (a.store.begin(`own-${k}-${id}`, "h", id)) a.store.started(id, process.pid, procStart(process.pid, process.platform, a.images)); }, () => a.store.ended(id)])();
  const changes: Record<string, () => unknown> = {
    ...runs.steps,
    // What this process holds or records itself: no file of a session changes.
    question: () => a.hold(waiting(), hook(), QUESTION), plan: () => a.hold(waiting(), hook(), { tool: "ExitPlanMode", plan: "Do it." }), "held command": () => a.holdGate(waiting(), hook(), "npm publish", "npm publish"),
    "hook goes": () => { hooks.pop()?.emit("close"); }, "command answered": async () => { for (const id of a.gates.ids()) await a.answerHold(id, a.gates.get(id).id, rnd() < 0.5); },
    // Its turn ends, and it's looked at early; or its state is another's doing, or half written.
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`ends, early ${i}`, async () => {
      const f = files.filter((f) => existsSync(f.path) && a.rows.get(f.id)?.live.length)[0]; if (!f) return;
      if (rnd() < 0.8) reply(f, `ended ${k}`, { timestamp: new Date(h.clock.now + k * 10).toISOString() }); if (rnd() < 0.8) h.registry(f.id, pick(["idle", "idle", "idle", "busy", "waiting"]), { statusUpdatedAt: h.clock.now + k });
      if (await early(a, f.id, x.heard, `step ${k} (RESCAN_SEED=${seed})`)) sooner++;
    }])),
    ...Object.fromEntries([1, 2, 3, 4].map((i) => [`early ${i}`, async () => { if (a.rows.size) { const open = [...a.rows.values()].filter((r: any) => r.live.length).map((r: any) => r.item.id); if (await early(a, open.length && rnd() < 0.7 ? pick(open) : pick([...a.rows.keys()]) as string, x.heard, `step ${k} (RESCAN_SEED=${seed})`)) sooner++; } }])),
    ...Object.fromEntries(QUIET.map((kind) => [kind, () => acts(a, quiet(kind, a.rows.size && rnd() < 0.8 ? pick([...a.rows.keys()]) as string : there().id, h.clock.now) as any, `act-${k}-${kind}`, x.heard, rnd, `step ${k} (RESCAN_SEED=${seed})`)])), own: () => own(there().id), "own of a listed": () => { if (a.rows.size) own(pick([...a.rows.keys()])); },
    // Until its run has ended: it writes to its transcript meanwhile.
    send: async () => { const id = await act("follow_up"); await until(() => !a.store.run(id) || a.store.run(id).pid === process.pid || runs.mine(id), 5000 * SLOW); }, earlier: () => { h.clock.now -= 2000; },
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`write ${i}`, write])),
    prompt: () => there().append({ type: "user", promptId: `p${k}`, uuid: `p${k}`, promptSource: "typed", message: { content: `Prompt ${k}.` } }),
    title: () => there().append({ type: "custom-title", customTitle: `Title ${k}` }), corrupt: () => appendFileSync(there().path, "{half a line"), "line end": () => appendFileSync(there().path, "\n"),
    mark: () => there().append({ type: "system", text: "## T3 Code orchestration" }), sidechain: () => there().append({ type: "user", isSidechain: true }), moved: () => there().append({ type: "cost-state", cwd: pick(cwds) }),
    truncate: () => writeFileSync(there().path, ""), again: () => { const f = there(); writeFileSync(f.path, ""); reply(f, `again ${k}`); },
    replace: () => { const f = there(); copyFileSync(there().path, f.path + ".new"); renameSync(f.path + ".new", f.path); },
    remove: () => rmSync(there().path), create: () => { files.push(h.completed(randomUUID(), pick(cwds))); }, app: () => { const f = h.transcript(); f.append({ type: "user", entrypoint: "sdk-ts", message: { content: "An app's." } }); files.push(f); },
    copy: () => { const f = there(), to = join(h.config, "projects", projectFolder(pick(cwds))!, basename(f.path)); mkdirSync(dirname(to), { recursive: true }); if (!existsSync(to)) { copyFileSync(f.path, to); files.push({ ...f, path: to, append: (r: any) => appendFileSync(to, JSON.stringify({ version: "2.1.310", cwd: h.cwd, ...r }) + "\n") }); } },
    "an agent's": () => { const f = h.transcript(); f.append({ type: "user", isSidechain: true, message: { content: "An agent's." } }); files.push(f); },
    old: () => { const f = there(); utimesSync(f.path, ago(40), ago(40)); }, touch: () => { const f = there(); utimesSync(f.path, ago(1), ago(1)); },
    open: () => { h.registry(there().id, pick(["busy", "waiting", "idle"]), { statusUpdatedAt: h.clock.now + k }); }, close: () => rmSync(join(h.config, "sessions", `${process.pid}.json`), { force: true }),
    records: () => beside.store.apply(there().id, pick(["settle", "snooze", "unsettle", "archive"]), new Date(h.clock.now).toISOString(), new Date(h.clock.now + 3000).toISOString()), later: () => { h.clock.now += 2000; },
    away: () => { const c = pick(cwds.slice(1)); if (!existsSync(c + "-away")) { renameSync(c, c + "-away"); symlinkSync(h.root, c, "junction"); } else { rmSync(c); renameSync(c + "-away", c); } }, git: () => { const g = join(pick(cwds), ".git"); if (existsSync(g)) rmSync(g, { recursive: true }); else if (existsSync(dirname(g))) mkdirSync(g); },
    policy: () => { h.policy.projects = pick([[], [h.root], [cwds[1]!]]); }, off: () => { h.policy.claude = false; },
    trust: () => { const c = join(h.cwd, `trusted-${k}`); mkdirSync(join(c, ".git"), { recursive: true }); writeFileSync(join(h.config, ".claude.json"), JSON.stringify({ projects: { [c]: { hasTrustDialogAccepted: true } } })); },
  };
  let sooner = 0, short = 0, told = 0, stubs = 0, reads = 0, ones = 0, alone = 0;
  const counted = () => { const { a, heard } = x, refresh = a.refresh.bind(a); a.refresh = (only?: string, ...early: unknown[]) => { heard.length = 0; const did = refresh(only, ...early); if (did && only) alone++; if (did && !only) { short++; if (heard.length) told++; } return did; }; };
  counted();
  const tick = settledAtOnce(t);
  for (; k < steps; k++) {
    tick(); const did = Array.from({ length: 1 + int(2) }, (): string => pick(Object.keys(changes)));
    // Never long with nothing listed, which would compare nothing.
    if (rnd() < 0.7) { h.policy.projects = visible; h.policy.claude = true; }
    if (a.rows.size < 5) changes.create!();
    for (const c of did) { tick(); await changes[c]!(); }
    if (a.debounce) { clearTimeout(a.debounce); a.debounce = null; }
    settle(h.config);
    const step = `step ${k}: ${did.join(", ")} (RESCAN_SEED=${seed})`;
    // The next to look: an event of any session, a list, or a read of one session, listed or not.
    const next = int(3);
    if (next === 0) await looks(a, () => a.update());
    else if (next === 1) await a.list();
    else {
      const id = rnd() < 0.7 && a.rows.size ? pick([...a.rows.keys()]) as string : pick(files).id, wasListed = a.rows.has(id);
      const all = async () => JSON.stringify(await Promise.all([a.report(id), a.replies(id), a.firstAsk(id)].map((p: Promise<unknown>) => p.catch((e: Error) => e.message))), null, 1);
      alone = 0; const got = await all(); if (alone && wasListed) ones++;
      // As they are after a scan of everything; then the look a read leaves for the others.
      a.scan(); a.opts.readCacheMs = Infinity; assert.equal(got, await all(), step); a.opts.readCacheMs = 0; reads++;
      if (a.debounce) { clearTimeout(a.debounce); a.debounce = null; a.update(); }
    }
    runs.still(step); x.same(step);
    // The next process has them from the cache, and lists what one without a cache does.
    if (k % 15 === 14) {
      // Each makes a listing of its own, where a command does that: both know the same when none fails.
      if (system) system.failing = false;
      changes["an agent's"]!(); settle(h.config); a.scan(); Object.assign(x, await restarted(h, a)); a = x.a; counted();
      const kept = h.options.stateDir; h.options.stateDir = join(h.root, `cold-${k}`); const cold = h.reopen(); h.options.stateDir = kept;
      await cold.start(); const anew = listed(cold); await cold.close();
      assert.equal(listed(a), anew, `restarted after step ${k} (RESCAN_SEED=${seed})`);
      if (system) system.failing = null;
      stubs += ([...a.readers.values()] as any[]).filter((r) => r.stub).length;
    }
    assert.ok(![...a.folders.values()].some(Number.isNaN), "nothing was read only for its folder having just changed");
  }
  t.diagnostic(`${short} of ${steps} steps read only what changed, and ${told} of those told of it; ${stubs} stubs restored; ${ones} of ${reads} reads looked at one session; ${sooner} told early`);
});
