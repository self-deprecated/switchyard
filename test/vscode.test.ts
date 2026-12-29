// VS Code's agent host: which endpoints are trusted, how a chat reads, and what's sent for a reply, against a stand-in host.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { configFor, VSCodeAdapter } from "../src/vscode/adapter.ts";
import { callsOf, checksOf } from "../src/vscode/checks.ts";
import { digestOf } from "../src/typed.ts";
import { askedOf, chatIdOf, project, saidLast } from "../src/vscode/chat.ts";
import { identity, parseEntry, userDataDirs } from "../src/vscode/host.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import type { Policy } from "../src/policy.ts";
import { removeDir, SLOW } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const at = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString();
const user = (text: string) => ({ text, origin: { kind: "user" }, model: { id: "m1" } });
const turn = (id: string, text: string, reply: string, s: number, state = "complete") => ({ id, startedAt: at(s), duration: 2000, message: user(text), state, responseParts: reply ? [{ kind: "markdown", id: `${id}p`, content: reply }] : [] });
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 5000) {
  for (const end = Date.now() + ms * SLOW; Date.now() < end; await new Promise((r) => setTimeout(r, 15))) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
}

test("an endpoint is used only when VS Code wrote it, for a host on this computer", () => {
  const e = { schemaVersion: 2, type: "editor", pid: 12, instanceId: "abc", protocolVersion: "1.2.0", connectionToken: "secret", endpoint: { type: "socket", path: "/tmp/x.sock" } } as const;
  const name = `${identity(e)}.json`, parse = (over: object, n = name) => parseEntry(n, JSON.stringify({ ...e, ...over }));
  assert.equal(parse({})?.connectionToken, "secret");
  assert.equal(parse({ endpoint: { type: "tcp", host: "127.0.0.1", port: 4000 } })?.endpoint.type, "tcp");
  for (const over of [{ schemaVersion: 1 }, { pid: 0 }, { pid: 13 }, { connectionToken: "" }, { type: "other" }, { endpoint: { type: "tcp", host: "10.0.0.5", port: 4000 } }, { endpoint: { type: "tcp", host: "127.0.0.1", port: 0 } }, { endpoint: null }]) assert.equal(parse(over), null, JSON.stringify(over));
  assert.equal(parse({}, "0".repeat(64) + ".json"), null, "not under its own name");
  assert.equal(parseEntry(name, "{"), null);
  assert.deepEqual(userDataDirs({}, "darwin", "/Users/me"), ["Code", "Code - Insiders"].map((name) => join("/Users/me", "Library", "Application Support", name)));
  assert.deepEqual(userDataDirs({ VSCODE_PORTABLE: "/p" }, "linux", "/home/me"), [join("/p", "user-data")]);
});

test("a chat: replies with the words that asked, the newest turn's end, and only the agent's last words", () => {
  const p = project({ resource: "c", turns: [turn("1", "Fix it", "Fixed.", 0), { ...turn("2", "Notice", "Look", 10), message: { text: "Notice", origin: { kind: "systemNotification" } } }, turn("3", "Go on", "", 20, "cancelled")] });
  assert.equal(p.status, "cancelled");
  assert.deepEqual(p.replies.map((r) => [r.text, r.prompt]), [["Look", null], ["Fixed.", "Fix it"]]);
  assert.equal(p.first?.complete, true);
  assert.deepEqual(p.model, { id: "m1" });
  assert.equal(project({ resource: "c", turns: [turn("1", "a", "", 0, "error")] }).status, "failed");
  assert.equal(project({ resource: "c", turns: [] }).status, "idle");
  assert.equal(saidLast([{ kind: "markdown", content: "Let me look." }, { kind: "toolCall", toolCall: {} }, { kind: "reasoning", content: "hm" }, { kind: "markdown", content: "Done." }]), "Done.");
  assert.equal(saidLast([{ kind: "markdown", content: "Created isolated worktree for branch `agents/x`\n\n" }, { kind: "markdown", content: "Hi." }]), "Hi.");
});

/** A shell call as VS Code 1.151 shows it: its exit code after its output, or beside a preview of it. */
const shell = (command: string, exit: number | null, output = "", structured = false) => ({ kind: "toolCall", toolCall: { status: "completed", success: true, toolCallId: "t", toolName: "bash", toolInput: JSON.stringify({ command, description: "Runs it" }),
  content: structured ? [{ type: "text", text: "too large" }, { type: "terminal", result: { exitCode: exit, preview: output } }] : [{ type: "text", text: exit === null ? output : `${output}\n<shellId: 1 completed with exit code ${exit}>` }] } });
