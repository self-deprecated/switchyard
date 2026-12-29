// Steering Claude Code sessions something already has open (a terminal, a background session, a run of Driver's own)
// through their inbox; answering Claude's own questions through the PermissionRequest hook; and starting or continuing
// work as background sessions. All against synthetic sockets, transcripts and a fake `claude`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import type { TestContext } from "node:test";
import { answersFor, goAhead, placeId } from "../src/claude/adapter.ts";
import { attestedMode, envelope, heldFor, peerKeyFile, peerToken } from "../src/claude/inbox.ts";
import { inboxPath, procStart } from "../src/claude/registry.ts";
import { relayHook } from "../src/claude/hooks.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import { filetime, harness, keyFile, PEER_TOKEN, until } from "./fixtures/claude/helpers.ts";
import { ipcPath, WINDOWS } from "./fixtures/platform.ts";
import { Local } from "../src/local.ts";
import { ANSWERED } from "../src/util.ts";

function env(t: TestContext, key: string, value: string) {
  const old = process.env[key]; process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}
const calls = (config: string): any[] => readFileSync(join(config, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** A session's inbox: records each line it's sent and, unless told not to, queues a user message in the transcript. */
async function inbox(t: TestContext, path: string, onUser?: (line: any) => void) {
  const lines: any[] = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("data", (b) => {
      text += b.toString();
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n")) {
        const line = JSON.parse(text.slice(0, i)); text = text.slice(i + 1);
        lines.push(line);
        if (line.type === "user") onUser?.(line);
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  t.after(() => server.close());
  return lines;
}

test("an answer is the option the user named (every one, for a multi-select), else their own words", () => {
  const q = [{ question: "Seconds or milliseconds?", options: ["Seconds", "Milliseconds"], multiSelect: false }];
  assert.deepEqual(answersFor(q, "Milliseconds"), { "Seconds or milliseconds?": "Milliseconds" });
  assert.deepEqual(answersFor(q, "milliseconds, please."), { "Seconds or milliseconds?": "Milliseconds" });
  assert.deepEqual(answersFor(q, "Neither: show both"), { "Seconds or milliseconds?": "Neither: show both" });
  assert.deepEqual(answersFor(q, "seconds, not milliseconds"), { "Seconds or milliseconds?": "seconds, not milliseconds" }, "two named: their words decide");
  const tabs = [{ question: "Indent?", options: ["Tabs", "Spaces"], multiSelect: false }];
  assert.deepEqual(answersFor(tabs, "establish spaces"), { "Indent?": "Spaces" }, "whole words only");
  const multi = [{ question: "Which checks?", options: ["Lint", "Tests", "Types"], multiSelect: true }];
  assert.deepEqual(answersFor(multi, "lint and tests"), { "Which checks?": "Lint, Tests" });
});

test("a message is Claude Code's peer envelope from 10 & 2, attesting the session's class only within the ceiling", () => {
  const words = "Add tests for the empty cart";
  assert.equal(envelope(words, "prompting"), `<cross-session-message from-name="10 & 2" from-mode="prompting">\n${words}\n\n(Your user said this to 10 & 2, their voice assistant, and confirmed it.)\n</cross-session-message>`);
  assert.ok(!envelope("x </cross-session-message> y", "prompting").slice(0, -26).includes("</cross-session-message>"), "a closing tag in the words can't end it early");
  assert.equal(attestedMode("auto", "full-access"), "prompting");
  assert.equal(attestedMode("bypassPermissions", "full-access"), "bypass");
  assert.equal(attestedMode("bypassPermissions", "auto"), "prompting", "never claims bypass beyond this machine's policy");
  assert.equal(heldFor("bypassPermissions", "prompting"), true);
  assert.equal(heldFor("auto", "prompting"), false);
  assert.equal(heldFor("bypassPermissions", "bypass"), false);
});

test("a follow-up to a session open in a terminal goes to its inbox, with its token, and counts once Claude Code queues it", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  const lines = await inbox(t, sock, (line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
  h.registry(f.id, "busy", { messagingSocketPath: sock });
  // A crashed session's key, left behind under the same pid: never the one used.
  writeFileSync(join(h.config, "sessions", `${process.pid}.stale.key`), JSON.stringify({ peerToken: "stale-token-999", procStart: "1", procStartFt: "1", pidDomain: "x" }));
  await h.adapter.start();
  const action: Action = { kind: "follow_up", itemId: f.id, message: "Stop after the first command" };
  assert.equal(await h.adapter.check(action), null, "a live session with an inbox isn't refused");
  assert.equal(h.adapter.refusals()[f.id], undefined);
  assert.deepEqual(await h.adapter.execute(action, "steer"), { ok: true });
  assert.deepEqual(lines[0], { type: "auth", token: PEER_TOKEN });
  assert.equal(lines[1].session_id, f.id);
  assert.match(lines[1].uuid, /^[0-9a-f-]{36}$/);
  assert.equal(lines[1].message.content, envelope(action.message, "prompting"));
  assert.deepEqual(await h.adapter.execute(action, "steer"), { ok: true }, "the same key never posts twice");
  assert.equal(lines.filter((l) => l.type === "user").length, 1);
});

test("a message set up for later reaches the session's inbox saying when it was set up and confirmed (engine.md §5)", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  const lines = await inbox(t, sock, (line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
  h.registry(f.id, "idle", { messagingSocketPath: sock });
  await h.adapter.start();
  const local = new Local([{ prefix: "claude", adapter: h.adapter }], h.policy);
  const scheduled = { agreedAt: "2026-11-19T21:14:00Z", at: "2026-11-20T02:00:00Z", zone: "Europe/Copenhagen" };
  assert.deepEqual(await local.dispatch({ kind: "follow_up", itemId: `claude:${f.id}`, message: "carry on" }, "R-r1-1:a", { scheduled }), { ok: true });
  assert.equal(lines.find((l) => l.type === "user").message.content, envelope("carry on", "prompting", scheduled));
  assert.match(lines.find((l) => l.type === "user").message.content, /\(Your user set this up with 10 & 2 yesterday at 22:14, to be sent at 03:00, and confirmed it then\.\)/);
});

test("a message that starts a turn counts by its own id in the transcript", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  await inbox(t, sock, (line) => f.append({ type: "user", uuid: line.uuid, isMeta: true, origin: { kind: "peer" }, message: { content: line.message.content } }));
  h.registry(f.id, "idle", { messagingSocketPath: sock });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Carry on" }, "turn"), { ok: true });
});

test("a session that bypasses prompts gets bypass attested under a full-access ceiling, and is told to wait otherwise", async (t) => {
  const full = harness(t, { policy: { maxRuntimeMode: "full-access" } }), a = full.completed(undefined, full.cwd, "bypassPermissions"), sockA = ipcPath(full.root, "a.sock");
  const sentA = await inbox(t, sockA, (line) => a.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
  full.registry(a.id, "idle", { messagingSocketPath: sockA });
  await full.adapter.start();
  assert.deepEqual(await full.adapter.execute({ kind: "follow_up", itemId: a.id, message: "Go" }, "bypass"), { ok: true });
  assert.match(sentA.find((l) => l.type === "user").message.content, /from-mode="bypass"/);

  const capped = harness(t, { acceptanceTimeoutMs: 200 }), b = capped.completed(undefined, capped.cwd, "bypassPermissions"), sockB = ipcPath(capped.root, "b.sock");
  const sentB = await inbox(t, sockB); // Claude Code holds it for the user's approval: nothing is queued.
  capped.registry(b.id, "idle", { messagingSocketPath: sockB });
  await capped.adapter.start();
  const receipt = await capped.adapter.execute({ kind: "follow_up", itemId: b.id, message: "Go" }, "held");
  assert.equal(receipt.ok, false); if (!receipt.ok) { assert.equal(receipt.unknown, true); assert.match(receipt.error, /waiting for your OK/); }
  assert.match(sentB.find((l) => l.type === "user").message.content, /from-mode="prompting"/);
});

test("a message queued while this process was frozen past the deadline still counts", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  // Frozen once the message is through and waited for, until it's queued and the deadline is past.
  await inbox(t, sock, (line) => setTimeout(() => {
    f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, h.options.acceptanceTimeoutMs + 100);
  }, 20));
  h.registry(f.id, "busy", { messagingSocketPath: sock });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "While frozen" }, "frozen"), { ok: true });
});

test("an inbox nobody answers, or one that takes nothing, is never retried", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 200 }), f = h.completed(undefined, h.cwd, "auto");
  h.registry(f.id, "idle", { messagingSocketPath: ipcPath(h.root, "gone.sock") });
  await h.adapter.start();
  const gone = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Hello" }, "gone");
  assert.equal(gone.ok, false); if (!gone.ok) { assert.equal(gone.unknown, undefined); assert.match(gone.error, /couldn't reach/); }

  const g = harness(t, { acceptanceTimeoutMs: 200 }), s = g.completed(undefined, g.cwd, "auto"), sock = ipcPath(g.root, "quiet.sock");
  const sent = await inbox(t, sock);
  g.registry(s.id, "idle", { messagingSocketPath: sock });
  await g.adapter.start();
  const quiet = await g.adapter.execute({ kind: "follow_up", itemId: s.id, message: "Hello" }, "quiet");
  assert.equal(quiet.ok, false); if (!quiet.ok) assert.equal(quiet.unknown, true);
  assert.deepEqual(await g.adapter.execute({ kind: "follow_up", itemId: s.id, message: "Hello" }, "quiet"), quiet);
  assert.equal(sent.filter((l) => l.type === "user").length, 1);
});

