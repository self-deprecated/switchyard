// What a read or a file event has Cursor's chats read again (cursor/adapter.ts `scan(look)`): only those that changed, and
// the same rows and notices as reading them all gives. Counted in reads, never in time.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { CursorChat } from "../src/cursor/chat.ts";
import { openChats } from "../src/cursor/open.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import type { Policy } from "../src/policy.ts";
import { nodeCommand, removeDir } from "./fixtures/platform.ts";
import { acts, ago, away, counting, countsScans, DAY, follows, git, lost, meanwhile, observed, ours, pause, QUIET, quiet, refused, seeded, settle, shown, silent, stillAt, ticking, traced, watches } from "./fixtures/rescan.ts";

/** Every chat read, by its folder. */
const log: string[] = [];
const read = CursorChat.prototype.read;
CursorChat.prototype.read = function (...a) { log.push(this.dir); return read.apply(this, a); };
type Chat = { id: string; dir: string; path: string; cwd: string };
const shape = (a: any) => [...a.rows].map(([id, r]: any) => [id, r.item, r.cwd, r.open, r.chat?.path, r.chat?.first, (r.editor ?? r.chat).projection]);

/** Six finished chats of Cursor's CLI, and an adapter over them. */
async function six(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-rescan-"))), home = join(root, "cursor"), cwd = join(root, "project"), clock = { now: Date.now() }, cursor = { running: true };
  mkdirSync(join(cwd, ".git"), { recursive: true }); let n = 0;
  const line = (path: string, r: object) => appendFileSync(path, JSON.stringify(r) + "\n");
  const meta = (c: Chat, more: object = {}) => { let was = {}; try { was = JSON.parse(readFileSync(join(c.dir, "meta.json"), "utf8")); } catch { /* new */ } writeFileSync(join(c.dir, "meta.json"), JSON.stringify({ createdAtMs: clock.now - 60_000, hasConversation: true, cwd: c.cwd, ...was, updatedAtMs: clock.now, ...more })); };
  const say = (c: Chat, words: string, reply?: string) => {
    mkdirSync(join(c.path, ".."), { recursive: true }); line(c.path, { role: "user", message: { content: [{ type: "text", text: `<user_query>${words}</user_query>` }] } });
    line(c.path, { role: "assistant", message: { content: [{ type: "text", text: reply ?? "Looking." }] } }); if (reply !== undefined) line(c.path, { type: "turn_ended", status: "success" }); meta(c, { updatedAtMs: clock.now + ++n });
  };
  const create = (at = cwd): Chat => { const id = randomUUID(), dir = join(home, "chats", bucketOf(at), id); mkdirSync(dir, { recursive: true }); const c = { id, dir, path: transcriptPaths(home, at, id)[0]!, cwd: at }; say(c, "Synthetic request.", "Synthetic answer."); return c; };
  const s = Array.from({ length: 6 }, () => create()) as [Chat, Chat, Chat, Chat, Chat, Chat], rest = () => settle(home, true); rest();
  const policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access", cursor: true, steer: true, answer: true, limits: {} } as unknown as Policy;
  const make = () => new CursorAdapter({ policy, db: join(root, "c.db"), stateDir: join(root, "state"), log: () => {}, configDir: home, dataDir: home, grokHome: join(root, "grok"), cursorCommand: nodeCommand("none"), readCacheMs: 0, readModels: false, now: () => clock.now, openChats: (dir) => openChats(dir, () => cursor.running) });
  const adapter = make(), beside = make() as any;
  t.after(async () => { await adapter.close(); await beside.close(); removeDir(root); });
  await adapter.start();
  const x = observed(adapter, shape), looked = () => { log.length = 0; x.look(); return { reads: [...new Set(log)].sort(), heard: [...x.heard] }; };
  return { ...x, root, home, cwd, clock, cursor, s, create, say, meta, line, rest, policy: policy as any, adapter, beside, looked, wal: (c: Chat) => join(c.dir, "store.db-wal"), editor: (id: string) => join(home, "10and2", "chats", `${id}.jsonl`) };
}

