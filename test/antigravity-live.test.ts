// Antigravity CLI conversations open in a terminal: words, answers and stops go through the server of the `agy` that has
// one open, and only that one (antigravity/server.ts). A stand-in for it runs here, in this process, which holds the
// conversation's lock as `agy` does. No `agy` runs and no model is called.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AcpAdapter } from "../src/acp/adapter.ts";
import type { Proc } from "../src/acp/processes.ts";
import { servers } from "../src/antigravity/server.ts";
import { accessOf } from "../src/antigravity/access.ts";
import { AntigravitySource } from "../src/antigravity/source.ts";
import type { Policy } from "../src/policy.ts";
import { digestOf } from "../src/typed.ts";
import { removeDir } from "./fixtures/platform.ts";

const TOKEN = "a-token-of-the-test";
const at = (s: number) => new Date(Date.UTC(2026, 11, 29, 10, 0, s)).toISOString();
const user = (i: number, text: string) => ({ step_index: i, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(i), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const says = (i: number, content: string, ...tools: [string, object][]) => ({ step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(i), content,
  ...(tools.length ? { tool_calls: tools.map(([name, args]) => ({ name, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])) })) } : {}) });
const result = (i: number, exit?: number, output = "") => ({ step_index: i, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at(i), ...(exit === undefined ? {} : { exit_code: exit }),
  content: `Created At: now\nCompleted At: now\nCommand exited with code ${exit}.\n\n${output ? `Command output:\n${output}` : "No output from the command."}` });
const lines = (records: object[]) => records.map((r) => JSON.stringify(r) + "\n").join("");
/** What a message typed in a terminal carries, as far as it's read: `policy` OFF where it asks, AUTO in its auto mode, EAGER where it skips permissions. */
const typed = (policy = "AUTO", grants: object = {}) => ({ plannerConfig: { planModel: "M", toolConfig: { permissionConfig: { effectiveGrants: grants, defaultGrants: { ask: ["write_file(/)"] } }, runCommand: { autoCommandConfig: { autoExecutionPolicy: `CASCADE_COMMANDS_AUTO_EXECUTION_${policy}` } } } } });
const RUNS = ["command(*)", "mcp(*)", "execute_url(*)"], ALL = ["write_file(*)", ...RUNS];
const configOf = (body: any) => { const t = body.cascadeConfig.plannerConfig.toolConfig; return [t.runCommand.autoCommandConfig.autoExecutionPolicy.split("_").at(-1), t.permissionConfig.effectiveGrants.ask ?? []]; };
const ask = { question: "Which colour?", options: [{ id: "1", text: "Red" }, { id: "2", text: "Blue" }] };