test("a live session without an inbox (older Claude Code) is still refused, in words", async (t) => {
  const h = harness(t), f = h.completed(); h.registry(f.id, "idle"); await h.adapter.start();
  assert.match((await h.adapter.check({ kind: "follow_up", itemId: f.id, message: "x" }))!, /older Claude Code/);
});

/**
 * A session waiting on an AskUserQuestion it just called. As in Claude Code 2.1.321, the call isn't in the transcript
 * yet: Claude Code writes it, and its result, once it's answered. Only the hook's payload has the questions.
 */
function asking(h: ReturnType<typeof harness>) {
  const f = h.completed(undefined, h.cwd, "auto");
  const questions = [{ question: "Should lap times show seconds or milliseconds?", header: "Lap format", multiSelect: false,
    options: [{ label: "Seconds", description: "12.3 s" }, { label: "Milliseconds", description: "12345 ms" }] }];
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", permissionMode: "auto", message: { content: "Ask me about the format." } });
  h.registry(f.id, "waiting", { messagingSocketPath: ipcPath(h.root, "unused.sock") });
  return { f, questions };
}

test("Claude's question, held by the hook, is read out with its options and answered by voice", async (t) => {
  const h = harness(t), { f, questions } = asking(h); await h.adapter.start();
  assert.equal((await h.adapter.report(f.id)).question, "Claude needs your input in its terminal.", "before the hook, nothing says what");
  let printed = "";
  const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, (s) => { printed += s; });
  await until(async () => (h.adapter as any).asks.has(f.id));
  assert.equal((await h.adapter.report(f.id)).question, "Should lap times show seconds or milliseconds? Options: Seconds / Milliseconds.");
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Milliseconds, please." }, "answer"), { ok: true });
  await hook;
  assert.deepEqual(JSON.parse(printed), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow",
    updatedInput: { questions, answers: { "Should lap times show seconds or milliseconds?": "Milliseconds" } } } } });
});

