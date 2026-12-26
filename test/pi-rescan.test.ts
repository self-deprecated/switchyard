// What a read or a file event has Pi's sessions read again (adapter.ts `refresh`): only those that changed, and the same
// rows and notices as reading them all gives. Counted in reads, never in time.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { PiSession } from "../src/pi/session.ts";
import { MARKER } from "../src/pi/extension.ts";
import { harness, until } from "./fixtures/pi/helpers.ts";
import { acts, ago, away, countsScans, DAY, follows, git, lost, meanwhile, observed, QUIET, quiet, refused, seeded, settle, shown, silent, stillAt, traced } from "./fixtures/rescan.ts";

/** Every session file read, by path. */
const log: string[] = [];
const read = PiSession.prototype.read;
PiSession.prototype.read = function (limit) { log.push(this.path); return read.call(this, limit); };
const shape = (a: any) => [...a.rows].map(([id, r]: any) => [id, r.item, r.cwd, r.live, r.session?.path, r.session?.first, r.session?.projection]);
type Session = ReturnType<ReturnType<typeof harness>["session"]>;

/** Six finished sessions, every event of theirs lost. `look`: what one read, and told. */
async function six(t: TestContext) {
  const h = harness(t), s = Array.from({ length: 6 }, () => h.completed());
  settle(join(h.agent, "sessions")); await h.adapter.start();
  const x = observed(h.adapter, shape); x.deaf();
  const look = () => { log.length = x.heard.length = 0; x.a.look(); return { reads: [...new Set(log)].sort(), heard: [...x.heard] }; };
  // Its folders settled first, so the next look tries the short one.
  const same = (why?: string) => { settle(join(h.agent, "sessions")); x.same(why); };
  return { ...x, h, s, look, same };
}
const registry = (h: ReturnType<typeof harness>, id: string) => join(h.agent, "10and2", `${id}.json`);
const edit = (path: string, change: any) => writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change }));

test("a read or an event reads only the sessions that changed, and gives what reading them all does", async (t) => {
  const x = await six(t), [one, two] = x.s as [Session, Session];
  assert.deepEqual(x.look(), { reads: [], heard: [] }, "nothing changed, nothing read");
  one.user("More."); one.assistant("Done again."); two.assistant("Still at it.", "toolUse");
  assert.deepEqual(x.look(), { reads: [one.path, two.path].sort(), heard: [{ ids: [one.id, two.id].sort(), urgent: false }] }); x.same();
  // Each way in: an event of any file, and every read, all of whose events were lost.
  x.did.full = 0;
  const ways: [string, (id: string) => Promise<unknown>][] = [["event", async () => { x.a.schedule(); await until(() => !x.a.debounce); }], ["list", () => x.h.adapter.list()],
    ["report", (id) => x.h.adapter.report(id)], ["replies", (id) => x.h.adapter.replies(id)], ["firstAsk", (id) => x.h.adapter.firstAsk(id)]];
  for (const [way, go] of ways) {
    one.user(`By ${way}?`); one.assistant(`By ${way}.`); log.length = 0; await go(one.id);
    assert.deepEqual([...new Set(log)], [one.path], way); assert.equal(x.a.rows.get(one.id).session.projection.replies[0].text, `By ${way}.`);
    log.length = 0; await go(two.id); assert.deepEqual(log, [], way);
  }
  assert.equal(x.did.full, 0); x.same();
});

