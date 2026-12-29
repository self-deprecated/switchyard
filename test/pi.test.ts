// The Pi adapter against synthetic session files, a synthetic registry and socket for 10 & 2's Pi extension, and a fake
// `pi` run through the headless runner. No real Pi, no model, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, readFile, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { procStart } from "../src/claude/registry.ts";
import { sessionForKey, shortTitle } from "../src/pi/adapter.ts";
import { PI_PIPE, readRegistry, talk } from "../src/pi/bridge.ts";
import { installPiExtension, MARKER, piExtensionStatus, piPath, uninstallPiExtension, extensionSource } from "../src/pi/extension.ts";
import { isPi } from "../src/pi/open.ts";
import { sharedProcesses } from "../src/acp/processes.ts";
import { NOT_STARTED, promptText, runPiTurn, startable } from "../src/pi/turn.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import { harness, until } from "./fixtures/pi/helpers.ts";
import { loadExtension, openPi } from "./fixtures/pi/extension.ts";
import { answered, LATE_MS, NEVER_MS, unknown } from "./fixtures/ending.ts";
import { assertPrivate, ipcPath, NODE, WINDOWS } from "./fixtures/platform.ts";
import { Local } from "../src/local.ts";
import { ANSWERED } from "../src/util.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const build: LaunchProfile = { name: "Build", runtimeMode: "full-access", workspace: "worktree", interactionMode: "default" };
const plan: LaunchProfile = { name: "Plan", runtimeMode: "full-access", workspace: "worktree", interactionMode: "plan" };
const normal: LaunchProfile = { name: "Normal", runtimeMode: "auto", workspace: "root", interactionMode: "default" };
const follow = (itemId: string, message: string): Action => ({ kind: "follow_up", itemId, message });

test("sessions at both folder levels are listed with their state, title and group; hidden, old and foreign files aren't", async (t) => {
  const h = harness(t);
  const done = h.completed();
  const named = h.session(); named.add({ type: "session_info", name: "Lap timer polish" }); named.user("Make it faster"); named.assistant("Done, it's faster.");
  const failed = h.session(); failed.user("Break"); failed.assistant("", "error", { errorMessage: "Provider error" });
  const aborted = h.session(); aborted.user("Stop me"); aborted.assistant("Partial", "aborted");
  const pending = h.session(undefined, h.cwd, true); pending.user("A very long first message that goes on and on about what the lap timer should do next, and more");
  const tool = h.session(); tool.user("Run it"); tool.assistant("", "toolUse"); tool.add({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } });
  const elsewhere = join(h.root, "other"); mkdirSync(elsewhere); h.completed(undefined, elsewhere);
  const old = h.completed(); utimesSync(old.path, new Date(h.clock.now - 20 * 86_400_000), new Date(h.clock.now - 20 * 86_400_000));
  writeFileSync(join(h.agent, "sessions", "notes.jsonl"), "not json\n");
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.size, 6);
  assert.deepEqual([done, named, failed, aborted, pending, tool].map((s) => items.get(s.id)?.status), ["completed", "completed", "failed", "cancelled", "idle", "idle"]);
  assert.equal(items.get(done.id)!.title, "Synthetic request.");
  assert.equal(items.get(named.id)!.title, "Lap timer polish");
  assert.equal(items.get(pending.id)!.title, shortTitle("A very long first message that goes on and on about what the lap timer should do next, and more"));
  assert.match(items.get(pending.id)!.title, /…$/);
  assert.equal(items.get(done.id)!.group, "project");
  assert.equal(items.get(done.id)!.pendingQuestion, false);
  assert.ok(items.get(done.id)!.lastRunAt);
  assert.equal(h.adapter.places().length, 1);
  assert.deepEqual(h.adapter.places()[0]!.name, "project");
});

test("a Pi's ack that came while this process was frozen past the deadline is read; one that never comes is still silent, and a Pi not reached yet is sent nothing", async (t) => {
  // Its own process, so it answers meanwhile; it says what it was sent.
  const h = harness(t), socket = ipcPath(h.root, "pi.sock");
  const pi = spawn(NODE, ["-e", `require("node:net").createServer((c) => { c.on("error", () => {}); c.on("data", (d) => { const r = JSON.parse(d); console.log(r.id);
    if (r.id !== "never") setTimeout(() => c.write(JSON.stringify({ id: r.id, type: "ack" }) + "\\n"), 100); }); }).listen(process.argv[1], () => console.log("up"))`, socket], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { pi.kill(); });
  let said = ""; pi.stdout.on("data", (d) => { said += d; });
  await until(() => said.includes("up"));
  const nap = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  // Frozen in a file's callback, as by a slow disk: timers then run before sockets are read.
  const frozen = (id: string) => { const reply = talk(socket, { id, type: "user" }, 300); setTimeout(() => readFile(import.meta.filename, () => nap(600)), 30); return reply; };
  assert.deepEqual(await frozen("in time"), { id: "in time", type: "ack" });
  assert.equal(await frozen("never"), "silent");
  // Frozen before the connection was seen to open: time's up, so the words mustn't go now. Windows says that a pipe opened
  // before it runs timers, so there they do go, late. Whichever it is, words that went are never called refused.
  const late = new Promise((r) => readFile(import.meta.filename, () => { r(talk(socket, { id: "too late", type: "user" }, 300)); nap(600); }));
  const receipt = await late;
  await new Promise((r) => setTimeout(r, 300));
  const went = said.includes("too late");
  assert.equal(receipt, went ? "silent" : "unreachable"); if (!WINDOWS) assert.equal(went, false);
  assert.deepEqual(said.trim().split(/\r?\n/), ["up", "in time", "never", ...(went ? ["too late"] : [])]);
});