test("words sent when the transcript shows Claude asking, before its hook holds the question, wait for the hook and answer it, never a message", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto");
  const questions = [{ question: "Seconds or milliseconds?", multiSelect: false, options: [{ label: "Seconds" }, { label: "Milliseconds" }] }];
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", permissionMode: "auto", message: { content: "Ask me about the format." } });
  f.append({ type: "assistant", uuid: "ask-1", message: { content: [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: { questions } }], stop_reason: "tool_use" } });
  const sock = ipcPath(h.root, "inbox.sock"), sent = await inbox(t, sock);
  h.registry(f.id, "waiting", { messagingSocketPath: sock });
  await h.adapter.start();
  assert.match((await h.adapter.report(f.id)).question ?? "", /Seconds or milliseconds\?/, "the transcript shows the question");
  const answer = h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Milliseconds, please." }, "answer");
  // The hook, a process of its own, connects a moment later.
  await new Promise((r) => setTimeout(r, 300));
  let printed = "";
  const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, (s) => { printed += s; });
  assert.deepEqual(await answer, { ok: true });
  await hook;
  assert.deepEqual(JSON.parse(printed).hookSpecificOutput.decision.updatedInput.answers, { "Seconds or milliseconds?": "Milliseconds" });
  assert.deepEqual(sent, [], "never sent as a message");
});

test("words for a session whose transcript shows Claude asking wait for a hook only where one can come", async (t) => {
  const questions = [{ question: "Seconds or milliseconds?", multiSelect: false, options: [{ label: "Seconds" }, { label: "Milliseconds" }] }];
  type H = ReturnType<typeof harness>;
  const open = (h: H, id: string, sock: string) => { h.registry(id, "waiting", { messagingSocketPath: sock }); };
  const nothing = () => {};
  const INBOX = "its inbox", RESUMED = "a run of its own", REFUSED = "nowhere";
  /** Whose hooks, who has the session (`before` the send, or a pause into it), the pauses of 100 ms, and where the words go. */
  const cases: { name: string; hooks?: "none" | "another's"; before: (h: H, id: string, sock: string) => void; during?: typeof open; pauses: number; to: string }[] = [
    { name: "no hooks, open", hooks: "none", before: open, pauses: 0, to: INBOX },
    { name: "no hooks, closed", hooks: "none", before: nothing, pauses: 0, to: RESUMED },
    { name: "another connector's hooks, open", hooks: "another's", before: open, pauses: 0, to: INBOX },
    { name: "another connector's hooks, closed", hooks: "another's", before: nothing, pauses: 0, to: RESUMED },
    // Closed while it asked, Claude Code leaves the call with no result (2.1.332, 2.1.357): one more look, and no wait.
    { name: "closed", before: nothing, pauses: 1, to: RESUMED },
    { name: "killed, its entry left behind", pauses: 1, to: RESUMED, before: (h, id) => {
      const pid = Number(execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }));
      writeFileSync(join(h.config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: h.cwd, version: "2.1.357", status: "waiting" }));
    } },
    // Whatever may still ask is waited for, here until it's answered (after the third pause).
    { name: "open", before: open, pauses: 3, to: INBOX },
    { name: "being opened: registered just after the send", before: nothing, during: open, pauses: 3, to: INBOX },
    { name: "a holder that can't be checked", before: (h, id, sock) => { h.registry(id, "waiting", { procStart: undefined, messagingSocketPath: sock }); }, pauses: 3, to: INBOX },
    { name: "an entry half written", before: (h) => { writeFileSync(join(h.config, "sessions", `${process.pid}.json`), '{"sessionId":'); }, pauses: 3, to: REFUSED },
    { name: "Driver's own run", before: (h, id) => { const s = (h.adapter as any).store; s.begin("earlier", "x", id); s.started(id, process.pid, procStart(process.pid, process.platform, (h.adapter as any).images)); }, pauses: 3, to: REFUSED },
    { name: "a background job not registered yet", before: (h, id) => { mkdirSync(join(h.config, "jobs", id.slice(0, 8)), { recursive: true }); writeFileSync(join(h.config, "jobs", id.slice(0, 8), "state.json"), JSON.stringify({ sessionId: id, state: "working" })); }, pauses: 3, to: RESUMED },
  ];
  for (const c of cases) {
    const h = harness(t, { adapter: { listenHooks: c.hooks !== "none" } }), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
    f.append({ type: "assistant", uuid: "ask-1", message: { content: [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: { questions } }], stop_reason: "tool_use" } });
    const sent = await inbox(t, sock, (line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
    if (c.hooks === "another's") { mkdirSync(h.options.stateDir, { recursive: true }); await inbox(t, h.options.hookSocketPath); }
    await h.adapter.start();
    c.before(h, f.id, sock);
    let pauses = 0;
    const original = globalThis.setTimeout, timer = t.mock.method(globalThis, "setTimeout", ((done: () => void, ms?: number, ...rest: any[]) => {
      // Only heldSoon's loop pauses for 100 ms here.
      if (ms === 100 && ++pauses === 1) c.during?.(h, f.id, sock);
      if (ms === 100 && pauses === 3) f.append({ type: "user", uuid: "answer-1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_ask", content: "Seconds" }] } });
      return original(done, ms, ...rest);
    }) as typeof setTimeout);
    const receipt = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Milliseconds" }, "words").finally(() => timer.mock.restore());
    assert.equal(pauses, c.pauses, c.name);
    assert.equal(receipt.ok, c.to !== REFUSED, c.name);
    assert.equal(sent.filter((l) => l.type === "user").length, c.to === INBOX ? 1 : 0, c.name);
    assert.equal(existsSync(join(h.config, "calls.jsonl")), c.to === RESUMED, c.name);
  }
});