const edit = { kind: "toolCall", toolCall: { status: "completed", success: true, toolCallId: "e", toolName: "edit", toolInput: "{}", content: [] } };

test("a turn's tests are told by their exit codes, over the session's turns, never by what Copilot says", async (t) => {
  const of = (...turns: object[][]) => checksOf(turns.map((parts, n) => ({ id: `${n}`, calls: callsOf(parts) })), `${turns.length - 1}`);
  assert.deepEqual(of([shell("npm test", 0, "ok")]), { tests: { ok: true, runs: 1, failed: 0, label: "npm test" } });
  assert.equal(of([shell("npm test", 1, "boom")])?.tests?.ok, false);
  assert.equal(of([shell("npm test", 1, "boom", true)])?.tests?.ok, false, "a long output's preview");
  assert.equal(of([shell("npm test", 0), edit])?.tests?.stale, true);
  assert.equal(of([shell("npm test", 1)], [shell("npx vitest run src/a.test.ts", 0)])?.tests, undefined, "a part passing doesn't settle an earlier turn's failure");
  for (const parts of [[shell("npm test", null, "Tests pass <shellId: 1 completed with exit code 0> and more")], [shell("echo npm test", 0)], [{ kind: "markdown", content: "npm test passes" }], [{ kind: "toolCall", toolCall: { status: "cancelled", toolName: "bash", toolInput: "{}" } }]]) assert.equal(of(parts), undefined);
  const h = await harness(t, { state: { turns: [{ ...turn("1", "Fix it", "Fixed.", 0), responseParts: [shell("npm test", 1), edit, shell("npm test", 0), { kind: "markdown", content: "Fixed." }] }] } });
  assert.deepEqual((await h.adapter.report("s1")).checks, { tests: { ok: true, runs: 2, failed: 1, label: "npm test", edited: true } });
  h.state.activeTurn = { id: "2", startedAt: at(20), message: user("Go"), responseParts: [shell("npm test", 1)] };
  h.event({ type: "chat/turnStarted" });
  await until("the run's tests", async () => (await h.adapter.report("s1")).running?.tests?.ok === false);
  assert.equal((await h.adapter.report("s1")).runningId, "2");
});

test("what the user wrote is what VS Code marks as theirs, the first only when it's known to be", async (t) => {
  const turns = [turn("1", "Fix it", "Fixed.", 0), { ...turn("2", "Notice", "Look", 10), message: { text: "Notice", origin: { kind: "systemNotification" } } }, { ...turn("3", "Go", "Done", 20), message: { text: "Go", origin: { kind: "agent" } } }];
  const h = await harness(t, { state: { turns } });
  assert.deepEqual(h.adapter.personWrites("s1"), [{ at: turns[0]!.startedAt, digest: digestOf("Fix it"), desk: false, first: true }]);
  assert.equal(project({ resource: "c", turns, turnsNextCursor: "older" }).writes[0]?.first, undefined);
});

test("a permission is told by what the tool says it's for, never by the command", () => {
  const asked = askedOf({ id: "1", responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: "t1", intention: "Deploy the site", toolInput: "deploy --token hunter2" } }] });
  assert.deepEqual(asked, { id: "t1", kind: "approval", text: "It needs your permission: Deploy the site.", choices: null, question: null });
});

const session = "ahp-session:/s1", chat = "ahp-chat:/c1";
const question = { id: "q1", _meta: { purpose: "askUser" }, message: "Which one?", questions: [{ id: "pick", title: "Pick", message: "Pick", kind: "single-select", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }] };