async function open(t: TestContext, over: Partial<Policy> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-live-"))), dir = join(root, "antigravity-cli"), cwd = join(root, "project"), daemon = join(dir, "daemon");
  for (const d of [join(cwd, ".git"), join(dir, "conversations"), join(dir, "presence"), daemon]) mkdirSync(d, { recursive: true });
  const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text, has_waiting_steps numeric)");
  const calls: { method: string; token: unknown; body: any }[] = [], loaded: Record<string, any> = {};
  /** The user's last message in each conversation, as the server keeps it. */
  const last: Record<string, any> = {};
  /** What the server does with a call besides the list: gives an answer, or null to hang up. */
  let on = (_method: string, _body: any): [number, object] | null => [200, {}];
  const http: Server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => { text += c; }).on("end", () => {
      const method = req.url!.split("/").at(-1)!, body = JSON.parse(text);
      calls.push({ method, token: req.headers["x-antigravity-csrf-token"], body });
      const answer = method === "GetAllCascadeTrajectories" ? [200, { trajectorySummaries: loaded }] as const
        : method === "GetCascadeTrajectorySteps" ? [200, { steps: last[body.cascadeId] ? [{ type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { createdAt: at(0) }, userInput: last[body.cascadeId] }] : [] }] as const : on(method, body);
      if (!answer) return req.socket.destroy();
      res.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const port = (http.address() as AddressInfo).port;
  const publish = (name = `cli_${port}.json`, o: object = {}) => { writeFileSync(join(daemon, name), JSON.stringify({ pid: process.pid, httpsPort: 0, httpPort: port, lsVersion: "1.6.4", csrfToken: TOKEN, subclientType: "cli", ...o }), { mode: 0o600 }); return join(daemon, name); };
  const procs: Proc[] = [{ pid: process.pid, args: ["agy"], cwd: null, startMs: 0 }];
  const source = new AntigravitySource({ dir, processes: () => ({ procs, failed: false }), command: [process.execPath, "-e", ""] });
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "stop"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, antigravity: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over };
  const adapter = new AcpAdapter({ policy, source, db: join(root, "agy.db"), stateDir: join(root, "state"), readCacheMs: 0, acceptanceTimeoutMs: 1500, log: () => {} });
  const fds: number[] = [], dbs = [db];
  t.after(async () => { await adapter.close(); http.closeAllConnections(); http.close(); for (const fd of fds) closeSync(fd); for (const d of dbs) if (d.isOpen) d.close(); removeDir(root); });

  /** An open conversation; `lock`: whether this process is the one that has it open. */
  function conversation(records: object[], { running = false, lock = true, waiting = false } = {}) {
    const id = randomUUID(), logs = join(dir, "brain", id, ".system_generated", "logs"), path = join(logs, "transcript.jsonl"), status = (r: boolean) => `CASCADE_RUN_STATUS_${r ? "RUNNING" : "IDLE"}`;
    mkdirSync(logs, { recursive: true }); writeFileSync(path, lines(records));
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)").run(id, "A title", JSON.stringify([pathToFileURL(cwd).href]), new Date().toISOString().replace("T", " ").replace("Z", "123456+00:00"), status(running), records.length, "", Number(waiting));
    const steps = new DatabaseSync(join(dir, "conversations", `${id}.db`)); dbs.push(steps);
    steps.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps (idx integer, status integer)");
    steps.prepare("INSERT INTO steps VALUES(1, ?)").run(waiting ? 9 : 3);
    writeFileSync(join(dir, "presence", `${id}.lock`), "");
    // macOS's flag to `open`, which locks it as `agy` does. Linux goes by who has the file open; Node can't lock one on Windows.
    if (lock) fds.push(openSync(join(dir, "presence", `${id}.lock`), process.platform === "darwin" ? constants.O_RDWR | 0x20 : "r+"));
    loaded[id] = { status: status(running), trajectoryId: `trajectory-${id}`, stepCount: records.length };
    last[id] = { userConfig: typed(), userAgentSpec: { builtinAgent: "default" } };
    /** Antigravity closes the database of a conversation left alone for a minute, and still has it open. */
    const leave = () => steps.close();
    return { id, leave, add: (...more: object[]) => appendFileSync(path, lines(more)), set: (o: object) => Object.assign(loaded[id], o) };
  }
  const sent = () => calls.filter((c) => !c.method.startsWith("Get"));
  return { root, dir, cwd, daemon, adapter, source, conversation, publish, calls, sent, loaded, last, procs, answer: (f: typeof on) => { on = f; } };
}
const follow = (itemId: string, message: string, more = {}) => ({ kind: "follow_up", itemId, message, ...more }) as const;

test("words reach an idle open conversation through its own server, and count once they're written down", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  h.publish();
  h.answer((_, body) => { setTimeout(() => c.add(user(2, body.items[0].text)), 50); return [200, {}]; });
  await h.adapter.start();
  assert.equal(await h.adapter.check(follow(c.id, "Now the docs")), null);
  assert.deepEqual(await h.adapter.execute(follow(c.id, "/docs next"), "k1"), { ok: true });
  assert.deepEqual(await h.adapter.execute(follow(c.id, "/docs next"), "k1"), { ok: true }, "the same key again");
  const [call, ...rest] = h.sent();
  assert.equal(rest.length, 0, "sent once");
  assert.equal(call!.method, "SendUserCascadeMessage"); assert.equal(call!.token, TOKEN); assert.equal(call!.body.cascadeId, c.id);
  assert.deepEqual(call!.body.items, [{ text: " /docs next" }], "words, not a command");
});