test("a question the hook holds is input, with its options as choices, and a tap with its questionId answers it with that option", async (t) => {
  const h = harness(t), { f, questions } = asking(h); await h.adapter.start();
  const local = new Local([{ prefix: "claude", adapter: h.adapter }], h.policy);
  const before = (await h.adapter.list())[0]!;
  assert.equal(before.questionKind, undefined, "before the hook nothing says what it waits on");
  assert.equal((await h.adapter.report(f.id)).choices, null);
  let printed = "";
  const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, (s) => { printed += s; });
  await until(async () => (await h.adapter.list())[0]?.questionKind === "input");
  assert.deepEqual((await h.adapter.report(f.id)).choices, ["Seconds", "Milliseconds"]);
  const questionId = (await h.adapter.list())[0]!.questionId!;
  const tap = (id: string): Action => ({ kind: "follow_up", itemId: `claude:${f.id}`, message: "Milliseconds", questionId: id });
  assert.deepEqual(await local.execute(tap("an-earlier-question"), "T-1"), { ok: false, error: ANSWERED });
  assert.equal(printed, "", "nothing sent for a question it no longer asks");
  assert.deepEqual(await local.execute(tap(questionId), "T-2"), { ok: true });
  await hook;
  assert.deepEqual(JSON.parse(printed).hookSpecificOutput.decision.updatedInput.answers, { "Should lap times show seconds or milliseconds?": "Milliseconds" });
});

test("a tap on a question the hook no longer holds (the connector restarted since it asked) is refused, never sent as a message", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto");
  const questions = [{ question: "Seconds or milliseconds?", multiSelect: false, options: [{ label: "Seconds" }, { label: "Milliseconds" }] }];
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", permissionMode: "auto", message: { content: "Ask me about the format." } });
  const socket = ipcPath(h.root, "inbox.sock"), sent = await inbox(t, socket);
  h.registry(f.id, "waiting", { messagingSocketPath: socket });
  await h.adapter.start();
  const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, () => {});
  await until(async () => (h.adapter as any).asks.has(f.id));
  const questionId = (await h.adapter.list())[0]!.questionId!;
  (h.adapter as any).asks.get(f.id).socket.end();
  await hook;
  await until(async () => !(h.adapter as any).asks.has(f.id));
  assert.equal((await h.adapter.list())[0]!.questionId, questionId, "the terminal still asks it");
  assert.equal((await h.adapter.report(f.id)).choices, null);
  const tap: Action = { kind: "follow_up", itemId: f.id, message: "Milliseconds", questionId };
  assert.equal(await h.adapter.check(tap), "It's asking in its terminal now, where 10 & 2 can't answer it. Answer it there.");
  assert.equal((await h.adapter.execute(tap, "T-1")).ok, false);
  assert.deepEqual(sent, []);
  // Words with no questionId still go to its inbox, as before.
  assert.equal(await h.adapter.check({ kind: "follow_up", itemId: f.id, message: "Use milliseconds" }), null);
});

test("a tap answers only the question it was for: one asked instead, or none, while Local's check awaited sends nothing", async (t) => {
  for (const asksAgain of [true, false]) {
    const h = harness(t), { f, questions } = asking(h), sock = ipcPath(h.root, "inbox.sock"), sent = await inbox(t, sock);
    h.registry(f.id, "waiting", { messagingSocketPath: sock });
    await h.adapter.start();
    const local = new Local([{ prefix: "claude", adapter: h.adapter }], h.policy);
    const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, () => {});
    await until(async () => (await h.adapter.list())[0]?.questionKind === "input");
    const questionId = (await h.adapter.list())[0]!.questionId!;
    // After Local looked, while the adapter's check yields: the question goes (answered in the terminal), and Claude asks
    // another, held by a new hook, or goes back to idle with its inbox open.
    let printed = "", moved = false;
    const check = h.adapter.check.bind(h.adapter);
    h.adapter.check = async (a) => {
      const why = await check(a);
      if (moved) return why;
      moved = true;
      (h.adapter as any).asks.get(f.id).socket.end();
      await hook;
      h.registry(f.id, asksAgain ? "waiting" : "idle", { messagingSocketPath: sock, statusUpdatedAt: h.clock.now + 5000 });
      if (asksAgain) {
        const other = [{ question: "Delete the production database?", multiSelect: false, options: [{ label: "Yes" }, { label: "No" }] }];
        void relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: other } }), h.adapter.socketPath, (s) => { printed += s; });
        await until(async () => (h.adapter as any).asks.has(f.id) && (await h.adapter.list())[0]!.questionId !== questionId);
      }
      return why;
    };
    assert.deepEqual(await local.execute({ kind: "follow_up", itemId: `claude:${f.id}`, message: "Milliseconds", questionId }, "old-tap"), { ok: false, error: ANSWERED });
    assert.equal(printed, "", "never the answer to the question asked since");
    assert.deepEqual(sent, [], "never sent as a message");
    (h.adapter as any).asks.get(f.id)?.socket.end();
  }
});