test("a setup read checks that the current Pi session is still there", async (t) => {
  const h = harness(t), s = h.completed();
  await h.adapter.start();
  assert.equal((await h.adapter.report(s.id, "setup")).text, "Synthetic answer.");
  const contents = readFileSync(s.path, "utf8");
  writeFileSync(s.path, contents.replace("Synthetic answer.", (text) => " ".repeat(text.length)));
  assert.equal((await h.adapter.report(s.id, "setup")).text.trim(), "", "a rewrite of the same length");
  writeFileSync(s.path, contents.replace(s.id, randomUUID()));
  await assert.rejects(h.adapter.report(s.id, "setup"), /isn't visible/);
  unlinkSync(s.path);
  await assert.rejects(h.adapter.report(s.id, "setup"), /isn't visible/);
});

test("the reply is the active branch's: the parent chain up from the file's last entry", async (t) => {
  const h = harness(t), s = h.session();
  s.user("Pick a database");
  const answered = s.assistant("Postgres, then.");
  s.user("Use Postgres", s.add({ type: "custom", customType: "x", data: {} }));
  s.assistant("Done with Postgres.");
  // Back up the tree (`/tree`): a new branch from the first reply.
  s.add({ type: "branch_summary", summary: "tried Postgres" }, answered);
  s.user("Use SQLite instead"); s.assistant("Done with SQLite.");
  await h.adapter.start();
  const report = await h.adapter.report(s.id);
  assert.equal(report.text, "Done with SQLite.");
  assert.equal(report.question, null);
  const replies = await h.adapter.replies(s.id);
  assert.deepEqual(replies.map((r) => [r.text, r.prompt]), [["Done with SQLite.", "Use SQLite instead"], ["Postgres, then.", "Pick a database"]]);
  assert.equal(report.reply?.messageId, replies[0]!.messageId);
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = harness(t), s = h.completed(), ask = (n: number) => { s.user(`Ask ${n}`); s.assistant(`Reply ${n}`); };
  await h.adapter.start(); await countsEarlier(h.adapter, s.id, 0);
  ask(2); ask(3); await countsEarlier(h.adapter, s.id, 2);
  for (let n = 4; n < 14; n++) ask(n); await countsEarlier(h.adapter, s.id, 9);
});

test("a session's start is its header's time, and its first ask the file's first words from the user", async (t) => {
  const h = harness(t), s = h.session();
  s.add({ type: "model_change", provider: "mock", modelId: "mock" });
  const first = s.user("  Improve the screenshot stuff.\n");
  s.assistant("Done.");
  s.user("Now the tests."); s.assistant("Tested.");
  const quiet = h.session(); quiet.add({ type: "session_info", name: "Quiet" });
  await h.adapter.start();
  const lines = readFileSync(s.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.get(s.id)?.createdAt, lines[0].timestamp);
  assert.deepEqual(await h.adapter.firstAsk(s.id), { text: "Improve the screenshot stuff.", at: lines.find((l) => l.id === first).timestamp, complete: true });
  assert.equal(await h.adapter.firstAsk(quiet.id), null);
  await assert.rejects(h.adapter.firstAsk(randomUUID()), /isn't visible/);
});

test("a first ask started with /skill: is the user's words after the skill, or the command; a long one keeps its end", async (t) => {
  const h = harness(t);
  // As Pi sends `/skill:review Look at the login flow.`: the skill's whole file, then the user's words.
  const block = '<skill name="review" location="/home/u/.pi/agent/skills/review/SKILL.md">\nReferences are relative to /home/u/.pi/agent/skills/review.\n\n# Review\n\nRead every changed file.\n</skill>';
  const withWords = h.session(); withWords.user(`${block}\n\nLook at the login flow.`); withWords.assistant("Looked.");
  const bare = h.session(); bare.user(block); bare.assistant("Reviewed.");
  const long = h.session(); long.user(`${"x".repeat(9000)}\nWhy does it fail?`); long.assistant("Because.");
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal((await h.adapter.firstAsk(withWords.id))?.text, "Look at the login flow.");
  assert.equal(items.get(withWords.id)?.title, "Look at the login flow.");
  assert.equal((await h.adapter.firstAsk(bare.id))?.text, "/skill:review");
  const cut = (await h.adapter.firstAsk(long.id))!.text;
  assert.equal(cut.length, 8000);
  assert.ok(cut.startsWith("xxx") && cut.endsWith("\nWhy does it fail?"));
});

test("a big session is read incrementally, and a new entry updates it", async (t) => {
  const h = harness(t), s = h.completed();
  s.add({ type: "custom", customType: "blob", data: { pad: "x".repeat(200_000) } });
  await h.adapter.start();
  assert.equal((await h.adapter.report(s.id)).text, "Synthetic answer.");
  s.user("Again"); s.assistant("Second answer.");
  assert.equal((await h.adapter.report(s.id)).text, "Second answer.");
  assert.equal((await h.adapter.replies(s.id)).length, 2);
});

test("an open Pi's status comes from the extension's registry; dead or socketless entries are ignored", async (t) => {
  const h = harness(t);
  const busy = h.completed(), waiting = h.completed(), asking = h.completed(), dead = h.completed(), nosock = h.completed();
  await h.live(busy.id, "busy");
  await h.live(waiting.id, "waiting", { prompt: { kind: "confirm", title: "Allow rm -rf build?", since: "2026-11-10T07:00:00.000Z" } });
  await h.live(asking.id, "waiting", { questions: [{ questionId: "q1", title: "Which database?", options: ["Postgres", "SQLite"] }] });
  writeFileSync(join(h.agent, "10and2", `${dead.id}.json`), JSON.stringify({ sessionId: dead.id, cwd: h.cwd, pid: 2 ** 22 + 12345, status: "busy" }));
  writeFileSync(join(h.agent, "10and2", `${dead.id}.sock`), "");
  writeFileSync(join(h.agent, "10and2", `${nosock.id}.json`), JSON.stringify({ sessionId: nosock.id, cwd: h.cwd, pid: process.pid, status: "busy" }));
  // A fresh open Pi with nothing written yet still shows.
  const fresh = randomUUID(); await h.live(fresh, "idle", { name: "Fresh one" });
  const updates: [string[], boolean][] = [];
  h.adapter.watch((ids, urgent) => updates.push([ids, urgent]));
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.get(busy.id)!.status, "running");
  assert.equal(items.get(waiting.id)!.status, "waiting");
  assert.equal(items.get(waiting.id)!.pendingQuestion, true);
  assert.ok(items.get(waiting.id)!.questionId);
  assert.equal(items.get(asking.id)!.questionId, "q1");
  assert.equal(items.get(dead.id)!.status, "completed");
  assert.equal(items.get(nosock.id)!.status, "completed");
  assert.equal(items.get(fresh)!.title, "Fresh one");
  assert.equal(items.get(fresh)!.status, "idle");
  assert.equal((await h.adapter.report(waiting.id)).question, "Allow rm -rf build?");
  assert.equal((await h.adapter.report(asking.id)).question, "Which database? Options: Postgres / SQLite.");
  assert.ok(updates.some(([ids, urgent]) => urgent && ids.includes(asking.id)), "a question is urgent news");
  assert.match(h.adapter.refusals()[waiting.id]!.follow_up!, /Answer it in Pi/);
});

test("the extension's question is input, its options its choices; another extension's yes-or-no is an approval; other dialogs can't be told", async (t) => {
  const h = harness(t);
  const asking = h.completed(), confirm = h.completed(), select = h.completed(), busy = h.completed();
  const lines = await h.live(asking.id, "waiting", { questions: [{ questionId: "q1", title: "Which database?", options: ["Postgres", "SQLite", "Skip"] }] });
  await h.live(confirm.id, "waiting", { prompt: { kind: "confirm", title: "Allow rm -rf build?", since: "2026-11-10T07:00:00.000Z" } });
  await h.live(select.id, "waiting", { prompt: { kind: "select", title: "Pick a theme", since: "2026-11-10T07:00:00.000Z" } });
  await h.live(busy.id, "busy");
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.deepEqual([asking, confirm, select, busy].map((s) => items.get(s.id)!.questionKind), ["input", "approval", undefined, undefined]);
  assert.deepEqual((await h.adapter.report(asking.id)).choices, ["Postgres", "SQLite", "Skip"]);
  for (const s of [confirm, select, busy]) assert.equal((await h.adapter.report(s.id)).choices, null);
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: asking.id, message: "SQLite", questionId: "q1" }, "tap"), { ok: true });
  assert.deepEqual({ ...lines[0], id: undefined }, { id: undefined, type: "answer", questionId: "q1", value: "SQLite" });
});

test("a tap answers only the question it was for: one asked instead, or none, while Local's check awaited sends nothing", async (t) => {
  for (const next of [[{ questionId: "q2", title: "Delete production?", options: ["Yes", "No"] }], []]) {
    const h = harness(t), s = h.completed();
    const lines = await h.live(s.id, "waiting", { questions: [{ questionId: "q1", title: "Deploy?", options: ["Yes", "No"] }] });
    await h.adapter.start();
    const local = new Local([{ prefix: "pi", adapter: h.adapter }], h.policy);
    // Pi asks another question (or none, and goes on working) after Local looked, while the adapter's check yields.
    const registry = join(h.agent, "10and2", `${s.id}.json`), check = h.adapter.check.bind(h.adapter);
    let moved = false;
    h.adapter.check = async (a) => {
      const why = await check(a);
      if (!moved) { moved = true; writeFileSync(registry, JSON.stringify({ ...JSON.parse(readFileSync(registry, "utf8")), questions: next, status: next.length ? "waiting" : "busy" })); }
      return why;
    };
    assert.deepEqual(await local.execute({ kind: "follow_up", itemId: `pi:${s.id}`, message: "Yes", questionId: "q1" }, "old-tap"), { ok: false, error: ANSWERED });
    assert.deepEqual(lines, [], next.length ? "never the answer to the question asked since" : "never sent as a steer");
  }
});

