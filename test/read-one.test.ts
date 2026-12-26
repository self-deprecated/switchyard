// A one-shot read or send of one session leaves the others unread, and answers what a read of them all would: each agent's
// sessions laid out as it writes them, with the files opened, queries run and requests made counted, never timed.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { request, type AgentName, type Result } from "../src/request.ts";
import { procStart } from "../src/claude/registry.ts";
import { Store } from "../src/claude/store.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import { MARKER } from "../src/pi/extension.ts";
import { FakeCodex } from "./fixtures/codex/fake-daemon.ts";
import { FakeDb } from "./fixtures/opencode/db.ts";
import { removeDir, WINDOWS } from "./fixtures/platform.ts";

const UNAVAILABLE: Result = { ok: false, code: "unavailable" };
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const put = (path: string, records: object[]) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, records.map((r) => JSON.stringify(r) + "\n").join("")); return path; };
/** Longer ago than any session is listed for. */
const age = (path: string) => { const then = new Date(Date.now() - 40 * 86_400_000); utimesSync(path, then, then); };

/** A home of its own, with no agent's command on PATH (a Mac's `ps` is, which says a session is live), one project the policy shows and one it doesn't. */
function home(t: TestContext, agent: AgentName) {
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "read-one-")));
  const project = join(root, "project"), hidden = join(root, "hidden"), file = join(root, "policy.json");
  for (const d of [project, hidden]) mkdirSync(join(d, ".git"), { recursive: true });
  mkdirSync(join(root, "bin"));
  const env: Record<string, string | undefined> = { HOME: root, USERPROFILE: root, PATH: process.platform === "darwin" ? "/usr/bin:/bin" : join(root, "bin"), CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
    COPILOT_HOME: join(root, "copilot"), GEMINI_CLI_HOME: root, PI_CODING_AGENT_DIR: join(root, "pi"), PI_CODING_AGENT_SESSION_DIR: undefined, CURSOR_CONFIG_DIR: join(root, "cursor"),
    CURSOR_DATA_DIR: join(root, "cursor"), OPENCODE_DB: join(root, "opencode.db"), TENANDTWO_OPENCODE_DIR: join(root, "live"), XDG_CONFIG_HOME: join(root, "config") };
  const prior = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const set = (to: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(to)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set(env);
  t.after(() => { set(prior); removeDir(root); });
  writeFileSync(file, JSON.stringify({ projects: [project], actions: ["follow_up"], agents: { [agent]: true } }));
  const ask = (more: object) => request({ version: 1, agent, ...more } as Parameters<typeof request>[0], file, join(root, "state"));
  return { root, project, hidden, ask, read: (id: string) => ask({ action: "read", id: `${agent}:${id}` }) };
}
const says = (text: string, more: object = {}): Result => ({ ok: true, report: { text, progress: null, question: null, ...more } });