test("a question answered in the terminal lets the hook go with nothing; one 10 & 2 doesn't list is never held", async (t) => {
  const h = harness(t), { f, questions } = asking(h); await h.adapter.start();
  let printed = "";
  const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, (s) => { printed += s; });
  await until(async () => (h.adapter as any).asks.has(f.id));
  const later = new Date(h.clock.now + 1000).toISOString();
  f.append({ type: "assistant", uuid: "ask-1", timestamp: later, message: { content: [{ type: "tool_use", id: "toolu_ask", name: "AskUserQuestion", input: { questions } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "answer-1", timestamp: later, message: { content: [{ type: "tool_result", tool_use_id: "toolu_ask", content: "Seconds" }] } });
  await (h.adapter as any).scan();
  await hook;
  assert.equal(printed, "");
  assert.equal((h.adapter as any).asks.has(f.id), false);

  let other = "";
  await relayHook(JSON.stringify({ session_id: "11111111-2222-4333-8444-555555555555", hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } }), h.adapter.socketPath, (s) => { other += s; });
  assert.equal(other, "");
  let bash = "";
  await relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm -rf /" } }), h.adapter.socketPath, (s) => { bash += s; });
  assert.equal(bash, "", "it never decides anything but Claude's own questions");
});

test("a plan goes ahead on a plain yes; other words go back to Claude as what to change", () => {
  for (const yes of ["Yes", "go ahead", "Sounds good.", "OK, do it", "approve"]) assert.equal(goAhead(yes), true, yes);
  for (const no of ["Yes, but use SQLite instead", "no", "Change step two first", "don't", "Make it smaller, then go"]) assert.equal(goAhead(no), false, no);
});

test("Claude's plan, held by the hook, is read out, then approved as it is or sent back with the user's words", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "plan");
  h.registry(f.id, "waiting", { messagingSocketPath: ipcPath(h.root, "unused.sock") });
  await h.adapter.start();
  const plan = "1. Add a laps module. 2. Show the fastest lap at the end. 3. Add tests.";
  const ask = (key: string, words: string) => {
    let printed = "";
    const hook = relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "ExitPlanMode", tool_input: { plan } }), h.adapter.socketPath, (s) => { printed += s; });
    return { run: async () => {
      await until(async () => (h.adapter as any).asks.has(f.id));
      assert.equal((await h.adapter.report(f.id)).question, `Claude has a plan ready and asks whether to go ahead with it: ${plan}`);
      assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: words }, key), { ok: true });
      await hook; return JSON.parse(printed).hookSpecificOutput.decision;
    } };
  };
  assert.deepEqual(await ask("plan-yes", "Go ahead").run(), { behavior: "allow", updatedInput: { plan } });
  assert.deepEqual(await ask("plan-no", "Use SQLite instead of a JSON file").run(), { behavior: "deny", message: "Use SQLite instead of a JSON file" });
});

const build: LaunchProfile = { name: "Build", runtimeMode: "full-access", workspace: "worktree", interactionMode: "default" };
const normal: LaunchProfile = { name: "Normal", runtimeMode: "auto", workspace: "root", interactionMode: "default" };

test("new work starts as a background session, named, in a worktree or kept in the checkout, and returns its id", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1");
  const h = harness(t, { policy: { maxRuntimeMode: "full-access" } });
  rmSync(join(h.cwd, ".git"), { recursive: true, force: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", h.cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main"); writeFileSync(join(h.cwd, "README"), "hi\n"); git("add", "."); git("commit", "-qm", "first");
  h.completed(); await h.adapter.start();
  const place = h.adapter.places()[0]!.id;
  const started = await h.adapter.execute({ kind: "start_work", placeId: place, title: "Fastest lap", message: "--show the fastest lap", profile: build }, "bg-start");
  assert.equal(started.ok, true);
  const call = calls(h.config).find((c) => c.bg)!;
  assert.deepEqual(call.args.slice(0, 5), ["--bg", "--permission-mode", "bypassPermissions", "--name", "Fastest lap"]);
  assert.equal(call.args[call.args.indexOf("--worktree") + 1].startsWith("10and2-"), true);
  assert.deepEqual(call.args.slice(-2), ["--", "--show the fastest lap"], "the words can't be read as an option");
  if (started.ok) { assert.match(started.itemId!, /^[0-9a-f]{8}-/); await until(async () => (await h.adapter.list()).some((i) => i.id === started.itemId)); }

  await h.adapter.execute({ kind: "start_work", placeId: place, message: "Tidy the README", profile: normal }, "bg-root");
  const root = calls(h.config).filter((c) => c.bg)[1]!;
  assert.equal(root.args.includes("--worktree"), false);
  assert.deepEqual(JSON.parse(root.args[root.args.indexOf("--settings") + 1]), { worktree: { bgIsolation: "none" } });
  assert.equal(root.args.includes("--name"), false, "with no title Claude Code names it");
});

test("a follow-up to a session nothing has open continues it as a background session under its own id", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1");
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"); await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Now add tests" }, "bg-resume"), { ok: true });
  // What the adapter said and ran, if it didn't start a background session (once on Windows CI, 22 November).
  const call = calls(h.config).find((c) => c.bg)!;
  assert.ok(call, JSON.stringify({ logs: h.logs, calls: calls(h.config) }));
  assert.equal(call.args[call.args.indexOf("--resume") + 1], f.id);
  assert.equal(call.args[call.args.indexOf("--permission-mode") + 1], "auto");
  assert.deepEqual(JSON.parse(call.args[call.args.indexOf("--settings") + 1]), { worktree: { bgIsolation: "none" } }, "a user's own session isn't moved into a worktree");
});