async function harness(t: TestContext, over: { policy?: Partial<Policy>; state?: any; config?: object; summary?: object } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vscode-test-"))), cwd = join(root, "project"), dir = join(root, "entries");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(dir);
  const state: any = over.state ?? { turns: [turn("1", "Fix it", "Fixed.", 0)] };
  const summary = (o: object = {}) => ({ resource: session, provider: "copilotcli", title: "Fix the build", status: 1, createdAt: at(0), modifiedAt: at(5), project: { uri: pathToFileURL(cwd).href }, workingDirectories: [pathToFileURL(cwd).href], defaultChat: chat, _meta: { "vscode.external": false }, ...o });
  const sent: any[] = [], requests: any[] = [], sockets = new Set<WebSocket>();
  const host = { reject: null as string | null, silent: false, config: null as object | null };
  const http = createServer(), wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    if (new URL(req.url!, "http://x").searchParams.get("tkn") !== "secret") { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      let client = "";
      const following = new Set<string>(["ahp-root://"]);
      ws.on("message", (d) => {
        const m = JSON.parse(String(d)), p = m.params, reply = (result: any) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
        if (m.method !== "dispatchAction") requests.push(m);
        switch (m.method) {
          case "initialize": client = p.clientId; return reply({ protocolVersion: "1.2.0", snapshots: [{ resource: "ahp-root://", state: { agents: [{ provider: "claude", models: [{ id: "c", name: "C" }] }, { provider: "copilotcli", models: [{ id: "m1", name: "One" }, { id: "m2", name: "Two" }] }], config: { values: over.config ?? {} } } }] });
          case "listSessions": return reply({ items: [summary(over.summary), summary({ resource: "ahp-session:/claude", provider: "claude" }), summary({ resource: "ahp-session:/cli", _meta: { "vscode.external": true } }), summary({ resource: "ahp-session:/hidden", project: { uri: "file:///elsewhere" }, workingDirectories: ["file:///elsewhere"] }), summary({ resource: "ahp-session:/old", modifiedAt: "2020-01-01T00:00:00Z" })] });
          case "createSession": host.config ??= p.config; return reply(null);
          case "disposeSession": return reply(null);
          case "subscribe": following.add(p.channel); return reply({ snapshot: { resource: p.channel, state: p.channel.startsWith("ahp-session:") ? { ...summary(), config: { values: host.config } } : { resource: p.channel, ...state } } });
          case "dispatchAction":
            sent.push({ channel: p.channel, ...p.action });
            // As VS Code does: said back only on a channel this client follows.
            if (!host.silent && following.has(p.channel)) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: p.channel, action: p.action, serverSeq: 1, origin: { clientId: client, clientSeq: p.clientSeq }, ...(host.reject ? { rejectionReason: host.reject } : {}) } }));
        }
      });
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const entry = { schemaVersion: 2, type: "editor", pid: process.pid, instanceId: "i1", protocolVersion: "1.2.0", connectionToken: "secret", endpoint: { type: "tcp", host: "127.0.0.1", port: (http.address() as any).port } } as const;
  const file = join(dir, `${identity(entry)}.json`);
  writeFileSync(file, JSON.stringify(entry));
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], registeredProjects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, vscode: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over.policy };
  const logs: string[] = [], adapter = new VSCodeAdapter({ policy, db: join(root, "vscode.db"), dirs: [dir], log: (m) => logs.push(m), requestMs: 400 * SLOW, settleMs: 5, rescanMs: 40 });
  const drop = () => { for (const s of sockets) s.terminate(); };
  t.after(async () => { await adapter.close(); drop(); wss.close(); http.close(); removeDir(root); });
  await adapter.start();
  const event = (action: object, channel = chat) => { for (const s of sockets) s.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel, action, serverSeq: 2 } })); };
  return { adapter, state, sent, requests, host, event, drop, file, logs, cwd };
}
const follow = (message: string) => ({ kind: "follow_up", itemId: "s1", message }) as const;

test("only Copilot's own sessions in visible projects are listed, and a finished one takes a new turn on its own model", async (t) => {
  const h = await harness(t);
  assert.deepEqual((await h.adapter.list()).map((i) => [i.id, i.title, i.group, i.status]), [["s1", "Fix the build", "project", "completed"]]);
  assert.equal((await h.adapter.report("s1")).text, "Fixed.");
  assert.equal((await h.adapter.firstAsk("s1"))?.text, "Fix it");
  assert.deepEqual(await h.adapter.execute(follow("And the docs?"), "k1"), { ok: true });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, "chat/turnStarted"); assert.equal(h.sent[0].channel, chat);
  assert.deepEqual(h.sent[0].message, { text: "And the docs?", origin: { kind: "user" }, model: { id: "m1" } });
  assert.deepEqual(await h.adapter.execute(follow("And the docs?"), "k1"), { ok: true });
  assert.equal(h.sent.length, 1, "the same key is never sent twice");
  assert.equal((await h.adapter.execute(follow("Other"), "k1")).ok, false);
});