test("an action that sends nothing looks at its own session, and one that sends has everything read", async (t) => {
  const x = await six(t), [one, two, three, four] = x.s as [Session, Session, Session, Session], check = (f: Session) => x.a.check({ kind: "settle", itemId: f.id });
  // One that's gone, was archived by another process, or can't be seen now is refused as ever.
  rmSync(two.path); assert.match(await check(two), /isn't visible/); x.same();
  const beside = x.h.reopen() as any, at = new Date(x.h.clock.now + 60_000).toISOString(); beside.store.apply(three.id, "archive", at); assert.match(await check(three), /isn't visible/); x.same();
  const projects = x.h.policy.projects; (x.h.policy as any).projects = []; assert.match(await check(one), /isn't visible/); (x.h.policy as any).projects = projects; assert.equal(await check(one), null); x.same();
  // One whose file can't be seen now, or is empty, by a look at it alone: what that read, and then left, isn't lost on the next.
  const five = x.s[4]!, whole = readFileSync(five.path, "utf8"); settle(join(x.h.agent, "sessions")); x.a.scan();
  writeFileSync(five.path, whole.replaceAll(/"cwd":"[^"]*"/g, '"cwd":"/"')); assert.match(await check(five), /isn't visible/); x.same();
  writeFileSync(five.path, ""); await check(five); x.same(); writeFileSync(five.path, whole); x.look(); x.same();
  // Or an open one's, which has another file too.
  const six_ = x.s[5]!, copy = join(x.h.agent, "sessions", `2026_${six_.id}.jsonl`); copyFileSync(six_.path, copy); ago(copy, 120_000); await x.h.live(six_.id, "idle"); x.look(); settle(join(x.h.agent, "sessions")); x.a.scan();
  writeFileSync(six_.path, ""); assert.equal(await check(six_), null); x.look(); assert.equal(x.a.rows.get(six_.id).session.path, copy); x.same(); rmSync(registry(x.h, six_.id)); x.look();
  // What another process wrote at the same moment is still seen at the next look, whatever this one wrote since.
  meanwhile(x.a, () => beside.store.apply(four.id, "settle", at)); assert.deepEqual(await x.a.execute({ kind: "snooze", itemId: one.id, until: at }, "k1"), { ok: true }); x.look(); assert.equal(x.a.rows.get(four.id).item.settled, true); x.same();
  const ids = [one.id, ...[...x.a.rows.keys()].filter((id) => id !== one.id)]; await countsScans(x.a, ids, () => x.h.clock.now, [{ kind: "follow_up", itemId: one.id, message: "Go on." }, { kind: "stop", itemId: one.id }, { kind: "start_work", placeId: "none", message: "Go.", profile: { name: "n", runtimeMode: "full-access", workspace: "root", interactionMode: "default" } } as any]);
});

test("a check and an action still read everything", async (t) => {
  const x = await six(t), all = x.s.map((s) => s.path).sort(), one = x.s[0]!;
  const reads = async (go: () => Promise<unknown>) => { log.length = x.did.full = 0; await go(); return [x.did.full, [...new Set(log)].sort()]; };
  assert.deepEqual(await reads(() => x.h.adapter.check({ kind: "follow_up", itemId: one.id, message: "Go on." })), [1, all]);
  assert.deepEqual(await reads(() => x.h.adapter.execute({ kind: "stop", itemId: one.id }, "k1")), [1, all]);
});

test("reads within a second use the last look, and one after it looks again", async (t) => {
  const x = await six(t), one = x.s[0]!; x.a.opts.readCacheMs = 60_000;
  x.a.look(); one.user("New."); one.assistant("Newer.");
  assert.equal((await x.h.adapter.report(one.id)).text, "Synthetic answer.");
  x.a.scannedAt -= 60_000; assert.equal((await x.h.adapter.report(one.id)).text, "Newer.");
});

test("an adapter for one session never looks: each read is a full scan's, whichever file it turns out to be in", async (t) => {
  const x = await six(t), [one, two] = x.s as [Session, Session], text = async (a: any) => (await a.report(one.id)).text;
  const put = (path: string, words: string) => { writeFileSync(path + ".new", words); renameSync(path + ".new", path); };
  for (const exact of [false, true]) {
    const a = x.h.reopen({ only: one.id, exact }) as any; await a.start(); assert.equal(await text(a), exact ? "Swapped." : "Synthetic answer.");
    log.length = 0; await a.report(one.id); assert.ok(log.includes(one.path)); assert.equal(a.held, null);
    one.user("On?"); one.assistant(`Here, ${exact}.`); assert.equal(await text(a), `Here, ${exact}.`);
    // Only another's file has it now, which its name doesn't say; then its own again.
    const own = readFileSync(one.path, "utf8"), others = readFileSync(two.path, "utf8");
    put(two.path, own.replace(`Here, ${exact}.`, "Swapped.")); rmSync(one.path); assert.equal(await text(a), "Swapped.");
    put(two.path, others); put(one.path, own.replace(`Here, ${exact}.`, "Swapped.")); assert.equal(await text(a), "Swapped."); await a.close();
  }
  x.look(); x.same();
});

test("a file the system refused for a moment is read at the next look", async (t) => {
  const x = await six(t), one = x.s[0]!; one.user("On?"); one.assistant("Refused."); ago(one.path, 60_000);
  refused(one.id, () => { x.a.look(); }); assert.equal(x.a.rows.get(one.id).session.projection.replies[0].text, "Synthetic answer.");
  x.look(); assert.equal(x.a.rows.get(one.id).session.projection.replies[0].text, "Refused."); x.same();
});

test("what no session's file tells is seen at the next look", async (t) => {
  const x = await six(t), [one, two, three] = x.s as [Session, Session, Session];
  const told = (why: string, ids: string[], urgent = false) => { assert.deepEqual(x.look().heard, [{ ids: [...ids].sort(), urgent }], why); x.same(why); };
  // An open Pi: opened, working, asking, closed. What it's doing has only its own session read.
  await x.h.live(two.id, "idle", { sessionFile: two.path }); x.look(); x.same();
  x.did.full = 0; edit(registry(x.h, two.id), { status: "busy" }); told("busy", [two.id]);
  edit(registry(x.h, two.id), { status: "waiting", questions: [{ questionId: "q1", title: "Which?", options: [] }] }); told("asks", [two.id], true);
  assert.equal(x.did.full, 0); rmSync(registry(x.h, two.id)); told("closed", [two.id]);
  // One open with no file yet, which then writes it somewhere else, is written to there, and has it replaced.
  const id = randomUUID(), elsewhere = join(x.h.root, "elsewhere"), path = join(elsewhere, `x_${id}.jsonl`); mkdirSync(elsewhere);
  await x.h.live(id, "idle", { sessionFile: path, updatedAt: undefined }); told("opened", [id]);
  x.h.clock.now += 1000; x.look(); x.same("its time is now");
  const made = x.h.session(id); made.user("Hello."); made.assistant("There."); renameSync(made.path, path); told("its file is made", [id]);
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000); utimesSync(path, second, second); x.look(); x.same();
  writeFileSync(path + ".new", readFileSync(path, "utf8").replace("There.", "Where.")); utimesSync(path + ".new", second, second); renameSync(path + ".new", path); told("and replaced by one of the same size and time", [id]);
  // It moves to another file, so what the first said is no longer its own; then it closes.
  edit(registry(x.h, id), { sessionFile: null }); told("its file is let go", [id]); rmSync(registry(x.h, id)); told("and closed", [id]);
  // Written to within the same tick as it was last read, so only its size is another.
  utimesSync(three.path, second, second); x.look(); three.user("At once."); three.assistant("Same tick."); utimesSync(three.path, second, second); told("the same time", [three.id]);
  // One open in a folder that can't be seen has only its header read, and shows once it can be.
  const hidden = join(x.h.root, "hidden"), inner = join(x.h.cwd, "inner"); mkdirSync(hidden); mkdirSync(inner);
  const unseen = x.h.completed(undefined, inner); away(inner, hidden); await x.h.live(unseen.id, "idle", { sessionFile: unseen.path, cwd: inner }); x.look(); x.same();
  x.did.full = 0; assert.deepEqual(x.look(), { reads: [unseen.path], heard: [] }); assert.equal(x.did.full, 0);
  away(inner, hidden); told("in sight", [unseen.id]); rmSync(registry(x.h, unseen.id)); x.look(); x.same();
  // The extension, a snooze that ended, and another process's records.
  rmSync(join(x.h.agent, "extensions", "10and2.ts")); x.look(); assert.equal(Object.keys(x.h.adapter.refusals()).length, 6); x.same(); writeFileSync(join(x.h.agent, "extensions", "10and2.ts"), `${MARKER}\n`);
  await x.h.adapter.execute({ kind: "snooze", itemId: one.id, until: new Date(x.h.clock.now + 5000).toISOString() }, "s1"); x.look();
  x.h.clock.now += 6000; told("woken", [one.id]);
  const beside = x.h.reopen() as any; beside.store.apply(one.id, "settle", new Date(x.h.clock.now + 60_000).toISOString()); told("settled beside", [one.id]);
  beside.store.apply(one.id, "archive", new Date(x.h.clock.now).toISOString()); told("archived beside", [one.id]);
  // The project's checkout moves, so its group and places are others; Pi is switched off, and on.
  renameSync(join(x.h.cwd, ".git"), join(x.h.cwd, "was")); mkdirSync(join(x.h.root, ".git")); x.look(); assert.equal(x.a.rows.get(three.id).item.group, basename(x.h.root)); x.same();
  const listed = [...x.a.rows.keys()]; (x.h.policy as any).pi = false; told("off", listed); (x.h.policy as any).pi = true; told("on", listed);
  // The fourteen days pass, for one last active then though its file was touched since, and then for all but one.
  const quiet = x.h.session(); writeFileSync(quiet.path, readFileSync(quiet.path, "utf8") + JSON.stringify({ type: "message", id: "a", parentId: null, timestamp: new Date(x.h.clock.now - 14 * DAY + 60_000).toISOString(), message: { role: "user", content: "Long ago." } }) + "\n");
  told("quiet", [quiet.id]); x.h.clock.now += 120_000; told("too quiet", [quiet.id]);
  x.h.clock.now += 14 * DAY; three.add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Still here." }], stopReason: "stop" } }); utimesSync(three.path, new Date(x.h.clock.now), new Date(x.h.clock.now));
  x.look(); assert.deepEqual([...x.a.rows.keys()], [three.id]); x.same();
});

test("a folder that couldn't be read, or changed as it was, has the next look read everything", async (t) => {
  const x = await six(t), dir = dirname(x.s[0]!.path);
  // Made within the same second as the scan before it, where the system keeps whole seconds.
  const second = new Date(Math.floor(Date.now() / 1000) * 1000); stillAt(t, second); utimesSync(dir, second, second); x.a.scan();
  const next = x.h.completed(); utimesSync(dir, second, second); assert.deepEqual(x.look().heard, [{ ids: [next.id], urgent: false }]); x.same();
  settle(join(x.h.agent, "sessions")); x.a.scan(); x.did.full = 0; x.look(); assert.equal(x.did.full, 0);
  const real = x.a.sessionFiles.bind(x.a); x.a.sessionFiles = () => ({ ...real(), complete: false }); x.a.scan(); x.a.sessionFiles = real;
  x.did.full = 0; x.look(); assert.equal(x.did.full, 1); x.look(); assert.equal(x.did.full, 1);
});

test("a change made before a new watch is live shows with no event, by one more look, and a one-shot call has none", async (t) => {
  const quiet = silent(t), h = harness(t), one = h.completed(), sessions = join(h.agent, "sessions"); settle(sessions); await h.adapter.start(); clearInterval((h.adapter as any).rescan);
  const x = observed(h.adapter, shape); let n = 0;
  await follows(x, quiet, { one, rest: () => settle(sessions), make: () => { const cwd = join(h.cwd, `made-${n++}`); mkdirSync(cwd); return h.completed(undefined, cwd); }, say: (f, words) => { f.user("On?"); f.assistant(words); },
    seen: (f, words) => x.a.rows.has(f.id) && (!words || x.a.rows.get(f.id).session.projection.replies[0]?.text === words) });
  quiet.refuse = () => false; const only = h.reopen({ only: one.id }) as any; await only.start(); assert.ok(only.watchers.size); assert.equal(only.debounce, null);
});

test("on a real file system, by the events the system really sends, each change shows as a scan of everything shows it", async (t) => {
  traced(t, log); const h = harness(t), s = Array.from({ length: 5 }, () => h.completed()), [one, two, three, four, five] = s as [Session, Session, Session, Session, Session];
  settle(join(h.agent, "sessions")); await h.adapter.start();
  // Only events may show it: nothing here reads the adapter, and its own full scan every 30 s is off.
  const x = observed(h.adapter, shape); clearInterval(x.a.rescan);
  const text = (f: Session) => x.a.rows.get(f.id)?.session?.projection.replies[0]?.text;
  const shows = (what: string, change: () => void, seen: () => boolean) => shown(t, x, what, change, seen);
  log.length = 0; await shown(t, { ...x, same: () => {} }, "append", () => { one.user("On."); one.assistant("Appended."); }, () => text(one) === "Appended.");
  assert.deepEqual([...new Set(log)], [one.path]); x.same();
  // Only Linux is sure to tell a folder's watch of a file that the program writing it keeps open. Elsewhere closing it, or
  // any other's event, shows it.
  const fd = openSync(two.path, "a"), entry = (id: string, words: string) => JSON.stringify({ type: "message", id, parentId: null, timestamp: new Date().toISOString(), message: { role: "assistant", content: words, stopReason: "stop" } }) + "\n";
  try {
    if (process.platform === "linux") await shows("append to a file kept open", () => { writeSync(fd, entry("o1", "Kept open.")); }, () => text(two) === "Kept open.");
    await shows("another's append, with that file open", () => { writeSync(fd, entry("o2", "Still open.")); three.user("On."); three.assistant("Beside it."); }, () => text(three) === "Beside it." && text(two) === "Still open.");
    writeSync(fd, entry("o3", "As it closes."));
  } finally { closeSync(fd); }
  await shows("that file closed", () => {}, () => text(two) === "As it closes.");
  await shows("replace by rename", () => { writeFileSync(four.path + ".new", readFileSync(four.path, "utf8").replace("Synthetic answer.", "Replaced.")); renameSync(four.path + ".new", four.path); }, () => text(four) === "Replaced.");
  await shows("delete", () => rmSync(five.path), () => !x.a.rows.has(five.id));
  const folder = join(h.cwd, "inner"); mkdirSync(folder); let made!: Session;
  await shows("new folder", () => { made = h.completed(undefined, folder); }, () => x.a.rows.has(made.id));
  await shows("append in the new folder", () => { made.user("On."); made.assistant("There too."); }, () => text(made) === "There too.");
  await h.live(one.id, "busy", { sessionFile: one.path }); await shows("a session opened", () => {}, () => x.a.rows.get(one.id).item.status === "running");
  await shows("and closed", () => rmSync(registry(h, one.id)), () => x.a.rows.get(one.id).item.status === "completed");
});

test("after any changes, all of their events lost, a look leaves nothing for a scan of everything to change or tell", async (t) => {
  const r = seeded(t), x = await six(t), { h } = x, sessions = join(h.agent, "sessions"), policy = h.policy as any, projects = policy.projects;
  const cwds = [h.cwd, join(h.cwd, "one"), join(h.cwd, "two")], hidden = join(h.root, "hidden"); for (const c of [...cwds, hidden]) mkdirSync(c, { recursive: true });
  const beside = h.reopen() as any, files = [...x.s], there = () => { const f = files.filter((f) => existsSync(f.path)); return f.length ? r.pick(f) : (files.push(h.completed()), files.at(-1)!); };
  const servers = new Set<string>(), at = () => new Date(h.clock.now).toISOString(); let k = 0;
  // An open Pi's entry: its socket (or pipe) is made once, and stays.
  for (const f of x.s.slice(0, 3)) { await h.live(f.id, "idle"); rmSync(registry(h, f.id)); servers.add(f.id); }
  const entry = (f: Session, more: any) => writeFileSync(registry(h, f.id), JSON.stringify({ sessionId: f.id, sessionFile: r.pick([null, f.path, join(h.root, "none.jsonl")]), cwd: r.pick([...cwds, hidden]), name: null, pid: process.pid, mode: "tui", status: "idle", prompt: null, questions: [],
    socket: `\\\\.\\pipe\\10and2-pi-${f.id}`, updatedAt: at(), ...more }));
  const now = (f: Session) => utimesSync(f.path, h.clock.now / 1000, h.clock.now / 1000);
  const write = () => { const f = there(); f.user(`p${++k}`); f.assistant(`r${k}`); now(f); };
  // Whether a file was written over in place as another's (`again`), which Pi never does and only a look at every file tells
  // (adapter.ts `refresh`). Until that look, which sees each file's size and time and so misses none, no session is acted on.
  let inPlace = false; const look = x.a.look.bind(x.a); x.a.look = () => { look(); inPlace = false; };
  await lost(t, x, r, {
    ...Object.fromEntries(QUIET.map((kind) => [kind, async () => { if (inPlace) return; const id = x.a.rows.size && r.rnd() < 0.8 ? r.pick([...x.a.rows.keys()] as string[]) : there().id; await acts(x.a, quiet(kind, id, h.clock.now) as any, `act-${++k}`, x.heard, r.rnd, `${kind} (RESCAN_SEED=${r.seed})`); }])),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`write ${i}`, write])),
    name: () => there().add({ type: "session_info", name: `Name ${++k}` }), "mid-turn": () => there().assistant("Looking.", "toolUse"), failed: () => there().assistant("", "error"), branch: () => there().add({ type: "branch_summary" }, null),
    corrupt: () => appendFileSync(there().path, "{half a line"), "line end": () => appendFileSync(there().path, "\n"), empty: () => writeFileSync(there().path, ""),
    again: () => { const f = there(), to = there(); if (f.path !== to.path) { writeFileSync(f.path, readFileSync(to.path)); inPlace = true; } }, "same size": () => { const f = there(), text = readFileSync(f.path, "utf8"), y = String(++k % 10); writeFileSync(f.path, text.replaceAll(/answer./g, `answer${y}`)); ago(f.path, k); },
    replace: () => { const f = there(); copyFileSync(there().path, f.path + ".new"); renameSync(f.path + ".new", f.path); }, moved: () => { const f = there(), text = readFileSync(f.path, "utf8"); writeFileSync(f.path, text.replaceAll(/"cwd":"[^"]*"/g, `"cwd":${JSON.stringify(r.pick([...cwds, hidden])).replaceAll("$", "$$$$")}`)); },
    remove: () => rmSync(there().path), create: () => { files.push(h.completed(undefined, r.pick(cwds))); }, "create hidden": () => { files.push(h.completed(undefined, hidden)); }, flat: () => { files.push(h.session(undefined, h.cwd, true)); }, other: () => writeFileSync(join(sessions, `notes-${++k}.jsonl`), "not json\n"),
    copy: () => { const f = there(), to = join(sessions, `2026_${f.id}.jsonl`); if (!existsSync(to)) { copyFileSync(f.path, to); files.push({ ...f, path: to }); } },
    old: () => ago(there().path, 40 * DAY), touch: () => ago(there().path, DAY), later: () => { h.clock.now += 2000; }, "much later": () => { h.clock.now += DAY; },
    open: () => entry(r.pick(x.s.slice(0, 3)), { status: r.pick(["idle", "busy", "waiting"]), questions: r.pick([[], [{ questionId: "q", title: "Which?", options: [] }]]) }), dead: () => entry(r.pick(x.s.slice(0, 3)), { pid: 2 ** 22 + 12345 }), close: () => rmSync(registry(h, r.pick([...servers])), { force: true }),
    records: () => beside.store.apply(there().id, r.pick(["settle", "snooze", "unsettle", "unsnooze"]), at(), new Date(h.clock.now + 3000).toISOString()), archive: () => beside.store.apply(there().id, "archive", at()),
    run: () => { try { beside.store.begin(`run-${++k}`, "h", there().id); } catch { /* running already */ } }, ran: () => { for (const run of beside.store.runs()) beside.store.ended(run.sessionId); },
    away: () => { const c = r.pick(cwds.slice(1)); away(c, hidden); }, git: () => git(r.pick([...cwds, h.root])), projects: () => { policy.projects = r.pick([[], [h.root], [cwds[1]!]]); }, off: () => { policy.pi = false; },
    registered: () => { policy.registeredProjects = r.pick([[], [cwds[1]!], [cwds[2]!]]); }, extension: () => { const p = join(h.agent, "extensions", "10and2.ts"); if (existsSync(p)) rmSync(p); else writeFileSync(p, `${MARKER}\n`); },
  }, () => { policy.projects = projects; policy.pi = true; while (x.a.rows.size < 5) { files.push(h.completed()); now(files.at(-1)!); x.a.scan(); } });
});