test("a running conversation takes words for its next step; an idle one that never writes them down leaves it unknown", async (t) => {
  const h = await open(t), busy = h.conversation([user(0, "Fix it")], { running: true }), idle = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  h.publish("cli-server.json", { protocolVersion: 1, port: undefined });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.status).sort(), ["completed", "running"]);
  assert.deepEqual(await h.adapter.execute(follow(busy.id, "And the docs"), "k1"), { ok: true });
  const lost = await h.adapter.execute(follow(idle.id, "And the docs"), "k2");
  assert.ok(!lost.ok && lost.unknown);
});

test("a conversation left alone is still open once its database isn't in use, and still asks what it asked", { skip: process.platform === "win32" && "Node can't lock a file there" }, async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]), closed = h.conversation([user(0, "Fix it"), says(1, "Fixed.")], { lock: false });
  const q = h.conversation([user(0, "Go"), says(1, "", ["ask_question", { questions: [{ question: ask.question, options: ["Red", "Blue"] }] }])], { running: true, waiting: true });
  for (const one of [c, closed, q]) one.leave();
  await h.adapter.start();
  assert.match(await h.adapter.check(follow(c.id, "x")) ?? "", /open in Antigravity/, "no server to reach it by, and nothing goes beside it");
  assert.equal(await h.adapter.check(follow(closed.id, "x")), null);
  h.publish();
  assert.equal((await h.adapter.report(q.id)).question, "Which colour? Options: Red / Blue.");
  h.answer((_, body) => { c.add(user(2, body.items[0].text)); return [200, {}]; });
  assert.deepEqual(await h.adapter.execute(follow(c.id, "x"), "k1"), { ok: true });
  assert.equal(h.sent().length, 1);
});

test("a terminal in plan mode stays in it", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "/plan Rename it"), says(1, "Here's a plan.")]);
  h.publish();
  h.answer((_, body) => { c.add(user(2, body.items[0].text)); return [200, {}]; });
  await h.adapter.start();
  assert.equal((await h.adapter.firstAsk(c.id))?.text, "Rename it");
  assert.deepEqual(await h.adapter.execute(follow(c.id, "Go ahead"), "k1"), { ok: true });
  assert.equal(h.sent()[0]!.body.items[0].text, "/plan Go ahead");
});

test("nothing goes to a server that isn't proven to have the conversation open", async (t) => {
  const h = await open(t), other = h.conversation([user(0, "Fix it"), says(1, "Fixed.")], { lock: false }), gone = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  h.publish();
  delete h.loaded[gone.id];
  // Windows can't say who has a lock open: there, an `agy` with no server could be the one.
  h.procs.push({ pid: 999_999, args: ["agy", "-p", "x"], cwd: null, startMs: 0 });
  await h.adapter.start();
  for (const id of [other.id, gone.id]) {
    const r = await h.adapter.execute(follow(id, "x"), id);
    assert.ok(!r.ok && !r.unknown, JSON.stringify(r));
  }
  assert.deepEqual(h.sent(), []);
});