test("a read or an event reads only the chats that changed, and gives what reading them all does", async (t) => {
  const x = await six(t), [one, two] = x.s; x.deaf();
  assert.deepEqual(x.looked(), { reads: [], heard: [] }, "nothing changed, nothing read");
  x.say(one, "More?", "Done again."); x.say(two, "And this?");
  assert.deepEqual(x.looked(), { reads: [one.dir, two.dir].sort(), heard: [{ ids: [one.id, two.id].sort(), urgent: false }] }); x.same(); x.rest(); x.a.scan();
  x.did.full = 0;
  const ways: [string, (id: string) => Promise<unknown>][] = [["event", async () => { x.a.schedule(); while (x.a.debounce) await pause(10); }], ["list", () => x.adapter.list()],
    ["report", (id) => x.adapter.report(id)], ["replies", (id) => x.adapter.replies(id)], ["firstAsk", (id) => x.adapter.firstAsk(id)]];
  for (const [way, go] of ways) {
    x.say(one, `By ${way}?`, `By ${way}.`); x.rest(); log.length = 0; await go(one.id);
    assert.deepEqual([...new Set(log)], [one.dir], way); assert.equal(x.a.rows.get(one.id).chat.projection.replies[0].text, `By ${way}.`);
    log.length = 0; await go(two.id); assert.deepEqual(log, [], way);
  }
  assert.equal(x.did.full, 0); x.same();
  // Its transcript alone, without its meta.json; and each to the same size and time, within the tick it was last read in.
  x.line(two.path, { type: "turn_ended", status: "error" }); assert.deepEqual(x.looked(), { reads: [two.dir], heard: [{ ids: [two.id], urgent: false }] }); x.same();
  const at = new Date(); stillAt(t, at);
  for (const title of ["Title 1", "Title 2"]) { x.meta(two, { title }); utimesSync(join(two.dir, "meta.json"), at, at); x.look(); assert.equal(x.a.rows.get(two.id).item.title, title); x.same(); }
});

test("a check and an action still read everything, and a read within a second uses the last look", async (t) => {
  const x = await six(t), one = x.s[0], all = x.s.map((c) => c.dir).sort(); x.deaf(); x.clock.now += 1000;
  const reads = async (go: () => Promise<unknown>) => { log.length = x.did.full = 0; await go(); return [x.did.full, [...new Set(log)].sort()]; };
  assert.deepEqual(await reads(() => x.adapter.check({ kind: "follow_up", itemId: one.id, message: "Go on." })), [1, all]);
  assert.deepEqual(await reads(() => x.adapter.execute({ kind: "stop", itemId: one.id }, "k1")), [1, all]);
  await x.adapter.execute({ kind: "settle", itemId: one.id }, "k2");
  x.a.opts.readCacheMs = 60_000; x.look(); x.say(one, "New?", "Newer.");
  assert.equal((await x.adapter.list()).find((i) => i.id === one.id)!.settled, true); assert.equal((await x.adapter.report(one.id)).text, "Synthetic answer.");
  x.a.scannedAt -= 60_000; assert.equal((await x.adapter.report(one.id)).text, "Newer.");
});