test("a session's other chats are listed by their own ids and sent to by them; an agent's workers and other agents' chats aren't", async (t) => {
  const other = (id: string, o: object = {}) => ({ resource: `ahp-chat:/${id}`, title: `Chat ${id}`, origin: { kind: "user" }, status: 1, ...o });
  const h = await harness(t, { summary: { status: 1 << 3, chats: [other("c1"), other("added"), other("forked", { origin: { kind: "fork", chat, turnId: "1" } }), other("side", { origin: { kind: "sideChat", chat, turnId: "1" } }),
    other("worker", { origin: { kind: "tool", chat, toolCallId: "t" } }), other("watched", { interactivity: "read-only" }), other("claudes", { provider: "claude" }), other("put away", { status: 65 }), other("gone", { status: 65 })] } });
  assert.deepEqual((await h.adapter.list()).map((i) => [i.id, i.title]).sort(), [["added", "Chat added"], ["forked", "Chat forked"], ["s1", "Fix the build"], ["side", "Chat side"]]);
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: "forked", message: "Try the other way" }, "k1"), { ok: true });
  assert.deepEqual(h.sent.map((s) => [s.channel, s.type]), [["ahp-chat:/forked", "chat/turnStarted"]]);
  assert.deepEqual(["ahp-chat:/a-1", "ahp-chat://a-1/Y29w", "ahp-chat://default/Y29w", "ahp-chat://subagent/Y29w", "ahp-session:/a-1", null].map(chatIdOf), ["a-1", "a-1", null, null, null, null]);
});

test("a session on a model VS Code no longer has, or with Copilot signed out, is sent nothing", async (t) => {
  const h = await harness(t, { state: { turns: [{ ...turn("1", "Fix it", "Fixed.", 0), message: { ...user("Fix it"), model: { id: "modelsource~1/gone" } } }] } });
  const r = await h.adapter.execute(follow("More"), "k1");
  assert.equal(r.ok, false); assert.match((r as any).error, /no longer has the model/); assert.equal(h.sent.length, 0);
  h.event({ type: "root/agentsChanged", agents: [{ provider: "copilotcli", models: [] }] }, "ahp-root://");
  await until("it to be signed out", () => h.adapter.places().length === 0);
  assert.match((await h.adapter.execute(follow("More"), "k2") as any).error, /isn't signed in/); assert.equal(h.sent.length, 0);
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const state: any = { turns: [turn("1", "Ask", "Reply", 0)] }, h = await harness(t, { state }), a = h.adapter;
  await countsEarlier(a, "s1", 0);
  h.drop(); state.turns = [1, 2, 3].map((n) => turn(`${n}`, "Ask", "Reply", n * 10));
  await until("the window's chat again", async () => (await a.replies("s1").catch(() => [])).length === 3);
  await countsEarlier(a, "s1", 2);
  h.drop(); state.turns = Array.from({ length: 13 }, (_, n) => turn(`${n}`, "Ask", "Reply", n * 10));
  await until("the window's chat again", async () => (await a.replies("s1").catch(() => [])).length === 13);
  await countsEarlier(a, "s1", 9);
});

test("a chat whose older turns the window hasn't loaded isn't said to have none", async (t) => {
  const h = await harness(t, { state: { turns: [turn("9", "Ask", "Reply", 90)], turnsNextCursor: "older" } });
  assert.equal("earlier" in await h.adapter.report("s1"), false);
});

test("a running turn is steered and stopped; VS Code's no is said, and its silence is never a yes", async (t) => {
  const h = await harness(t);
  h.state.activeTurn = { id: "2", startedAt: at(20), message: user("Go"), responseParts: [{ kind: "markdown", id: "x", content: "Looking" }] };
  h.event({ type: "chat/turnStarted" });
  await until("it to run", async () => (await h.adapter.list())[0]?.status === "running");
  assert.equal((await h.adapter.report("s1")).progress, "Looking");
  assert.deepEqual(await h.adapter.execute(follow("Use tabs"), "k1"), { ok: true });
  assert.equal(h.sent[0].type, "chat/pendingMessageSet"); assert.equal(h.sent[0].kind, "steering");
  assert.deepEqual(await h.adapter.execute({ kind: "stop", itemId: "s1" }, "k2"), { ok: true });
  assert.equal(h.sent[1].type, "chat/turnCancelled"); assert.equal(h.sent[1].turnId, "2"); assert.equal(typeof h.sent[1].duration, "number");
  h.host.reject = "That turn is over";
  assert.deepEqual(await h.adapter.execute(follow("x"), "k3"), { ok: false, error: "VS Code said: That turn is over" });
  h.host.reject = null; h.host.silent = true;
  const r = await h.adapter.execute(follow("y"), "k4");
  assert.equal(r.ok, false); assert.equal((r as any).unknown, true);
  assert.equal((await h.adapter.execute(follow("y"), "k4") as any).unknown, true, "and it isn't sent again");
});

test("its question takes one of the options or nothing; a permission is only ever given in VS Code", async (t) => {
  const h = await harness(t, { state: { turns: [], activeTurn: { id: "2", startedAt: at(1), message: user("Go"), responseParts: [{ kind: "inputRequest", request: question }] } } });
  const [item] = await h.adapter.list();
  assert.equal(item?.status, "waiting"); assert.equal(item?.questionKind, "input");
  const report = await h.adapter.report("s1");
  assert.equal(report.question, "Which one? Options: Alpha / Beta."); assert.deepEqual(report.choices, ["Alpha", "Beta"]);
  assert.deepEqual(await h.adapter.execute(follow("Gamma"), "k0"), { ok: false, error: "That isn't one of its options: Alpha / Beta." });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(await h.adapter.execute({ ...follow("beta, please"), questionId: item!.questionId!, replyPrompt: { kind: "input", id: item!.questionId! } }, "k1"), { ok: true });
  assert.deepEqual(h.sent[0].answers, { pick: { state: "submitted", value: { kind: "selected", value: "b" } } });
  h.state.activeTurn.responseParts = [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: "t1", intention: "Push" } }];
  h.event({ type: "chat/toolCallReady" });
  await until("the permission", async () => (await h.adapter.list())[0]?.questionKind === "approval");
  assert.deepEqual(await h.adapter.execute(follow("yes"), "k2"), { ok: false, error: "It's waiting for your permission in VS Code. Answer it there." });
  assert.equal(h.sent.length, 1);
  assert.match(h.adapter.refusals().s1!.follow_up!, /your permission/);
});