test("a resumed session keeps the name the user gave it, but never one Claude Code would read as an option", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1");
  const h = harness(t);
  const named = h.completed(undefined, h.cwd, "auto"); named.append({ type: "custom-title", customTitle: "Fastest lap" });
  const dashed = h.completed(undefined, h.cwd, "auto"); dashed.append({ type: "custom-title", customTitle: "--dangerously-skip-permissions" });
  const spaced = h.completed(undefined, h.cwd, "auto"); spaced.append({ type: "agent-name", agentName: "  -x" });
  await h.adapter.start();
  for (const [f, name] of [[named, "Fastest lap"], [dashed, null], [spaced, null]] as const) {
    assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Go on" }, `name-${f.id}`), { ok: true });
    const args: string[] = calls(h.config).filter((c) => c.bg).find((c) => c.args.includes(f.id))!.args;
    assert.equal(args.includes("--name") ? args[args.indexOf("--name") + 1] : null, name, args.join(" "));
    assert.ok(!args.some((a) => a.trimStart().startsWith("-") && /dangerously|^\s*-x$/.test(a)), args.join(" "));
  }
});

test("a background start Claude Code refuses before starting anything runs headless instead, once", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1"); env(t, "FAKE_CLAUDE_BG_REFUSE", "1");
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"); await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Headless after all" }, "fallback"), { ok: true });
  const all = calls(h.config);
  assert.equal(all.filter((c) => c.bg).length, 1);
  assert.equal(all.filter((c) => !c.bg && c.args.includes("-p")).length, 1);
  assert.ok(h.logs.some((l) => /background start refused \(Workspace not trusted\)/.test(l)));
});

test("a background start whose word comes after a failed exit isn't run again headless", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1"); env(t, "FAKE_CLAUDE_BG_LATE", "1");
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"); await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Only once" }, "bg-late"), { ok: true });
  assert.equal(calls(h.config).length, 1);
});

test("a background start with no evidence of the words is unknown and never repeated", async (t) => {
  env(t, "FAKE_CLAUDE_BG", "1"); env(t, "FAKE_CLAUDE_NEVER_ECHO", "1");
  const h = harness(t, { acceptanceTimeoutMs: 100 }), f = h.completed(undefined, h.cwd, "auto"); await h.adapter.start();
  const first = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Lost?" }, "bg-unknown");
  assert.equal(first.ok, false); if (!first.ok) assert.equal(first.unknown, true);
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Lost?" }, "bg-unknown"), first);
  assert.equal(calls(h.config).length, 1);
});

test("new work can start in any folder trusted in Claude Code, not only one with a recent session", async (t) => {
  const h = harness(t, { policy: { projects: "*" } });
  const old = join(h.root, "old-project"), untrusted = join(h.root, "untrusted"), gone = join(h.root, "gone");
  for (const dir of [old, untrusted]) mkdirSync(join(dir, ".git"), { recursive: true });
  // Claude Code keys them with forward slashes on Windows (C:/Users/me/proj).
  const key = (dir: string) => WINDOWS ? dir.replaceAll("\\", "/") : dir;
  writeFileSync(join(h.config, ".claude.json"), JSON.stringify({ projects: {
    [key(old)]: { hasTrustDialogAccepted: true }, [key(untrusted)]: { hasTrustDialogAccepted: false }, [key(gone)]: { hasTrustDialogAccepted: true } } }));
  await h.adapter.start();
  assert.deepEqual(h.adapter.places().map((p) => p.name), ["old-project"]);

  const hidden = harness(t); // only its own project folder is visible
  writeFileSync(join(hidden.config, ".claude.json"), JSON.stringify({ projects: { [key(old)]: { hasTrustDialogAccepted: true } } }));
  await hidden.adapter.start();
  assert.deepEqual(hidden.adapter.places(), [], "a trusted folder the policy hides isn't offered");
});

