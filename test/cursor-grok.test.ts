// Grok Build, which Cursor became, in the Cursor adapter: its sessions on disk, and the service each of its windows runs
// (fixtures/cursor/host.ts, answering on a real socket as 2.0.31 does). No real Grok, no model, no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { grokArgs, grokMode, parseGrokModels } from "../src/cursor/grok.ts";
import { askedOf, call, Hosts, refusal } from "../src/cursor/host.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import type { Policy } from "../src/policy.ts";
import { FakeHost, type FakeTurn } from "./fixtures/cursor/host.ts";
import { cursorStore, grokSession } from "./fixtures/cursor/store.mjs";
import { nodeCommand, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, check: () => boolean | Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms * SLOW; Date.now() < end; await pause(20)) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
}
const fixture = (f: string) => resolve(import.meta.dirname, "fixtures", "cursor", f);
const T = Date.now() - 60_000, done = (id: string, ask: string, says: string, more: Partial<FakeTurn> = {}): FakeTurn => ({ id, ask, at: T, says, run: "completed", ended: T + 1000, ...more });
const build: LaunchProfile = { name: "Build", runtimeMode: "full-access", workspace: "root", interactionMode: "default" };

async function harness(t: TestContext, over: Partial<Policy> = {}, o: { window?: boolean; cursor?: boolean; timeout?: number } = {}) {
  // Short: a socket's path has a limit, which a Mac's own temporary folder nearly fills.
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "sy-grok-"))), home = join(root, "g"), cwd = join(root, "project"), config = join(root, "cursor"), log = join(root, "grok.jsonl");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(join(home, "agent-host", "sessions"), { recursive: true }); mkdirSync(config);
  const host = o.window === false ? null : await new FakeHost(home).start();
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work", "stop"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, cursor: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over };
  process.env.FAKE_GROK_LOG = log;
  const adapter = new CursorAdapter({ policy, db: join(root, "c.db"), stateDir: join(root, "state"), configDir: config, dataDir: config, grokHome: home, grokCommand: nodeCommand(fixture("grok.mjs")),
    cursorCommand: nodeCommand(o.cursor ? fixture("cursor.mjs") : "none"), entryScript: fixture("turn.ts"), log: () => {}, readCacheMs: 0, readModels: false, acceptanceTimeoutMs: o.timeout ?? 8000 * SLOW });
  const all = [adapter];
  t.after(async () => { for (const a of all) await a.close(); await host?.stop(); for (const k of ["FAKE_GROK_LOG", "FAKE_GROK_OPEN"]) delete process.env[k]; removeDir(root); });
  const runs = () => { try { return readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  const item = async (id: string) => (await adapter.list()).find((i) => i.id === id);
  let n = 0;
  const act = (action: Action, key = `k${n++}`) => adapter.execute(action, key);
  return { root, home, store: join(home, "agent-host"), cwd, config, host: host!, adapter, all, runs, item, act, say: (id: string, message: string, more: object = {}, key?: string) => act({ kind: "follow_up", itemId: id, message, ...more }, key) };
}

test("sessions are read from disk in both layouts, with their replies, checks and plan; a layout that isn't known isn't guessed at", async (t) => {
  const h = await harness(t, {}, { window: false });
  const turns = [done("u1", "Run the tests", "They pass.", { shell: [{ command: "npm test", output: "ok" }] }), { ...done("u2", "And now?", "One fails.", { shell: [{ command: "npm test", exit: 1, output: "no" }] }), at: T + 5000, ended: T + 6000 }];
  for (const layout of [1, 2]) {
    const id = randomUUID(); grokSession(h.store, id, h.cwd, turns, { layout, title: `Layout ${layout}` });
    if (layout === 1) await h.adapter.start();
    const item = await h.item(id), r = await h.adapter.report(id);
    assert.equal(item?.title, `Layout ${layout}`); assert.equal(item?.status, "completed"); assert.equal(item?.group, "project"); assert.equal(item?.lastRunAt, new Date(T + 6000).toISOString());
    assert.equal(r.text, "One fails."); assert.equal(r.checks?.tests?.ok, false); assert.equal(r.earlier?.length, 1);
    assert.deepEqual((await h.adapter.replies(id)).map((x) => [x.prompt, x.text]), [["And now?", "One fails."], ["Run the tests", "They pass."]]);
    assert.equal((await h.adapter.firstAsk(id))?.text, "Run the tests");
  }
  const odd = randomUUID(), plan = randomUUID(), hidden = randomUUID(), gone = randomUUID();
  grokSession(h.store, odd, h.cwd, turns, { manifest: 3 });
  grokSession(h.store, plan, h.cwd, [done("p1", "Plan it", "", { plan: "# The plan" })]);
  grokSession(h.store, hidden, "/somewhere/else", turns); grokSession(h.store, gone, h.cwd, turns, { archived: true });
  for (const id of [odd, hidden, gone]) assert.equal(await h.item(id), undefined);
  assert.equal((await h.adapter.report(plan)).text, "# The plan");
});

test("words to an idle session are its next message, shown in its window, and sent once", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  assert.equal((await h.item(id))?.status, "completed");
  assert.deepEqual(await h.say(id, "Two \"quoted\"\nlines", {}, "same"), { ok: true });
  assert.deepEqual(h.host.sessions.get(id)!.turns.map((x) => x.ask), ["One", "Two \"quoted\"\nlines"]);
  assert.equal((await h.item(id))?.status, "running");
  h.host.end(id, "Second.");
  assert.equal((await h.adapter.report(id)).text, "Second.");
  assert.deepEqual(await h.say(id, "Two \"quoted\"\nlines", {}, "same"), { ok: true });
  assert.equal(h.host.asked.filter((a) => a.method === "SendMessage").length, 1);
});

