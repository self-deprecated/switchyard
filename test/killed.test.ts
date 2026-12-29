// An agent that's killed, or crashes, in the middle of a turn changes no file. Its end is noticed all the same (work.ts
// `whenEnded`), from real processes that are killed: with every file event and the periodic scan off, nothing else could.
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import child, { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { AcpAdapter, type Source } from "../src/acp/adapter.ts";
import { processes, recentProcesses } from "../src/acp/processes.ts";
import { AntigravitySource } from "../src/antigravity/source.ts";
import { ClaudeAdapter } from "../src/claude/adapter.ts";
import { listing, parseTasklist, procStart } from "../src/claude/registry.ts";
import { projectFolder } from "../src/claude/transcript.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import { GeminiSource } from "../src/gemini/source.ts";
import { PiAdapter, sessionFolder } from "../src/pi/adapter.ts";
import type { Policy } from "../src/policy.ts";
import { request } from "../src/request.ts";
import { whenEnded } from "../src/work.ts";
import { harness as claude } from "./fixtures/claude/helpers.ts";
import { harness as pi } from "./fixtures/pi/helpers.ts";
import { NODE, removeDir, WINDOWS } from "./fixtures/platform.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Long enough for a busy computer; what's waited for comes in about a second. */
async function until(what: string, test: () => boolean, ms = 30_000) {
  for (const end = Date.now() + ms; !test(); await pause(20)) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
}
const time = () => new Date().toISOString(), lines = (...r: object[]) => r.map((x) => JSON.stringify(x) + "\n").join("");
const LINUX = process.platform === "linux";

type Place = { root: string; cwd: string; id: string; /** The agent's process. */ pid: number; settings: { policy: Policy; db: string; stateDir: string; log: () => void } };
const acp = (p: Place, source: Source) => new AcpAdapter({ ...p.settings, source, readModels: false });
/** Only the test's own process, whatever this computer runs. */
const mine = (p: Place) => ({ processes: recentProcesses((match) => processes(match)?.filter((x) => x.pid === p.pid) ?? null) });
function copilot(p: Place, holder: (dir: string, home: string) => void) {
  const home = join(p.root, "copilot"), dir = join(home, "session-state", p.id); mkdirSync(dir, { recursive: true }); mkdirSync(join(home, "10and2"));
  writeFileSync(join(dir, "workspace.yaml"), `id: ${p.id}\ncwd: ${p.cwd}\n`);
  writeFileSync(join(dir, "events.jsonl"), lines({ type: "user.message", id: "1", timestamp: time(), data: { content: "Go." } })); holder(dir, home);
  return acp(p, new CopilotSource({ dir: home }));
}
function claudeAt(p: Place, open: boolean) {
  const config = join(p.root, "claude"), dir = join(config, "projects", projectFolder(p.cwd)!); mkdirSync(dir, { recursive: true }); mkdirSync(join(config, "sessions"));
  writeFileSync(join(dir, `${p.id}.jsonl`), lines({ version: "2.1.310", sessionId: p.id, cwd: p.cwd, entrypoint: "cli", type: "user", uuid: "u", promptId: "t", timestamp: time(), message: { content: "Go." } }));
  const adapter = new ClaudeAdapter({ ...p.settings, configDir: config, listenHooks: false, readVersion: false, readModels: false });
  // A busy Windows can be too slow to list its processes, which would leave this one's identity unknown.
  if (WINDOWS) (adapter as any).images = listing(() => `"node.exe","${p.pid}"`, parseTasklist);
  if (open) writeFileSync(join(config, "sessions", `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId: p.id, cwd: p.cwd, procStart: procStart(p.pid, process.platform, () => "node.exe"), version: "2.1.310", entrypoint: "cli", status: "busy", statusUpdatedAt: time() }));
  return adapter;
}
/** As a connector left it that was restarted while its run goes on: the run isn't its child any more. */
function ran<A>(p: Place, adapter: A): A {
  const { store } = adapter as any;
  store.begin("key", "hash", p.id); store.started(p.id, p.pid, procStart(p.pid)); store.markStarted(p.id);
  return adapter;
}

const AGENTS: Record<string, { argv0?: string; make(p: Place): ClaudeAdapter | PiAdapter | AcpAdapter | CursorAdapter; skip?: boolean }> = {
  "Claude Code": { make: (p) => claudeAt(p, true) },
  "10 & 2's own run of Claude Code": { make: (p) => ran(p, claudeAt(p, false)) },
  Pi: { make(p) {
    const agent = join(p.root, "pi"), dir = join(agent, "sessions", sessionFolder(p.cwd)); mkdirSync(dir, { recursive: true }); mkdirSync(join(agent, "10and2"));
    writeFileSync(join(dir, `2026-12-01T00-00-00-000Z_${p.id}.jsonl`), lines({ type: "session", version: 3, id: p.id, timestamp: time(), cwd: p.cwd }, { type: "message", id: "00000001", parentId: null, timestamp: time(), message: { role: "user", content: [{ type: "text", text: "Go." }] } }));
    writeFileSync(join(agent, "10and2", `${p.id}.sock`), "");
    writeFileSync(join(agent, "10and2", `${p.id}.json`), JSON.stringify({ sessionId: p.id, cwd: p.cwd, pid: p.pid, status: "busy", questions: [], socket: `\\\\.\\pipe\\10and2-pi-${randomUUID()}`, updatedAt: time() }));
    return new PiAdapter({ ...p.settings, agentDir: agent, sessionsDir: join(agent, "sessions") });
  } },
  Copilot: { make: (p) => copilot(p, (dir) => writeFileSync(join(dir, `inuse.${p.pid}.lock`), "")) },
  "10 & 2's extension in Copilot": { make: (p) => copilot(p, (_dir, home) => {
    writeFileSync(join(home, "10and2", `${p.pid}.sock`), "");
    writeFileSync(join(home, "10and2", `${p.pid}.json`), JSON.stringify({ sessionId: p.id, cwd: p.cwd, pid: p.pid, status: "busy", questions: [], socket: `\\\\.\\pipe\\10and2-copilot-${randomUUID()}`, updatedAt: time() }));
  }) },
  // Which processes these run in is told by listing them all, which only Linux does without starting a program.
  Gemini: { skip: !LINUX, argv0: "gemini", make(p) {
    const dir = join(p.root, ".gemini"), chats = join(dir, "tmp", "project", "chats"); mkdirSync(chats, { recursive: true }); writeFileSync(join(dir, "tmp", "project", ".project_root"), p.cwd);
    writeFileSync(join(chats, `session-2026-12-01T00-00-${p.id.slice(0, 8)}.jsonl`), lines({ sessionId: p.id, projectHash: "h", startTime: time(), lastUpdated: time(), kind: "main" }, { id: "u", timestamp: time(), type: "user", content: [{ text: "Go." }] }));
    return acp(p, new GeminiSource({ dir, ...mine(p) }));
  } },
  Antigravity: { skip: !LINUX, argv0: "agy", make(p) {
    const dir = join(p.root, "agy"), logs = join(dir, "brain", p.id, ".system_generated", "logs"); mkdirSync(logs, { recursive: true }); mkdirSync(join(dir, "conversations"));
    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text)");
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)").run(p.id, "", JSON.stringify([pathToFileURL(p.cwd).href]), time().replace("T", " ").replace("Z", "+00:00"), "CASCADE_RUN_STATUS_RUNNING", 1, ""); db.close();
    writeFileSync(join(logs, "transcript.jsonl"), lines({ step_index: 0, status: "DONE", created_at: time(), source: "USER_EXPLICIT", type: "USER_INPUT", content: "Go." }));
    // A killed one leaves it behind.
    writeFileSync(join(dir, "conversations", `${p.id}.db-wal`), "");
    return acp(p, new AntigravitySource({ dir, ...mine(p) }));
  } },
  "10 & 2's own run of Cursor": { make(p) {
    const config = join(p.root, "cursor"), dir = join(config, "chats", bucketOf(p.cwd), p.id), path = transcriptPaths(config, p.cwd, p.id)[0]!; mkdirSync(dir, { recursive: true }); mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: Date.now(), hasConversation: true, updatedAtMs: Date.now(), cwd: p.cwd }));
    writeFileSync(path, lines({ role: "user", message: { content: [{ type: "text", text: "<user_query>\nGo.\n</user_query>" }] } }));
    return ran(p, new CursorAdapter({ ...p.settings, configDir: config, dataDir: config, grokHome: join(p.root, "grok"), openChats: () => new Set(), readModels: false }));
  } },
};

describe("killed in the middle of a turn, with no file changed, a session is told of as no longer running, by one look", { concurrency: true }, () => {
  for (const [name, { make, argv0, skip }] of Object.entries(AGENTS)) test(name, { skip }, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "killed-"))), cwd = join(root, "project"), id = randomUUID(); mkdirSync(join(cwd, ".git"), { recursive: true });
    const agent = spawn(NODE, ["-e", "console.log(1); setInterval(() => {}, 1e6)"], { argv0, cwd: argv0 ? cwd : undefined, stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => { agent.kill("SIGKILL"); });
    await new Promise((up) => agent.stdout.once("data", up));
    const policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up"], maxRuntimeMode: "full-access", claude: true, pi: true, gemini: true, copilot: true, antigravity: true, cursor: true, limits: {} } as unknown as Policy;
    const adapter = make({ root, cwd, id, pid: agent.pid!, settings: { policy, db: join(root, "a.db"), stateDir: join(root, "state"), log: () => {} } }), a = adapter as any;
    t.after(async () => { await adapter.close(); removeDir(root); });
    let looks = 0; const schedule = a.schedule; a.schedule = () => { looks++; schedule(); };
    // No file event, and no periodic scan.
    a.watchPaths = () => {};
    const heard: string[][] = []; adapter.watch((ids) => heard.push(ids));
    await adapter.start(); clearInterval(a.rescan);
    const status = () => a.rows.get(id)?.item.status;
    assert.equal(status(), "running");
    await until("looks already due", () => !a.debounce);
    heard.length = looks = 0;
    agent.kill("SIGKILL");
    await until("the news", () => heard.length > 0);
    assert.deepEqual(heard, [[id]]); assert.notEqual(status(), "running");
    await pause(1300);
    // Where a command lists what runs, a list made just before the end can still have it at the first look.
    assert.ok(looks === 1 || (!LINUX && looks === 2), `an end is looked at once, not ${looks} times`); assert.equal(heard.length, 1);
  });
  test("a pid given to another process", { skip: !LINUX && "elsewhere telling would start a program" }, async () => {
    let looks = 0; const look = () => { looks++; };
    whenEnded(look, [[process.pid, "1"], [process.pid, procStart(process.pid)], [process.pid, null]]);
    await until("the look", () => looks > 0); await pause(1300); whenEnded(look, []);
    assert.equal(looks, 1);
  });
});

/** The checks' timers going now, and every one begun. */
function timers(t: TestContext) {
  const { setInterval: begin, clearInterval: end } = globalThis, going = new Set<any>(); let begun = 0;
  globalThis.setInterval = ((f: any, ms: any, ...a: any[]) => { const timer = begin(f, ms, ...a); if (ms === 1000) { going.add(timer); begun++; } return timer; }) as typeof setInterval;
  globalThis.clearInterval = ((timer: any) => { going.delete(timer); end(timer); }) as typeof clearInterval;
  t.after(() => { globalThis.setInterval = begin; globalThis.clearInterval = end; });
  return { going, begun: () => begun };
}

test("one timer checks every agent's processes, starting no program; there's none while nothing is open, nobody listens, or in a one-off call", async (t) => {
  const { going, begun } = timers(t), c = claude(t, { adapter: { listenHooks: false, readModels: false, readVersion: false } }), p = pi(t), one = c.completed(), two = p.completed();
  const look = async (h: { adapter: any }) => { h.adapter.schedule(); await until("a look", () => !h.adapter.debounce); };
  await c.adapter.start(); await p.adapter.start();
  const stops = [c.adapter.watch(() => {}), p.adapter.watch(() => {})];
  assert.equal(begun(), 0, "nothing is open");
  const entry = c.registry(one.id, "busy"); await look(c); assert.equal(going.size, 1);
  await p.live(two.id, "busy"); await look(p); assert.equal(going.size, 1, "one for both");
  assert.equal([...going][0].hasRef(), false, "it keeps no process up");
  // No file changes from here on, so whatever is started, the checks start.
  for (const h of [c, p] as { adapter: any }[]) { clearInterval(h.adapter.rescan); for (const w of h.adapter.watchers.values()) w.close(); await until("looks already due", () => !h.adapter.debounce); }
  const started: string[] = [], real = { ...child }, kill = t.mock.method(process, "kill");
  for (const k of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"] as const) (child as any)[k] = (...a: any[]) => { started.push(String(a[0])); return (real as any)[k](...a); };
  syncBuiltinESMExports();
  try { await until("two checks of both", () => kill.mock.callCount() >= 4); } finally { Object.assign(child, real); syncBuiltinESMExports(); }
  assert.ok(kill.mock.calls.every((x) => x.arguments[1] === 0)); assert.deepEqual(started, []);
  stops[0]!(); assert.equal(going.size, 1, "Pi's is still open"); stops[1]!(); assert.equal(going.size, 0, "nobody listens");
  c.adapter.watch(() => {}); assert.equal(going.size, 1, "somebody does again");
  unlinkSync(entry); await look(c); assert.equal(going.size, 0, "it's closed");
  p.adapter.watch(() => {}); assert.equal(going.size, 1); await p.adapter.close(); assert.equal(going.size, 0, "the adapter is closed");
  // A one-off call, with Pi's session still open.
  const before = begun(), policy = join(p.root, "policy.json"); writeFileSync(policy, JSON.stringify({ projects: [p.cwd], actions: ["follow_up"], agents: { pi: true } }));
  const found = await request({ version: 1, action: "list", agent: "pi" }, policy, join(p.root, "one-off"));
  assert.equal("sessions" in found && found.sessions?.[0]?.status, "running");
  assert.ok("report" in await request({ version: 1, action: "read", agent: "pi", id: `pi:${two.id}` }, policy, join(p.root, "one-off")));
  assert.equal(begun(), before);
});