test("an action that sends nothing looks at its own chat, and one that sends has everything read", async (t) => {
  const x = await six(t), [one, two, three, four] = x.s, check = (id: string) => x.a.check({ kind: "settle", itemId: id }); x.deaf(); x.clock.now += 1000;
  // Only its own files are read, and it's judged by what they say now. One that's gone, was archived by another process, or
  // can't be seen now is refused as ever.
  x.say(one, "On?", "Newest."); x.say(two, "On?", "Later."); log.length = 0;
  assert.equal(await check(one.id), null); assert.deepEqual([...new Set(log)], [one.dir]); assert.equal(x.a.rows.get(one.id).chat.projection.replies[0].text, "Newest.");
  rmSync(two.dir, { recursive: true }); assert.match((await check(two.id))!, /isn't visible/); x.same();
  const at = new Date(x.clock.now + 60_000).toISOString(); x.beside.store.apply(three.id, "archive", at); assert.match((await check(three.id))!, /isn't visible/); x.same();
  const projects = x.policy.projects; x.policy.projects = []; assert.match((await check(one.id))!, /isn't visible/); x.policy.projects = projects; assert.equal(await check(one.id), null); x.same();
  // An editor's chat, which has no folder of its own; and one Cursor opens meanwhile.
  const id = randomUUID(); mkdirSync(join(x.home, "10and2", "chats"), { recursive: true }); x.line(x.editor(id), { e: "ask", at: new Date(x.clock.now).toISOString(), text: "In the editor.", roots: [x.cwd] }); x.look();
  x.line(x.editor(id), { e: "end", at: new Date(x.clock.now).toISOString(), status: "completed" }); assert.deepEqual(await x.a.execute({ kind: "settle", itemId: id }, "k0"), { ok: true });
  assert.deepEqual([x.a.rows.get(id).item.status, x.a.rows.get(id).item.settled], ["completed", true]); x.same();
  writeFileSync(x.wal(one), ""); assert.equal(await check(one.id), null); assert.equal(x.a.rows.get(one.id).open, true); rmSync(x.wal(one)); assert.equal(await check(one.id), null); assert.equal(x.a.rows.get(one.id).open, false); x.same();
  // Either kind whose file is too old by now.
  const five = x.s[4]; ago(join(five.dir, "meta.json"), 40 * DAY); assert.match((await check(five.id))!, /isn't visible/); x.same(); ago(x.editor(id), 40 * DAY); assert.match((await check(id))!, /isn't visible/); x.same();
  // What another process wrote at the same moment is still seen at the next look, whatever this one wrote since.
  meanwhile(x.a, () => x.beside.store.apply(four.id, "settle", at)); assert.deepEqual(await x.a.execute({ kind: "snooze", itemId: one.id, until: at }, "k1"), { ok: true }); x.look(); assert.equal(x.a.rows.get(four.id).item.settled, true); x.same();
  x.rest(); x.clock.now += 1000; x.a.scan(); const ids = [one.id, ...[...x.a.rows.keys()].filter((i) => i !== one.id)];
  await countsScans(x.a, ids, () => x.clock.now, [{ kind: "follow_up", itemId: one.id, message: "Go on." }, { kind: "stop", itemId: one.id }, { kind: "start_work", placeId: "none", message: "Go.", profile: { name: "n", runtimeMode: "full-access", workspace: "root", interactionMode: "default" } } as any], 1);
});

test("the end of a run of our own is told in 20 ms, once, and anything else as ever, no more often looked at", async (t) => {
  const quiet = silent(t), x = await six(t), [one, two, three, four, five] = x.s, n = counting(x.a), heard = () => x.heard.splice(0), item = (c: Chat) => x.a.rows.get(c.id).item, none = () => { n.full = n.whole = n.one = 0; };
  clearInterval(x.a.rescan); x.a.scan(); const event = (c: Chat) => quiet.listeners.get(c.dir)!("change", "meta.json"), told = (...c: Chat[]) => [{ ids: c.map((c) => c.id).sort(), urgent: false }];
  await ticking(t, x.a, async (pass) => {
    const run = async (c: Chat) => { assert.ok(x.a.store.begin(`k-${c.id}`, "h", c.id)); x.a.store.started(c.id, process.pid, null); x.say(c, "Yours."); event(c); await pass(300); heard(); none(); assert.equal(item(c).status, "running"); };
    await run(one); x.say(one, "Yours.", "Mine."); const held = watches(x.a); x.a.over(one.id, process.pid); await pass(19); assert.deepEqual(heard(), []); await pass(1); assert.equal(held(), 1, "its process is asked about no more"); assert.deepEqual(heard(), told(one)); assert.equal(item(one).status, "completed"); assert.deepEqual(n, { full: 0, whole: 0, one: 1 });
    await pass(229); assert.equal(n.whole, 0); await pass(1); assert.equal(n.whole, 1); assert.deepEqual(heard(), []); x.same(); await pass(300);
    // If something else was written to the records meanwhile, it ended with no reply, or a Cursor has it open, the look at
    // everything tells it.
    await run(two); x.beside.store.apply(three.id, "settle", new Date(x.clock.now + 60_000).toISOString()); x.say(two, "Yours.", "Mine."); x.a.over(two.id, process.pid); await pass(249); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), told(two, three)); x.same(); await pass(300);
    await run(four); x.a.over(four.id, process.pid); await pass(249); assert.deepEqual(heard(), []); assert.equal(item(four).status, "running"); await pass(1); assert.deepEqual(heard(), told(four)); assert.equal(item(four).status, "idle"); x.same(); await pass(300);
    // A chat in Cursor itself: at its own time, and at today's rate while it streams.
    x.say(five, "In a terminal?", "Yes."); event(five); await pass(249); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), told(five)); await pass(300); none();
    for (let ms = 0; ms < 5000; ms += 100) { x.say(five, `Word ${ms}.`); event(five); await pass(100); }
    assert.equal(n.one + n.full, 0); assert.ok(n.whole >= 16 && n.whole <= 17, `${n.whole} looks`);
  });
});