test("a follow-up to an open Pi goes through its socket as a steer, and counts on the extension's ack, once", async (t) => {
  const h = harness(t), s = h.completed(); const lines = await h.live(s.id, "busy");
  await h.adapter.start();
  assert.equal(await h.adapter.check(follow(s.id, "Also check the README")), null);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Also check the README"), "steer"), { ok: true });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, "user"); assert.equal(lines[0].text, "Also check the README"); assert.equal(lines[0].deliverAs, "steer");
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Also check the README"), "steer"), { ok: true });
  assert.equal(lines.length, 1, "the same key never sends twice");
  const reused = await h.adapter.execute(follow(s.id, "Other words"), "steer");
  assert.equal(reused.ok, false);
});

test("an open Pi that doesn't ack is unknown and never resent; one that can't be reached says so", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 200 }), s = h.completed(); const lines = await h.live(s.id, "idle", {}, { silent: true });
  await h.adapter.start();
  const first = await h.adapter.execute(follow(s.id, "Hello"), "quiet");
  assert.equal(first.ok, false); if (!first.ok) { assert.equal(first.unknown, true); assert.match(first.error, /won't send it again/); }
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Hello"), "quiet"), first);
  assert.equal(lines.length, 1);

  const g = harness(t, { acceptanceTimeoutMs: 200 }), u = g.completed(), socket = g.socketFor(u.id);
  writeFileSync(join(g.agent, "10and2", `${u.id}.json`), JSON.stringify({ sessionId: u.id, cwd: g.cwd, pid: process.pid, status: "idle", socket }));
  if (!WINDOWS) writeFileSync(socket, ""); // a socket file nobody listens on (on Windows, a pipe nobody made)
  await g.adapter.start();
  const gone = await g.adapter.execute(follow(u.id, "Hello"), "gone");
  assert.equal(gone.ok, false); if (!gone.ok) { assert.equal(gone.unknown, undefined); assert.match(gone.error, /couldn't reach/); }
});

test("with steering off, an open Pi is refused in words and nothing is sent", async (t) => {
  const h = harness(t, { policy: { steer: false } }), s = h.completed(); const lines = await h.live(s.id, "idle");
  await h.adapter.start();
  const why = await h.adapter.check(follow(s.id, "x"));
  assert.equal(why, "It's open in Pi, and this computer doesn't let 10 & 2 send to open sessions.");
  assert.equal(h.adapter.refusals()[s.id]?.follow_up, why);
  const r = await h.adapter.execute(follow(s.id, "x"), "no-steer");
  assert.deepEqual(r, { ok: false, error: why });
  assert.equal(lines.length, 0);

  const capped = harness(t, { policy: { maxRuntimeMode: "auto" } }), c = capped.completed(); await capped.live(c.id, "idle");
  await capped.adapter.start();
  assert.deepEqual(await capped.adapter.execute(follow(c.id, "Fine"), "open-capped"), { ok: true }, "an open session is the user's own run: the ceiling doesn't stop a steer");
});

test("the extension's question is answered with the option the user named, else their words", async (t) => {
  const h = harness(t), s = h.completed();
  const lines = await h.live(s.id, "waiting", { questions: [{ questionId: "q7", title: "Which database?", options: ["Postgres", "SQLite", "Skip"] }] });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(s.id, "SQLite, please."), "answer"), { ok: true });
  assert.deepEqual({ ...lines[0], id: undefined }, { id: undefined, type: "answer", questionId: "q7", value: "SQLite" });
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Neither, use DuckDB"), "answer-2"), { ok: true });
  assert.equal(lines[1].value, "Neither, use DuckDB");

  const off = harness(t, { policy: { answer: false } }), o = off.completed();
  const none = await off.live(o.id, "waiting", { questions: [{ questionId: "q8", title: "Which?", options: ["A"] }] });
  await off.adapter.start();
  assert.match((await off.adapter.check(follow(o.id, "A")))!, /doesn't let 10 & 2 answer/);
  assert.equal(none.length, 0);
});

test("a session nothing has open is continued headless by the runner, in its own folder, counted from its file", async (t) => {
  const h = harness(t), s = h.completed();
  await h.adapter.start();
  assert.equal(await h.adapter.check(follow(s.id, "Now add tests")), null);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Now add tests"), "closed"), { ok: true });
  const call = h.calls().find((c) => c.args)!;
  assert.deepEqual(call.args, ["--mode", "rpc", "-e", extensionSource(), "--session", s.path]);
  assert.equal(call.limit, null);
  assert.equal(call.cwd, h.cwd);
  assert.equal(call.headless, "1");
  await until(async () => (await h.adapter.report(s.id)).text === "ACK Now add tests");
  await h.finished(s.id);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Now add tests"), "closed"), { ok: true });
  assert.equal(h.calls().filter((c) => c.args).length, 1, "the same key never runs twice");
});

test("a headless turn whose reply is in is over, told once and not stopped, though its runner still runs; no follow-up goes until that's gone", async (t) => {
  const h = harness(t), s = h.completed(), script = join(h.root, "linger.mjs"), release = join(h.root, "release"), entry = join(h.agent, "10and2", `${s.id}.json`);
  // A runner that takes its time to exit, as on a busy machine.
  writeFileSync(script, `import { existsSync } from "node:fs"; import { runPiTurn } from ${JSON.stringify(new URL("../src/pi/turn.ts", import.meta.url).href)};
    const code = await runPiTurn(); while (!existsSync(${JSON.stringify(release)}) && existsSync(${JSON.stringify(h.agent)})) await new Promise((r) => setTimeout(r, 20)); process.exit(code);`);
  t.after(() => { if (existsSync(h.root)) writeFileSync(release, ""); });
  const a = h.reopen({ entryScript: script }), told: string[] = [];
  const now = async () => (await a.list()).find((i) => i.id === s.id)!.status;
  await a.start();
  assert.deepEqual(await a.execute(follow(s.id, "Now add tests"), "linger"), { ok: true });
  // Its Pi, as the extension shows it: at work, then settled, then gone.
  await h.live(s.id, "busy"); assert.equal(await now(), "running");
  await until(async () => (await a.report(s.id)).text === "ACK Now add tests");
  assert.equal(await now(), "running", "its Pi says it's still at it");
  a.watch((ids) => { if (ids.includes(s.id)) told.push((a as any).rows.get(s.id).item.status); });
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(readFileSync(entry, "utf8")), status: "idle" })); assert.equal(await now(), "completed");
  rmSync(entry);
  assert.equal(await now(), "completed");
  const other = h.reopen(); await other.start();
  assert.equal((await other.list()).find((i) => i.id === s.id)!.status, "completed", "another process says so too");
  assert.match((await a.execute({ kind: "stop", itemId: s.id }, "late-stop") as { error: string }).error, /isn't running right now/);
  assert.match((await a.execute(follow(s.id, "And more"), "too-soon") as { error: string }).error, /already running that session/);
  writeFileSync(release, "");
  await until(async () => (await a.check(follow(s.id, "And more"))) === null);
  assert.equal(await now(), "completed");
  assert.deepEqual(told, ["completed"]);
  assert.equal(h.calls().filter((c) => c.args).length, 1);
});