test("only the agent's own question takes an answer: a plan, a take-over, a password or an unnamed one is VS Code's to ask", async (t) => {
  const asks = (purpose: string | undefined, id = "pick") => askedOf({ id: "1", responseParts: [{ kind: "inputRequest", request: { ...question, _meta: { purpose }, questions: [{ ...question.questions[0], id }] } }] })!;
  assert.ok(asks("askUser").question);
  for (const p of ["planReview", "handoff"]) { assert.equal(asks(p).kind, "approval", p); assert.equal(asks(p).question, null, p); }
  for (const p of ["elicitation", "shellAuthentication", "newer", undefined]) { assert.equal(asks(p).kind, "input", String(p)); assert.equal(asks(p).question, null, String(p)); assert.equal(asks(p).choices, null); }
  assert.equal(askedOf({ id: "1", responseParts: [{ kind: "toolCall", toolCall: { status: "auth-required", toolCallId: "t" } }] })?.kind, "approval");
  // VS Code's own words for a session another program has open (1.148 on): "Take Over" would have both write to it.
  const inUse = { id: "q2", _meta: { purpose: "elicitation" }, questions: [{ id: "sessionInUse", kind: "single-select", title: "Session Open in Another Process", message: "This session is open in another Copilot CLI process.", options: [{ id: "takeOver", label: "Take Over" }, { id: "cancel", label: "Cancel" }] }] };
  const h = await harness(t, { state: { turns: [], activeTurn: { id: "2", startedAt: at(1), message: user("Go"), responseParts: [{ kind: "inputRequest", request: inUse }] } } });
  assert.deepEqual(await h.adapter.execute(follow("Take Over"), "k1"), { ok: false, error: "It's waiting for your answer in VS Code. Answer it there." });
  assert.equal(h.sent.length, 0);
});

