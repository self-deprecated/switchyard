// What a read or a file event has Gemini's, Copilot's and Antigravity's sessions read again (acp/adapter.ts `scan(look)`):
// only those that changed, and the same rows and notices as reading them all gives. Counted in reads, never in time.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AcpAdapter, type Source } from "../src/acp/adapter.ts";
import type { Proc } from "../src/acp/processes.ts";
import { AntigravitySession } from "../src/antigravity/session.ts";
import { AntigravitySource } from "../src/antigravity/source.ts";
import { CopilotSession } from "../src/copilot/session.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import { GeminiSession } from "../src/gemini/session.ts";
import { GeminiSource } from "../src/gemini/source.ts";
import type { Policy } from "../src/policy.ts";
import { nodeCommand, removeDir } from "./fixtures/platform.ts";
import { acts, ago, away, counting, countsScans, DAY, follows, git, lost, meanwhile, observed, ours, pause, QUIET, quiet, refused, seeded, settle, shown, silent, stillAt, ticking, traced, watches } from "./fixtures/rescan.ts";

/** Every session read, by its file or folder. */
const log: string[] = [];
for (const S of [GeminiSession, CopilotSession, AntigravitySession] as any[]) { const read = S.prototype.read; S.prototype.read = function (...a: unknown[]) { log.push(this.path ?? this.dir); return read.apply(this, a); }; }

/** `path`: what `log` has it as; `file`: what's written as it goes. */
type Session = { id: string; path: string; file: string; cwd: string };
type Changes = Record<string, () => void>;
type Home = {
  source: Source; dir: string;
  create(cwd?: string): Session;
  /** The user's words and the reply; without one, mid-turn. */
  say(f: Session, words: string, reply?: string): void;
  /** Open in the agent itself, or closed. */
  open(f: Session): void; close(f: Session): void;
  /** Whether processes can be listed, where that's how it's told: a failed listing has the last one's (`recentProcesses`). */
  listing?: { failed: boolean };
  /** What else can change, for the random test. */
  changes(there: () => Session, pick: <T>(of: T[]) => T, cwds: string[]): Changes;
  end(): void;
};
const time = () => new Date().toISOString(), append = (path: string, r: object) => appendFileSync(path, JSON.stringify(r) + "\n");
const replaceIn = (path: string, from: string | RegExp, to: string) => writeFileSync(path, readFileSync(path, "utf8").replaceAll(from, () => to));