test("Driver's own run counts as running until its own turn's end is in the file, however it ends", async (t) => {
  const h = harness(t, { policy: { actions: ["follow_up", "stop"] } }); await h.adapter.start();
  const store = (h.adapter as any).store, start = procStart(process.pid);
  const is = async (id: string, status: string, why: string) => {
    assert.equal((await h.adapter.list()).find((i) => i.id === id)?.status, status, why);
    const stop = await h.adapter.check({ kind: "stop", itemId: id });
    if (status === "running") assert.equal(stop, null, why); else assert.match(stop!, /isn't running/, why);
    assert.match((await h.adapter.check(follow(id, "More")))!, /already running/, why);
  };
  for (const [stop, status] of [["stop", "completed"], ["error", "failed"], ["aborted", "cancelled"]] as const) {
    const s = h.completed(), before = (await h.adapter.list()).find((i) => i.id === s.id)!.lastRunAt;
    assert.ok(store.begin(`run-${stop}`, "h", s.id, before)); store.started(s.id, process.pid, start);
    await is(s.id, "running", "the turn before's end isn't this one's");
    s.user("Go on."); await is(s.id, "running", "its words are in");
    s.assistant("Looking.", "toolUse"); await is(s.id, "running", "at work");
    s.assistant(stop === "stop" ? "Done." : "", stop); await is(s.id, status, "over");
    s.user("And this."); await is(s.id, "running", "it went on");
    store.ended(s.id);
  }
  // New work has no turn before. One from an older release, or started without the extension (nothing then says whether
  // Pi is trying again after an error), runs until its runner is gone.
  const fresh = h.session(); fresh.user("Start."); store.begin("run-new", "h", fresh.id, ""); store.started(fresh.id, process.pid, start);
  await is(fresh.id, "running", "new work"); fresh.assistant("Started."); await is(fresh.id, "completed", "new work, over");
  const unsaid = h.completed(); store.begin("run-old", "h", unsaid.id); store.started(unsaid.id, process.pid, start);
  unsaid.user("Go on."); unsaid.assistant("", "error"); await is(unsaid.id, "running", "nothing says it's over");
});

test("words starting with a slash stay words in a headless turn", async (t) => {
  assert.equal(promptText("/compact now"), " /compact now");
  assert.equal(promptText("plain"), "plain");
  const h = harness(t), s = h.completed(); await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(s.id, "/compact now"), "slash"), { ok: true });
  assert.equal(h.calls().find((c) => c.prompt)!.prompt, " /compact now");
  await h.finished(s.id);
});

test("a headless turn with no evidence in the file is unknown and never repeated", async (t) => {
  const old = process.env.FAKE_PI_NEVER_ECHO; process.env.FAKE_PI_NEVER_ECHO = "1";
  t.after(() => { if (old === undefined) delete process.env.FAKE_PI_NEVER_ECHO; else process.env.FAKE_PI_NEVER_ECHO = old; });
  const h = harness(t, { acceptanceTimeoutMs: 300 }), s = h.completed(); await h.adapter.start();
  const first = await h.adapter.execute(follow(s.id, "Lost?"), "unknown");
  assert.equal(first.ok, false); if (!first.ok) { assert.equal(first.unknown, true); assert.match(first.error, /won't send it again/); }
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Lost?"), "unknown"), first);
  await until(() => h.calls().some((c) => c.prompt));
  assert.equal(h.calls().filter((c) => c.args).length, 1);
  // Once the runner is gone, the saved receipt alone must prevent a second send after a restart.
  await h.finished(s.id);
  const again = h.reopen(); await again.start();
  assert.deepEqual(await again.execute(follow(s.id, "Lost?"), "unknown"), first);
});

test("a Pi that refuses the words and ends is answered then, not at the deadline, and never sent again", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: NEVER_MS }), s = h.completed(), ran = join(h.root, "ran"), script = join(h.root, "refuse.cjs");
  writeFileSync(script, `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x"); process.stdin.once("data", () => console.log(JSON.stringify({ id: "turn", type: "response", command: "prompt", success: false, error: "No API key" }))).on("end", () => process.exit(0));`);
  const a = h.reopen({ piCommand: [NODE, script] }); await a.start();
  const first = await answered(a.execute(follow(s.id, "Anyone there?"), "ended")); unknown(first);
  assert.deepEqual(await a.execute(follow(s.id, "Anyone there?"), "ended"), first);
  assert.equal(readFileSync(ran, "utf8"), "x");
});

test("words a Pi writes after its runner was killed still count", { skip: WINDOWS && "Windows can't say what a process left behind" }, async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: NEVER_MS }), s = h.completed(), script = join(h.root, "orphan.cjs");
  const record = JSON.stringify({ type: "message", id: "late", parentId: null, message: { role: "user", content: [{ type: "text", text: "Late but taken" }] } }) + "\n";
  writeFileSync(script, `process.stdin.once("data", () => { process.kill(process.ppid, "SIGKILL"); setTimeout(() => { require("node:fs").appendFileSync(${JSON.stringify(s.path)}, ${JSON.stringify(record)}); process.exit(0); }, ${LATE_MS}); });`);
  const a = h.reopen({ piCommand: [NODE, script] }); await a.start();
  assert.deepEqual(await answered(a.execute(follow(s.id, "Late but taken"), "orphan")), { ok: true });
});

test("a missing pi is said plainly, and nothing counts as sent", async (t) => {
  const h = harness(t), s = h.completed();
  const a = h.reopen({ piCommand: [join(h.root, "no-such-pi")] }); await a.start();
  assert.deepEqual(await a.execute(follow(s.id, "Hello"), "no-pi"), { ok: false, error: "Pi couldn't be started. Check that it's installed on this machine." });
});

test("a closed session is continued with nothing installed, held to what this computer allows and to what Driver started it with", async (t) => {
  for (const [mode, limit] of [["approval-required", "approval-required"], ["auto", "auto"], ["full-access", null]] as const) {
    const h = harness(t, { policy: { limits: { pi: { maxRuntimeMode: mode } } } }), s = h.completed(); await h.adapter.start();
    assert.deepEqual(await h.adapter.execute(follow(s.id, "More"), "k"), { ok: true });
    assert.equal(h.calls().find((c) => c.args)!.limit, limit);
    await h.finished(s.id);
    if (mode !== "full-access") continue;
    const started: any = await h.adapter.execute({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "Look", profile: { ...normal, runtimeMode: "approval-required" } }, "start");
    assert.equal(started.ok, true); await h.finished(started.itemId);
    assert.deepEqual(await h.adapter.execute(follow(started.itemId, "And this"), "again"), { ok: true }); await h.finished(started.itemId);
    assert.deepEqual(h.calls().filter((c) => c.args).slice(1).map((c) => c.limit), ["approval-required", "approval-required"]);
  }
});

test("a Pi that doesn't say it holds to its limit is sent nothing", async (t) => {
  const h = harness(t, { policy: { maxRuntimeMode: "approval-required" } }), s = h.completed(), before = readFileSync(s.path, "utf8"); await h.adapter.start();
  process.env.FAKE_PI_NO_LIMIT = "1"; t.after(() => { delete process.env.FAKE_PI_NO_LIMIT; });
  const r: any = await h.adapter.execute(follow(s.id, "More"), "k");
  assert.equal(r.ok, false); assert.equal(r.unknown, undefined); assert.match(r.error, /nothing was sent/);
  assert.equal(h.calls().some((c) => c.prompt), false); assert.equal(readFileSync(s.path, "utf8"), before);
});