test("words to a working session are steered into its turn; behind one long step they're taken back and queued, never twice", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  const turn = h.host.begin(id, "Long work");
  assert.deepEqual(await h.say(id, "This way"), { ok: true });
  assert.equal(h.host.sessions.get(id)!.run, turn, "the same turn goes on");
  assert.ok(!h.host.asked.some((a) => a.method === "SendMessage"));
  h.host.steps = false;
  const sending = h.say(id, "When you're done");
  assert.deepEqual(await sending, { ok: true });
  const s = h.host.sessions.get(id)!;
  assert.deepEqual(s.queue.map((q) => q.text), ["When you're done"]); assert.equal(s.injected.size, 0, "the steer was taken back");
  h.host.end(id);
  await until("its turn", () => s.turns.some((x) => x.ask === "When you're done"));
  assert.equal(s.turns.filter((x) => x.ask === "When you're done").length, 1);
});

test("the agent's own question is seen and answered, by an option, in free words, and only the one that's named", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  h.host.begin(id, "Ask me"); h.host.question(id);
  const item = await h.item(id), report = await h.adapter.report(id);
  assert.deepEqual([item?.status, item?.pendingQuestion, item?.questionKind], ["waiting", true, "input"]);
  assert.equal(report.question, "Which one?"); assert.deepEqual(report.choices, ["Alpha", "Beta"]);
  const wrong = await h.say(id, "Beta", { questionId: "0123456789abcdef" });
  assert.equal(wrong.ok, false); assert.equal(h.host.sessions.get(id)!.waits.length, 1);
  assert.deepEqual(await h.say(id, "Beta", { questionId: item!.questionId! }), { ok: true });
  const answers = () => h.host.asked.filter((a) => a.method === "RespondToInteraction").map((a) => a.body.interactionResponse.askQuestionInteractionResponse.result.success.answers);
  assert.deepEqual(answers().at(-1), [{ questionId: "q1", selectedOptionIds: ["b"] }]);
  // Answered already: the words don't go in as a message instead.
  const late = await h.say(id, "Beta", { questionId: item!.questionId! });
  assert.equal(late.ok, false); assert.ok(!h.host.asked.some((a) => /^Send/.test(a.method)));
  h.host.question(id, [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }, { id: "q2", prompt: "Which of these?", allowMultiple: true, options: [{ id: "x", label: "Red" }, { id: "y", label: "Blue" }] }]);
  assert.deepEqual(await h.say(id, "red and blue", { questionId: (await h.item(id))!.questionId! }), { ok: true });
  assert.deepEqual(answers().at(-1), [{ questionId: "q1", selectedOptionIds: [], freeformText: "red and blue" }, { questionId: "q2", selectedOptionIds: ["x", "y"] }]);
});