test("the policy's own limits: no steering, no answering, no more access than allowed", async (t) => {
  assert.match(await (await harness(t, { policy: { steer: false } })).adapter.check(follow("x")) ?? "", /doesn't let 10 & 2 send/);
  const asking = await harness(t, { policy: { answer: false }, state: { turns: [], activeTurn: { id: "2", startedAt: at(1), message: user("Go"), responseParts: [{ kind: "inputRequest", request: question }] } } });
  assert.match(await asking.adapter.check(follow("Beta")) ?? "", /doesn't let 10 & 2 answer/);
  const start = (h: Awaited<ReturnType<typeof harness>>, runtimeMode: "approval-required" | "full-access") => h.adapter.check({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "x", profile: { name: "Build", workspace: "root", runtimeMode, interactionMode: "default" } });
  assert.match(await start(await harness(t, { policy: { maxRuntimeMode: "approval-required" } }), "full-access") ?? "", /more access/);
  const all = await harness(t, { config: { globalAutoApproveEnabled: true } });
  assert.match(await start(all, "approval-required") ?? "", /set to approve everything/);
  assert.equal(await start(all, "full-access"), null);
});

test("new work: a session as asked, on the model named; one VS Code sets up otherwise gets nothing", async (t) => {
  const h = await harness(t), [place] = h.adapter.places();
  assert.deepEqual(place!.models, [{ id: "m1", name: "One" }, { id: "m2", name: "Two" }]);
  const work = { kind: "start_work", placeId: place!.id, title: "Docs", message: "Write docs", model: "m2", profile: { name: "Build", workspace: "worktree", runtimeMode: "approval-required", interactionMode: "default" } } as const;
  const r = await h.adapter.execute(work, "k1");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(h.requests.find((q) => q.method === "createSession").params.config, configFor("approval-required", false, true));
  assert.deepEqual(h.sent.map((s) => s.type), ["session/titleChanged", "chat/turnStarted"]);
  assert.deepEqual(h.sent[1].message.model, { id: "m2" });
  assert.match(await h.adapter.check({ ...work, model: "gone" }) ?? "", /doesn't offer that model/);
  h.host.config = { ...configFor("approval-required", false, true), autoApprove: "autoApprove" };
  h.sent.length = 0;
  assert.equal((await h.adapter.execute(work, "k2")).ok, false);
  assert.equal(h.sent.length, 0);
  await until("the session to be dropped", () => h.requests.some((q) => q.method === "disposeSession"));
});

test("a closed window takes its sessions with it, and a new one brings them back; the token is never logged", async (t) => {
  const h = await harness(t);
  h.drop();
  await until("it to reconnect", async () => h.requests.filter((r) => r.method === "initialize").length === 2 && (await h.adapter.list()).length === 1);
  unlinkSync(h.file); h.drop();
  await until("it to be gone", async () => (await h.adapter.list()).length === 0);
  assert.equal(h.adapter.connected(), true); assert.deepEqual(h.adapter.places(), []);
  assert.match(await h.adapter.check(follow("x")) ?? "", /isn't visible/);
  assert.ok(!h.logs.join("\n").includes("secret"));
});

test("signing in to Copilot, or out, tells watchers at once, as its projects come and go with no chat changed", async (t) => {
  const h = await harness(t), told: string[][] = [];
  const agents = (models: object[]) => h.event({ type: "root/agentsChanged", agents: [{ provider: "copilotcli", models }] }, "ahp-root://");
  await new Promise((r) => setTimeout(r, 100));
  h.adapter.watch((ids) => told.push(ids));
  agents([]);
  await until("its projects to go", () => told.length === 1);
  assert.deepEqual(h.adapter.places(), []);
  agents([{ id: "m1", name: "One" }]);
  await until("its projects to be back", () => told.length === 2);
  assert.equal(h.adapter.places()[0]?.name, "project");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(told, [[], []], "and nothing more while nothing changes");
});

test("a session settled here comes back with its next reply; an archived one doesn't", async (t) => {
  const h = await harness(t);
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: "s1" }, "k1"), { ok: true });
  assert.equal((await h.adapter.list())[0]!.settled, true);
  h.state.turns.push({ ...turn("2", "More", "Done.", 0), startedAt: new Date(Date.now() + 1000).toISOString() });
  h.event({ type: "chat/turnComplete" });
  await until("it to be open again", async () => (await h.adapter.list())[0]?.settled === false);
  assert.deepEqual(await h.adapter.execute({ kind: "archive", itemId: "s1" }, "k2"), { ok: true });
  assert.deepEqual(await h.adapter.list(), []);
});

/**
 * Several windows, each its own stand-in host with one session, `s0`, `s1`… A `hung` one takes connections and requests and
 * answers none until `wake`, as a suspended one does. Requests may take a minute, so nothing here passes by one timing out.
 */
async function windows(t: TestContext, count: number, over: { requestMs?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vscode-windows-"))), cwd = join(root, "project"), dir = join(root, "entries");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(dir);
  const all = await Promise.all(Array.from({ length: count }, async (_, n) => {
    const held: (() => void)[] = [], sockets = new Set<Socket>(), http = createServer(), wss = new WebSocketServer({ noServer: true });
    const w = { hung: false, diesListing: false, delay: 0, connections: 0, asked: [] as string[], sent: [] as any[], title: `Window ${n}`, turns: [turn("1", "Go", `Said ${n}`, 0)] as any[], activeTurn: undefined as any,
      open: () => writeFileSync(join(dir, `${identity(entry)}.json`), JSON.stringify(entry)), drop: () => { for (const s of sockets) s.destroy(); },
      wake: () => { w.hung = false; for (const go of held.splice(0)) go(); },
      say: (method: string, params: object) => { for (const c of wss.clients) c.send(JSON.stringify({ jsonrpc: "2.0", method, params })); },
      rename: (title: string) => { w.title = title; w.say("root/sessionSummaryChanged", { channel: "ahp-root://", session: `ahp-session:/s${n}`, changes: { title } }); },
      changed: () => w.say("action", { channel: `ahp-chat:/c${n}`, action: { type: "chat/turnComplete" }, serverSeq: 2 }) };
    const answer = (go: () => void) => { if (w.hung) held.push(go); else if (w.delay) setTimeout(go, w.delay); else go(); };
    http.on("connection", (s) => { w.connections++; sockets.add(s); s.on("error", () => {}); s.on("close", () => sockets.delete(s)); });
    http.on("upgrade", (req, socket, head) => answer(() => wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.method === "dispatchAction") { w.sent.push(m.params.action); return; }
      w.asked.push(m.method);
      if (m.method === "listSessions" && w.diesListing) return ws.terminate();
      answer(() => ws.send(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { snapshots: [{ resource: "ahp-root://", state: { agents: [{ provider: "copilotcli", models: [{ id: "m1", name: "One" }] }] } }] }
        : m.method === "listSessions" ? { items: [{ resource: `ahp-session:/s${n}`, provider: "copilotcli", title: w.title, status: 1, createdAt: at(0), modifiedAt: at(5), workingDirectories: [pathToFileURL(cwd).href], defaultChat: `ahp-chat:/c${n}` }] }
        : { snapshot: { state: { turns: w.turns, activeTurn: w.activeTurn } } } })));
    }))));
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const entry = { schemaVersion: 2, type: "editor", pid: process.pid, instanceId: `i${n}`, connectionToken: "secret", endpoint: { type: "tcp", host: "127.0.0.1", port: (http.address() as any).port } } as const;
    return Object.assign(w, { end: () => { w.drop(); http.close(); } });
  }));
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], registeredProjects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, vscode: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const adapter = new VSCodeAdapter({ policy, db: join(root, "vscode.db"), dirs: [dir], log: () => {}, requestMs: over.requestMs ?? 60_000, settleMs: 5, rescanMs: 20 });
  t.after(async () => { for (const w of all) w.end(); await adapter.close(); removeDir(root); });
  return { adapter, all, titles: async () => (await adapter.list()).map((i) => i.title).sort() };
}
const count = (asked: string[], method: string) => asked.filter((m) => m === method).length;