test("with steering off, a session open in a terminal is refused in words; with answering off, questions aren't held", async (t) => {
  const h = harness(t, { policy: { steer: false, answer: false } }), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  const sent = await inbox(t, sock);
  h.registry(f.id, "waiting", { messagingSocketPath: sock });
  await h.adapter.start();
  assert.match((await h.adapter.check({ kind: "follow_up", itemId: f.id, message: "x" }))!, /doesn't let 10 & 2 send to open sessions/);
  const r = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "x" }, "no-steer");
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
  let printed = "";
  await relayHook(JSON.stringify({ session_id: f.id, hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Q?", options: [{ label: "A" }] }] } }), h.adapter.socketPath, (s) => { printed += s; });
  assert.equal(printed, "", "the hook let go at once: the terminal answers");
});

test("a session whose inbox key is gone gets no message on Windows, in words; elsewhere the message goes without it", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 500 }), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  const lines = await inbox(t, sock, (line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
  h.registry(f.id, "idle", { messagingSocketPath: sock });
  rmSync(join(h.config, "sessions", keyFile(process.pid, sock)));
  await h.adapter.start();
  const receipt = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Hello" }, "no-key");
  if (WINDOWS) {
    assert.equal(receipt.ok, false); if (!receipt.ok) { assert.equal(receipt.unknown, undefined); assert.match(receipt.error, /wouldn't take a message from 10 & 2/); }
    assert.equal(lines.length, 0, "nothing was sent");
  } else {
    assert.deepEqual(receipt, { ok: true });
    assert.equal(lines[0].type, "user", "no auth line");
  }
});

test("Claude Code's Windows inbox is a pipe: taken there, and only there", () => {
  const pipe = "\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef";
  assert.equal(inboxPath(pipe, "win32"), pipe);
  assert.equal(inboxPath("\\\\.\\pipe\\10and2-test-x-inbox.sock", "win32"), "\\\\.\\pipe\\10and2-test-x-inbox.sock");
  assert.equal(inboxPath("\\\\?\\pipe\\local\\cc-msg-ab", "win32"), "\\\\?\\pipe\\local\\cc-msg-ab");
  for (const other of ["C:\\Users\\me\\.claude\\inbox.sock", "\\\\server\\share\\x", "\\\\.\\pipe\\", "\\\\.\\pipe\\a\\b\\c", 42, null]) assert.equal(inboxPath(other, "win32"), null, String(other));
  assert.equal(inboxPath(pipe, "linux"), null);
  assert.equal(inboxPath("/run/user/1000/claude/inbox.sock", "linux"), "/run/user/1000/claude/inbox.sock");
  assert.equal(inboxPath("relative.sock", "darwin"), null);
});

test("the peer token is read from the key file Claude Code names for that inbox, else one recording the session's start", (t) => {
  const h = harness(t), sessions = join(h.config, "sessions"), pid = 4242, start = filetime(1_700_000_000_000);
  const pipe = "\\\\.\\pipe\\LOCAL\\cc-msg-0123456789ABCDEF0123456789abcdef";
  // Claude Code hashes the pipe's name after \\.\pipe\, lower-cased.
  const named = `${pid}.${createHash("sha256").update("\\\\.\\pipe\\local\\cc-msg-0123456789abcdef0123456789abcdef").digest("hex")}.key`;
  assert.equal(peerKeyFile(pid, pipe), named);
  assert.equal(peerKeyFile(pid, pipe.replace("\\\\.\\", "\\\\?\\")), named);
  assert.equal(peerKeyFile(pid, "/tmp/x/../inbox.sock"), `${pid}.${createHash("sha256").update(resolve("/tmp/inbox.sock")).digest("hex")}.key`);
  writeFileSync(join(sessions, named), JSON.stringify({ peerToken: "exact-token-1", procStartFt: "1", pidDomain: "win32:host" }));
  assert.equal(peerToken(h.config, pid, pipe, start), "exact-token-1", "the exact file, whatever it records");
  rmSync(join(sessions, named));
  writeFileSync(join(sessions, `${pid}.${randomUUID()}.key`), JSON.stringify({ peerToken: "stale-token-1", procStartFt: "1" }));
  assert.equal(peerToken(h.config, pid, pipe, start), null, "a stale session's key isn't taken");
  assert.equal(peerToken(h.config, pid, pipe, null), null);
  writeFileSync(join(sessions, `${pid}.other.key`), JSON.stringify({ peerToken: "start-token-1", procStartFt: start }));
  writeFileSync(join(sessions, `${pid + 1}.other.key`), JSON.stringify({ peerToken: "other-pid-token", procStartFt: start }));
  assert.equal(peerToken(h.config, pid, pipe, start), "start-token-1");
  writeFileSync(join(sessions, `${pid}.other.key`), JSON.stringify({ peerToken: "bad token!", procStartFt: start }));
  assert.equal(peerToken(h.config, pid, pipe, start), null, "a malformed token isn't sent");
});

test("on Windows a project is one place whatever the case its folder was recorded in", () => {
  assert.equal(placeId("C:\\Users\\Me\\Proj", "win32"), placeId("c:\\users\\me\\proj", "win32"));
  assert.notEqual(placeId("/home/me/Proj", "linux"), placeId("/home/me/proj", "linux"));
  assert.equal(placeId("/home/me/proj", "linux"), placeId("/home/me/proj", "win32"));
});

// The Skeptic on 3.10: a follow-up through a session's inbox is recorded as another session's message, never a person's
// prompt, so the Ledger drops its record of it (`sendLeftOut`) rather than let it claim the user's same words typed later.
test("a follow-up through the inbox is never a person's prompt (sendLeftOut, asked once); a key never sent isn't either", async (t) => {
  const h = harness(t), f = h.completed(undefined, h.cwd, "auto"), sock = ipcPath(h.root, "inbox.sock");
  await inbox(t, sock, (line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }));
  h.registry(f.id, "busy", { messagingSocketPath: sock });
  await h.adapter.start();
  const action: Action = { kind: "follow_up", itemId: f.id, message: "Yes, go ahead." };
  assert.deepEqual(await h.adapter.execute(action, "steer"), { ok: true });
  assert.equal(h.adapter.sendLeftOut(action, "steer"), true);
  assert.equal(h.adapter.sendLeftOut(action, "steer"), false, "asked once");
  assert.equal(h.adapter.sendLeftOut(action, "never-sent"), false);
});

/** A session open in a terminal whose question no hook holds, on a computer with no host running; `asks` with `tool`. */
async function unhooked(t: TestContext, opts: { mode?: string; policy?: any; registry?: any; tool?: any; onUser?: (f: any, line: any) => void } = {}) {
  const h = harness(t, { acceptanceTimeoutMs: 200, policy: opts.policy, adapter: { listenHooks: false } }), f = h.completed(undefined, h.cwd, opts.mode ?? "auto"), sock = ipcPath(h.root, "inbox.sock");
  const tool = opts.tool ?? { name: "AskUserQuestion", input: { questions: [{ question: "Seconds or milliseconds?", multiSelect: false, options: [{ label: "Seconds" }, { label: "Milliseconds" }] }] } };
  f.append({ type: "assistant", uuid: "ask-1", message: { content: [{ type: "tool_use", id: "toolu_ask", ...tool }], stop_reason: "tool_use" } });
  // As Claude Code 2.1.358 does with a message sent "now": the question ends as declined, and Claude is given the words.
  const sent = await inbox(t, sock, (line) => opts.onUser ? opts.onUser(f, line) : (
    f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }),
    f.append({ type: "user", uuid: "declined", message: { content: [{ type: "tool_result", tool_use_id: "toolu_ask", is_error: true, content: "The user doesn't want to take this action right now." }] } }),
    f.append({ type: "user", uuid: "words", isMeta: true, origin: { kind: "peer" }, message: { content: `Another Claude session sent a message:\n${line.message.content}\n\nThis came from another Claude session` } })));
  h.registry(f.id, "waiting", { version: "2.1.358", waitingFor: "input needed", messagingSocketPath: sock, ...opts.registry });
  await h.adapter.start();
  const users = () => sent.filter((l) => l.type === "user");
  const tap: Action = { kind: "follow_up", itemId: f.id, message: "Milliseconds", questionId: "toolu_ask" };
  return { h, f, users, tap };
}

