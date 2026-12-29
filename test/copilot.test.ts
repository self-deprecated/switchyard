// Copilot CLI while it's open: what its session file says it waits on, ran and was typed; its own local server
// (`--ui-server`), a fake one speaking as 1.0.129 does; and 10 & 2's extension, run against a fake SDK.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { CopilotSession, formOf } from "../src/copilot/session.ts";
import { portIn, talkToServer } from "../src/copilot/server.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import { talk } from "../src/pi/bridge.ts";
import type { Policy } from "../src/policy.ts";
import { removeDir } from "./fixtures/platform.ts";

const COLOUR = { type: "object", properties: { colour: { type: "string", enum: ["Red", "Blue"] } } };
const until = async (ok: () => unknown) => { for (let i = 0; i < 400; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail("it never came"); };

/** A Copilot home with one session that this process holds open. */
function opened(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "copilot-open-"))), cwd = join(home, "project"), id = randomUUID(), dir = join(home, "session-state", id);
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: ${JSON.stringify(cwd)}\n`);
  writeFileSync(join(dir, `inuse.${process.pid}.lock`), String(process.pid));
  let n = Date.now() - 60_000;
  const say = (type: string, data: object, more: object = {}) => { const e = { type, data, id: randomUUID(), timestamp: new Date(n += 1000).toISOString(), ...more }; appendFileSync(join(dir, "events.jsonl"), JSON.stringify(e) + "\n"); return e; };
  // The adapter first: Windows removes no file that's open.
  const end: (() => Promise<void>)[] = []; t.after(async () => { for (const f of end) await f(); removeDir(home); });
  return { home, cwd, id, dir, say, end };
}
const policyFor = (cwd: string): Policy => ({ brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "stop"], maxRuntimeMode: "approval-required",
  claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" });
async function adapterFor({ home, end }: ReturnType<typeof opened>, policy: Policy) {
  const a = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command: ["none"] }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0, readModels: false, acceptanceTimeoutMs: 1500 });
  end.push(() => a.close()); await a.start(); return a;
}
const follow = (itemId: string, message: string) => ({ kind: "follow_up", itemId, message }) as const;

test("a Copilot session says what it waits on: a permission until it's decided, a plan, a question with one field or more", (t) => {
  const x = opened(t), s = new CopilotSession(x.dir), waiting = () => { s.read(); return s.waiting && [s.waiting.kind, s.waiting.text, s.waiting.ask?.options ?? null]; };
  x.say("user.message", { content: "Go" });
  x.say("tool.execution_start", { toolCallId: "t1", toolName: "bash", arguments: { command: "touch a" } });
  assert.equal(waiting(), null);
  x.say("permission.requested", { requestId: "hooked", resolvedByHook: true, permissionRequest: {} }); assert.equal(waiting(), null);
  x.say("permission.requested", { requestId: "p1", permissionRequest: { kind: "shell", intention: "Touch a file", fullCommandText: "touch a" } });
  assert.deepEqual(waiting(), ["approval", "Copilot is asking for permission: Touch a file", null]);
  x.say("permission.completed", { requestId: "p1", result: { kind: "approved" } }); assert.equal(waiting(), null);
  x.say("tool.execution_start", { toolCallId: "t2", toolName: "ask_user", arguments: { message: "Which colour?", requestedSchema: COLOUR } });
  assert.deepEqual(waiting(), ["input", "Which colour? Options: Red / Blue.", ["Red", "Blue"]]);
  // A permission asked for beside it comes first: nothing goes while one is open.
  x.say("permission.requested", { requestId: "p2", permissionRequest: {} }); assert.deepEqual(waiting(), ["approval", "Copilot is asking for permission.", null]);
  x.say("abort", {}); assert.equal(waiting(), null);
  x.say("tool.execution_start", { toolCallId: "t3", toolName: "ask_user", arguments: { message: "Two", requestedSchema: { properties: { a: { type: "string" }, b: { type: "string" } } } } });
  assert.deepEqual(waiting(), ["input", "Two", null]);
  // Its Copilot closed on it, and another opened the session since.
  x.say("session.resume", {}); assert.equal(waiting(), null);
  x.say("tool.execution_start", { toolCallId: "t4", toolName: "exit_plan_mode", arguments: {} }); assert.equal(waiting()![0], "approval");
  assert.equal(formOf({ properties: { sure: { type: "boolean" } } }), null);
  assert.deepEqual(formOf({ properties: { a: { oneOf: [{ const: "r", title: "Red" }] } } }), { field: "a", options: [{ label: "Red", value: "r" }] });
});

test("a Copilot session's checks come from its commands' exit codes, and only what was typed in it is the user's typing", async (t) => {
  const x = opened(t); let n = 0;
  const run = (command: string, exit: number | null, content = "") => { const toolCallId = `c${n++}`; x.say("tool.execution_start", { toolCallId, toolName: "bash", arguments: { command } }); x.say("tool.execution_complete", { toolCallId, success: exit !== null, result: { content }, ...(exit === null ? {} : { shellExecution: { exitCode: exit } }) }); };
  const edit = () => { x.say("tool.execution_start", { toolCallId: "e", toolName: "edit", arguments: {} }); x.say("tool.execution_complete", { toolCallId: "e", success: true }); };
  const a = await adapterFor(x, policyFor(x.cwd));
  const typed = x.say("user.message", { content: "Fix it", clientTurnId: randomUUID() }); edit(); run("npm test", 1, "1 failing"); x.say("assistant.message", { content: "Failing.", toolRequests: [] });
  assert.deepEqual((await a.report(x.id)).checks, { tests: { ok: false, runs: 1, failed: 1, label: "npm test", edited: true } });
  const sent = x.say("user.message", { content: "Again" }); run("npm test", 0, "ok");
  const going = await a.report(x.id);
  assert.equal(going.runningId, sent.id); assert.equal(going.running?.tests?.ok, true); assert.equal(going.checks?.tests?.ok, false, "the last reply's own");
  x.say("assistant.message", { content: "Passing.", toolRequests: [] });
  assert.equal((await a.report(x.id)).checks?.tests?.ok, true);
  x.say("user.message", { content: "And now", source: "skill-x", clientTurnId: randomUUID() }); x.say("user.message", { content: "Sub", clientTurnId: randomUUID() }, { agentId: "a1" });
  x.say("user.message", { content: "Once more", clientTurnId: "acp-1bc45c4044eb4940b68f10e278e373a5-1" }); run("npm test", null); x.say("assistant.message", { content: "Refused.", toolRequests: [] });
  assert.equal((await a.report(x.id)).checks, undefined, "a run with no exit code says nothing");
  assert.deepEqual(a.personWrites!(x.id).map((w) => [w.at, w.desk, w.first]), [[typed.timestamp, false, true]]);
  assert.equal(a.readsChecks, true); assert.equal(a.sendLeftOut!(), true);
});

/** A Copilot's own local server, as 1.0.129's answers. `state`: what it's doing; `got`: the calls that change something. */
async function server(t: TestContext, x: { home: string; id: string }, state: any = {}) {
  const got: [string, any][] = [];
  Object.assign(state, { sessions: [x.id], busy: false, asks: [], permissions: [], ...state });
  const answer = (method: string, p: any): any => {
    if (state.missing?.includes(method)) throw { code: -32601, message: `Unhandled method ${method}` };
    if (method === "connect") { if (state.token) throw { code: -32000, message: "AUTHENTICATION_FAILED" }; return { ok: true }; }
    if (method === "sessions.listActive") return { sessionIds: state.sessions };
    if (method === "session.metadata.activity") return { abortable: state.busy };
    if (method === "session.permissions.getMode") return { mode: state.mode ?? "manual" };
    if (method === "session.mode.get") return state.agent ?? "interactive";
    if (method === "session.permissions.pendingRequests") return { items: state.permissions };
    if (method === "session.ui.snapshot") return { pendingElicitationRequests: state.asks, pendingUserInputRequests: [], pendingExitPlanModeRequests: [] };
    got.push([method, p]);
    if (state.silent) return undefined;
    if (method === "session.send") return { messageId: randomUUID() };
    if (method === "session.abort") return { success: true };
    return { success: !state.taken };
  };
  const s = createServer((c) => {
    let buf: Buffer = Buffer.alloc(0); c.on("error", () => {});
    const write = (o: object) => { const b = Buffer.from(JSON.stringify(o)); c.write(`Content-Length: ${b.length}\r\n`); c.write("\r\n"); c.write(b); };
    // What it asks and tells every client, which is never decided or read here.
    write({ jsonrpc: "2.0", id: 1, method: "permission.request", params: {} }); write({ jsonrpc: "2.0", method: "session.lifecycle", params: {} });
    c.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const at = buf.indexOf("\r\n\r\n"); if (at < 0) return;
        const size = Number(/content-length: (\d+)/i.exec(buf.toString("utf8", 0, at))![1]); if (buf.length < at + 4 + size) return;
        const m = JSON.parse(buf.toString("utf8", at + 4, at + 4 + size)); buf = buf.subarray(at + 4 + size);
        if (!m.method) { got.push(["reply", m]); continue; }
        try { const result = answer(m.method, m.params); if (result !== undefined) write({ jsonrpc: "2.0", id: m.id, result }); } catch (error) { write({ jsonrpc: "2.0", id: m.id, error }); }
      }
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => s.close());
  const port = (s.address() as AddressInfo).port;
  mkdirSync(join(x.home, "logs"), { recursive: true });
  writeFileSync(join(x.home, "logs", `process-${Date.now()}-${process.pid}.log`), `2026-12-29T11:21:45.494Z [INFO] Starting\n2026-12-29T11:21:45.494Z [INFO] Embedded server started on port ${port}\n`);
  return { port, state, did: () => got.filter(([m]) => m !== "reply").map(([m, p]) => [m, p]), got };
}

test("a Copilot started with --ui-server is sent to, steered, answered and stopped with no extension", async (t) => {
  const x = opened(t); x.say("user.message", { content: "Hi" }); x.say("assistant.message", { content: "Hello.", toolRequests: [] });
  const s = await server(t, x), policy = policyFor(x.cwd), a = await adapterFor(x, policy);
  assert.deepEqual(await a.execute(follow(x.id, "Carry on"), "1"), { ok: true });
  assert.deepEqual(s.did(), [["session.send", { sessionId: x.id, prompt: "Carry on" }]]);
  assert.deepEqual(await a.execute(follow(x.id, "Carry on"), "1"), { ok: true }); assert.equal(s.did().length, 1, "the same key goes once");
  assert.deepEqual(await a.execute({ kind: "stop", itemId: x.id }, "2"), { ok: false, error: "That session isn't running right now." });
  s.state.busy = true; x.say("user.message", { content: "Work" });
  assert.equal((await a.list())[0]!.status, "running");
  assert.deepEqual(await a.execute(follow(x.id, "And this"), "3"), { ok: true });
  assert.deepEqual(s.did()[1], ["session.send", { sessionId: x.id, prompt: "And this", mode: "immediate" }]);
  assert.deepEqual(await a.execute({ kind: "stop", itemId: x.id }, "4"), { ok: true }); assert.deepEqual(s.did()[2], ["session.abort", { sessionId: x.id }]);
  // Its question, with choices as it can be answered.
  x.say("tool.execution_start", { toolCallId: "q", toolName: "ask_user", arguments: { message: "Which colour?", requestedSchema: COLOUR } });
  s.state.asks = [{ requestId: "r", request: { message: "Which colour?", requestedSchema: COLOUR, toolCallId: "q" } }];
  const [w] = await a.list(), r = await a.report(x.id);
  assert.deepEqual([w!.status, w!.questionKind, r.question, r.choices], ["waiting", "input", "Which colour? Options: Red / Blue.", ["Red", "Blue"]]);
  assert.deepEqual(await a.execute(follow(x.id, "blue please"), "5"), { ok: true });
  assert.deepEqual(s.did()[3], ["session.ui.handlePendingElicitation", { sessionId: x.id, requestId: "r", result: { action: "accept", content: { colour: "Blue" } } }]);
  s.state.taken = true; assert.deepEqual(await a.execute(follow(x.id, "Red"), "6"), { ok: false, error: "That question was already answered in Copilot CLI." });
  // A session that asks for nothing isn't sent to, nor answered, below full access; it can be stopped.
  for (const [more, ceiling, went] of [[{ mode: "allow-all" }, "auto", false], [{ mode: "assisted" }, "approval-required", false], [{ agent: "autopilot" }, "auto", false], [{ mode: "newer" }, "auto", false], [{ mode: "assisted" }, "auto", true], [{ mode: "allow-all" }, "full-access", true]] as const) {
    Object.assign(s.state, { mode: "manual", agent: "interactive", taken: false }, more); policy.maxRuntimeMode = ceiling; const n = s.did().length;
    const r = await a.execute(follow(x.id, "Red"), randomUUID()); assert.equal(r.ok, went); if (!r.ok) assert.match(r.error, /more access.*maxRuntimeMode/); assert.equal(s.did().length, went ? n + 1 : n);
  }
  policy.answer = false; assert.match(await a.check(follow(x.id, "Red")) ?? "", /doesn't let 10 & 2 answer/);
  const replies = s.got.filter(([m]) => m === "reply"); assert.ok(replies.length && replies.every(([, m]) => m.error && !m.result), "what it asks its clients is declined, never decided");
});

test("nothing goes to a Copilot that waits on a permission, though a stop does; nor by its server when anything is off", async (t) => {
  const x = opened(t); x.say("user.message", { content: "Hi" });
  const s = await server(t, x, { busy: true, permissions: [{}] }), a = await adapterFor(x, policyFor(x.cwd)), say = (id = x.id, port = s.port) => talkToServer(port, id, { id: "1", type: "user", text: "yes" }, 1500);
  // Asked for since the scan.
  assert.deepEqual(await a.execute(follow(x.id, "yes"), "1"), { ok: false, error: "It's waiting for you in Copilot CLI, so nothing was sent." });
  x.say("permission.requested", { requestId: "p", permissionRequest: { intention: "Delete it" } });
  const [w] = await a.list(); assert.deepEqual([w!.status, w!.questionKind, (await a.report(x.id)).choices], ["waiting", "approval", null]);
  assert.match(await a.check(follow(x.id, "yes")) ?? "", /waiting for your approval.*never approves/); assert.deepEqual(s.did(), []);
  assert.deepEqual(await a.execute({ kind: "stop", itemId: x.id }, "2"), { ok: true }); assert.deepEqual(s.did().map(([m]) => m), ["session.abort"]);
  s.got.length = 0; s.state.permissions = [];
  assert.deepEqual(await say(randomUUID()), { type: "error", error: "not open there" });
  s.state.missing = ["session.ui.snapshot"]; assert.deepEqual(await say(), { type: "error", error: "unsupported" }); s.state.missing = [];
  s.state.token = true; assert.equal(((await say()) as any).type, "error"); s.state.token = false;
  assert.equal(await say(x.id, 1), "unreachable"); assert.deepEqual(s.did(), []);
  s.state.silent = true; assert.equal(await say(), "silent", "gone, with no word of whether it was taken"); assert.equal(s.did().length, 1);
});

test("a Copilot's server is found by the newest log its pid has, and looked for only while it may still start", (t) => {
  const { home } = opened(t), log = (ms: number, pid: number, text: string) => { mkdirSync(join(home, "logs"), { recursive: true }); writeFileSync(join(home, "logs", `process-${ms}-${pid}.log`), text); };
  const on = (port: number) => `2026-12-29T11:21:45.494Z [INFO] Embedded server started on port ${port}\r\n`, now = 1_800_000_000_000;
  assert.deepEqual(portIn(home, 7, now), { port: null, late: false });
  log(now - 90_000, 7, on(4001)); log(now, 77, on(4077)); assert.deepEqual(portIn(home, 7, now), { port: 4001, late: false });
  log(now - 1000, 7, "2026-12-29T11:21:45.494Z [INFO] Starting\n"); assert.deepEqual(portIn(home, 7, now), { port: null, late: false }, "another Copilot had that pid before");
  assert.deepEqual(portIn(home, 7, now + 120_000), { port: null, late: true });
});

test("10 & 2's Copilot extension takes words, answers and stops, and nothing while a permission or another form is showing", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "copilot-sdk-"))), sdk = join(home, "node_modules", "@github", "copilot-sdk");
  mkdirSync(sdk, { recursive: true }); cpSync(new URL("../extensions/copilot/10and2.mjs", import.meta.url), join(home, "extension.mjs"));
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ type: "module", exports: { "./extension": "./extension.js" } }));
  // The fake SDK: events come in on stdin, and each call goes out on stdout.
  writeFileSync(join(sdk, "extension.js"), `import { createInterface } from "node:readline"; let on; const did = (...a) => console.log(JSON.stringify(a));