/** Which of `paths` are opened while `run` runs, by what they were given as. */
async function opened(paths: Record<string, string>, run: () => Promise<unknown>): Promise<string[]> {
  const real = { openSync: fs.openSync, readFileSync: fs.readFileSync }, seen = new Set<string>();
  const saw = (p: unknown) => { for (const [name, path] of Object.entries(paths)) if (p === path) seen.add(name); };
  Object.assign(fs, { openSync: (p: any, ...a: any[]) => { saw(p); return (real.openSync as any)(p, ...a); }, readFileSync: (p: any, ...a: any[]) => { saw(p); return (real.readFileSync as any)(p, ...a); } });
  syncBuiltinESMExports();
  try { await run(); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
  return [...seen].sort();
}

test("Claude: only the session's own transcripts are opened; a live, hidden, old or missing one is answered as ever", async (t) => {
  const h = home(t, "claude"), paths: Record<string, string> = {}, ids: Record<string, string> = {};
  const session = (name: string, cwd = h.project, end: object[] = [], folder = "p", id = randomUUID() as string) => {
    const r = (o: object) => ({ version: "2.1.310", sessionId: id, cwd, entrypoint: "cli", timestamp: at(5), ...o });
    ids[name] = id;
    return paths[name] = put(join(h.root, "claude", "projects", folder, `${id}.jsonl`), [r({ type: "user", uuid: "u", promptId: "p", message: { content: "Go" } }),
      r({ type: "assistant", uuid: "a", message: { content: [{ type: "text", text: `${name}.` }], stop_reason: "end_turn" } }), ...end.map(r)]);
  };
  for (let i = 0; i < 5; i++) session(`other${i}`);
  session("one"); session("hidden", h.hidden); age(session("old"));
  // The same session under two folders: the one written last, as before.
  age(session("moved")); session("moved again", h.project, [], "q", ids.moved);
  session("asking", h.project, [{ type: "user", uuid: "u2", message: { content: "And?" } },
    { type: "assistant", uuid: "a2", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "AskUserQuestion", input: { questions: [{ question: "Which one?", options: [{ label: "A" }] }] } }] } }]);
  mkdirSync(join(h.root, "claude", "sessions"));
  writeFileSync(join(h.root, "claude", "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ids.asking, cwd: h.project, version: "2.1.310",
    status: "waiting", procStart: procStart(process.pid) }));
  assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(ids.one!), says("one."))), ["one"]);
  // Windows tells a live one from its list of processes, which isn't on this PATH.
  if (!WINDOWS) assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(ids.asking!), says("asking.", { question: "Which one? Options: A." }))), ["asking"]);
  assert.deepEqual(await h.read(ids.moved!), says("moved again."));
  for (const id of [ids.hidden!, ids.old!, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
  // Its transcript doesn't say what it may do, so nothing is sent; the others still aren't opened.
  assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.ask({ action: "send", id: `claude:${ids.one}`, key: "k", message: "Go" }), { ok: false, code: "refused", unknown: false })), ["one"]);
  const list = await h.ask({ action: "list" });
  assert.equal("sessions" in list && list.sessions.length, 8, "a list still has them all");
});

test("Pi: a name of another's leaves its file unopened, any other name is read as far as its header, and none that fits reads them all", async (t) => {
  const h = home(t, "pi"), paths: Record<string, string> = {};
  const session = (name: string, id: string, file = `2026-12-25T10-00-00-000Z_${id}`, cwd = h.project) => paths[name] = put(join(h.root, "pi", "sessions", "--p--", `${file}.jsonl`), [
    { type: "session", version: 3, id, cwd, timestamp: at(9) }, { type: "message", id: "1", parentId: null, timestamp: at(8), message: { role: "user", content: "Go" } },
    { type: "message", id: "2", parentId: "1", timestamp: at(7), message: { role: "assistant", stopReason: "stop", content: `${name}.` } }]);
  for (let i = 0; i < 5; i++) session(`other${i}`, randomUUID());
  const one = randomUUID(), renamed = randomUUID(), swapped = randomUUID(), hidden = randomUUID();
  session("one", one); session("renamed", renamed, "my_notes"); session("hidden", hidden, undefined, h.hidden);
  assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(one), says("one."))), ["one", "renamed"]);
  assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(renamed), says("renamed."))), ["renamed"]);
  // A copy a sync or a person made, written since: the newest, as before.
  age(paths.one!); session("copy", one, `2026-12-25T10-00-00-000Z_${one} copy`);
  assert.deepEqual(await h.read(one), says("copy."));
  session("swapped", swapped, `2026-12-25T10-00-00-000Z_${randomUUID()}`);
  assert.deepEqual(await h.read(swapped), says("swapped."), "known by its header, not its name");
  for (const id of [hidden, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
});