test("a running Pi that isn't registered could have any session open, so none that looks closed is continued", async (t) => {
  const h = harness(t), closed = h.completed(), open = h.completed(); await h.live(open.id, "idle"); await h.adapter.start();
  const pi = (pid: number, ppid = 1) => ({ pid, ppid, args: ["pi"], cwd: "/elsewhere", startMs: 0 });
  h.running.procs = [pi(process.pid)];
  assert.equal(await h.adapter.check(follow(closed.id, "x")), null, "the registered one has its own session open");
  h.running.procs = [pi(4_000_001, process.pid)];
  assert.match((await h.adapter.check(follow(closed.id, "x")))!, /could have that session open/, "one the program Driver runs in started");
  (h.adapter as any).modelsPid = 4_000_001;
  assert.equal(await h.adapter.check(follow(closed.id, "x")), null, "Driver's own, asked for its models");
  h.running.procs = [pi(4_000_002)];
  assert.match((await h.adapter.execute(follow(closed.id, "x"), "k") as any).error, /could have that session open/);
  assert.match(h.adapter.refusals()[closed.id]!.follow_up!, /could have that session open/);
  assert.equal(await h.adapter.check(follow(open.id, "x")), null, "one it can reach still takes words");
  const hidden = randomUUID(); await h.live(hidden, "idle", { cwd: h.root, pid: process.ppid }); h.running.procs = [pi(process.ppid)];
  assert.equal((await h.adapter.list()).some((i) => i.id === hidden), false);
  assert.equal(await h.adapter.check(follow(closed.id, "x")), null, "nor does one registered in a folder Driver may not see");
  h.running.procs = []; h.running.failed = true;
  assert.match((await h.adapter.check(follow(closed.id, "x")))!, /couldn't list what's running/);
  assert.deepEqual(h.adapter.refusals(), {});
  h.running.failed = false;
  // Its own run of one session doesn't keep the others waiting.
  process.env.FAKE_PI_HOLD_MS = "1500"; t.after(() => { delete process.env.FAKE_PI_HOLD_MS; });
  assert.deepEqual(await h.adapter.execute(follow(closed.id, "Go"), "run"), { ok: true });
  const other = h.completed(); await h.adapter.list();
  h.running.procs = [pi(4_000_003, (h.adapter as any).store.run(closed.id).pid)];
  assert.equal(await h.adapter.check(follow(other.id, "x")), null);
  assert.equal(h.calls().filter((c) => c.args).length, 1);
  await h.finished(closed.id);
});

test("where a command lists processes, a send rests on a list begun after its check", async (t) => {
  const h = harness(t), s = h.completed();
  let rows: any[] = [], lists = 0;
  const processes = sharedProcesses([isPi], "win32", 10_000, Date.now, async () => { lists++; return rows; });
  const a = h.reopen({ processes }); await a.start(); await a.list();
  assert.equal(lists, 0, "reading needs none");
  assert.equal(await a.check(follow(s.id, "x")), null);
  rows = [{ pid: 4_000_001, args: ["node.exe", "C:\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js"], startMs: 0 }];
  assert.match((await a.execute(follow(s.id, "x"), "k") as any).error, /could have that session open/, "one opened since the last list");
  processes.begin = async () => {};
  rows = [];
  assert.equal((await a.execute(follow(s.id, "x"), "k2")).ok, false, "with no new list, nothing is sent");
  assert.equal(h.calls().length, 0);
});

test("a Pi is told by the name it takes, or by its script", () => {
  for (const args of [["pi"], ["pi-rpc"], ["/opt/bin/pi", "--resume"], ["C:\\Tools\\pi.exe"], ["node", "/usr/bin/pi", "-c"], ["C:\\Program Files\\nodejs\\node.exe", "C:\\n\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js"],
    ["bun", "/src/pi/packages/coding-agent/src/cli.ts"], ["node", "--max-old-space-size=4096", "/n/@mariozechner/pi-coding-agent/dist/cli.js"]]) assert.equal(isPi(args), true, args.join(" "));
  for (const args of [[], ["pipewire"], ["pip"], ["vim", "/home/me/pi"], ["node", "/home/me/pi/server.js"], ["node", "10and2", "pi-turn"], ["bash", "-c", "pi"]]) assert.equal(isPi(args), false, args.join(" "));
});

test("Pi's models are offered, its own choice first, and new work starts on the one named", async (t) => {
  const h = harness(t); h.completed();
  const a = h.reopen({ readModels: true }); await a.start(); await until(() => a.places()[0]!.models!.length > 0);
  assert.deepEqual(a.places()[0]!.models, [{ id: "acme/two:b", name: "Two", provider: "acme" }, { id: "acme/one", name: "One", provider: "acme" }]);
  const placeId = a.places()[0]!.id, started: any = await a.execute({ kind: "start_work", placeId, message: "Go", profile: { ...build, workspace: "root" }, model: "acme/two:b" }, "m");
  assert.equal(started.ok, true);
  assert.deepEqual(h.calls().filter((c) => c.args).at(-1)!.args.slice(-2), ["--model", "acme/two:b"]);
  assert.match((await a.check({ kind: "start_work", placeId, message: "Go", profile: build, model: "acme/three" }))!, /doesn't offer that model/);
  await h.finished(started.itemId);
});

test("a program's Pi that keeps no session isn't listed", async (t) => {
  const h = harness(t); await h.live(randomUUID(), "idle", { mode: "rpc" }); const own = randomUUID(); await h.live(own, "idle", { mode: "tui" }); await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.id), [own]);
});

test("a run's checks come from its commands' exits, and are the same after a restart, with no word of them kept", async (t) => {
  const h = harness(t), s = h.session(); let n = 0;
  const run = (name: string, args: any, text: string, isError = false) => {
    const id = `call-${++n}`;
    s.add({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" } });
    s.add({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError } });
  };
  const checks = async (a = h.adapter) => (await a.report(s.id)).checks;
  s.user("Fix it"); run("bash", { command: "npm test" }, "1 failing\n\nCommand exited with code 1", true); s.assistant("It fails.");
  await h.adapter.start();
  assert.deepEqual(await checks(), { tests: { ok: false, runs: 1, failed: 1, label: "npm test" } });
  s.user("Again"); run("edit", { path: "a" }, "ok"); run("bash", { command: "npm test" }, "fine"); run("bash", { command: "npm run lint -- secret-word" }, "no\n\nCommand timed out after 5 seconds", true); s.assistant("It passes.");
  const passed = { tests: { ok: true, runs: 1, failed: 0, label: "npm test", edited: true } };
  assert.deepEqual(await checks(), passed);
  // While a run goes on: its checks so far, and whose they are.
  const asked = s.user("And now"); run("bash", { command: "npm test" }, "1 failing\n\nCommand exited with code 1", true); await h.live(s.id, "busy");
  const going = await h.adapter.report(s.id);
  assert.deepEqual([going.running!.tests!.ok, going.runningId, going.checks], [false, asked, passed]);
  rmSync(join(h.agent, "10and2", `${s.id}.json`)); run("bash", { command: "npm test" }, "fine"); s.assistant("Good.");
  const mended = { tests: { ok: true, runs: 2, failed: 1, label: "npm test" } };
  assert.deepEqual(await checks(), mended);
  // A call another process reads the end of.
  s.user("Once more"); s.add({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "late", name: "bash", arguments: { command: "npm test -- secret-word" } }], stopReason: "toolUse" } });
  await h.adapter.list(); await h.adapter.close();
  assert.equal(readdirSync(join(h.root, "state")).filter((f) => f.startsWith("sessions.db")).some((f) => readFileSync(join(h.root, "state", f)).includes("secret-word")), false);
  const next = h.reopen(); await next.start();
  assert.deepEqual(await checks(next), mended);
  s.add({ type: "message", message: { role: "toolResult", toolCallId: "late", toolName: "bash", content: [{ type: "text", text: "1 failing\n\nCommand exited with code 1" }], isError: true } }); s.assistant("Broken.");
  assert.equal((await checks(next))!.tests!.ok, false);
});

