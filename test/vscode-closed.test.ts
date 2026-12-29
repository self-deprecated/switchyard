// VS Code's sessions while it's closed: which its database and Copilot's transcripts give, and one gone on with through a
// stand-in for Copilot CLI's ACP mode. The database is laid out as VS Code 1.148 to 1.152 have it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { VSCodeAdapter, type Options } from "../src/vscode/adapter.ts";
import { storePaths } from "../src/vscode/closed.ts";
import { identity } from "../src/vscode/host.ts";
import { digestOf } from "../src/typed.ts";
import type { Policy } from "../src/policy.ts";
import { removeDir, SLOW } from "./fixtures/platform.ts";

const runner = resolve(import.meta.dirname, "fixtures", "acp", "turn.ts"), agent = resolve(import.meta.dirname, "fixtures", "vscode", "copilot.mjs");
const at = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString();
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms * SLOW; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const event = (type: string, data: object, s: number, id = `${type}-${s}`) => JSON.stringify({ type, data, id, timestamp: at(s) }) + "\n";
const said = (ask: string, reply: string, s = 0) => event("user.message", { content: ask }, s, `u${s}`) + event("assistant.message", { content: reply, toolRequests: [] }, s + 2);
const ran = (command: string, exitCode: number, s: number) => event("tool.execution_start", { toolCallId: `t${s}`, toolName: "bash", arguments: { command } }, s)
  + event("tool.execution_complete", { toolCallId: `t${s}`, success: true, shellExecution: { exitCode }, result: { content: `\n<shellId: 1 completed with exit code ${exitCode}>` } }, s);