test("a file the system refused for a moment is read at the next look", async (t) => {
  const x = await six(t), one = x.s[0], text = () => x.a.rows.get(one.id).chat.projection.replies[0].text; x.deaf();
  for (const part of [`${one.id}.jsonl`, join(one.id, "meta.json")]) {
    x.say(one, "On?", part); x.rest(); refused(part, () => x.look()); x.look(); assert.equal(text(), part); x.same(); x.rest(); x.a.scan(); log.length = 0; x.look(); assert.deepEqual(log, []);
  }
});

test("an adapter for one chat reads it whenever it's asked, and no other", async (t) => {
  const x = await six(t), [one, two] = x.s; x.a.opts.only = one.id; log.length = 0;
  for (const words of ["First.", "Second."]) { x.say(one, "On?", words); x.say(two, "On?", words); x.rest(); assert.equal((await x.adapter.report(one.id)).text, words); }
  log.length = 0; await x.adapter.report(one.id); assert.deepEqual([...new Set(log)], [one.dir]); assert.deepEqual((await x.adapter.list()).map((i) => i.id), [one.id]);
});

test("what no chat's own files tell is seen at the next look", async (t) => {
  const x = await six(t), [one, two, three] = x.s; x.deaf();
  const told = (why: string, ids: string[]) => { assert.deepEqual(x.looked().heard, [{ ids: [...ids].sort(), urgent: false }], why); x.same(why); x.rest(); x.a.scan(); };
  writeFileSync(x.wal(two), ""); told("opened", [two.id]); assert.equal(x.a.rows.get(two.id).open, true);
  x.cursor.running = false; told("left behind by a crash", [two.id]); x.cursor.running = true; told("running again", [two.id]); rmSync(x.wal(two)); told("closed", [two.id]);
  // A send reads a chat too while it waits: what it read shows at the next look.
  x.say(three, "Sent.", "Taken."); x.rest(); x.a.chats.get(three.id).read(x.home); told("read by a send", [three.id]);
  const apply = (c: Chat, kind: string, until?: number) => x.beside.store.apply(c.id, kind, new Date(x.clock.now + 60_000).toISOString(), until && new Date(until).toISOString());
  apply(one, "settle"); told("settled beside", [one.id]); apply(one, "snooze", x.clock.now + 5000); told("snoozed beside", [one.id]);
  x.clock.now += 6000; told("woken", [one.id]); apply(one, "archive"); told("archived beside", [one.id]);
  const inner = join(x.cwd, "inner"), hidden = join(x.root, "hidden"); mkdirSync(inner); mkdirSync(hidden);
  const made = x.create(inner); told("made", [made.id]); away(inner, hidden); told("out of sight", [made.id]); away(inner, hidden); told("and back", [made.id]);
  // One whose transcript comes later, goes, and comes back.
  const late = x.create(), text = readFileSync(late.path, "utf8"); unlinkSync(late.path); told("nothing said yet", [late.id]); writeFileSync(late.path, text); told("said", [late.id]);
  unlinkSync(late.path); x.look(); x.same(); writeFileSync(late.path, text); x.look(); x.same(); assert.equal(x.a.rows.get(late.id).chat.projection.replies[0].text, "Synthetic answer.");
  // Moved to where older releases kept it, any scan first finds it gone, and the next finds it there.
  const older = transcriptPaths(x.home, late.cwd, late.id)[1]!; renameSync(late.path, older); x.look(); assert.equal(x.a.rows.get(late.id).chat.path, null);
  x.look(); assert.equal(x.a.rows.get(late.id).chat.path, older); x.same(); x.rest(); x.a.scan();
  // One 10 & 2 is about to run is working only while Cursor has it open.
  x.a.store.begin("k", "h", late.id); x.say({ ...late, path: older }, "Go on."); writeFileSync(x.wal(late), ""); told("working", [late.id]); assert.equal(x.a.rows.get(late.id).item.status, "running");
  rmSync(x.wal(late)); told("not working", [late.id]); assert.equal(x.a.rows.get(late.id).item.status, "idle"); x.a.store.ended(late.id); x.look(); x.same();
  // Last changed almost fourteen days ago, though its file was touched since.
  const quiet = x.create(); x.meta(quiet, { updatedAtMs: x.clock.now - 14 * DAY + 60_000 }); told("quiet", [quiet.id]); x.clock.now += 120_000; told("too quiet", [quiet.id]);
  // The editor's own chats.
  const id = randomUUID(); mkdirSync(join(x.home, "10and2", "chats"), { recursive: true });
  x.line(x.editor(id), { e: "ask", at: new Date(x.clock.now).toISOString(), text: "In the editor.", roots: [x.cwd] }); told("asked in the editor", [id]);
  x.line(x.editor(id), { e: "end", at: new Date(x.clock.now).toISOString(), status: "completed" }); told("done in the editor", [id]);
  renameSync(join(x.cwd, ".git"), join(x.cwd, "was")); mkdirSync(join(x.root, ".git")); x.look(); assert.notEqual(x.a.rows.get(two.id).item.group, "project"); x.same();
  const listed = [...x.a.rows.keys()]; x.policy.cursor = false; told("off", listed); x.policy.cursor = true; told("on", listed);
  x.clock.now += 14 * DAY + 60_000; told("too old", listed);
});