test("a limited run may only read, or also edit in its folder; anything else is refused, whoever's tool it is", async (t) => {
  const h = harness(t), extension = await loadExtension(h.root), outside = join(h.root, "outside"); mkdirSync(outside); mkdirSync(join(h.cwd, "src")); writeFileSync(join(h.cwd, "src", "a.ts"), "");
  t.after(() => { delete process.env.TENANDTWO_PI_LIMIT; });
  const held = (limit?: string) => { if (limit) process.env.TENANDTWO_PI_LIMIT = limit; else delete process.env.TENANDTWO_PI_LIMIT; const p = openPi({ id: randomUUID(), cwd: h.cwd, file: null }); extension(p.api); return p; };
  const free = held(); assert.deepEqual([free.commands, free.call("bash")], [[], undefined]);
  const reads = held("approval-required"); assert.deepEqual(reads.commands, ["10and2-limit-approval-required"]);
  for (const name of ["read", "grep", "find", "ls"]) assert.equal(reads.call(name), undefined);
  for (const name of ["bash", "edit", "write", "codemode", "mcp__x__y"]) assert.equal(reads.call(name, { path: "src/a.ts" }).block, true, name);
  reads.tools.splice(0, 1, { name: "read", sourceInfo: { source: "local" } }); assert.equal(reads.call("read").block, true, "another extension's, of the same name");

  const edits = held("auto-accept-edits"), change = (path: unknown, tool = "write") => { const input = { path }; return edits.call(tool, input)?.block ? null : input.path; };
  assert.equal(edits.call("bash").block, true);
  // Its real name: Windows can give the folder by a short one (`RUNNER~1`).
  const real = realpathSync.native(h.cwd);
  assert.equal(change("src/a.ts", "edit"), join(real, "src", "a.ts")); assert.equal(change(join(h.cwd, "new", "b.ts")), join(real, "new", "b.ts"));
  for (const path of ["../outside/x", join(outside, "x"), "~/x", "@x", "file:///x", "", ".", 5, ".git/hooks/pre-commit", ".pi/extensions/x.ts", "src/../../outside/x", "src/a.ts/x"]) assert.equal(change(path), null, String(path));
  symlinkSync(outside, join(h.cwd, "link"), "junction"); assert.equal(change("link/x"), null, "a link out of the folder");
  if (!WINDOWS) { symlinkSync(join(outside, "gone"), join(h.cwd, "dangling")); assert.equal(change("dangling"), null); }
  writeFileSync(join(outside, "shared"), ""); linkSync(join(outside, "shared"), join(h.cwd, "shared")); assert.equal(change("shared"), null, "a file with another name elsewhere");
});

test("new work starts headless under a session id from its key, named, in the place's folder", async (t) => {
  const h = harness(t); h.completed(); await h.adapter.start();
  const place = h.adapter.places()[0]!.id;
  // The title goes to Pi with the words, never on its command line: on Windows a command script's shell would read it.
  const title = `-Fastest "lap" & 100% ^ more`;
  const started = await h.adapter.execute({ kind: "start_work", placeId: place, title, message: "Show the fastest lap", profile: build }, "start-1");
  const id = sessionForKey("start-1");
  assert.deepEqual(started, { ok: true, itemId: id });
  assert.notEqual(id, sessionForKey("start-2"));
  const call = h.calls().find((c) => c.args)!;
  assert.deepEqual(call.args, ["--mode", "rpc", "-e", extensionSource(), "--session-id", id]);
  assert.equal(call.cwd, h.cwd);
  await until(() => h.calls().some((c) => c.prompt));
  const order = h.calls().filter((c) => !c.args);
  assert.deepEqual(order.map((c) => c.name ?? c.prompt), [title, "Show the fastest lap"], "named before its first words, exactly as given");
  await until(async () => (await h.adapter.list()).some((i) => i.id === id && i.title === title));
  assert.deepEqual(await h.adapter.execute({ kind: "start_work", placeId: place, title, message: "Show the fastest lap", profile: build }, "start-1"), started);
  assert.equal(h.calls().filter((c) => c.args).length, 1);

  await h.finished(id);
  const untitledId = sessionForKey("start-untitled");
  const untitled = await h.adapter.execute({ kind: "start_work", placeId: place, message: "Tidy the README", profile: build }, "start-untitled");
  assert.deepEqual(untitled, { ok: true, itemId: untitledId });
  await h.finished(untitledId);
  assert.deepEqual(h.calls().filter((c) => c.args)[1]?.args, ["--mode", "rpc", "-e", extensionSource(), "--session-id", untitledId]);
  assert.equal(h.calls().filter((c) => c.name).length, 1, "untitled work isn't named");
  assert.deepEqual(h.adapter.places()[0]!.models, [], "none until Pi has listed them, so none can be named");
  assert.deepEqual(await h.adapter.execute({ kind: "start_work", placeId: place, message: "Go", profile: build, model: "anthropic/opus" }, "start-model"), { ok: false, error: "Pi doesn't offer that model on this computer right now." });
  assert.equal(h.calls().filter((c) => c.args).length, 2);
});

test("on Windows an open Pi is reached only through a pipe of the extension's own form, while its process is alive", (t) => {
  const h = harness(t), dir = join(h.agent, "10and2");
  const pipe = () => `\\\\.\\pipe\\10and2-pi-${randomUUID()}`;
  const entry = (socket: unknown, pid = process.pid) => {
    const id = randomUUID();
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sessionId: id, cwd: h.cwd, pid, status: "idle", ...(socket === undefined ? {} : { socket }) }));
    return id;
  };
  const ours = pipe(), upper = ours.toUpperCase().replace("\\\\.\\PIPE", "\\\\.\\pipe");
  const good = entry(ours), shouting = entry(upper);
  const refused = [
    entry(`\\\\fileserver\\pipe\\10and2-pi-${randomUUID()}`), // another machine
    entry(`\\\\?\\pipe\\10and2-pi-${randomUUID()}`),
    entry("\\\\.\\pipe\\10and2-hooks-1234"), // someone else's pipe
    entry(`${ours}\\..\\x`),
    entry(join(dir, "x.sock")), // a file, as on Unix
    entry(undefined),
    entry(42),
    entry(pipe(), 2 ** 22 + 12345), // its Pi is gone
  ];
  const win = readRegistry(h.agent, "win32");
  assert.equal(win.get(good)?.socket, ours);
  assert.equal(win.get(shouting)?.socket, upper, "pipe names ignore case");
  assert.deepEqual(refused.filter((id) => win.has(id)), []);
  // Elsewhere the socket is the file beside the entry, whatever the entry names, and only while that file is there.
  writeFileSync(join(dir, `${good}.sock`), "");
  const unix = readRegistry(h.agent, "linux");
  assert.equal(unix.get(good)?.socket, join(dir, `${good}.sock`));
  assert.deepEqual([...unix.keys()], [good]);
});