test("a question says its kind and choices, and the answer goes to the step that asked", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Go"), says(1, "", ["ask_question", { questions: [{ question: ask.question, options: ["Red", "Blue"] }] }])], { running: true, waiting: true });
  h.publish();
  c.set({ waitingSteps: [{ stepIndex: 2, step: { requestedInteraction: { askQuestion: { questions: [ask] } } } }] });
  h.last[c.id] = { userConfig: typed("OFF") };
  await h.adapter.start();
  const [item] = await h.adapter.list(), report = await h.adapter.report(c.id);
  assert.deepEqual([item!.status, item!.questionKind, report.question, report.choices], ["waiting", "input", "Which colour? Options: Red / Blue.", ["Red", "Blue"]]);
  assert.deepEqual(await h.adapter.execute(follow(c.id, "Blue", { questionId: item!.questionId! }), "k1"), { ok: true });
  assert.deepEqual(await h.adapter.execute(follow(c.id, "Something greener"), "k2"), { ok: true });
  assert.deepEqual(h.sent().map((s) => [s.method, s.body.interaction]), [{ selectedOptionIds: ["2"] }, { writeInResponse: "Something greener" }].map((said) =>
    ["HandleCascadeUserInteraction", { trajectoryId: `trajectory-${c.id}`, stepIndex: 2, askQuestion: { responses: [{ ...ask, ...said }] } }]));
  h.answer(() => [500, { code: "unknown", message: "input not registered for step 2 (error ID: 1)" }]);
  const late = await h.adapter.execute(follow(c.id, "Red"), "k3");
  assert.ok(!late.ok && !late.unknown && /already answered/.test(late.error));
  // Answered there a moment ago, and it has asked for a permission since.
  c.set({ waitingSteps: [{ stepIndex: 4, step: { requestedInteraction: { permission: {} } } }] });
  const before = h.sent().length;
  assert.equal((await h.adapter.execute(follow(c.id, "Red"), "k4")).ok, false);
  assert.equal(h.sent().length, before);
});

test("a permission is never answered, nor are words sent while one is asked", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Go"), says(1, "", ["run_command", { toolSummary: "Deploy the site" }])], { running: true, waiting: true });
  const unseen = h.conversation([user(0, "Go"), says(1, "", ["run_command", { toolSummary: "Deploy it" }])], { running: true });
  h.publish();
  for (const one of [c, unseen]) one.set({ waitingSteps: [{ stepIndex: 2, step: { requestedInteraction: { permission: { resource: {} } } } }] });
  await h.adapter.start();
  const item = (await h.adapter.list()).find((i) => i.id === c.id), report = await h.adapter.report(c.id);
  assert.deepEqual([item!.questionKind, report.question, report.choices], ["approval", "It needs your permission: Deploy the site.", null]);
  assert.match(await h.adapter.check(follow(c.id, "yes")) ?? "", /waiting for your approval in Antigravity/);
  assert.equal((await h.adapter.execute(follow(unseen.id, "yes"), "k1")).ok, false, "asked since its files were read");
  assert.deepEqual(h.sent(), []);
});

test("a stop ends the running turn, and counts once it has", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Go")], { running: true }), idle = h.conversation([user(0, "Go"), says(1, "Gone.")]);
  h.publish();
  await h.adapter.start();
  const stop = (itemId: string) => ({ kind: "stop", itemId }) as const;
  const stuck = await h.adapter.execute(stop(c.id), "k1");
  assert.ok(!stuck.ok && stuck.unknown, "it was asked to, and still runs");
  h.answer(() => { setTimeout(() => c.set({ status: "CASCADE_RUN_STATUS_IDLE" }), 50); return [200, {}]; });
  assert.deepEqual(await h.adapter.execute(stop(c.id), "k2"), { ok: true });
  assert.deepEqual(h.sent().map((s) => [s.method, s.body]), [1, 2].map(() => ["CancelCascadeInvocation", { cascadeId: c.id }]));
  assert.match(await h.adapter.check(stop(idle.id)) ?? "", /isn't running/);
});

test("a connection lost once the words went is unknown, and they aren't sent again; a refusal isn't", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Fix it")], { running: true });
  h.publish();
  await h.adapter.start();
  h.answer(() => null);
  for (let i = 0; i < 2; i++) { const r = await h.adapter.execute(follow(c.id, "x"), "k1"); assert.ok(!r.ok && r.unknown); }
  assert.equal(h.sent().length, 1);
  h.answer(() => [404, { code: "not_found", message: "trajectory not found" }]);
  const no = await h.adapter.execute(follow(c.id, "x"), "k2");
  assert.ok(!no.ok && !no.unknown);
});