test("a permission, a plan, a form or a settings card is never answered, whatever the words", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  const kinds = [{ execApproval: { operation: { shell: { command: "rm -rf x" } } } }, { interactionQuery: { createPlanRequestQuery: {} } }, { interactionQuery: { switchModeRequestQuery: {} } }, { mcpElicitation: { message: "Your name?" } }, { workspaceHookApproval: {} },
    { interactionQuery: { askQuestionInteractionQuery: { args: { questions: [{ id: "q", prompt: "Allow?", options: [{ id: "y", label: "Yes" }] }] }, settingApproval: {} } } }];
  for (const kind of kinds) {
    h.host.begin(id, "Do it"); h.host.wait(id, kind);
    const item = await h.item(id);
    assert.deepEqual([item?.status, item?.questionKind], ["waiting", "approval"], JSON.stringify(kind));
    assert.equal((await h.adapter.report(id)).choices, null);
    for (const words of ["yes", "Yes", "1"]) for (const more of [{}, { questionId: item!.questionId! }]) assert.match((await h.say(id, words, more) as any).error, /permission in Grok Build/);
    h.host.end(id);
  }
  assert.deepEqual(h.host.asked, [], "nothing was sent to it");
});

test("in a turn 10 & 2 started, whose permissions its window doesn't show, each is refused and the agent's question left", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  assert.deepEqual(await h.say(id, "Tidy up"), { ok: true });
  const said = () => h.host.asked.filter((a) => a.method === "RespondToInteraction").map((a) => a.body);
  h.host.wait(id, { execApproval: { operation: { shell: { command: "rm -rf x" } } } });
  await until("the refusal", () => said().length === 1);
  assert.equal(said()[0].execApproval.approved, false);
  h.host.question(id); await pause(300);
  assert.equal(said().length, 1); assert.equal((await h.item(id))?.questionKind, "input");
  // One it doesn't know: the turn is stopped rather than left waiting for good.
  h.host.wait(id, { somethingNew: {} });
  await until("the turn to stop", () => h.host.asked.some((a) => a.method === "InterruptTurn"));
  // In a turn of the user's own, all is theirs.
  h.host.begin(id, "Typed"); h.host.wait(id, { execApproval: {} }); await pause(300);
  assert.equal(said().length, 1);
  assert.equal(refusal({ somethingNew: {} }), null);
  for (const i of [{ execApproval: {} }, { workspaceHookApproval: {} }, { mcpElicitation: {} }, { interactionQuery: { switchModeRequestQuery: {} } }, { interactionQuery: { webFetchRequestQuery: {} } }]) assert.doesNotMatch(JSON.stringify(refusal(i)), /"approved":(?:true|\{)|accept/i);
});

test("it stays with a turn that isn't told of at once, tries a refusal again, and finds a turn whose answer was lost", async (t) => {
  const h = await harness(t, {}, { timeout: 1500 }), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  const refused = () => h.host.sessions.get(id)!.waits.length === 0;
  // Queued behind the user's turn, then for a while neither queued nor running.
  h.host.steps = false; h.host.gapMs = 1500; h.host.begin(id, "Long");
  assert.deepEqual(await h.say(id, "After that"), { ok: true });
  h.host.end(id); await until("its turn", () => h.host.sessions.get(id)!.run !== null);
  await pause(1200); h.host.failing = 1; h.host.wait(id, { execApproval: {} });
  await until("the refusal", refused);
  h.host.end(id);
  // The words went, but not the word that they did.
  h.host.loses.add("SendMessage");
  assert.deepEqual(await h.say(id, "Lost?"), { ok: true });
  h.host.wait(id, { execApproval: {} }); await until("the refusal", refused);
  h.host.end(id); h.host.loses.clear();
  // A turn of their own, it says, that never comes.
  h.host.drops = true;
  assert.equal((await h.say(id, "Never comes") as any).unknown, true); h.host.drops = false;
  // Nothing says they went: not a success.
  for (const [method, run] of [["SendMessage", false], ["SendAction", true]] as const) {
    if (run) h.host.begin(id, "Long");
    h.host.empty.add(method);
    assert.equal((await h.say(id, `Empty ${method}`) as any).unknown, true); h.host.empty.clear();
  }
});