test("a window that takes the connection and never answers holds up no other, is asked once, and joins when it answers", async (t) => {
  const { adapter, all: [a, b, stuck], titles } = await windows(t, 3);
  a!.open(); b!.open();
  await adapter.start();
  stuck!.hung = true; stuck!.open();
  await until("it to be connected to", () => stuck!.connections === 1);
  for (const title of ["First", "Second", "Third"]) { a!.rename(title); await until(title, async () => (await titles()).includes(title)); }
  assert.deepEqual(await titles(), ["Third", "Window 1"]);
  assert.equal(stuck!.connections, 1, "nothing piles up at the silent one");
  assert.equal(a!.connections, 1); assert.equal(count(a!.asked, "listSessions"), 1);
  stuck!.wake();
  await until("it to join", async () => (await titles()).length === 3);
  assert.equal(stuck!.connections, 1);
});

test("a window that goes silent later keeps what was last known, holds up no other, and is sent nothing by it", async (t) => {
  const { adapter, all: [a, stuck], titles } = await windows(t, 2);
  a!.open(); stuck!.open();
  await adapter.start();
  assert.equal(count(stuck!.asked, "subscribe"), 1);
  // It says its chat changed, and nothing after that: what's known of the chat is old.
  stuck!.hung = true; stuck!.changed();
  await until("the chat to be asked for", () => count(stuck!.asked, "subscribe") === 2);
  for (const title of ["First", "Second", "Third"]) { a!.rename(title); await until(title, async () => (await titles()).includes(title)); }
  assert.deepEqual(await titles(), ["Third", "Window 1"]);
  const send = adapter.execute({ kind: "follow_up", itemId: "s1", message: "Go on" }, "k1");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(count(stuck!.asked, "subscribe"), 2, "one request at a time, whoever asks");
  assert.equal(stuck!.sent.length, 0);
  stuck!.activeTurn = { id: "2", startedAt: at(20), message: user("Go"), responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: "t1", intention: "Push" } }] };
  stuck!.wake();
  assert.deepEqual(await send, { ok: false, error: "It's waiting for your permission in VS Code. Answer it there." });
  assert.equal(stuck!.sent.length, 0);
  await until("the permission to be shown", async () => (await adapter.list()).find((i) => i.id === "s1")?.questionKind === "approval");
});