test("on Windows a Pi whose pid refuses the check (an administrator's, or another account's) is open but out of reach: nothing is sent to it, and it isn't run headless", async (t) => {
  // The system's first process is one, unless these tests run as an administrator or in a sandbox whose first is theirs.
  const foreign = [1, 4].find((pid) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
  if (foreign === undefined) return t.skip("no process here refuses the check");
  const h = harness(t), s = h.completed();
  const sent = await h.live(s.id, "waiting", { pid: foreign, prompt: { kind: "confirm", title: "Ship it?", since: null }, questions: [{ questionId: "q1", title: "Ship it?", options: ["Yes", "No"] }] });
  // What it says it's doing can't be checked, so nothing it asks is announced.
  assert.deepEqual({ ...readRegistry(h.agent, "win32").get(s.id), updatedAt: null },
    { sessionId: s.id, sessionFile: null, cwd: h.cwd, name: null, pid: foreign, mode: "tui", status: "idle", prompt: null, questions: [], socket: null, updatedAt: null });
  if (!WINDOWS) assert.equal(readRegistry(h.agent, "linux").get(s.id)?.status, "waiting", "elsewhere it's running, and reached");
  const adapter = h.reopen({ platform: "win32" });
  await adapter.start();
  const item = (await adapter.list()).find((i) => i.id === s.id)!;
  assert.equal(item.pendingQuestion, false);
  assert.equal((await adapter.report(s.id)).question, null);
  const unreachable = "10 & 2 couldn't reach that session. Is it still open?";
  assert.equal(adapter.refusals()[s.id]?.follow_up, unreachable);
  assert.deepEqual(await adapter.execute(follow(s.id, "Yes"), "k"), { ok: false, error: unreachable });
  assert.deepEqual(sent, [], "nothing went to its pipe");
  assert.deepEqual(h.calls(), [], "no headless Pi on the session it has open");
});

test("a headless turn from the previous release, which named Pi as one string, is run, not refused", async () => {
  const turn = { pi: join(tmpdir(), `no-such-pi-${randomUUID()}`), cwd: tmpdir(), message: "Hello", sessionId: randomUUID() };
  assert.equal(await runPiTurn(Readable.from([JSON.stringify(turn)])), NOT_STARTED, "a missing Pi isn't started, and that's said, not 64");
  assert.equal(await runPiTurn(Readable.from(["{\"pi\":42}"])), 64);
});

test("the extension registers an open Pi where the connector reads it, takes words there, keeps a second Pi out, and leaves nothing behind", async (t) => {
  const h = harness(t), s = h.completed(), dir = join(h.agent, "10and2"), entry = join(dir, `${s.id}.json`);
  const extension = await loadExtension(h.root);
  const session = { id: s.id, cwd: h.cwd, file: s.path };
  const first = openPi(session), second = openPi(session, true), third = openPi(session, true);
  for (const p of [first, second, third]) { extension(p.api); t.after(() => p.emit("session_shutdown")); }
  await first.emit("session_start");
  const live = readRegistry(h.agent).get(s.id)!;
  assert.ok(live?.socket, "it's registered, where it can be reached");
  if (WINDOWS) assert.match(live.socket, PI_PIPE); else { assert.equal(live.socket, join(dir, `${s.id}.sock`)); assertPrivate(live.socket); }
  assert.equal(JSON.parse(readFileSync(entry, "utf8")).socket, live.socket, "the entry says where it listens");
  assertPrivate(entry);
  await first.emit("agent_start");
  assert.equal(readRegistry(h.agent).get(s.id)?.status, "busy");

  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Also the README"), "steer"), { ok: true });
  assert.deepEqual(first.sent, [["Also the README", { deliverAs: "steer" }]]);

  // A second Pi on the same session would split its file into branches: it says so, and stays out of Driver's way.
  await second.emit("session_start");
  assert.deepEqual(second.notes, [], "the extension loaded twice in one Pi isn't a second Pi");
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(readFileSync(entry, "utf8")), pid: process.ppid }));
  await second.emit("session_start");
  assert.equal(second.notes.length, 1);
  assert.equal(readRegistry(h.agent).get(s.id)?.socket, live.socket);
  await second.emit("session_shutdown");
  assert.ok(readRegistry(h.agent).has(s.id), "the first is still open");

  await first.emit("session_shutdown");
  assert.equal(existsSync(entry), false);
  if (!WINDOWS) assert.equal(existsSync(live.socket), false);
  assert.equal((await h.adapter.list()).find((i) => i.id === s.id)?.status, "completed");

  // A Pi that crashed left its entry (and on Unix its socket file): the next one takes the session.
  writeFileSync(entry, JSON.stringify({ sessionId: s.id, cwd: h.cwd, pid: 2 ** 22 + 12345, status: "busy", socket: h.socketFor(s.id) }));
  if (!WINDOWS) writeFileSync(join(dir, `${s.id}.sock`), "");
  await third.emit("session_start");
  assert.deepEqual(third.notes, []);
  assert.equal(JSON.parse(readFileSync(entry, "utf8")).pid, process.pid);
  assert.ok(readRegistry(h.agent).has(s.id));
  await third.emit("session_shutdown");
  assert.equal(existsSync(entry), false);
});