test("what a message starts in a window with more access is held to the ceiling, and isn't put into a turn with more", async (t) => {
  const h = await harness(t, { maxRuntimeMode: "approval-required" }), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  assert.deepEqual(await h.say(id, "Look"), { ok: true });
  const sent = () => h.host.asked.filter((a) => /^Send/.test(a.method)), tools = (n: number) => sent()[n]!.body.turnOptions?.allowedTools;
  assert.ok(tools(0).includes("read_tool_call") && tools(0).includes("ask_question_tool_call"));
  assert.ok(!tools(0).some((x: string) => /shell|edit|delete|task|mcp|execute|switch/.test(x)));
  assert.deepEqual(await h.say(id, "And this"), { ok: true });
  assert.deepEqual(sent().map((a) => a.method), ["SendMessage", "SendMessage"]); assert.deepEqual(tools(1), tools(0));
  // One set to ask has no more than that: steered as ever, its tools its own.
  writeFileSync(join(h.home, "config.toml"), '[ui]\npermission_mode = "ask"\n');
  assert.deepEqual(await h.say(id, "Steer"), { ok: true });
  assert.equal(sent()[2]!.method, "SendAction");
});

test("nothing is queued behind a `grok -p` run, which would end and drop it", async (t) => {
  const h = await harness(t, {}, { timeout: 1200 }), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  rmSync(`${h.host.socket}.ho`);
  await h.adapter.start();
  h.host.begin(id, "Long work");
  assert.deepEqual(await h.say(id, "This way"), { ok: true });
  h.host.steps = false;
  const no = await h.say(id, "Too late");
  assert.equal(no.ok, false); assert.match((no as any).error, /nothing was sent/); assert.ok(!(no as any).unknown);
  const s = h.host.sessions.get(id)!;
  assert.deepEqual([s.queue.length, s.injected.size], [0, 0]); assert.ok(!h.host.asked.some((a) => a.method === "SendMessage"));
});

test("several may be picked where that's asked, one of them with a comma in its name", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start(); h.host.begin(id, "Ask");
  h.host.question(id, [{ id: "q", prompt: "Which?", allowMultiple: true, options: [{ id: "a", label: "Lint, format" }, { id: "b", label: "Tests" }, { id: "c", label: "Docs" }] }]);
  assert.deepEqual(await h.say(id, "Lint, format and Tests", { questionId: (await h.item(id))!.questionId! }), { ok: true });
  assert.deepEqual(h.host.asked.at(-1)!.body.interactionResponse.askQuestionInteractionResponse.result.success.answers[0].selectedOptionIds, ["a", "b"]);
});

test("odd records leave the rest as they are, and a look that's overtaken changes nothing", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]), odd = randomUUID();
  grokSession(h.store, odd, h.cwd, [done("u1", "Odd", "x")]);
  writeFileSync(join(h.store, "sessions", odd, "meta.json"), JSON.stringify({ workspacePaths: [h.cwd], createdAtMs: 1e17, updatedAtMs: 1e17 }));
  (h.host.sessions as Map<any, any>).set(null, { run: "x", waits: [], queue: [] });
  await h.adapter.start();
  assert.ok(await h.item(id));
  h.host.sessions.delete(null as any);
  const hosts = new Hosts(h.home), turn = h.host.begin(id, "Work"), slow = hosts.look();
  await hosts.look(); assert.equal(hosts.active.get(id)?.turnId, turn);
  h.host.end(id); await hosts.look(); await slow;
  assert.equal(hosts.active.size, 0);
});

test("a run of the user's own is stopped, and nothing else is", async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  assert.equal((await h.act({ kind: "stop", itemId: id })).ok, false);
  const turnId = h.host.begin(id, "Long work");
  assert.deepEqual(await h.act({ kind: "stop", itemId: id }), { ok: true });
  assert.deepEqual(h.host.asked.map((a) => [a.method, a.body.turnId]), [["InterruptTurn", turnId]]);
  assert.equal((await h.item(id))?.status, "cancelled");
});