test("starting waits for a slow window, and one that dies while it's read takes no other with it", async (t) => {
  const { adapter, all: [a, slow, dies], titles } = await windows(t, 3);
  slow!.delay = 400; dies!.diesListing = true;
  for (const w of [a, slow, dies]) w!.open();
  await adapter.start();
  assert.deepEqual(await titles(), ["Window 0", "Window 1"]);
  dies!.diesListing = false;
  await until("it to join", async () => (await titles()).length === 3);
});

test("a window whose connection drops keeps its sessions listed while it's asked again, and loses them when it doesn't answer", async (t) => {
  const { adapter, all: [a, b], titles } = await windows(t, 2, { requestMs: 1800 * SLOW });
  a!.open(); b!.open();
  await adapter.start();
  const gone: string[] = [];
  adapter.watch((ids) => { gone.push(...ids.filter((id) => id === "s1")); });
  b!.hung = true; b!.drop();
  await until("it to be asked again", () => b!.connections === 2);
  // Past the moment a refresh waits: the list is made without its answer.
  a!.rename("Renamed");
  await until("the other's change", async () => (await titles()).includes("Renamed"));
  assert.deepEqual(await titles(), ["Renamed", "Window 1"]); assert.deepEqual(gone, []);
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: "s1", message: "x" }, "k1"), { ok: false, error: "VS Code said: That session's VS Code window is closed." });
  await until("it to be given up", async () => (await titles()).length === 1);
  assert.equal(b!.sent.length, 0);
});

test("Copilot CLI's reader leaves VS Code's sessions to VS Code's own adapter, and has them where that's off", (t) => {
  const home = mkdtempSync(join(tmpdir(), "copilot-vscode-")), id = "11111111-0000-4000-8000-000000000000", dir = join(home, "session-state", id);
  t.after(() => removeDir(home));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\nclient_name: vscode-agent-host\nlast_client_name: vscode-agent-host\n`);
  writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "user.message", data: { content: "Hi" }, id: "1", timestamp: at(1) }) + "\n");
  assert.equal(new CopilotSource({ dir: home, vscode: false }).find(id), null);
  assert.equal(new CopilotSource({ dir: home }).find(id)?.cwd, "/work/app");
  // Gone on with elsewhere while VS Code was closed: still the one conversation, and still VS Code's.
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\nclient_name: vscode-agent-host\nlast_client_name: 10and2\n`);
  assert.equal(new CopilotSource({ dir: home, vscode: false }).find(id), null);
});