test("a change made before a new watch is live shows with no event, by one more look, and a one-shot call has none", async (t) => {
  const quiet = silent(t), x = await six(t), [one, two] = x.s; clearInterval(x.a.rescan); let n = 0;
  await follows(x, quiet, { one, rest: x.rest, make: () => { const cwd = join(x.cwd, `made-${n++}`); mkdirSync(cwd); return x.create(cwd); }, say: (c, words) => x.say(c, "On?", words),
    seen: (c, words) => x.a.rows.has(c.id) && (!words || x.a.rows.get(c.id).chat.projection.replies[0]?.text === words) });
  // A chat's folder that goes is let go by its event, whose look is the only one.
  quiet.refuse = () => false; x.look(); while (x.a.debounce) await pause(10);
  const looks = x.did.short; rmSync(two.dir, { recursive: true }); quiet.listeners.get(two.dir)!("rename", two.id); assert.equal(x.a.watchers.has(two.dir), false);
  while (x.a.debounce) await pause(10); assert.equal(x.a.rows.has(two.id), false); await pause(400); assert.equal(x.did.short, looks + 1); assert.equal(x.a.debounce, null);
  const only = new CursorAdapter({ ...x.a.opts, only: one.id }) as any; await only.start(); assert.ok(only.watchers.size); assert.equal(only.debounce, null); await only.close();
});

test("on a real file system, by the events the system really sends, each change shows as a scan of everything shows it", async (t) => {
  traced(t, log);
  const x = await six(t), [one, two] = x.s, text = (c: Chat) => x.a.rows.get(c.id)?.chat.projection.replies[0]?.text;
  // Only events may show it: nothing here reads the adapter, and its own full scan every 30 s is off.
  clearInterval(x.a.rescan);
  await shown(t, x, "append", () => x.say(one, "On?", "Appended."), () => text(one) === "Appended.");
  let made!: Chat; await shown(t, x, "new chat", () => { made = x.create(); }, () => x.a.rows.has(made.id));
  await shown(t, x, "append to it", () => x.say(made, "On?", "There too."), () => text(made) === "There too.");
  await shown(t, x, "a chat opened", () => writeFileSync(x.wal(two), ""), () => x.a.rows.get(two.id).open);
  await shown(t, x, "and closed", () => rmSync(x.wal(two)), () => !x.a.rows.get(two.id).open);
});