test("a window that takes words and says nothing: unknown, and never sent again", async (t) => {
  const h = await harness(t, {}, { timeout: 1500 }), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  const held = { socket: h.host.socket, status: "idle", turnId: null, asked: null } as const;
  h.host.mute = true;
  const hosts = new Hosts(h.home, 300);
  assert.deepEqual(await hosts.send(held, id, "Hello?", 600), { said: "unknown", own: null });
  assert.equal(h.host.asked.filter((a) => a.method === "SendMessage").length, 1);
  // And one that doesn't answer isn't taken for closed: another run on it is what Grok would refuse.
  assert.match((await h.say(id, "Hello?") as any).error, /isn't answering/);
  assert.deepEqual(h.runs(), []);
});

test("only a socket that's this user's alone is spoken to", { skip: WINDOWS && "a pipe has no such modes" }, async (t) => {
  const h = await harness(t), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  chmodSync(h.host.socket, 0o666);
  h.host.begin(id, "Work");
  await h.adapter.start();
  assert.notEqual((await h.item(id))?.status, "running");
  // It's there, though: not taken for closed, which would have a second writer on it.
  assert.match((await h.say(id, "x") as any).error, /isn't answering/); assert.deepEqual(h.runs(), []);
  assert.equal((await call(h.host.socket, "ListSessions", {}, 500)).ok, false);
});

test("the policy holds: no steering, no answering", async (t) => {
  const h = await harness(t, { steer: false, answer: false }), id = h.host.add(h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  assert.match((await h.say(id, "x") as any).error, /doesn't let 10 & 2 send/);
  h.host.begin(id, "Ask"); h.host.question(id);
  assert.match((await h.say(id, "Beta", { questionId: (await h.item(id))!.questionId! }) as any).error, /doesn't let 10 & 2 answer/);
  assert.deepEqual(h.host.asked, []);
});

test("a closed session goes on in `grok -p`, with the least of what's allowed and what it had; new work starts there too", async (t) => {
  const h = await harness(t, { maxRuntimeMode: "approval-required" }, { window: false }), id = randomUUID(), turns = [done("u1", "One", "First.")];
  grokSession(h.store, id, h.cwd, turns); mkdirSync(join(h.store, "kept")); writeFileSync(join(h.store, "kept", `${id}.json`), JSON.stringify(turns));
  await h.adapter.start();
  assert.deepEqual(await h.say(id, "Two"), { ok: true });
  assert.deepEqual(h.runs()[0], { args: ["-p", "--output-format", "stream-json", "--resume", id, "--permission-mode", "default", "--deny", "Bash", "--deny", "Edit"], cwd: h.cwd, words: "Two" });
  const made = await h.act({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "New", profile: { ...build, runtimeMode: "approval-required", interactionMode: "plan" } });
  assert.equal(made.ok, true);
  assert.deepEqual(h.runs()[1].args.slice(3, 9), ["--session-id", (made as any).itemId, "--permission-mode", "plan", "--deny", "Bash"]);
  await until("it to be listed", async () => (await h.item((made as any).itemId))?.status === "completed");
  await until("the first to end", async () => (await h.adapter.check({ kind: "follow_up", itemId: id, message: "Three" })) === null);
  // Open in a window that came since: Grok says so before anything goes.
  process.env.FAKE_GROK_OPEN = "1";
  const no = await h.say(id, "Three");
  assert.equal(no.ok, false); assert.ok(!(no as any).unknown);
});

test("an old Cursor chat goes on in Grok Build once that's what is here, and is one session", async (t) => {
  const h = await harness(t, {}, { window: false }), id = randomUUID(), dir = join(h.config, "chats", bucketOf(h.cwd), id), path = transcriptPaths(h.config, h.cwd, id)[0]!;
  mkdirSync(dir, { recursive: true }); mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: T, updatedAtMs: T + 1000, hasConversation: true, title: "Old", cwd: h.cwd }));
  writeFileSync(path, [{ role: "user", message: { content: [{ type: "text", text: "<user_query>\nBefore\n</user_query>" }] } }, { role: "assistant", message: { content: [{ type: "text", text: "Then." }] } }, { type: "turn_ended", status: "success" }].map((l) => JSON.stringify(l) + "\n").join(""));
  mkdirSync(join(h.store, "kept")); writeFileSync(join(h.store, "kept", `${id}.json`), JSON.stringify([done("u1", "Before", "Then.")]));
  await h.adapter.start();
  assert.equal((await h.item(id))?.title, "Old");
  assert.deepEqual(await h.say(id, "After"), { ok: true });
  await until("Grok's copy", async () => (await h.adapter.report(id)).text === "ACK After");
  assert.equal((await h.adapter.list()).filter((i) => i.id === id).length, 1);
  assert.deepEqual((await h.adapter.replies(id)).map((r) => r.prompt), ["After", "Before"]);
  // The same words as before aren't taken for these, when Grok took none.
  process.env.FAKE_GROK_OPEN = "1";
  assert.equal((await h.say(id, "After")).ok, false);
  // Put away in Grok, it isn't back as Cursor left it.
  grokSession(h.store, id, h.cwd, [done("u1", "Before", "Then.", { ended: Date.now() })], { archived: true });
  assert.equal(await h.item(id), undefined);
});

test("Cursor's own CLI runs new work until someone switches", async (t) => {
  const h = await harness(t, {}, { window: false, cursor: true });
  grokSession(h.store, randomUUID(), h.cwd, [done("u1", "One", "First.")]);
  await h.adapter.start();
  const start = () => h.act({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "New", profile: build });
  assert.equal((await start()).ok, true); assert.equal(h.runs().length, 0);
  writeFileSync(join(h.config, "grok-switch.json"), JSON.stringify({ schema: 1, state: "active" }));
  assert.equal((await start()).ok, true); assert.equal(h.runs().length, 1);
});

test("a question open in Cursor's own terminal is seen, and said to be for the user to answer there", async (t) => {
  const h = await harness(t, {}, { window: false, cursor: true }), id = randomUUID(), dir = join(h.config, "chats", bucketOf(h.cwd), id), path = transcriptPaths(h.config, h.cwd, id)[0]!;
  mkdirSync(dir, { recursive: true }); mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: T, updatedAtMs: Date.now(), hasConversation: true, cwd: h.cwd }));
  writeFileSync(path, JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "Ask me" }] } }) + "\n");
  const asking = { id: "call-1\nfc_0", name: "AskQuestion", args: { questions: [{ id: "q", prompt: "Red or blue?", options: [] }] } }, turn = [{ id: "u1", ask: "Ask me", at: T, run: "running" }];
  const store = (o: object) => cursorStore(dir, turn, o);
  store({ pending: [asking] });
  const adapter = new CursorAdapter({ ...(h.adapter as any).opts, db: join(h.root, "d.db"), openChats: () => new Set([id]) });
  h.all.push(adapter);
  await adapter.start();
  const item = async () => (await adapter.list()).find((i) => i.id === id)!;
  assert.deepEqual([(await item()).status, (await item()).questionKind, (await adapter.report(id)).question], ["waiting", "input", "Red or blue?"]);
  const say = (more: object, key: string) => adapter.execute({ kind: "follow_up", itemId: id, message: "Red", ...more }, key);
  assert.match((await say({}, "a") as any).error, /only from the keyboard/);
  assert.match((await say({ questionId: (await item()).questionId! }, "b") as any).error, /only from the keyboard/);
  // Closed there; and a command that's running, or waits for permission, isn't a question.
  store({ pending: [asking], closed: [asking.id] }); assert.equal((await item()).status, "running");
  store({ pending: [{ id: "c", name: "Shell", args: { command: "ls" } }] }); assert.equal((await item()).status, "running");
});