type Chat = { sdk: string; chat?: string; origin?: object; interactivity?: string; archived?: number; model?: string; title?: string };
function closed(t: TestContext, over: { policy?: Partial<Policy>; options?: Partial<Options> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vscode-closed-"))), cwd = join(root, "project"), home = join(root, "copilot"), entries = join(root, "entries"), folder = join(root, "store"), store = join(folder, "agent-host.db");
  for (const d of [join(cwd, ".git"), home, entries, folder]) mkdirSync(d, { recursive: true });
  const db = new DatabaseSync(store);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, provider TEXT, start_time INTEGER, external INTEGER, payload_version INTEGER, payload TEXT, is_chat_backing INTEGER DEFAULT 0, modified_time INTEGER);
    CREATE TABLE session_chat_catalogs (session_uri TEXT PRIMARY KEY, default_chat_uri TEXT);
    CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, provider_data TEXT, origin TEXT, archived INTEGER, metadata TEXT, tombstoned INTEGER DEFAULT 0)`);
  const transcript = (sdk: string, events: string, folder = cwd) => {
    const dir = join(home, "session-state", sdk);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workspace.yaml"), `id: ${sdk}\ncwd: ${folder}\nclient_name: vscode-agent-host\nlast_client_name: vscode-agent-host\n`);
    writeFileSync(join(dir, "events.jsonl"), events);
    return dir;
  };
  const session = (id: string, chats: Chat[], o: { title?: string; external?: number; provider?: string; archived?: boolean; project?: string } = {}) => {
    const uri = `${o.provider ?? "copilotcli"}:/${id}`, main = `ahp-chat://default/${Buffer.from(uri).toString("base64url")}`;
    db.prepare("INSERT INTO sessions_v2 VALUES(?,?,?,?,2,?,0,?)").run(uri, o.provider ?? "copilotcli", Date.now() - 600_000, o.external ?? 0, JSON.stringify({ data: { summary: o.title ?? id, isArchived: o.archived ?? false, project: { uri: pathToFileURL(o.project ?? cwd).href }, workingDirectories: [pathToFileURL(cwd).href] } }), Date.now() - 500_000);
    db.prepare("INSERT INTO session_chat_catalogs VALUES(?,?)").run(uri, main);
    for (const c of chats) db.prepare("INSERT INTO chats_v2 VALUES(?,?,?,?,?,?,0)").run(c.chat ? `ahp-chat://${c.chat}/${Buffer.from(uri).toString("base64url")}` : main, uri, JSON.stringify({ sdkSessionId: c.sdk, model: { id: c.model ?? "m1" } }), JSON.stringify(c.origin ?? { kind: "user" }), c.archived ?? 0, JSON.stringify({ data: { interactivity: c.interactivity ?? "full", summary: c.title ?? "" } }));
  };
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], registeredProjects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work", "stop"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, vscode: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over.policy };
  const logs: string[] = [], adapter = new VSCodeAdapter({ policy, db: join(root, "state", "vscode.db"), stateDir: join(root, "state"), dirs: [entries], stores: [store], copilotDir: home, copilot: [process.execPath, agent], entryScript: runner, log: (m) => logs.push(m), settleMs: 5, rescanMs: 40, requestMs: 2000 * SLOW, ...over.options });
  t.after(async () => { await adapter.close(); try { db.close(); } catch { /* closed in the test */ } removeDir(root); });
  const asked = (): any[] => { try { return readFileSync(join(home, "acp.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  return { adapter, root, cwd, home, entries, folder, store, logs, session, transcript, asked, quit: () => db.close() };
}
const ID = (n: number) => `${n}`.repeat(8) + "-0000-4000-8000-000000000000";

test("a closed VS Code's sessions are listed as its window has them, and nothing is left in its folder", async (t) => {
  const c = closed(t), tree = `${c.cwd}.worktrees`, elsewhere = join(c.root, "elsewhere");
  mkdirSync(join(tree, "docs", ".git"), { recursive: true }); mkdirSync(elsewhere);
  c.transcript(ID(1), event("user.message", { content: "Fix it" }, 0, "u0") + ran("npm test", 1, 1) + ran("npm test", 0, 2) + event("assistant.message", { content: "Fixed.", toolRequests: [] }, 3) + event("user.message", { content: "Continue", source: "autopilot" }, 4));
  c.transcript(ID(2), said("Another way", "Tried.")); c.transcript(ID(3), said("Docs", "Written."), join(tree, "docs"));
  for (const n of [4, 5, 6, 7]) c.transcript(ID(n), said("x", "y"));
  c.transcript(ID(8), said("x", "y"), elsewhere);
  c.session("s1", [{ sdk: ID(1) }, { sdk: ID(2), chat: "fork-1", title: "A fork", origin: { kind: "fork" } }, { sdk: ID(4), chat: "worker", origin: { kind: "tool" } }, { sdk: ID(4), chat: "hidden", interactivity: "hidden" }], { title: "Fix the build" });
  c.session("tree", [{ sdk: ID(3) }], { title: "Docs" });
  c.session("theirs", [{ sdk: ID(5) }], { external: 1 }); c.session("claudes", [{ sdk: ID(6) }], { provider: "claude" }); c.session("old", [{ sdk: ID(7) }], { archived: true });
  // Where it really ran decides, whatever project the database names.
  c.session("outside", [{ sdk: ID(8) }]);
  c.quit();
  assert.deepEqual(readdirSync(c.folder), ["agent-host.db"]);
  await c.adapter.start();
  assert.deepEqual((await c.adapter.list()).map((i) => [i.id, i.title, i.group, i.status]).sort(), [["fork-1", "A fork", "project", "completed"], ["s1", "Fix the build", "project", "completed"], ["tree", "Docs", "project", "completed"]]);
  const report = await c.adapter.report("s1");
  assert.equal(report.text, "Fixed.");
  assert.deepEqual(report.reply, { runId: "u0", messageId: "u0:reply", at: report.reply!.at });
  assert.deepEqual(report.checks, { tests: { ok: true, runs: 2, failed: 1, label: "npm test" } });
  assert.deepEqual(c.adapter.personWrites("s1").map(({ digest, desk, first }) => [digest, desk, first]), [[digestOf("Fix it"), false, true]]);
  assert.deepEqual(c.adapter.places(), [], "new work waits for a window");
  if (Number(process.versions.node.split(".")[0]) >= 24) assert.deepEqual(readdirSync(c.folder), ["agent-host.db"]);
  assert.deepEqual(storePaths("/home/me").filter((p) => p.includes("vscode-server")), [".vscode-server", ".vscode-server-insiders"].map((n) => join("/home/me", n, "data", "User", "globalStorage", "agent-host.db")));
});

test("words to a closed session go through Copilot CLI, under its own id, once, and never with more access than allowed", async (t) => {
  const c = closed(t), dir = c.transcript(ID(1), said("Fix it", "Fixed."));
  c.session("s1", [{ sdk: ID(1) }]);
  await c.adapter.start();
  const go = { kind: "follow_up", itemId: "s1", message: "And the docs?" } as const;
  assert.deepEqual(await c.adapter.execute(go, "k1"), { ok: true });
  await until("the reply", async () => (await c.adapter.report("s1")).text === "ACK And the docs?");
  assert.deepEqual(await c.adapter.execute(go, "k1"), { ok: true });
  const prompts = c.asked().filter((a) => a.method === "session/prompt");
  assert.equal(prompts.length, 1, "the same key is never sent twice");
  assert.equal(prompts[0].params.sessionId, ID(1)); assert.equal(prompts[0].cwd, c.cwd);
  assert.deepEqual(c.asked().filter((a) => a.method === "session/set_config_option").map((a) => [a.params.configId, a.params.value]).at(-1), ["allow_all", "off"]);
  await until("the run to end", async () => (await c.adapter.list())[0]?.status === "completed");
  // Something has it open: a window that isn't reached, or Copilot CLI.
  writeFileSync(join(dir, `inuse.${process.ppid}.lock`), "");
  assert.match(await c.adapter.check(go) ?? "", /It's open in VS Code/);
  assert.equal((await c.adapter.execute(go, "k2")).ok, false);
  unlinkSync(join(dir, `inuse.${process.ppid}.lock`));
  assert.equal(await c.adapter.check(go), null);
  assert.deepEqual(await c.adapter.execute({ kind: "settle", itemId: "s1" }, "k3"), { ok: true });
  assert.equal((await c.adapter.list())[0]?.settled, true);
  assert.equal(c.asked().filter((a) => a.method === "session/prompt").length, 1);
});

test("a closed session is sent nothing without Copilot CLI, on a model only VS Code has, or where the policy says no", async (t) => {
  const go = { kind: "follow_up", itemId: "s1", message: "Go on" } as const;
  for (const [why, over, model] of [[/install GitHub Copilot CLI/, { options: { copilot: ["no-such-copilot-here"] } }, "m1"], [/a model only VS Code has/, {}, "modelsource~1/mine"], [/doesn't allow that action/, { policy: { actions: [] } }, "m1"], [/disabled/, { policy: { vscode: false } }, "m1"]] as const) {
    const c = closed(t, over as any);
    c.transcript(ID(1), said("Fix it", "Fixed.")); c.session("s1", [{ sdk: ID(1), model }]);
    await c.adapter.start();
    assert.match(await c.adapter.check(go) ?? "", why);
    const r = await c.adapter.execute(go, "k1");
    assert.equal(r.ok, false); assert.equal((r as any).unknown, undefined);
    if (why.source.includes("model") || why.source.includes("install")) assert.match(c.adapter.refusals().s1!.follow_up!, why);
    assert.deepEqual(c.asked(), []);
  }
});

test("a database laid out another way lists nothing, and says so once", async (t) => {
  const c = closed(t);
  c.transcript(ID(1), said("Fix it", "Fixed.")); c.session("s1", [{ sdk: ID(1) }]); c.quit();
  const db = new DatabaseSync(c.store); db.exec("ALTER TABLE chats_v2 RENAME COLUMN provider_data TO backing"); db.close();
  await c.adapter.start();
  assert.deepEqual(await c.adapter.list(), []); await c.adapter.list();
  assert.equal(c.logs.length, 1); assert.match(c.logs[0]!, /closed VS Code/);
});

test("a window that opens takes its sessions over, once a turn begun while it was closed is done, and leaves them when it closes", async (t) => {
  const c = closed(t);
  c.transcript(ID(1), said("Fix it", "Fixed.")); c.session("s1", [{ sdk: ID(1) }], { title: "Kept on disk" });
  await c.adapter.start();
  assert.deepEqual(await c.adapter.execute({ kind: "follow_up", itemId: "s1", message: "WAIT for it" }, "k1"), { ok: true });
  const http = createServer(), wss = new WebSocketServer({ server: http }), sent: any[] = [];
  wss.on("connection", (ws) => ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.method === "dispatchAction") { sent.push(m.params.action); return; }
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { snapshots: [{ resource: "ahp-root://", state: { agents: [{ provider: "copilotcli", models: [{ id: "m1", name: "One" }] }] } }] }
      : m.method === "listSessions" ? { items: [{ resource: "ahp-session:/s1", provider: "copilotcli", title: "In the window", status: 1, createdAt: at(0), modifiedAt: at(5), workingDirectories: [pathToFileURL(c.cwd).href], defaultChat: "ahp-chat:/c1" }] }
      : { snapshot: { state: { turns: [{ id: "1", startedAt: at(0), duration: 2000, state: "complete", message: { text: "Fix it", origin: { kind: "user" } }, responseParts: [{ kind: "markdown", content: "Fixed." }] }] } } } }));
  }));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => { for (const ws of wss.clients) ws.terminate(); http.close(); });
  const entry = { schemaVersion: 2, type: "editor", pid: process.pid, instanceId: "i1", connectionToken: "secret", endpoint: { type: "tcp", host: "127.0.0.1", port: (http.address() as any).port } } as const, file = join(c.entries, `${identity(entry)}.json`);
  writeFileSync(file, JSON.stringify(entry));
  await until("the window", () => c.adapter.places().length === 1);
  assert.deepEqual((await c.adapter.list()).map((i) => [i.title, i.status]), [["Kept on disk", "running"]]);
  assert.match(await c.adapter.check({ kind: "follow_up", itemId: "s1", message: "More" }) ?? "", /already running/);
  assert.equal(sent.length, 0, "nothing to the window while the turn runs");
  writeFileSync(join(c.home, "go"), "");
  await until("the window to have it", async () => (await c.adapter.list()).some((i) => i.title === "In the window"));
  assert.equal((await c.adapter.list()).length, 1);
  const told: string[] = []; c.adapter.watch((ids) => told.push(...ids));
  unlinkSync(file); for (const ws of wss.clients) ws.terminate();
  await until("it to be read from disk again", async () => (await c.adapter.list())[0]?.title === "Kept on disk" && told.includes("s1"));
  assert.equal((await c.adapter.report("s1")).text, "ACK WAIT for it");
});