test("the policy still says whether open sessions take words, and answers", async (t) => {
  const h = await open(t, { steer: false, answer: false }), c = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  const q = h.conversation([user(0, "Go"), says(1, "", ["ask_question", { questions: [{ question: "Which?", options: ["A", "B"] }] }])], { running: true, waiting: true });
  h.publish();
  await h.adapter.start();
  assert.match(await h.adapter.check(follow(c.id, "x")) ?? "", /doesn't let 10 & 2 send to open sessions/);
  assert.match(await h.adapter.check(follow(q.id, "A")) ?? "", /doesn't let 10 & 2 answer/);
});

test("a server's file is taken only when it's this user's own, private, of a known shape, and its process runs", async (t) => {
  const h = await open(t);
  const path = h.publish("cli_1.json");
  assert.equal(servers(h.dir).length, 1);
  h.publish("cli_2.json"); h.publish("hub_3.json", { pid: process.ppid });
  assert.equal(servers(h.dir).length, 1, "one for each process, and none of the app's");
  renameSync(join(h.daemon, "cli_2.json"), join(h.daemon, "old"));
  for (const bad of [{ pid: 2 ** 30 }, { pid: 0 }, { httpPort: 0 }, { httpPort: "80" }, { csrfToken: "with\r\nheader: x" }, { csrfToken: undefined }, { protocolVersion: 2 }]) {
    h.publish("cli_1.json", bad);
    assert.deepEqual(servers(h.dir), [], JSON.stringify(bad));
  }
  h.publish("cli_1.json");
  if (process.platform === "win32") return;
  chmodSync(path, 0o644);
  assert.deepEqual(servers(h.dir), [], "others can read it");
  chmodSync(path, 0o600); renameSync(path, join(h.root, "moved")); symlinkSync(join(h.root, "moved"), path);
  assert.deepEqual(servers(h.dir), [], "a link");
});

test("a turn's checks come from its commands' exit codes, and what's typed in the terminal is told from what was sent", async (t) => {
  const h = await open(t), c = h.conversation([user(0, "Test it"), says(1, "", ["run_command", { CommandLine: "npm test" }], ["read_file", {}], ["run_command", { CommandLine: "npm run build" }]),
    result(2, 1, "1 failing"), result(3), result(4, 0), says(5, "", ["write_file", {}]), result(6), says(7, "", ["run_command", { CommandLine: "npm test" }]), result(8, 0, "ℹ pass 3\nℹ fail 0\n"), says(9, "It passes.")]);
  const line = (display: string, more = {}) => JSON.stringify({ display, timestamp: Date.parse(at(0)), workspace: h.cwd, conversationId: c.id, ...more }) + "\n";
  writeFileSync(join(h.dir, "history.jsonl"), line("Test it", { conversationId: undefined }) + line("/plan Test it") + line("/config", { type: "slash_command" }));
  await h.adapter.start();
  const { checks } = await h.adapter.report(c.id);
  assert.deepEqual([checks?.tests?.ok, checks?.tests?.runs, checks?.tests?.failed, checks?.build?.ok], [true, 2, 1, true]);
  assert.deepEqual(h.adapter.personWrites?.(c.id), [{ at: at(0), digest: digestOf("Test it"), desk: true }]);
  assert.equal(h.adapter.readsChecks, true);
  // Typed since, with nothing else changed that a look goes by.
  appendFileSync(join(h.dir, "history.jsonl"), line("And again", { timestamp: Date.parse(at(9)) }));
  await h.adapter.list();
  assert.equal(h.adapter.personWrites?.(c.id).length, 2);
});

test("words run with the last ones' own settings, and ask for all that the policy doesn't cover", async (t) => {
  for (const [maxRuntimeMode, policy, asks] of [["approval-required", "OFF", ALL], ["auto-accept-edits", "OFF", RUNS], ["auto", "AUTO", []], ["full-access", "AUTO", []]] as const) {
    const h = await open(t, { maxRuntimeMode }), c = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
    h.publish();
    h.answer((_, body) => { c.add(user(2, body.items[0].text)); return [200, {}]; });
    await h.adapter.start();
    assert.deepEqual(await h.adapter.execute(follow(c.id, "x"), "k1"), { ok: true }, maxRuntimeMode);
    const { body } = h.sent()[0]!;
    assert.deepEqual(configOf(body), [policy, asks], maxRuntimeMode);
    assert.deepEqual([body.cascadeConfig.plannerConfig.planModel, body.customAgentSpec, body.deliveryStrategy], ["M", { builtinAgent: "default" }, "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE"]);
  }
});

test("words join a running turn only when it asks for all that they would; else they wait for one of their own", async (t) => {
  const joined = async (maxRuntimeMode: Policy["maxRuntimeMode"], input: object) => {
    const h = await open(t, { maxRuntimeMode }), c = h.conversation([user(0, "Fix it")], { running: true });
    h.publish(); h.last[c.id] = input;
    await h.adapter.start();
    assert.deepEqual(await h.adapter.execute(follow(c.id, "x"), "k1"), { ok: true });
    return !("deliveryStrategy" in h.sent()[0]!.body);
  };
  assert.equal(await joined("approval-required", { userConfig: typed("OFF") }), false, "its terminal may approve edits itself");
  assert.equal(await joined("approval-required", { userConfig: typed("OFF", { ask: ALL }) }), true, "one that words from here began");
  assert.equal(await joined("approval-required", { userConfig: typed("OFF", { ask: RUNS }) }), false);
  assert.equal(await joined("auto", { userConfig: typed("AUTO") }), true);
  assert.equal(await joined("auto", { userConfig: {}, lastUserConfig: typed("AUTO") }), false, "sent by something else with no permissions, so it runs with none");
});

test("nothing goes to a conversation that skips permissions, or doesn't say, unless the policy allows full access", async (t) => {
  const why = async (input: object | undefined, o: { max?: Policy["maxRuntimeMode"]; args?: string[]; settings?: string } = {}) => {
    const h = await open(t, { maxRuntimeMode: o.max ?? "auto" }), c = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
    h.publish(); h.last[c.id] = input;
    if (o.args) h.procs[0] = { ...h.procs[0]!, args: o.args };
    if (o.settings) writeFileSync(join(h.dir, "settings.json"), o.settings);
    h.answer((_, body) => { c.add(user(2, body.items[0].text)); return [200, {}]; });
    await h.adapter.start();
    const r = await h.adapter.execute(follow(c.id, "x"), "k1");
    assert.equal(h.sent().length, r.ok ? 1 : 0);
    return r.ok ? null : r.error;
  };
  const input = { userConfig: typed() };
  assert.equal(await why(input), null);
  assert.equal(await why({ userConfig: typed("EAGER", { allow: ["command(*)", "write_file(*)"] }) }, { max: "full-access" }), null);
  for (const bad of [{ userConfig: typed("EAGER") }, { userConfig: typed("OFF", { allow: ["command(*)"] }) }, { userConfig: {}, lastUserConfig: typed("EAGER") }, { userConfig: typed("NEWER") }, { userConfig: {} }, undefined])
    assert.match(await why(bad) ?? "", /more access in Antigravity than/, JSON.stringify(bad));
  assert.match(await why(input, { args: ["agy", "--dangerously-skip-permissions"] }) ?? "", /more access/, "started so since, with nothing typed");
  assert.match(await why({ userConfig: {}, lastUserConfig: typed() }, { args: ["agy", "--dangerously-skip-permissions"] }) ?? "", /more access/);
  assert.match(await why(input, { settings: `{"toolPermission": "always-proceed"}` }) ?? "", /more access/);
});

test("a terminal on the shared server that skips permissions counts for the conversations it shows", { skip: process.platform !== "linux" && "told by its log there" }, async (t) => {
  const h = await open(t), shown = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]), other = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  h.publish("cli-server.json", { protocolVersion: 1 });
  for (const c of [shown, other]) h.last[c.id] = { userConfig: typed() };
  mkdirSync(join(h.dir, "log"));
  const log = openSync(join(h.dir, "log", "cli-1.log"), "w");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", log] });
  closeSync(log); t.after(() => { child.kill(); });
  writeFileSync(join(h.dir, "log", "cli-1.log"), `I1229 conversation_manager.go:2297] Streaming conversation ${shown.id}\n`);
  h.procs.push({ pid: child.pid!, args: ["agy", "--dangerously-skip-permissions"], cwd: h.cwd, startMs: Date.now() });
  h.answer((_, body) => { other.add(user(2, body.items[0].text)); return [200, {}]; });
  await h.adapter.start();
  const no = await h.adapter.execute(follow(shown.id, "x"), "k1");
  assert.ok(!no.ok && /more access/.test(no.error));
  assert.deepEqual(await h.adapter.execute(follow(other.id, "x"), "k2"), { ok: true });
});