test("Pi: a send finds a newer copy of its session under another's name, and reads no other file past its header", async (t) => {
  const h = home(t, "pi"), sessions = join(h.root, "pi", "sessions", "--p--"), one = randomUUID(), asking = randomUUID();
  const session = (id: string, file: string, version = 3) => put(join(sessions, `2026-12-25T10-00-00-000Z_${file}.jsonl`), [{ type: "session", version, id, cwd: h.project, timestamp: at(9) },
    ...Array.from({ length: 40 }, (_, i) => ({ type: "message", id: `${i}`, parentId: i ? `${i - 1}` : null, timestamp: at(8), message: { role: "assistant", stopReason: "stop", content: "x".repeat(5000) } }))]);
  put(join(h.root, "pi", "extensions", "10and2.ts"), []); writeFileSync(join(h.root, "pi", "extensions", "10and2.ts"), `${MARKER}\n`);
  writeFileSync(join(h.root, "policy.json"), JSON.stringify({ projects: [h.project], actions: ["follow_up"], maxRuntimeMode: "full-access", agents: { pi: true } }));
  const others = Array.from({ length: 5 }, () => session(randomUUID(), randomUUID()));
  // The newest copy is in a format 10 & 2 doesn't know, so the send is refused; the older one alone would have been sent to.
  const mine = session(one, one), copy = session(one, randomUUID(), 4), hour = new Date(Date.now() - 3_600_000);
  utimesSync(mine, hour, hour);
  // The most read of each file in one go.
  const real = fs.readSync, open = fs.openSync, names = new Map<number, string>(), read = new Map<string, number>(), now = new Map<number, number>();
  Object.assign(fs, { openSync: (p: any, ...a: any[]) => { const fd = (open as any)(p, ...a); names.set(fd, String(p)); now.set(fd, 0); return fd; },
    readSync: (fd: any, ...a: any[]) => { const n = (real as any)(fd, ...a), p = names.get(fd)!; now.set(fd, now.get(fd)! + n); read.set(p, Math.max(read.get(p) ?? 0, now.get(fd)!)); return n; } });
  syncBuiltinESMExports();
  let result: Result;
  try { result = await h.ask({ action: "send", id: `pi:${one}`, key: "k", message: "Go" }); } finally { Object.assign(fs, { readSync: real, openSync: open }); syncBuiltinESMExports(); }
  assert.deepEqual(result, { ok: false, code: "refused", unknown: false });
  assert.ok(read.has(copy), "the copy is looked at");
  for (const other of others) assert.ok(read.get(other)! <= 64 * 1024, `read ${read.get(other)} bytes of another session`);
  assert.deepEqual(await h.ask({ action: "send", id: `pi:${asking}`, key: "k2", message: "Go" }), { ok: false, code: "unavailable", unknown: false });
});

test("Gemini: a send still reads every session, since a later line can change a file's id", async (t) => {
  const h = home(t, "gemini"), dir = join(h.root, ".gemini", "tmp", "project"), one = randomUUID(), other = randomUUID();
  const head = (id: string) => ({ sessionId: id, projectHash: "h", startTime: at(9), lastUpdated: at(7), kind: "main" }), said = { id: "1", timestamp: at(8), type: "user", content: "Go" };
  const paths = { one: put(join(dir, "chats", `session-2026-12-25T10-00-${one.slice(0, 8)}.jsonl`), [head(one), said]), other: put(join(dir, "chats", `session-2026-12-25T10-00-${other.slice(0, 8)}.jsonl`), [head(other), said]) };
  writeFileSync(join(dir, ".project_root"), h.project);
  assert.deepEqual(await opened(paths, () => h.ask({ action: "send", id: `gemini:${randomUUID()}`, key: "k", message: "Go" })), ["one", "other"]);
});

test("Gemini: a name holds only the start of an id, so the whole id inside decides, and none that fits reads them all", async (t) => {
  const h = home(t, "gemini"), paths: Record<string, string> = {}, dir = join(h.root, ".gemini", "tmp", "project");
  const session = (name: string, id: string, file = `session-2026-12-25T10-00-${id.slice(0, 8)}`, kind = "main") => paths[name] = put(join(dir, "chats", `${file}.jsonl`), [
    { sessionId: id, projectHash: "h", startTime: at(9), lastUpdated: at(7), kind }, { id: "1", timestamp: at(8), type: "user", content: "Go" }, { id: "2", timestamp: at(7), type: "gemini", content: `${name}.` }]);
  for (let i = 0; i < 5; i++) session(`other${i}`, randomUUID());
  writeFileSync(join(dir, ".project_root"), h.project);
  const one = randomUUID(), twin = one.slice(0, 9) + randomUUID().slice(9), swapped = randomUUID(), sub = randomUUID();
  session("one", one); session("twin", twin, `session-2026-12-24T10-00-${twin.slice(0, 8)}`); session("sub", sub, undefined, "subagent");
  assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(one), says("one."))), ["one", "twin"]);
  assert.deepEqual(await h.read(twin), says("twin."));
  session("swapped", swapped, "session-2026-12-25T10-00-0badc0de");
  assert.deepEqual(await h.read(swapped), says("swapped."));
  for (const id of [one.slice(0, 9) + randomUUID().slice(9), one.slice(0, 8), sub, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
});