test("a Pi that exits with no session_shutdown takes its files with it, and never another Pi's", async (t) => {
  const h = harness(t), s = h.completed(), dir = join(h.agent, "10and2"), extension = await loadExtension(h.root);
  /** A Pi of its own process that opens the session, does `then`, and exits as when its terminal goes: what was there just before. */
  const exits = (then = "") => {
    const script = `import { readdirSync, writeFileSync } from "node:fs"; import { openPi } from ${JSON.stringify(new URL("./fixtures/pi/extension.ts", import.meta.url).href)};
      const extension = (await import(${JSON.stringify(pathToFileURL(join(h.root, "extension", "10and2.ts")).href)})).default, pi = openPi(${JSON.stringify({ id: s.id, cwd: h.cwd, file: s.path })}, true);
      extension(pi.api); await pi.emit("session_start"); ${then}
      writeFileSync(${JSON.stringify(join(h.root, "there"))}, JSON.stringify(readdirSync(${JSON.stringify(dir)}).sort())); process.exit(129);`;
    const ran = spawnSync(NODE, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(ran.status, 129, ran.stderr);
    return JSON.parse(readFileSync(join(h.root, "there"), "utf8"));
  };
  const files = [`${s.id}.json`, ...(WINDOWS ? [] : [`${s.id}.sock`])];
  assert.deepEqual(exits(), files, "it was registered");
  assert.deepEqual(readdirSync(dir), []);
  // It closed the session before, and another Pi has opened it since.
  exits(`await pi.emit("session_shutdown"); for (const f of ${JSON.stringify(files)}) writeFileSync(${JSON.stringify(dir)} + "/" + f, "another's");`);
  assert.deepEqual(files.map((f) => readFileSync(join(dir, f), "utf8")), files.map(() => "another's"));
  for (const f of files) rmSync(join(dir, f));
  // Another Pi had it open all along.
  const first = openPi({ id: s.id, cwd: h.cwd, file: s.path }); extension(first.api); t.after(() => first.emit("session_shutdown"));
  await first.emit("session_start"); exits();
  assert.equal(readRegistry(h.agent).get(s.id)?.pid, process.pid);
});

test("a Pi that's slow to close a session leaves the files of another that opens it meanwhile", async (t) => {
  const h = harness(t), s = h.completed(), extension = await loadExtension(h.root), session = { id: s.id, cwd: h.cwd, file: s.path };
  const first = openPi(session), second = openPi(session, true);
  for (const p of [first, second]) { extension(p.api); t.after(() => p.emit("session_shutdown")); }
  await first.emit("session_start");
  // Somebody's still connected to the first, so its server takes a while to close.
  const conn = createConnection(readRegistry(h.agent).get(s.id)!.socket!); t.after(() => conn.destroy());
  await new Promise((r) => { conn.once("data", r); conn.write('{"type":"status"}\n'); });
  const closing = first.emit("session_shutdown");
  await second.emit("session_start"); assert.deepEqual(second.notes, []);
  conn.destroy(); await closing;
  assert.ok(readRegistry(h.agent).get(s.id)?.socket, "the second's are there");
});

test("Pi's folders are read as Pi reads them: ~, ~/ and ~\\, file URLs, and on Windows Git Bash and WSL drive paths", () => {
  assert.equal(piPath("~", "/home/me", "linux"), "/home/me");
  assert.equal(piPath("~/pi", "/home/me", "linux"), "/home/me/pi");
  assert.equal(piPath("~\\pi", "/home/me", "linux"), "~\\pi", "a backslash is a name's own character elsewhere");
  assert.equal(piPath("file:///home/me/pi", "/home/me", "linux"), "/home/me/pi");
  assert.equal(piPath("/c/pi", "/home/me", "linux"), "/c/pi");
  const home = "C:\\Users\\me";
  assert.equal(piPath("~", home, "win32"), home);
  assert.equal(piPath("~\\pi\\agent", home, "win32"), "C:\\Users\\me\\pi\\agent");
  assert.equal(piPath("~/pi/agent", home, "win32"), "C:\\Users\\me\\pi\\agent");
  assert.equal(piPath("/c/Users/me/.pi-alt", home, "win32"), "C:\\Users\\me\\.pi-alt");
  assert.equal(piPath("/mnt/d/pi", home, "win32"), "D:\\pi");
  assert.equal(piPath("/cygdrive/e", home, "win32"), "E:\\");
  assert.equal(piPath("file:///C:/Users/me/pi", home, "win32"), "C:\\Users\\me\\pi");
  assert.equal(piPath("D:\\pi", home, "win32"), "D:\\pi");
  assert.equal(piPath("//server/share/pi", home, "win32"), "//server/share/pi");
});

test("on Windows Pi is run only when it's on PATH, never from the project's folder", (t) => {
  const h = harness(t), bin = join(h.root, "bin");
  mkdirSync(bin); writeFileSync(join(bin, "pi.cmd"), "@ECHO off\r\n"); writeFileSync(join(bin, "node.exe"), "");
  writeFileSync(join(h.cwd, "pi.exe"), ""); // what Windows would find first in the folder Pi runs in
  const env = (path: string) => ({ PATH: path, PATHEXT: ".COM;.EXE;.BAT;.CMD" });
  assert.equal(startable("pi", env(bin), "win32"), true);
  assert.equal(startable("pi", env(join(h.root, "nothing")), "win32"), false);
  assert.equal(startable(join(bin, "node.exe"), env(""), "win32"), true, "a path is run as it is");
  assert.equal(startable("pi", env(""), "linux"), true, "elsewhere spawn reports a missing one");
});

test("new work is refused for plan mode, or a profile above the ceiling", async (t) => {
  const h = harness(t); h.completed(); await h.adapter.start();
  const place = h.adapter.places()[0]!.id;
  assert.match((await h.adapter.check({ kind: "start_work", placeId: place, message: "x", profile: plan }))!, /no plan mode/);
  assert.equal((await h.adapter.execute({ kind: "start_work", placeId: place, message: "x", profile: plan }, "plan")).ok, false);

  const capped = harness(t, { policy: { maxRuntimeMode: "auto" } }); capped.completed(); await capped.adapter.start();
  const cappedPlace = capped.adapter.places()[0]!.id;
  assert.equal(await capped.adapter.check({ kind: "start_work", placeId: cappedPlace, message: "x", profile: build }), "The Build profile (full-access) asks for more access than this machine allows (permission ceiling: auto). Raise `maxRuntimeMode` in this computer's policy file to allow it.");
  assert.equal(await capped.adapter.check({ kind: "start_work", placeId: cappedPlace, message: "x", profile: normal }), null);
  assert.equal(h.calls().length + capped.calls().length, 0);

  const noStart = harness(t, { policy: { limits: { pi: { actions: ["follow_up"] } } } }); noStart.completed(); await noStart.adapter.start();
  assert.deepEqual(noStart.adapter.places(), []);
});

test("settle, snooze and archive are kept by the connector", async (t) => {
  const h = harness(t), a = h.completed(), b = h.completed(), c = h.completed(); await h.adapter.start();
  const until_ = new Date(h.clock.now + 3_600_000).toISOString();
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: a.id }, "s"), { ok: true });
  assert.deepEqual(await h.adapter.execute({ kind: "snooze", itemId: b.id, until: until_ }, "z"), { ok: true });
  assert.deepEqual(await h.adapter.execute({ kind: "archive", itemId: c.id }, "x"), { ok: true });
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.get(a.id)!.settled, true);
  assert.equal(items.get(b.id)!.snoozedUntil, until_);
  assert.equal(items.has(c.id), false);
  // A newer run brings a settled session back.
  h.clock.now += 60_000;
  a.user("More"); a.assistant("More done.");
  assert.equal((await h.adapter.list()).find((i) => i.id === a.id)!.settled, false);
});

test("the extension is installed, updated and removed only where the file is ours", async (t) => {
  const h = harness(t), path = join(h.agent, "extensions", "10and2.ts");
  // Or by Pi itself: `pi install npm:@self-deprecated/switchyard` loads this file alone, not the other agents' beside it.
  const root = join(import.meta.dirname, ".."), { pi } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(pi.extensions.map((f: string) => join(root, f)), [extensionSource()]);
  assert.equal(piExtensionStatus(h.agent).state, "missing");
  assert.deepEqual(installPiExtension(h.agent), { state: "installed", path });
  assert.equal(readFileSync(path, "utf8"), readFileSync(extensionSource(), "utf8"));
  assert.equal(readFileSync(path, "utf8").split(/\r?\n/)[0], MARKER);
  assert.equal(piExtensionStatus(h.agent).state, "installed");
  writeFileSync(path, `${MARKER}\n// an older copy\n`);
  assert.equal(piExtensionStatus(h.agent).state, "outdated");
  installPiExtension(h.agent);
  assert.equal(piExtensionStatus(h.agent).state, "installed");
  assert.equal(uninstallPiExtension(h.agent).state, "missing");
  assert.equal(existsSync(path), false);
  assert.equal(uninstallPiExtension(h.agent).state, "missing");

  writeFileSync(path, "// someone else's extension\n");
  assert.equal(piExtensionStatus(h.agent).state, "foreign");
  assert.throws(() => installPiExtension(h.agent), /another extension/);
  assert.equal(uninstallPiExtension(h.agent).state, "foreign");
  assert.equal(readFileSync(path, "utf8"), "// someone else's extension\n");
});

test("the extension's test command exists only when asked for", () => {
  const source = readFileSync(extensionSource(), "utf8");
  assert.match(source, /if \(process\.env\.TENANDTWO_PI_TEST === "1"\) \{\s*pi\.registerCommand\("tt-ask"/);
});

// The Skeptic on 3.10: an answer to Pi's question (its extension's dialog) is no message at all, so the Ledger drops its
// record of it (`sendLeftOut`).
test("an answer to Pi's question is never a person's message (sendLeftOut)", async (t) => {
  const h = harness(t), s = h.completed();
  await h.live(s.id, "waiting", { questions: [{ questionId: "q7", title: "Which database?", options: ["Postgres", "SQLite"] }] });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute(follow(s.id, "SQLite"), "answer"), { ok: true });
  assert.equal(h.adapter.sendLeftOut(follow(s.id, "SQLite"), "answer"), true);
  assert.equal(h.adapter.sendLeftOut(follow(s.id, "SQLite"), "steer"), false);
});

test("stop sends abort to a busy open Pi session and refuses an idle one", async (t) => {
  const h = harness(t), busy = h.completed(), idle = h.completed();
  const lines = await h.live(busy.id, "busy");
  await h.live(idle.id, "idle");
  await h.adapter.start();
  assert.match((await h.adapter.check({ kind: "stop", itemId: idle.id })) ?? "", /isn't running/);
  assert.equal(await h.adapter.check({ kind: "stop", itemId: busy.id }), null);
  assert.deepEqual(await h.adapter.execute({ kind: "stop", itemId: busy.id }, "stop-pi"), { ok: true });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, "abort");
});