createInterface({ input: process.stdin }).on("line", (l) => { const e = JSON.parse(l); Object.assign(globalThis, e.now); on(e); });
export const joinSession = async () => ({ sessionId: ${JSON.stringify(randomUUID())}, on(f) { on = f; }, async send(m) { did("send", m); }, async abort() { did("abort"); },
  rpc: { permissions: { async pendingRequests() { return { items: globalThis.asks ?? [] }; }, async getMode() { return { mode: globalThis.access ?? "manual" }; } }, mode: { async get() { return "interactive"; } }, ui: { async handlePendingElicitation(m) { did("answer", m); return { success: true }; } } } });`);
  const child = spawn(process.execPath, [join(home, "extension.mjs")], { cwd: home, env: { ...process.env, COPILOT_HOME: home }, stdio: ["pipe", "pipe", "inherit"] }), did: any[] = [];
  const gone = new Promise((r) => child.on("exit", r)); t.after(async () => { child.kill(); await gone; removeDir(home); });
  child.stdout.on("data", (d) => did.push(...d.toString().trim().split("\n").map((l: string) => JSON.parse(l))));
  const dir = join(home, "10and2"), reg = () => { try { return JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => /^\d+\.json$/.test(f))!), "utf8")); } catch { return null; } };
  await until(() => existsSync(dir) && reg());
  const event = async (type: string, data: object, status: string) => { child.stdin.write(JSON.stringify({ type, data }) + "\n"); await until(() => reg()?.status === status); };
  const ask = (o: { type: string; [k: string]: unknown }) => talk(reg().socket, { id: "1", ...o });
  assert.equal((await ask({ type: "user", text: "Go" })).type, "ack");
  await event("assistant.turn_start", {}, "busy"); assert.equal((await ask({ type: "user", text: "And" })).type, "ack");
  // Copilot tells an extension of no permission, so it's asked each time; and how much access it runs with.
  const now = async (o: object) => { child.stdin.write(JSON.stringify({ now: o }) + "\n"); await new Promise((r) => setTimeout(r, 100)); };
  await now({ asks: [{}] }); assert.equal((await ask({ type: "user", text: "yes" })).error, "waiting");
  await now({ asks: [], access: "allow-all" }); assert.equal((await ask({ type: "user", text: "Go", most: 2 })).error, "exceeds"); await now({ access: "manual" });
  // An MCP server's form can ask for anything, a go-ahead too.
  await event("elicitation.requested", { requestId: "m", elicitationSource: "deployer", requestedSchema: COLOUR }, "waiting"); assert.deepEqual(reg().questions, []);
  await event("elicitation.completed", { requestId: "m" }, "busy");
  await event("elicitation.requested", { requestId: "q", message: "Which?", requestedSchema: { properties: { c: { type: "string", oneOf: [{ const: "r", title: "Red" }, { const: "b", title: "Blue" }] } } } }, "waiting");
  assert.deepEqual(reg().questions, [{ questionId: "q", title: "Which?", options: ["Red", "Blue"] }]);
  assert.equal((await ask({ type: "answer", questionId: "q", value: "Blue" })).type, "ack"); assert.equal((await ask({ type: "answer", questionId: "q", value: "Red" })).error, "answered");
  assert.equal((await ask({ type: "abort" })).type, "ack");
  await until(() => did.length === 4);
  assert.deepEqual(did, [["send", { prompt: "Go" }], ["send", { prompt: "And", mode: "immediate" }], ["answer", { requestId: "q", result: { action: "accept", content: { c: "b" } } }], ["abort"]]);
});