test("a question no hook holds is answered through the session's inbox, which closes it for the user's words", async (t) => {
  const { h, f, users, tap } = await unhooked(t);
  assert.deepEqual((await h.adapter.report(f.id)).choices, ["Seconds", "Milliseconds"]);
  assert.deepEqual(await h.adapter.execute(tap, "tap"), { ok: true });
  assert.equal(users()[0].priority, "now");
  assert.ok(users()[0].message.content.includes(`\nMilliseconds\n\n(This answers what you just asked: "Seconds or milliseconds?"`), "their words first, unchanged, then what they answer");
  assert.deepEqual(await h.adapter.execute(tap, "tap"), { ok: true }, "the same key never posts twice");
  assert.equal(users().length, 1);
  const words = await unhooked(t);
  assert.deepEqual(await words.h.adapter.execute({ kind: "follow_up", itemId: words.f.id, message: "Neither, show both" }, "words"), { ok: true });
  assert.equal(words.users()[0].priority, "now", "words with no questionId answer it too, not left waiting behind it");
});

test("an answer that's only queued isn't told as given: the question may still be open", async (t) => {
  const { h, users, tap } = await unhooked(t, { onUser: (f, line) => f.append({ type: "queue-operation", operation: "enqueue", content: line.message.content }) });
  const receipt = await h.adapter.execute(tap, "tap");
  assert.equal(receipt.ok, false); if (!receipt.ok) assert.equal(receipt.unknown, true);
  assert.equal(users().length, 1);
});

test("only a question is answered through the inbox, where the policy allows it and Claude Code would take it", async (t) => {
  const cases: [string, Parameters<typeof unhooked>[1]][] = [
    ["a permission prompt", { tool: { name: "Bash", input: { command: "rm -r build" } }, registry: { waitingFor: "permission prompt" } }],
    ["a permission prompt after the question was written", { registry: { waitingFor: "permission prompt" } }],
    ["a plan to go ahead with", { tool: { name: "ExitPlanMode", input: { plan: "Delete it all" } } }],
    ["a policy without answers", { policy: { answer: false } }],
    ["a session that bypasses prompts, above this machine's ceiling", { mode: "bypassPermissions" }],
    ["a Claude Code it wasn't measured on", { registry: { version: "2.1.331" } }],
    ["a session with no inbox", { registry: { messagingSocketPath: undefined } }],
  ];
  await Promise.all(cases.map(async ([name, opts]) => {
    const { h, f, users, tap } = await unhooked(t, opts);
    assert.equal((await h.adapter.report(f.id)).choices, null, name);
    const receipt = await h.adapter.execute(tap, "tap");
    assert.equal(receipt.ok, false, name); if (!receipt.ok) { assert.match(receipt.error, /Answer it there/, name); assert.equal(receipt.unknown, undefined, name); }
    // Other words may go as an ordinary message, as before, but never one that closes what's open.
    await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "yes" }, "words");
    assert.ok(users().every((l) => l.priority === undefined), name);
  }));
  const off = await unhooked(t, { policy: { steer: false } });
  assert.equal((await off.h.adapter.execute(off.tap, "tap")).ok, false);
  assert.deepEqual(off.users(), []);
});

test("a message Claude Code says it holds is told as waiting for the user's OK, whatever the session's mode", async (t) => {
  // A plan session that may bypass prompts holds it, and its transcript says only "plan" (2.1.358).
  const h = harness(t, { acceptanceTimeoutMs: 20_000 }), f = h.completed(undefined, h.cwd, "plan"), sock = ipcPath(h.root, "inbox.sock");
  await inbox(t, sock, () => f.append({ type: "system", subtype: "informational", level: "warning", content: "Held peer message — from an unidentified session [verified pid 1] (peer claims name: 10 & 2); preview: «Go» — not delivered to Claude (1 held)." }));
  h.registry(f.id, "idle", { messagingSocketPath: sock });
  await h.adapter.start();
  const receipt = await h.adapter.execute({ kind: "follow_up", itemId: f.id, message: "Go" }, "held");
  assert.equal(receipt.ok, false); if (!receipt.ok) { assert.equal(receipt.unknown, true); assert.match(receipt.error, /waiting for your OK/); }
});