test("after any changes, all of their events lost, a look leaves nothing for a scan of everything to change or tell", async (t) => {
  const r = seeded(t), x = await six(t), projects = x.policy.projects, files = [...x.s]; x.deaf();
  const cwds = [x.cwd, join(x.cwd, "one"), join(x.cwd, "two")], hidden = join(x.root, "hidden"); for (const c of [...cwds, hidden]) mkdirSync(c, { recursive: true });
  const make = (cwd = x.cwd) => { files.push(x.create(cwd)); return files.at(-1)!; }, there = () => { const f = files.filter((c) => existsSync(c.path) && existsSync(join(c.dir, "meta.json"))); return f.length ? r.pick(f) : make(); };
  const now = (c: Chat) => utimesSync(join(c.dir, "meta.json"), x.clock.now / 1000, x.clock.now / 1000), at = () => new Date(x.clock.now).toISOString(); let k = 0;
  const editors = [randomUUID(), randomUUID()]; mkdirSync(join(x.home, "10and2", "chats"), { recursive: true }); mkdirSync(join(x.home, "10and2", "waiting"), { recursive: true });
  const waiting = (id: string) => join(x.home, "10and2", "waiting", `${id}.json`);
  const runs = ours(x.beside.store, there);
  await lost(t, x, r, {
    ...Object.fromEntries(QUIET.map((kind) => [kind, async () => { const id = x.a.rows.size && r.rnd() < 0.8 ? r.pick([...x.a.rows.keys()] as string[]) : there().id; await acts(x.a, quiet(kind, id, x.clock.now) as any, `act-${++k}`, x.heard, r.rnd, `${kind} (RESCAN_SEED=${r.seed})`); }])),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`write ${i}`, () => { const c = there(); x.say(c, `p${++k}`, `r${k}`); now(c); }])),
    "mid-turn": () => x.say(there(), `p${++k}`), "transcript only": () => x.line(there().path, { type: "turn_ended", status: r.pick(["success", "error", "aborted"]) }), "meta only": () => x.meta(there(), r.pick([{ title: `Title ${++k}` }, { isSubagent: true }, { isSubagent: false }, { hasConversation: false }, { hasConversation: true }, { cwd: r.pick(cwds) }])),
    corrupt: () => appendFileSync(there().path, "{half a line"), "line end": () => appendFileSync(there().path, "\n"), empty: () => writeFileSync(there().path, ""), "no meta": () => rmSync(join(there().dir, "meta.json"), { force: true }), "corrupt meta": () => writeFileSync(join(there().dir, "meta.json"), "{"),
    "resumed, rewritten in place": () => { const c = there(); writeFileSync(c.path, readFileSync(c.path, "utf8").replaceAll(/\{"type":"turn_ended"[^\n]*\n/g, "")); }, "same size": () => { const c = there(); writeFileSync(c.path, readFileSync(c.path, "utf8").replaceAll(/answer./g, `answer${++k % 10}`)); },
    replace: () => { const c = there(); copyFileSync(there().path, c.path + ".new"); renameSync(c.path + ".new", c.path); },
    remove: () => unlinkSync(there().path), "a chat goes": () => rmSync(there().dir, { recursive: true }), create: () => { make(r.pick(cwds)); }, "create hidden": () => { make(hidden); },
    old: () => ago(join(there().dir, "meta.json"), 40 * DAY), touch: () => ago(join(there().dir, "meta.json"), DAY), later: () => { x.clock.now += 2000; }, "much later": () => { x.clock.now += DAY; },
    open: () => writeFileSync(x.wal(there()), ""), close: () => { for (const c of files) rmSync(x.wal(c), { force: true }); }, running: () => { x.cursor.running = r.pick([true, false]); },
    editor: () => x.line(x.editor(r.pick(editors)), { at: at(), ...r.pick([{ e: "ask", text: `e${++k}`, roots: [r.pick([...cwds, hidden])] }, { e: "said", text: `s${k}` }, { e: "end", status: "completed" }, { e: "closed" }]) }), waits: () => writeFileSync(waiting(r.pick(editors)), JSON.stringify({ pid: process.pid, socket: "s", token: "t" })), "waits no more": () => rmSync(waiting(r.pick(editors)), { force: true }),
    records: () => x.beside.store.apply(there().id, r.pick(["settle", "snooze", "unsettle", "unsnooze"]), at(), new Date(x.clock.now + 3000).toISOString()), archive: () => x.beside.store.apply(there().id, "archive", at()),
    run: () => { const { id } = there(); if (x.beside.store.begin(`run-${++k}`, "h", id) && r.pick([true, false])) x.beside.store.started(id, process.pid, null); }, ran: () => { for (const run of x.beside.store.runs()) if (!runs.mine(run.sessionId)) x.beside.store.ended(run.sessionId); }, "read by a send": () => x.a.chats.get(there().id)?.read(x.home),
    away: () => away(r.pick(cwds.slice(1)), hidden), git: () => git(r.pick([...cwds, x.root])), projects: () => { x.policy.projects = r.pick([[], [x.root], [cwds[1]!]]); }, off: () => { x.policy.cursor = false; }, registered: () => { x.policy.registeredProjects = r.pick([[], [cwds[1]!], [cwds[2]!]]); },
  }, () => { x.policy.projects = projects; x.policy.cursor = true; for (let n = 0; x.a.rows.size < 5 && n < 9; n++) { now(make()); x.a.scan(); } }, runs);
});