test("Copilot, Antigravity and Cursor: only the session's own files are opened, and a waiting one still says what it asks", async (t) => {
  await t.test("Copilot", async (t) => {
    const h = home(t, "copilot"), paths: Record<string, string> = {};
    const session = (name: string, end: object[] = []) => {
      const id = randomUUID(), dir = join(h.root, "copilot", "session-state", id);
      paths[name] = put(join(dir, "events.jsonl"), [{ type: "user.message", id: "1", timestamp: at(8), data: { content: "Go" } }, { type: "assistant.message", id: "2", timestamp: at(7), data: { content: `${name}.` } }, ...end]);
      writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: ${JSON.stringify(h.project)}\n`);
      return id;
    };
    for (let i = 0; i < 5; i++) session(`other${i}`);
    const one = session("one"), asking = session("asking", [{ type: "user.message", id: "3", timestamp: at(6), data: { content: "And?" } },
      { type: "tool.execution_start", id: "4", timestamp: at(5), data: { toolCallId: "c", toolName: "ask_user", arguments: { message: "Which one?" } } }]);
    writeFileSync(join(dirname(paths.asking!), `inuse.${process.pid}.lock`), "");
    assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(one), says("one."))), ["one"]);
    assert.deepEqual(await opened(paths, async () => {
      const r = await h.read(asking);
      assert.ok("report" in r && r.report.question === "Which one?", JSON.stringify(r));
    }), ["asking"]);
    assert.deepEqual(await h.read(randomUUID()), UNAVAILABLE);
  });
  await t.test("Antigravity", async (t) => {
    const h = home(t, "antigravity"), paths: Record<string, string> = {}, dir = join(h.root, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text)");
    const session = (name: string, parent = "") => {
      const id = randomUUID();
      paths[name] = put(join(dir, "brain", id, ".system_generated", "logs", "transcript.jsonl"), [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: at(8), content: "Go" },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: at(7), content: `${name}.` }]);
      db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)").run(id, "", JSON.stringify([pathToFileURL(h.project).href]), at(7).replace("T", " ").replace("Z", "+00:00"), "CASCADE_RUN_STATUS_IDLE", 2, parent);
      return id;
    };
    for (let i = 0; i < 5; i++) session(`other${i}`);
    const one = session("one"), sub = session("sub", one);
    db.close();
    assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(one), says("one."))), ["one"]);
    for (const id of [sub, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
  });
  await t.test("Cursor", async (t) => {
    const h = home(t, "cursor"), paths: Record<string, string> = {}, cursor = join(h.root, "cursor");
    const session = (name: string, more: object = {}) => {
      const id = randomUUID();
      put(join(cursor, "chats", bucketOf(h.project), id, "meta.json"), [{ createdAtMs: Date.now() - 9e5, updatedAtMs: Date.now() - 6e5, hasConversation: true, cwd: h.project, ...more }]);
      paths[name] = put(transcriptPaths(cursor, h.project, id)[0]!, [{ role: "user", message: { content: "Go" } }, { role: "assistant", message: { content: `${name}.` } }, { type: "turn_ended", status: "success" }]);
      return id;
    };
    const editor = (name: string) => {
      const id = randomUUID();
      paths[name] = put(join(cursor, "10and2", "chats", `${id}.jsonl`), [{ e: "ask", at: at(8), text: "Go", roots: [h.project] }, { e: "said", at: at(7), text: `${name}.` }, { e: "end", at: at(6), status: "completed" }]);
      return id;
    };
    for (let i = 0; i < 3; i++) { session(`other${i}`); editor(`other editor${i}`); }
    const one = session("one"), sub = session("sub", { isSubagent: true }), chat = editor("chat");
    assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(one), says("one."))), ["one"]);
    assert.deepEqual(await opened(paths, async () => assert.deepEqual(await h.read(chat), says("chat."))), ["chat"]);
    for (const id of [sub, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
  });
});

/** The OpenCode sessions whose messages are queried from now on. */
function histories(t: TestContext): Set<unknown> {
  const all = StatementSync.prototype.all, queried = new Set<unknown>();
  t.mock.method(StatementSync.prototype, "all", function (this: StatementSync, ...args: any[]) {
    if (/FROM (message|part|session_message|session_part) WHERE session_id ?= ?\?/.test(this.sourceSQL)) queried.add(args[0]);
    return (all as any).apply(this, args);
  });
  return queried;
}

test("OpenCode: only the session's own messages are queried; a subagent's, archived or old one is unavailable", async (t) => {
  const h = home(t, "opencode"), db = new FakeDb(join(h.root, "opencode.db"));
  for (let i = 0; i < 5; i++) db.finished(h.project);
  const one = db.finished(h.project, "Go", "one."), old = db.finished(h.project, "Go", "old.", { at: Date.now() - 40 * 86_400_000 });
  const sub = db.session({ directory: h.project, parentId: one }), archived = db.session({ directory: h.project, archived: Date.now() });
  db.close();
  const queried = histories(t);
  assert.deepEqual(await h.read(one), says("one."));
  assert.deepEqual([...queried], [one]);
  for (const id of [sub, archived, old, "ses_none"]) assert.deepEqual(await h.read(id), UNAVAILABLE);
  assert.deepEqual([...queried], [one]);
});

test("OpenCode 2: one of 10 & 2's own sessions is found among them; one it didn't start is unavailable", async (t) => {
  const h = home(t, "opencode"), db = new DatabaseSync(join(h.root, "opencode.db")), now = Date.now();
  db.exec(`CREATE TABLE project(id, worktree, vcs);
    CREATE TABLE session_v2(id,project_id,directory,title,agent,time_created,time_updated,version,parent_id,time_archived);
    CREATE TABLE session_message(id,session_id,type,seq,time_created,time_updated,data);
    CREATE TABLE session_part(session_id,message_id,ordinal,type,time_updated,data)`);
  const store = new Store(join(h.root, "state", "sessions", "opencode", "opencode.db"));
  for (const id of ["one", "two", "theirs"]) {
    db.prepare("INSERT INTO session_v2 VALUES (?,'p',?,'','build',?,?,'2.6.4',NULL,NULL)").run(id, h.project, now, now);
    db.prepare("INSERT INTO session_message VALUES (?,?,'user',1,?,?,?)").run(`${id}-u`, id, now, now, JSON.stringify({ text: "Go" }));
    db.prepare("INSERT INTO session_message VALUES (?,?,'assistant',2,?,?,?)").run(`${id}-a`, id, now, now, JSON.stringify({ time: { completed: now }, finish: "stop" }));
    db.prepare("INSERT INTO session_part VALUES (?,?,0,'text',?,?)").run(id, `${id}-a`, now, JSON.stringify({ text: `${id}.` }));
    if (id !== "theirs") store.markStarted(id);
  }
  db.close(); store.close();
  const queried = histories(t);
  assert.deepEqual(await h.read("one"), says("one."));
  assert.deepEqual([...queried], ["one"]);
  assert.deepEqual(await h.read("two"), says("two."));
  assert.deepEqual(await h.read("theirs"), UNAVAILABLE);
});

// FakeCodex exposes a Unix socket. On Windows the adapter needs an installed Codex proxy.
test("Codex: only the thread's own turns and question are asked for, by a read and by a send", { skip: WINDOWS }, async (t) => {
  const h = home(t, "codex"), fake = await FakeCodex.start(join(h.root, "codex"));
  t.after(() => fake.stop());
  const ask = (id: string) => fake.ask(id, "item/tool/requestUserInput", { questions: [{ id: "q", question: "Which one?", options: [] }] });
  for (let i = 0; i < 5; i++) fake.thread(h.project);
  const other = fake.thread(h.project), asking = fake.thread(h.project), one = fake.thread(h.project, { reply: "one." }), parent = fake.thread(h.project, { reply: "parent." });
  for (const x of [other, asking]) { fake.begin(x.id, "And?"); ask(x.id); }
  const sub = fake.thread(h.project, { parentThreadId: parent.id, name: "Look into it" });
  fake.begin(sub.id, "Look");
  const asked = async (run: () => Promise<unknown>) => {
    fake.calls.length = 0;
    await run();
    return (method: string) => [...new Set(fake.calls.filter((c) => c.method === method).map((c) => c.params.threadId))];
  };
  let calls = await asked(async () => assert.deepEqual(await h.read(one.id), says("one.")));
  assert.deepEqual(calls("thread/turns/list"), [one.id]);
  assert.deepEqual(calls("thread/resume"), []);
  calls = await asked(async () => assert.deepEqual(await h.read(asking.id), says("Synthetic answer.", { question: "Which one?" })));
  assert.deepEqual(calls("thread/turns/list"), [asking.id]);
  assert.deepEqual(calls("thread/resume"), [asking.id]);
  // A subagent is what keeps its parent running, whichever turns were read.
  assert.deepEqual(await h.read(parent.id), says("parent.", { progress: "Waiting on subagent: Look into it." }));
  for (const id of [sub.id, randomUUID()]) assert.deepEqual(await h.read(id), UNAVAILABLE);
  calls = await asked(async () => assert.deepEqual(await h.ask({ action: "send", id: `codex:${asking.id}`, key: "k", message: "A" }), { ok: false, code: "waiting", unknown: false }));
  assert.deepEqual(calls("thread/turns/list"), [asking.id]);
  // Sent once, to that thread, whatever else waits; the same key again sends nothing.
  const send = { action: "send", id: `codex:${one.id}`, key: "k2", message: "More" };
  calls = await asked(async () => { for (let i = 0; i < 2; i++) assert.deepEqual(await h.ask(send), { ok: true }); });
  assert.deepEqual([calls("thread/turns/list"), calls("turn/start")], [[one.id], [one.id]]);
  // The call before may have closed as its own resume was still on its way, so only the thread nobody asked for is told.
  const resumed = calls("thread/resume");
  assert.ok(resumed.every((id) => id === one.id || id === asking.id) && resumed.includes(one.id), `resumed ${resumed}, not ${other.id}`);
  assert.equal(fake.count("turn/start"), 1);
});

test("Codex: one its index and its file agree on is asked for alone; for any other the list says what it always did", { skip: WINDOWS }, async (t) => {
  const h = home(t, "codex"), fake = await FakeCodex.start(join(h.root, "codex"));
  t.after(() => fake.stop());
  const days = (n: number) => Math.floor(Date.now() / 1000) - n * 86_400;
  const thread = (more: object = {}, first: object = {}, said?: string) => fake.file(fake.thread(h.project, { reply: "one.", ...more }), first, said);
  // How often the whole list was asked for.
  const lists = () => fake.calls.filter((c) => c.method === "thread/list" && !c.params.includedThreadIds).length;
  let n = 0;
  const same = async (what: string, id: string, read: Result, whole: boolean) => {
    fake.calls.length = 0;
    assert.deepEqual(await h.read(id), read, what);
    assert.equal(lists() > 0, whole, `${what}: the whole list`);
    fake.calls.length = 0;
    const waits = read.ok && "report" in read && read.report.question !== null;
    assert.deepEqual(await h.ask({ action: "send", id: `codex:${id}`, key: `k${n++}`, message: "More" }), read.ok && !waits ? { ok: true } : { ok: false, code: waits ? "waiting" : "unavailable", unknown: false }, what);
    assert.equal(fake.count("turn/start"), read.ok && !waits ? 1 : 0, what);
    assert.equal(lists() > 0, whole, `${what}: the whole list, by a send`);
  };
  for (let i = 0; i < 3; i++) thread();
  await same("one nothing has open", thread().id, says("one."), false);
  await same("one that's open, however old", thread({ status: { type: "idle" }, updatedAt: days(20) }).id, says("one."), false);
  const running = thread(), asking = thread(), parent = thread();
  const turn = fake.begin(running.id, "And?");
  turn.items.push({ type: "agentMessage", id: "m", text: "On it", phase: "commentary" });
  assert.deepEqual(await h.read(running.id), says("one.", { progress: "On it" }));
  assert.equal(lists(), 0);
  fake.begin(asking.id, "And?");
  fake.ask(asking.id, "item/tool/requestUserInput", { questions: [{ id: "q", question: "Which one?", options: [] }] });
  await same("one that waits on the user", asking.id, says("one.", { question: "Which one?" }), false);
  // Its subagent isn't listed, by id or at all, but it's loaded.
  const sub = fake.thread(h.project, { parentThreadId: parent.id, name: "Look into it" });
  fake.begin(sub.id, "Look");
  fake.calls.length = 0;
  assert.deepEqual(await h.read(parent.id), says("one.", { progress: "Waiting on subagent: Look into it." }));
  assert.equal(lists(), 0);

  await same("a subagent", sub.id, UNAVAILABLE, true);
  await same("one that isn't there", randomUUID(), UNAVAILABLE, true);
  await same("one in a folder the policy hides", thread({ cwd: h.hidden }).id, UNAVAILABLE, true);
  await same("T3 Code's", thread({ originator: "T3 Code" }).id, UNAVAILABLE, true);
  await same("one too old", thread({ updatedAt: days(20) }).id, UNAVAILABLE, true);
  await same("one whose file isn't where the index says", fake.thread(h.project, { reply: "one." }).id, says("one."), true);
  await same("one whose file is empty", (() => { const x = thread(); writeFileSync(x.path!, ""); return x.id; })(), says("one."), true);
  await same("one whose file says nothing was said", thread({}, {}, "{}").id, says("one."), true);
  // The index is behind: the file, which the list goes by, says something else.
  const behind = (now: Partial<Parameters<FakeCodex["thread"]>[1]> & object, first: object) => {
    const x = thread({}, first);
    fake.indexed.set(x.id, { ...x });
    fake.threads.set(x.id, { ...x, ...now });
    return x.id;
  };
  await same("moved to a hidden folder since", behind({ cwd: h.hidden }, { cwd: h.hidden }), UNAVAILABLE, true);
  await same("T3 Code's, which the index doesn't say", behind({ originator: "T3 Code" }, { originator: "T3 Code" }), UNAVAILABLE, true);
  for (const first of [{ id: randomUUID() }, { source: "exec" }, { thread_source: "thread_title" }]) await same(`its file says ${Object.keys(first)[0]}`, behind({}, first), says("one."), true);
  const grown = thread();
  utimesSync(grown.path!, new Date(), new Date());
  await same("written since it was indexed", grown.id, says("one."), true);

  // A Codex before the filter: one that refuses it, and one that takes no notice and gives its newest.
  const one = thread(), next = thread(), list = (p: any) => ({ data: [...fake.threads.values()].filter((x) => !p.limit || p.limit > 1 || x.id !== next.id).slice(0, p.limit).map((x) => ({ ...x, turns: [] })), nextCursor: null });
  fake.handlers["thread/list"] = (p) => { if (p.includedThreadIds) throw Object.assign(new Error("unknown field `includedThreadIds`"), { code: -32600 }); return list(p); };
  await same("a Codex that refuses the filter", one.id, says("one."), true);
  fake.handlers["thread/list"] = list;
  await same("a Codex that takes no notice of it", next.id, says("one."), true);
});

test("Codex: only a one-shot call asks for a thread alone", { skip: WINDOWS }, async (t) => {
  const h = home(t, "codex"), fake = await FakeCodex.start(join(h.root, "codex"));
  t.after(() => fake.stop());
  fake.file(fake.thread(h.project));
  const all = await h.ask({ action: "list" });
  assert.ok(all.ok && "sessions" in all && all.sessions.length === 1);
  assert.ok(fake.calls.every((c) => !c.params?.includedThreadIds));
});