const HOMES: Record<"gemini" | "copilot" | "antigravity", (root: string, cwd: string) => Home> = {
  gemini(root, project) {
    const dir = join(root, ".gemini"), procs: Proc[] = [], listing = { failed: false }; let n = 0;
    const folder = (cwd: string) => { const d = join(dir, "tmp", createHash("sha256").update(cwd).digest("hex")); mkdirSync(join(d, "chats"), { recursive: true }); return d; };
    const create = (cwd = project, json = false): Session => {
      const id = randomUUID(), d = folder(cwd), path = join(d, "chats", `session-2026-12-01T00-00-${id.slice(0, 8)}.json${json ? "" : "l"}`); writeFileSync(join(d, ".project_root"), cwd);
      const meta = { sessionId: id, projectHash: "h", startTime: time(), lastUpdated: time(), kind: "main" };
      writeFileSync(path, JSON.stringify(json ? { ...meta, messages: [] } : meta) + "\n"); const f = { id, path, file: path, cwd }; say(f, "Synthetic request.", "Synthetic answer."); return f;
    };
    const say = (f: Session, words: string, reply?: string) => {
      const said = [{ id: `u${++n}`, timestamp: time(), type: "user", content: words }, reply === undefined ? { id: `g${n}`, timestamp: time(), type: "gemini", content: "Looking.", toolCalls: [{ id: "c" }] } : { id: `g${n}`, timestamp: time(), type: "gemini", content: reply }];
      if (f.file.endsWith("l")) return said.forEach((m) => append(f.file, m));
      let o: any; try { o = JSON.parse(readFileSync(f.file, "utf8")); } catch { o = { sessionId: f.id, projectHash: "h" }; } writeFileSync(f.file, JSON.stringify({ ...o, messages: [...o.messages ?? [], ...said] }));
    };
    return { dir, create, say, listing, source: new GeminiSource({ dir, processes: () => ({ procs, ...listing }), command: nodeCommand("none") }), end() {},
      open(f) { procs.push({ pid: 1, args: ["gemini", "--resume", f.id], cwd: null, startMs: Date.now() + DAY * 99 }); }, close(f) { procs.splice(0, procs.length, ...procs.filter((p) => !p.args.includes(f.id))); },
      changes: (there, pick, cwds) => ({
        "older release": () => { create(pick(cwds), true); }, "same size": () => { const f = there(); if (f.file.endsWith(".json")) replaceIn(f.file, /answer./g, `answer${n++ % 10}`); },
        "running in a folder": () => { procs.push({ pid: 2, args: ["gemini"], cwd: pick([...cwds, null]), startMs: Date.now() - pick([0, DAY]) }); }, "none running": () => { procs.length = 0; },
        title: () => append(there().file, { $set: { summary: `Title ${n++}` } }), rewind: () => append(there().file, { $rewindTo: `u${n}` }), subagent: () => append(there().file, { $set: { kind: pick(["subagent", "main"]) } }),
        "project's root": () => { writeFileSync(join(folder(pick(cwds)), ".project_root"), pick([...cwds, ""])); }, "by its hash": () => { rmSync(join(folder(pick(cwds)), ".project_root"), { force: true }); writeFileSync(join(dir, "projects.json"), JSON.stringify({ projects: Object.fromEntries(cwds.map((c) => [c, "x"])) })); },
        "not a folder": () => writeFileSync(join(dir, "tmp", `file-${n++}`), ""), "a project goes": () => rmSync(folder(pick(cwds)), { recursive: true }),
      }) };
  },
  copilot(root, project) {
    const dir = join(root, "copilot"), live = join(dir, "10and2"); let n = 0; mkdirSync(live, { recursive: true });
    const workspace = (f: Session, more = "") => writeFileSync(join(f.path, "workspace.yaml"), `id: ${f.id}\ncwd: ${f.cwd}\ncreated_at: ${time()}\n${more}`);
    const create = (cwd = project): Session => { const id = randomUUID(), path = join(dir, "session-state", id), f = { id, path, file: join(path, "events.jsonl"), cwd }; mkdirSync(path, { recursive: true }); workspace(f); say(f, "Synthetic request.", "Synthetic answer."); return f; };
    const event = (f: Session, type: string, data: object) => append(f.file, { type, id: `e${++n}`, timestamp: time(), data });
    const say = (f: Session, words: string, reply?: string) => { event(f, "user.message", { content: words }); event(f, "assistant.message", reply === undefined ? { content: "Looking.", toolRequests: [{ name: "read" }] } : { content: reply }); };
    const lock = (f: Session, pid = process.pid) => join(f.path, `inuse.${pid}.lock`);
    return { dir, create, say, source: new CopilotSource({ dir, command: nodeCommand("none"), vscode: false }), end() {},
      open: (f) => writeFileSync(lock(f), ""), close: (f) => rmSync(lock(f), { force: true }),
      changes: (there, pick, cwds) => ({
        name: () => { const f = there(); if (existsSync(f.path)) workspace(f, `name: Name ${n++}\nuser_named: ${pick(["true", "false"])}\n`); }, "same size": () => { const f = there(); if (existsSync(f.path)) workspace(f, `name: Name ${n++ % 10}\n`); },
        "another folder": () => { const f = there(); f.cwd = pick(cwds); workspace(f); }, "VS Code's": () => workspace(there(), `last_client_name: ${pick(["vscode-agent-host", "cli"])}\n`), "no workspace": () => rmSync(join(there().path, "workspace.yaml"), { force: true }),
        asks: () => event(there(), "tool.execution_start", { toolCallId: "q", toolName: "ask_user", arguments: { message: `Which ${n}?` } }), answered: () => event(there(), "tool.execution_complete", { toolCallId: "q" }), abort: () => event(there(), "abort", {}),
        "a dead one's lock": () => writeFileSync(lock(there(), 2 ** 22 + 12345), ""), "an old one opened": () => { const f = there(); ago(f.file, 40 * DAY); ago(f.path, 40 * DAY); if (pick([true, false])) writeFileSync(lock(f), ""); if (pick([true, false])) ago(f.path, 40 * DAY); },
        reached: () => { writeFileSync(join(live, `${process.pid}.sock`), ""); writeFileSync(join(live, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: there().id, cwd: project, status: pick(["idle", "busy", "waiting"]), questions: pick([[], [{ questionId: "q", title: `Which ${n++}?`, options: ["A"] }]]), socket: `\\\\.\\pipe\\10and2-copilot-${randomUUID()}` })); },
        "reached no more": () => rmSync(join(live, `${process.pid}.json`), { force: true }), "a session goes": () => rmSync(there().path, { recursive: true }),
      }) };
  },
  antigravity(root, project) {
    const dir = join(root, "antigravity-cli"), open = new Map<string, DatabaseSync>(), procs: Proc[] = [{ pid: 1, args: ["agy"], cwd: null, startMs: 0 }], listing = { failed: false }; let n = 0;
    mkdirSync(join(dir, "conversations"), { recursive: true });
    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec("PRAGMA synchronous=OFF; CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text)");
    const set = (f: Session, column: string, value: string | number) => db.prepare(`UPDATE conversation_summaries SET ${column}=? WHERE conversation_id=?`).run(value, f.id);
    const goTime = (at = Date.now()) => new Date(at).toISOString().replace("T", " ").replace("Z", "123456+00:00"), uri = (cwd: string) => JSON.stringify([pathToFileURL(cwd).href]);
    const create = (cwd = project): Session => {
      const id = randomUUID(), logs = join(dir, "brain", id, ".system_generated", "logs"), path = join(logs, "transcript.jsonl"), f = { id, path, file: path, cwd }; mkdirSync(logs, { recursive: true });
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)").run(id, "", uri(cwd), goTime(), "CASCADE_RUN_STATUS_IDLE", 0, ""); say(f, "Synthetic request.", "Synthetic answer."); return f;
    };
    const step = (f: Session, r: object) => append(f.file, { step_index: ++n, status: "DONE", created_at: time(), ...r });
    const say = (f: Session, words: string, reply?: string) => { step(f, { source: "USER_EXPLICIT", type: "USER_INPUT", content: words }); step(f, { source: "MODEL", type: "PLANNER_RESPONSE", content: reply ?? "Looking.", ...(reply === undefined ? { tool_calls: [{ name: "run_command", args: { toolSummary: '"Run it"' } }] } : {}) }); set(f, "last_modified_time", goTime()); set(f, "step_count", n); };
    const hold = (f: Session, status = 3) => { let d = open.get(f.id); if (!d) { d = new DatabaseSync(join(dir, "conversations", `${f.id}.db`)); open.set(f.id, d); d.exec("PRAGMA synchronous=OFF; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, status integer)"); } d.prepare("INSERT OR REPLACE INTO steps VALUES(1, ?)").run(status); };
    const close = (f: { id: string }) => { open.get(f.id)?.close(); open.delete(f.id); };
    return { dir, create, say, listing, source: new AntigravitySource({ dir, processes: () => ({ procs, ...listing }), command: nodeCommand("none") }), open: hold, close, end() { for (const id of open.keys()) close({ id }); db.close(); },
      changes: (there, pick, cwds) => ({
        title: () => set(there(), "title", `Title ${n++}`), "another folder": () => set(there(), "workspace_uris", uri(pick(cwds))), "a subagent's": () => set(there(), "parent_conversation_id", pick(["", "p"])), status: () => set(there(), "status", pick(["CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_IDLE"])),
        steps: () => set(there(), "step_count", n + pick([0, 1, 5])), "listed as old": () => set(there(), "last_modified_time", goTime(Date.now() - 40 * DAY)), waits: () => { const f = there(); say(f, "Go."); hold(f, pick([3, 9])); }, "waits no more": () => { for (const id of open.keys()) hold({ id } as Session, 3); },
        "none running": () => { procs.length = 0; }, running: () => { procs.push({ pid: 1, args: ["agy"], cwd: null, startMs: 0 }); }, "a conversation goes": () => { const f = there(); close(f); db.prepare("DELETE FROM conversation_summaries WHERE conversation_id=?").run(f.id); rmSync(f.path, { force: true }); },
      }) };
  },
};
const AGENTS = Object.keys(HOMES) as (keyof typeof HOMES)[];

