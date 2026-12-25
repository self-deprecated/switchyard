// VS Code's agent host: which endpoints are trusted, how a chat reads, and what's sent for a reply, against a stand-in host.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { configFor, VSCodeAdapter } from "../src/vscode/adapter.ts";
import { askedOf, project, saidLast } from "../src/vscode/chat.ts";
import { identity, parseEntry, userDataDirs } from "../src/vscode/host.ts";
import { CopilotSource } from "../src/copilot/source.ts";
import type { Policy } from "../src/policy.ts";
import { removeDir, SLOW } from "./fixtures/platform.ts";

const at = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString();
const user = (text: string) => ({ text, origin: { kind: "user" }, model: { id: "m-old" } });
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
  assert.deepEqual(userDataDirs({}, "darwin", "/Users/me"), ["/Users/me/Library/Application Support/Code", "/Users/me/Library/Application Support/Code - Insiders"]);
  assert.deepEqual(userDataDirs({ VSCODE_PORTABLE: "/p" }, "linux", "/home/me"), [join("/p", "user-data")]);
});

test("a chat: replies with the words that asked, the newest turn's end, and only the agent's last words", () => {
  const p = project({ resource: "c", turns: [turn("1", "Fix it", "Fixed.", 0), { ...turn("2", "Notice", "Look", 10), message: { text: "Notice", origin: { kind: "systemNotification" } } }, turn("3", "Go on", "", 20, "cancelled")] });
  assert.equal(p.status, "cancelled");
  assert.deepEqual(p.replies.map((r) => [r.text, r.prompt]), [["Look", null], ["Fixed.", "Fix it"]]);
  assert.equal(p.first?.complete, true);
  assert.deepEqual(p.model, { id: "m-old" });
  assert.equal(project({ resource: "c", turns: [turn("1", "a", "", 0, "error")] }).status, "failed");
  assert.equal(project({ resource: "c", turns: [] }).status, "idle");
  assert.equal(saidLast([{ kind: "markdown", content: "Let me look." }, { kind: "toolCall", toolCall: {} }, { kind: "reasoning", content: "hm" }, { kind: "markdown", content: "Done." }]), "Done.");
  assert.equal(saidLast([{ kind: "markdown", content: "Created isolated worktree for branch `agents/x`\n\n" }, { kind: "markdown", content: "Hi." }]), "Hi.");
});

test("a permission is told by what the tool says it's for, never by the command", () => {
  const asked = askedOf({ id: "1", responseParts: [{ kind: "toolCall", toolCall: { status: "pending-confirmation", toolCallId: "t1", intention: "Deploy the site", toolInput: "deploy --token hunter2" } }] });
  assert.deepEqual(asked, { id: "t1", kind: "approval", text: "It needs your permission: Deploy the site.", choices: null, question: null });
});

const session = "ahp-session:/s1", chat = "ahp-chat:/c1";
const question = { id: "q1", message: "Which one?", questions: [{ id: "pick", title: "Pick", message: "Pick", kind: "single-select", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }] };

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
  const event = (action: object) => { for (const s of sockets) s.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: chat, action, serverSeq: 2 } })); };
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
  assert.deepEqual(h.sent[0].message, { text: "And the docs?", origin: { kind: "user" }, model: { id: "m-old" } });
  assert.deepEqual(await h.adapter.execute(follow("And the docs?"), "k1"), { ok: true });
  assert.equal(h.sent.length, 1, "the same key is never sent twice");
  assert.equal((await h.adapter.execute(follow("Other"), "k1")).ok, false);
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

test("Copilot CLI's reader leaves VS Code's sessions to VS Code's own adapter, and has them where that's off", (t) => {
  const home = mkdtempSync(join(tmpdir(), "copilot-vscode-")), id = "11111111-0000-4000-8000-000000000000", dir = join(home, "session-state", id);
  t.after(() => removeDir(home));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\nclient_name: vscode-agent-host\nlast_client_name: vscode-agent-host\n`);
  writeFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "user.message", data: { content: "Hi" }, id: "1", timestamp: at(1) }) + "\n");
  assert.equal(new CopilotSource({ dir: home, vscode: false }).find(id), null);
  assert.equal(new CopilotSource({ dir: home }).find(id)?.cwd, "/work/app");
});