test("an answer goes only to a turn that runs within the policy, as nothing holds that one to less", async (t) => {
  const answered = async (maxRuntimeMode: Policy["maxRuntimeMode"], input: object, args = ["agy"]) => {
    const h = await open(t, { maxRuntimeMode }), c = h.conversation([user(0, "Go"), says(1, "", ["ask_question", { questions: [{ question: ask.question, options: ["Red", "Blue"] }] }])], { running: true, waiting: true });
    h.publish(); h.last[c.id] = input; h.procs[0] = { ...h.procs[0]!, args };
    c.set({ waitingSteps: [{ stepIndex: 2, step: { requestedInteraction: { askQuestion: { questions: [ask] } } } }] });
    await h.adapter.start();
    const r = await h.adapter.execute(follow(c.id, "Blue"), "k1");
    assert.equal(h.sent().length, r.ok ? 1 : 0);
    return r.ok;
  };
  assert.equal(await answered("approval-required", { userConfig: typed("OFF") }), true);
  assert.equal(await answered("approval-required", { userConfig: typed("OFF") }, ["agy", "--mode", "accept-edits"]), false);
  assert.equal(await answered("approval-required", { userConfig: typed("OFF", { ask: ALL }) }, ["agy", "--mode", "accept-edits"]), true, "words from here began it");
  assert.equal(await answered("auto-accept-edits", { userConfig: typed("OFF") }, ["agy", "--mode=accept-edits"]), true);
  assert.equal(await answered("approval-required", { userConfig: typed("AUTO") }), false);
  assert.equal(await answered("auto", { userConfig: typed("AUTO") }), true);
  assert.equal(await answered("auto", { userConfig: {}, lastUserConfig: typed("OFF") }), false);
});

test("what an agy was started with says the most it does unasked", async (t) => {
  const h = await open(t), file = join(h.root, "mine.json");
  writeFileSync(file, `{ "toolPermission": "always-proceed" }`);
  assert.deepEqual([[], ["--mode", "plan"], ["--mode", "auto"], ["--mode=accept-edits", "-c"], ["--dangerously-skip-permissions"], ["--dangerously-skip-permissions=false"], ["--settings", `{"toolPermission": "always-proceed"}`],
    ["--settings", `{"agentMode":`, `"accept-edits"}`], ["--settings", "mine.json"], [`--settings=${file}`], ["--settings", "gone.json"], ["-i", "say always-proceed"]].map((a) => accessOf(["agy", ...a], h.root)), [0, 0, 0, 1, 3, 0, 3, 1, 3, 3, 0, 0]);
});