const shape = (a: any) => [...a.rows].map(([id, r]: any) => [id, r.item, r.open, r.unsure, r.live, { ...r.found, sessionDir: undefined }]);
/** An agent's home with six finished sessions, and an adapter over it. */
async function six(t: TestContext, agent: keyof typeof HOMES) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${agent}-rescan-`))), cwd = join(root, "project"), clock = { now: Date.now() };
  mkdirSync(join(cwd, ".git"), { recursive: true }); const home = HOMES[agent](root, cwd), s = Array.from({ length: 6 }, () => home.create());
  clock.now = Date.now();
  const policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access", [agent]: true, steer: true, answer: true, limits: {} } as unknown as Policy;
  const make = () => new AcpAdapter({ policy, source: home.source, db: join(root, "a.db"), stateDir: join(root, "state"), log: () => {}, readCacheMs: 0, now: () => clock.now });
  const adapter = make(), beside = make() as any;
  t.after(async () => { await adapter.close(); await beside.close(); home.end(); removeDir(root); });
  const rest = () => settle(home.dir, true); rest();
  // No agent is there to ask for its models.
  (adapter as any).readModels = async () => {}; await adapter.start();
  const x = observed(adapter, shape), look = () => { log.length = 0; x.look(); return { reads: [...new Set(log)].sort(), heard: [...x.heard] }; };
  return { ...x, root, cwd, clock, home, s: s as [Session, Session, Session, Session, Session, Session], policy: policy as any, beside, adapter, rest, looked: look };
}

test("gemini: an older release's file written again within the same tick, and to the same size, shows", async (t) => {
  const x = await six(t, "gemini"), one = x.s[0], id = randomUUID(), path = join(dirname(one.path), `session-2026-12-01T00-00-${id.slice(0, 8)}.json`), at = new Date(); x.deaf(); stillAt(t, at);
  for (const n of [1, 2]) {
    writeFileSync(path, JSON.stringify({ sessionId: id, projectHash: "h", summary: `Title ${n}`, messages: [{ id: "u", timestamp: time(), type: "user", content: "Hello." }] })); utimesSync(path, at, at);
    x.look(); assert.equal(x.a.rows.get(id).item.title, `Title ${n}`); x.look(); x.same();
  }
  writeFileSync(path, readFileSync(path, "utf8").replace("Title 2", "Title 3")); x.rest(); refused(id.slice(0, 8), () => x.look()); x.look(); assert.equal(x.a.rows.get(id).item.title, "Title 3"); x.same();
});

test("gemini: an action is judged by whichever file has its session now", async (t) => {
  const x = await six(t, "gemini"), [one, two, three, four, five] = x.s; x.deaf(); const settle = (f: Session, key: string) => x.a.execute({ kind: "settle", itemId: f.id }, key);
  const gone = async (f: Session, key: string) => { const r = await settle(f, key); assert.equal(r.ok, false); assert.match(r.error, /isn't visible/); x.same(); x.rest(); x.a.scan(); };
  // A newer copy, in a file with a name of its own.
  const copy = join(dirname(one.path), "session-2026-12-02T00-00-0badc0de.jsonl"); copyFileSync(one.path, copy); x.home.say({ ...one, file: copy }, "On?", "In the copy.");
  assert.deepEqual(await settle(one, "k1"), { ok: true }); assert.equal(x.a.rows.get(one.id).found.projection.replies[0].text, "In the copy."); x.same(); x.rest(); x.a.scan();
  // Which the newer one, last read as a subagent's, isn't, and then is again.
  append(copy, { $set: { kind: "subagent" } }); x.look(); assert.equal(x.a.rows.get(one.id).found.projection.replies[0].text, "Synthetic answer."); x.same(); x.rest(); x.a.scan();
  append(copy, { $set: { kind: "main" } }); assert.deepEqual(await settle(one, "k1b"), { ok: true }); assert.equal(x.a.rows.get(one.id).found.projection.replies[0].text, "In the copy."); x.same(); x.rest(); x.a.scan();
  // Two of the same time: whichever a scan of everything takes, though the one it meets first was made last.
  const third = join(dirname(one.path), "session-2026-11-01T00-00-0badc0de.jsonl"); copyFileSync(one.path, third); x.home.say({ ...one, file: third }, "On?", "In the third."); x.look(); x.same();
  ago(one.path, 40 * DAY); x.look(); // forgotten, and then met again, last
  const same = new Date(Date.now() + 60_000); for (const f of [copy, third, one.path]) utimesSync(f, same, same); x.rest(); x.look(); x.same(); assert.deepEqual(await settle(one, "k1c"), { ok: true }); x.same(); for (const f of [copy, third]) rmSync(f); x.look(); x.rest(); x.a.scan();
  ago(two.file, 40 * DAY); await gone(two, "k2");
  // Its file is another session's now, by a later line.
  append(three.file, { $set: { sessionId: randomUUID() } }); await gone(three, "k3");
  const project = join(dirname(dirname(four.path)), ".project_root"), hidden = join(x.root, "hidden"); mkdirSync(hidden); writeFileSync(project, hidden); await gone(four, "k4");
  writeFileSync(project, x.cwd); assert.deepEqual(await settle(five, "k5"), { ok: true }); x.same();
});

test("copilot: a workspace refused for a moment is read next, and a lock on a session too old to list has it listed", async (t) => {
  const x = await six(t, "copilot"); x.deaf();
  const [one] = x.s, yaml = join(one.path, "workspace.yaml"); writeFileSync(yaml, `id: ${one.id}\ncwd: ${one.cwd}\nname: Named\n`); x.rest();
  refused("workspace.yaml", () => x.look()); x.look(); assert.equal(x.a.rows.get(one.id).item.title, "Named"); x.same();
  const old = x.home.create(); ago(old.file, 40 * DAY); ago(old.path, 40 * DAY); x.look(); assert.equal(x.a.rows.has(old.id), false); x.same();
  // Its folder's time is another, still too old by itself.
  x.home.open(old); ago(old.path, 39 * DAY); x.look(); assert.equal(x.a.rows.get(old.id)?.open, true);
});

test("antigravity: what an open conversation waits on, which only its database says, shows when it's asked and when it's closed", async (t) => {
  const x = await six(t, "antigravity"), one = x.s[0]; x.deaf(); const waits = () => x.a.rows.get(one.id).found.question;
  x.home.say(one, "Go."); x.home.open(one); x.rest(); x.look(); assert.equal(waits(), null); x.same();
  const d = new DatabaseSync(join(x.home.dir, "conversations", `${one.id}.db`)); t.after(() => { if (d.isOpen) d.close(); });
  d.exec("UPDATE steps SET status=9"); assert.deepEqual(x.looked().heard, [{ ids: [one.id], urgent: true }]); assert.equal(waits(), "It needs your permission: Run it."); x.same();
  d.close(); x.home.close(one); assert.deepEqual(x.looked().heard, [{ ids: [one.id], urgent: false }]); assert.equal(waits(), null); x.same();
});

const UNSURE = "10 & 2 can't verify whether a terminal holds that session right now.";
for (const agent of ["gemini", "antigravity"] as const) test(`${agent}: a listing of processes that starts to fail, and then works, shows at each look though no file changed`, async (t) => {
  const x = await six(t, agent), listing = x.home.listing!, [one] = x.s; x.deaf();
  // Antigravity asks only of one that's held, and trusts the last listing if that had an `agy`; Gemini could have any open.
  if (agent === "antigravity") { x.home.open(one); x.home.changes(() => one, (of) => of[0]!, [])["none running"]!(); }
  x.look(); x.same(); x.rest(); x.a.scan(); const could = agent === "gemini" ? x.s.map((f) => f.id).sort() : [one.id];
  const held = () => Object.entries(x.adapter.refusals()).filter(([, r]) => r.follow_up === UNSURE).map(([id]) => id).sort(), check = () => x.adapter.check({ kind: "follow_up", itemId: one.id, message: "Go on." });
  for (const failed of [true, false, true, false]) {
    listing.failed = failed; const { reads, heard } = x.looked();
    // By the look alone: a check has everything read and every row made again.
    assert.deepEqual(held(), failed ? could : []); assert.deepEqual(heard, [{ ids: could, urgent: false }]); assert.deepEqual(reads, agent === "gemini" ? [] : [one.path]);
    assert.deepEqual([...x.a.rows].filter(([, r]: any) => r.unsure).map(([id]) => id).sort(), failed ? could : []);
    assert.deepEqual(x.looked().heard, [], "told once"); x.same(); assert.equal(await check(), failed ? UNSURE : null);
  }
});

test("gemini: what our own last run wrote isn't taken for a terminal's while processes can't be listed, but what's written since is", async (t) => {
  const x = await six(t, "gemini"), [one, two] = x.s; x.deaf(); x.look();
  x.beside.ran(one.id, Date.now()); x.home.listing!.failed = true;
  const check = (f: Session) => x.adapter.check({ kind: "follow_up", itemId: f.id, message: "Go on." });
  x.look(); assert.equal(x.adapter.refusals()[one.id], undefined); assert.equal(x.adapter.refusals()[two.id]?.follow_up, UNSURE); x.same();
  assert.equal(await check(one), null); assert.equal(await check(two), UNSURE);
  x.home.say(one, "In a terminal?", "Yes."); utimesSync(one.file, new Date(), new Date(Date.now() + 10_000)); x.look(); assert.equal(x.adapter.refusals()[one.id]?.follow_up, UNSURE); x.same(); assert.equal(await check(one), UNSURE);
});

for (const agent of AGENTS) {
  test(`${agent}: a read or an event reads only the sessions that changed, and gives what reading them all does`, async (t) => {
    const x = await six(t, agent), [one, two] = x.s, { say } = x.home; x.deaf();
    assert.deepEqual(x.looked(), { reads: [], heard: [] }, "nothing changed, nothing read");
    say(one, "More?", "Done again."); say(two, "And this?");
    assert.deepEqual(x.looked(), { reads: [one.path, two.path].sort(), heard: [{ ids: [one.id, two.id].sort(), urgent: false }] }); x.same();
    x.did.full = 0;
    const ways: [string, (id: string) => Promise<unknown>][] = [["event", async () => { x.a.schedule(); while (x.a.debounce) await pause(10); }], ["list", () => x.adapter.list()],
      ["report", (id) => x.adapter.report(id)], ["replies", (id) => x.adapter.replies(id)], ["firstAsk", (id) => x.adapter.firstAsk(id)]];
    for (const [way, go] of ways) {
      say(one, `By ${way}?`, `By ${way}.`); x.rest(); log.length = 0; await go(one.id);
      assert.ok(log.includes(one.path), way); assert.equal(x.a.rows.get(one.id).found.projection.replies[0].text, `By ${way}.`);
      log.length = 0; await go(two.id); assert.deepEqual(log, [], way);
    }
    assert.equal(x.did.full, 0); x.same();
  });

  test(`${agent}: a check and an action still read everything, and a read within a second uses the last look`, async (t) => {
    const x = await six(t, agent), one = x.s[0], all = x.s.map((f) => f.path).sort(); x.deaf();
    const reads = async (go: () => Promise<unknown>) => { log.length = x.did.full = 0; await go(); return [x.did.full, [...new Set(log)].sort()]; };
    assert.deepEqual(await reads(() => x.adapter.check({ kind: "follow_up", itemId: one.id, message: "Go on." })), [1, all]);
    assert.deepEqual(await reads(() => x.adapter.execute({ kind: "stop", itemId: one.id }, "k1")), [1, all]);
    x.a.opts.readCacheMs = 60_000; x.look(); x.home.say(one, "New?", "Newer.");
    assert.equal((await x.adapter.report(one.id)).text, "Synthetic answer.");
    x.a.scannedAt -= 60_000; assert.equal((await x.adapter.report(one.id)).text, "Newer.");
  });

  test(`${agent}: an action that sends nothing looks at its own session, and one that sends has everything read`, async (t) => {
    const x = await six(t, agent), [one, two, three, four] = x.s, check = (f: Session) => x.a.check({ kind: "settle", itemId: f.id }); x.deaf();
    // Only its own files are read, and it's judged by what they say now. One that's gone, was archived by another process, or
    // can't be seen now is refused as ever.
    x.home.say(one, "On?", "Newer."); x.home.say(two, "On?", "Another."); x.rest(); x.look(); x.rest(); x.a.scan(); x.home.say(one, "On?", "Newest."); x.home.say(two, "On?", "Later."); log.length = 0;
    assert.equal(await check(one), null); assert.deepEqual([...new Set(log)], [one.path]); assert.equal(x.a.rows.get(one.id).found.projection.replies[0].text, "Newest.");
    rmSync(agent === "copilot" ? two.path : two.file, { recursive: true }); if (agent === "antigravity") x.home.changes(() => two, (of) => of[0]!, [])["a conversation goes"]!();
    assert.match((await check(two))!, /isn't visible/); x.same();
    const at = new Date(x.clock.now + 60_000).toISOString(); x.beside.store.apply(three.id, "archive", at); assert.match((await check(three))!, /isn't visible/); x.same();
    const projects = x.policy.projects; x.policy.projects = []; assert.match((await check(one))!, /isn't visible/); x.policy.projects = projects; assert.equal(await check(one), null); x.same();
    // What another process wrote at the same moment is still seen at the next look, whatever this one wrote since.
    meanwhile(x.a, () => x.beside.store.apply(four.id, "settle", at)); assert.deepEqual(await x.a.execute({ kind: "snooze", itemId: one.id, until: at }, "k1"), { ok: true }); x.look(); assert.equal(x.a.rows.get(four.id).item.settled, true); x.same();
    // Past all that was written above, which has the real time, however slow the machine.
    x.rest(); x.a.scan(); x.clock.now = Date.now() + 1000; const ids = [one.id, ...[...x.a.rows.keys()].filter((id) => id !== one.id)];
    await countsScans(x.a, ids, () => x.clock.now, [{ kind: "follow_up", itemId: one.id, message: "Go on." }, { kind: "stop", itemId: one.id }, { kind: "start_work", placeId: "none", message: "Go.", profile: { name: "n", runtimeMode: "full-access", workspace: "root", interactionMode: "default" } } as any]);
  });

  test(`${agent}: the end of a run of our own is told in 20 ms, once, and anything else as ever, no more often looked at`, async (t) => {
    const quiet = silent(t), x = await six(t, agent), [one, two, three, four, five] = x.s, n = counting(x.a), heard = () => x.heard.splice(0), item = (f: Session) => x.a.rows.get(f.id).item, none = () => { n.full = n.whole = n.one = 0; };
    clearInterval(x.a.rescan); x.a.scan(); const event = () => [...quiet.listeners.values()][0]!("change", null), told = (...f: Session[]) => [{ ids: f.map((f) => f.id).sort(), urgent: false }];
    await ticking(t, x.a, async (pass) => {
      const run = async (f: Session) => { assert.ok(x.a.store.begin(`k-${f.id}`, "h", f.id)); x.a.store.started(f.id, process.pid, null); x.home.say(f, "Yours."); event(); await pass(300); heard(); none(); assert.equal(item(f).status, "running"); };
      const over = (f: Session) => x.a.over(f.id, () => { x.a.ran(f.id, Date.now()); x.a.store.ended(f.id, process.pid); });
      await run(one); x.home.say(one, "Yours.", "Mine."); const held = watches(x.a); over(one); await pass(19); assert.deepEqual(heard(), []); await pass(1); assert.equal(held(), 1, "its process is asked about no more"); assert.deepEqual(heard(), told(one)); assert.equal(item(one).status, "completed"); assert.deepEqual(n, { full: 0, whole: 0, one: 1 });
      await pass(229); assert.equal(n.whole, 0); await pass(1); assert.equal(n.whole, 1); assert.deepEqual(heard(), []); x.same(); await pass(300);
      // If something else was written to the records meanwhile, or it ended with no reply, the look at everything tells it.
      await run(two); x.beside.store.apply(three.id, "settle", new Date(x.clock.now + 60_000).toISOString()); x.home.say(two, "Yours.", "Mine."); over(two); await pass(249); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), told(two, three)); x.same(); await pass(300);
      await run(four); over(four); await pass(249); assert.deepEqual(heard(), []); assert.equal(item(four).status, "running"); await pass(1); assert.deepEqual(heard(), told(four)); assert.equal(item(four).status, "idle"); x.same(); await pass(300);
      // Its last words had been read already, while it still ran.
      await run(three); x.home.say(three, "Yours.", "Mine."); x.rest(); event(); await pass(300); assert.equal(item(three).status, "running"); heard(); none(); over(three); await pass(20); assert.deepEqual(heard(), told(three)); assert.equal(item(three).status, "completed"); assert.equal(n.one, 1); await pass(300); assert.deepEqual(heard(), []); x.same();
      // An agent in a terminal: at its own time, and at today's rate while it streams.
      x.home.say(five, "In a terminal?", "Yes."); event(); await pass(249); assert.deepEqual(heard(), []); await pass(1); assert.deepEqual(heard(), told(five)); await pass(300); none();
      for (let ms = 0; ms < 5000; ms += 100) { x.home.say(five, `Word ${ms}.`); event(); await pass(100); }
      assert.equal(n.one + n.full, 0); assert.ok(n.whole >= 16 && n.whole <= 17, `${n.whole} looks`);
    });
  });

  test(`${agent}: a file the system refused for a moment is read at the next look`, async (t) => {
    const x = await six(t, agent), one = x.s[0], text = () => x.a.rows.get(one.id).found.projection.replies[0].text; x.deaf();
    x.home.say(one, "On?", "Refused."); x.rest(); refused(one.id.slice(0, 8), () => x.look()); assert.equal(text(), "Synthetic answer.");
    x.look(); assert.equal(text(), "Refused."); x.same(); log.length = 0; x.look(); assert.deepEqual(log, []);
  });

  test(`${agent}: a call for one session leaves what a look goes by as it was, and never looks itself`, async (t) => {
    const x = await six(t, agent), [one, two, three] = x.s, { source } = x.home; x.deaf();
    const alone = (id: string) => source.sessions(0, new Set(), { only: id }).filter((f) => f.id === id).map((f) => f.projection.replies[0]!.text);
    // @ts-expect-error Never both.
    void (() => source.sessions(0, new Set(), { only: one.id, look: true }));
    assert.deepEqual(alone(one.id), ["Synthetic answer."]); assert.deepEqual(alone(randomUUID()), []);
    assert.deepEqual(x.looked(), { reads: [], heard: [] }, "none taken for gone, or read again"); x.same(); x.rest(); x.a.scan();
    x.home.say(one, "On?", "One."); x.home.say(two, "On?", "Two."); x.rest();
    assert.deepEqual(alone(one.id), ["One."]); assert.deepEqual(x.looked().heard, [{ ids: [one.id, two.id].sort(), urgent: false }], "nor for unchanged"); x.same();
    // An adapter for one session: each read is a full scan's, of that one.
    const only = new AcpAdapter({ policy: x.policy, source, db: join(x.root, "a.db"), stateDir: join(x.root, "state"), log: () => {}, readCacheMs: 0, only: three.id }) as any; only.readModels = async () => {};
    await only.start(); x.home.say(three, "On?", "Three."); x.rest(); assert.equal((await only.report(three.id)).text, "Three."); log.length = 0; await only.report(three.id); assert.ok(log.includes(three.path)); await only.close();
    x.look(); x.same();
  });

  test(`${agent}: what no session's file tells is seen at the next look`, async (t) => {
    const x = await six(t, agent), [one, two, three] = x.s; x.deaf();
    const told = (why: string, ids: string[], urgent = false) => { assert.deepEqual(x.looked().heard, [{ ids: [...ids].sort(), urgent }], why); x.same(why); x.rest(); x.a.scan(); };
    x.home.open(two); told("opened", [two.id]); assert.equal(x.a.rows.get(two.id).open, true); x.home.close(two); told("closed", [two.id]);
    // One that 10 & 2's extension reaches, and then doesn't, while it stays open.
    const { reached, "reached no more": unreached } = x.home.changes(() => two, (of) => of[0]!, [x.cwd]);
    if (reached) {
      x.home.open(two); reached(); x.look(); x.same(); x.rest(); x.a.scan(); assert.ok(x.a.rows.get(two.id).live);
      unreached!(); x.look(); assert.equal(x.a.rows.get(two.id).live, null); assert.equal(x.a.rows.get(two.id).open, true); x.same(); x.home.close(two); x.look();
    }
    const apply = (f: Session, kind: string, until?: number) => x.beside.store.apply(f.id, kind, new Date(x.clock.now + 60_000).toISOString(), until && new Date(until).toISOString());
    apply(one, "settle"); told("settled beside", [one.id]); apply(one, "snooze", x.clock.now + 5000); told("snoozed beside", [one.id]);
    x.clock.now += 6000; told("woken", [one.id]); apply(one, "archive"); told("archived beside", [one.id]);
    const inner = join(x.cwd, "inner"), hidden = join(x.root, "hidden"); mkdirSync(inner); mkdirSync(hidden);
    const made = x.home.create(inner); told("made", [made.id]); away(inner, hidden); told("out of sight", [made.id]); away(inner, hidden); told("and back", [made.id]);
    renameSync(join(x.cwd, ".git"), join(x.cwd, "was")); mkdirSync(join(x.root, ".git")); x.look(); assert.notEqual(x.a.rows.get(three.id).item.group, "project"); x.same();
    const listed = [...x.a.rows.keys()]; x.policy[agent] = false; told("off", listed); x.policy[agent] = true; told("on", listed);
    x.clock.now += 14 * DAY + 60_000; told("too old", listed);
    // A lock older than that still lists its session, at every scan and not only the first.
    if (agent === "copilot") { x.home.open(two); told("old, and open", [two.id]); assert.equal(x.a.rows.get(two.id).open, true); }
  });

  test(`${agent}: a change made before a new watch is live shows with no event, by one more look, and a one-shot call has none`, async (t) => {
    const quiet = silent(t), x = await six(t, agent), one = x.s[0]; clearInterval(x.a.rescan); let n = 0;
    await follows(x, quiet, { one, rest: x.rest, make: () => { const cwd = join(x.cwd, `made-${n++}`); mkdirSync(cwd); return x.home.create(cwd); }, say: (f, words) => x.home.say(f, "On?", words),
      seen: (f, words) => x.a.rows.has(f.id) && (!words || x.a.rows.get(f.id).found.projection.replies[0]?.text === words) });
    quiet.refuse = () => false; const only = new AcpAdapter({ policy: x.policy, source: x.home.source, db: join(x.root, "a.db"), stateDir: join(x.root, "state"), log: () => {}, only: one.id }) as any; only.readModels = async () => {};
    await only.start(); assert.ok(only.watchers.size); assert.equal(only.debounce, null); await only.close();
  });

  test(`${agent}: on a real file system, by the events the system really sends, each change shows as a scan of everything shows it`, async (t) => {
    traced(t, log);
    const x = await six(t, agent), [one, two] = x.s, text = (f: Session) => x.a.rows.get(f.id)?.found.projection.replies[0]?.text;
    // Only events may show it: nothing here reads the adapter, and its own full scan every 30 s is off.
    clearInterval(x.a.rescan);
    await shown(t, x, "append", () => x.home.say(one, "On?", "Appended."), () => text(one) === "Appended.");
    let made!: Session; await shown(t, x, "new session", () => { made = x.home.create(); }, () => x.a.rows.has(made.id));
    await shown(t, x, "append to it", () => x.home.say(made, "On?", "There too."), () => text(made) === "There too.");
    // Which processes run tells of no file, so Gemini's shows with another's event.
    await shown(t, x, "a session opened", () => { x.home.open(two); if (agent === "gemini") x.home.say(one, "On?", "Again."); }, () => x.a.rows.get(two.id).open);
    await shown(t, x, "and closed", () => { x.home.close(two); if (agent === "gemini") x.home.say(one, "On?", "Again, again."); }, () => !x.a.rows.get(two.id).open);
  });

  test(`${agent}: after any changes, all of their events lost, a look leaves nothing for a scan of everything to change or tell`, async (t) => {
    const r = seeded(t), x = await six(t, agent), projects = x.policy.projects, files = [...x.s]; x.deaf();
    const cwds = [x.cwd, join(x.cwd, "one"), join(x.cwd, "two")], hidden = join(x.root, "hidden"); for (const c of [...cwds, hidden]) mkdirSync(c, { recursive: true });
    const make = (cwd = x.cwd) => { files.push(x.home.create(cwd)); return files.at(-1)!; }, there = () => { const f = files.filter((f) => existsSync(f.file)); return f.length ? r.pick(f) : make(); };
    const now = (f: Session) => utimesSync(f.file, x.clock.now / 1000, x.clock.now / 1000), at = () => new Date(x.clock.now).toISOString(); let k = 0;
    // Whether a file was written over in place as another's (`again`). Gemini never does that, and its sessions are told by
    // what's in them, so only a look at every file tells (gemini/source.ts `again`). Until that look, which sees each file's
    // size and time and so misses none, none of its sessions is acted on.
    let inPlace = false; const look = x.look; x.look = () => { look(); inPlace = false; };
    const runs = ours(x.beside.store, there);
    await lost(t, x, r, {
      ...Object.fromEntries(QUIET.map((kind) => [kind, async () => { if (inPlace) return; const id = x.a.rows.size && r.rnd() < 0.8 ? r.pick([...x.a.rows.keys()] as string[]) : there().id; await acts(x.a, quiet(kind, id, x.clock.now) as any, `act-${++k}`, x.heard, r.rnd, `${kind} (RESCAN_SEED=${r.seed})`); }])),
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`write ${i}`, () => { const f = there(); x.home.say(f, `p${++k}`, `r${k}`); now(f); }])),
      "mid-turn": () => x.home.say(there(), `p${++k}`), corrupt: () => appendFileSync(there().file, "{half a line"), "line end": () => appendFileSync(there().file, "\n"), empty: () => writeFileSync(there().file, ""),
      again: () => { const f = there(), to = there(); if (f.file !== to.file) { writeFileSync(f.file, readFileSync(to.file)); if (agent === "gemini") inPlace = true; } }, replace: () => { const f = there(); copyFileSync(there().file, f.file + ".new"); renameSync(f.file + ".new", f.file); },
      remove: () => unlinkSync(there().file), create: () => { make(r.pick(cwds)); }, "create hidden": () => { make(hidden); },
      old: () => ago(there().file, 40 * DAY), touch: () => ago(there().file, DAY), later: () => { x.clock.now += 2000; }, "much later": () => { x.clock.now += DAY; },
      ...(x.home.listing ? Object.fromEntries([1, 2, 3].map((i) => [`listing ${i}`, () => { x.home.listing!.failed = r.pick([true, false]); }])) : {}), open: () => x.home.open(there()), close: () => { for (const f of files) x.home.close(f); }, ...x.home.changes(there, r.pick, cwds),
      records: () => x.beside.store.apply(there().id, r.pick(["settle", "snooze", "unsettle", "unsnooze"]), at(), new Date(x.clock.now + 3000).toISOString()), archive: () => x.beside.store.apply(there().id, "archive", at()),
      run: () => { const { id } = there(); if (x.beside.store.begin(`run-${++k}`, "h", id)) { x.beside.store.started(id, process.pid, null); x.beside.ran(id, x.clock.now); } }, ran: () => { for (const run of x.beside.store.runs()) if (!runs.mine(run.sessionId)) x.beside.store.ended(run.sessionId); }, titled: () => x.beside.remember(there().id, "auto", `Ours ${++k}`), "one alone": () => { x.home.source.sessions(x.clock.now - 14 * DAY, new Set(), { only: there().id }); },
      away: () => away(r.pick(cwds.slice(1)), hidden), git: () => git(r.pick([...cwds, x.root])), projects: () => { x.policy.projects = r.pick([[], [x.root], [cwds[1]!]]); }, off: () => { x.policy[agent] = false; }, registered: () => { x.policy.registeredProjects = r.pick([[], [cwds[1]!], [cwds[2]!]]); },
    }, () => { x.policy.projects = projects; x.policy[agent] = true; for (let n = 0; x.a.rows.size < 5 && n < 9; n++) { now(make()); x.a.scan(); } }, runs);
  });
}