test("what a run may do, its models, and what a settings card is", (t) => {
  const mode = (m: LaunchProfile["runtimeMode"]) => grokArgs({ id: "i", resume: true, mode: m }).slice(5).join(" ");
  assert.equal(mode("approval-required"), "--permission-mode default --deny Bash --deny Edit"); assert.equal(mode("auto-accept-edits"), "--permission-mode acceptEdits --allow Edit(./**)");
  assert.equal(mode("auto"), "--permission-mode auto"); assert.equal(mode("full-access"), "--permission-mode bypassPermissions");
  const dir = mkdtempSync(join(tmpdir(), "sy-mode-")); t.after(() => removeDir(dir));
  for (const [text, is] of [['[other]\npermission_mode = "always-approve"\n[ui]\npermission_mode = "ask"', "approval-required"], ['ui.permission_mode = "ask"', "approval-required"], ['ui = { permission_mode = "auto" }', "approval-required"], ['[ui]\n"permission_mode" = "ask"', "approval-required"], ['[other]\npermission_mode = "always-approve"', "auto"], ["", "auto"], ['[ui]\npermission_mode = "always-approve"', "full-access"], ["[ui]\npermission_mode = 'acceptEdits' # mine", "auto-accept-edits"]] as const) { writeFileSync(join(dir, "config.toml"), text); assert.equal(grokMode(dir), is); }
  assert.deepEqual(parseGrokModels("Default model: a\n\nAvailable models:\n  * grok-4.6 (default)\n  - composer-2.5-fast - Composer 2.5 Fast\n\nTip: x"), [{ id: "grok-4.6", name: "grok-4.6" }, { id: "composer-2.5-fast", name: "Composer 2.5 Fast" }]);
  assert.equal(askedOf("s", { interactionId: "i", interactionQuery: { askQuestionInteractionQuery: { args: { questions: [{ id: "q", prompt: "?" }] }, adminSettingApproval: {} } } }).questions.length, 0);
  assert.ok(existsSync(fixture("grok.mjs")));
});
