import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { uptime } from "node:os";
import { Transcript, projectFolder, t3Cwd } from "../src/claude/transcript.ts";
import { holderState, pidState, procStart, registrySnapshot, knownVersion, parsePsStart, darwinIdentity, parseTasklist, processImages, parseDarwinPs, listing } from "../src/claude/registry.ts";
import { harness, until, pause } from "./fixtures/claude/helpers.ts";
import { assertPrivate } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

test("registry validates process identity and refuses stale PID reuse", (t) => {
  const h = harness(t), id = randomUUID();
  h.registry(id, "busy");
  assert.equal(h.readRegistry()[0]?.status, ["linux", "darwin", "win32"].includes(process.platform) ? "busy" : null);
  // A failed Windows listing leaves the holder in place, without a verified status.
  const [unverified] = registrySnapshot(h.config, undefined, "win32", () => undefined).live;
  assert.equal(unverified?.verified, false);
  assert.equal(unverified.status, null);
  // Windows tells a reused pid only by its image (below): this test process is node.exe, as a Claude Code can be.
  h.registry(id, "busy", { procStart: process.platform === "darwin" ? "darwin:0" : "0" });
  assert.equal(h.readRegistry().length, ["linux", "darwin"].includes(process.platform) ? 0 : 1);
});

test("on Windows a pid is Claude Code's by its image, from one tasklist that's listed again for a pid it hasn't seen", () => {
  const listing = (rows: [string, number][]) => rows.map(([image, pid]) => `"${image}","${pid}","Console","1","123,456 K"`).join("\r\n") + "\r\n";
  assert.deepEqual([...parseTasklist(listing([["Claude.exe", 10], ["node.exe", 11]]) + "garbage\r\n\r\n")], [[10, "claude.exe"], [11, "node.exe"]]);
  let runs = 0, rows: [string, number][] = [["claude.exe", 101], ["node.exe", 102], ["bun.exe", 103], ["notepad.exe", process.pid]];
  const images = processImages(() => { runs++; return listing(rows); });
  // process.kill(pid, 0) must find it alive first: this process stands in for each.
  const state = (start: string | null, image: string) => pidState(process.pid, start, "win32", undefined, () => image);
  assert.equal(state("13380000000000000000", "claude.exe"), "verified", "Claude Code's own start (procStartFt) isn't compared");
  assert.equal(state(null, "node.exe"), "verified");
  assert.equal(state(null, "bun.exe"), "verified");
  assert.equal(state(null, "notepad.exe"), "dead", "a pid Windows gave to another program");
  assert.equal(state("win32:node.exe", "node.exe"), "verified", "a run of Driver's own, by the image it recorded");
  assert.equal(state("win32:claude.exe", "node.exe"), "dead");
  assert.equal(pidState(process.pid, null, "win32", undefined, () => undefined), "unverified", "no listing says nothing");
  assert.equal(pidState(process.pid, null, "win32", undefined, () => null), "dead", "not listed: gone");
  assert.equal(pidState(process.pid, null, "win32", undefined, images), "dead");
  assert.equal(images(101), "claude.exe"); assert.equal(runs, 1, "one listing serves every pid for a while");
  rows = [...rows, ["claude.exe", 104]];
  assert.equal(images(104), "claude.exe", "a pid started since is listed again"); assert.equal(runs, 2);
  assert.equal(images(999), null); assert.equal(runs, 3);
  assert.equal(procStart(104, "win32", images), "win32:claude.exe");
  assert.equal(procStart(999, "win32", images), null);
  let failed = 0;
  const failing = processImages(() => { failed++; return null; });
  assert.equal(failing(101), undefined); assert.equal(failing(102), undefined);
  assert.equal(failed, 1, "a listing that failed isn't tried again at once");
});

test("on macOS every pid's start and command come from one ps, kept for a couple of seconds, not two per session", () => {
  const out = "  101 Sat Nov 21 10:00:05 2026     /Users/me/.local/bin/claude\n  102 Sat Nov 21 09:59:00 2026     /bin/zsh\n junk\n";
  assert.deepEqual([...parseDarwinPs(out)], [[101, { lstart: "Sat Nov 21 10:00:05 2026", comm: "/Users/me/.local/bin/claude" }], [102, { lstart: "Sat Nov 21 09:59:00 2026", comm: "/bin/zsh" }]]);
  let runs = 0;
  const procs = listing(() => { runs++; return out; }, parseDarwinPs, 2000);
  const of = (pid: number) => () => procs(pid === process.pid ? 101 : pid);
  // process.kill(pid, 0) must find it alive first: this process stands in for each.
  for (let i = 0; i < 20; i++) assert.equal(pidState(process.pid, "darwin:" + Date.parse("Sat Nov 21 10:00:05 2026 UTC"), "darwin", undefined, undefined, of(process.pid)), "verified");
  assert.equal(procStart(101, "darwin", undefined, procs), `darwin:${Date.parse("Sat Nov 21 10:00:05 2026 UTC")}`);
  assert.equal(runs, 1, "twenty sessions' checks, one ps");
  assert.equal(pidState(process.pid, null, "darwin", undefined, undefined, () => ({ lstart: "Sat Nov 21 09:59:00 2026", comm: "/bin/zsh" })), "dead", "a pid macOS gave to another program");
  assert.equal(pidState(process.pid, null, "darwin", undefined, undefined, () => undefined), "unverified", "no listing says nothing");
});

test("on Windows an entry from before the computer started is gone", () => {
  const claude = () => "claude.exe";
  const boot = Date.now() - uptime() * 1000;
  // Claude Code's startedAt, as a number or a date: one a reboot left behind is gone whatever its pid now runs.
  assert.equal(pidState(process.pid, null, "win32", boot - 5 * 60_000, claude), "dead");
  assert.equal(pidState(process.pid, null, "win32", new Date(boot - 5 * 60_000).toISOString(), claude), "dead");
  assert.equal(pidState(process.pid, null, "win32", Date.now(), claude), "verified");
  assert.equal(pidState(process.pid, null, "win32", boot, claude), "verified", "a minute's margin for the clock");
  assert.equal(pidState(process.pid, null, "win32", undefined, claude), "verified", "no startedAt: its image alone");
  assert.equal(pidState(process.pid, null, "linux", boot - 5 * 60_000), "unverified", "elsewhere startedAt isn't read so");
});

test("on Windows a clock that steps forward doesn't make a live session look left behind by a reboot", (t) => {
  const claude = () => "claude.exe", startedAt = Date.now() - 1000, now = Date.now();
  // Further ahead than the computer has been up, so a boot worked out from this clock alone is after the session began.
  t.mock.method(Date, "now", () => now + uptime() * 1000 + 3_600_000);
  assert.equal(pidState(process.pid, null, "win32", startedAt, claude), "verified");
  assert.equal(pidState(process.pid, null, "win32", startedAt - uptime() * 1000 - 5 * 60_000, claude), "dead", "one from before it started still isn't");
});

test("on Windows a Claude Code that refuses the check (an administrator terminal's) still holds its session, where nothing is sent", (t) => {
  const h = harness(t), id = randomUUID(), claude = () => "claude.exe", kill = process.kill.bind(process);
  h.registry(id, "busy", { messagingSocketPath: "\\\\.\\pipe\\LOCAL\\cc-msg-0123abcd" });
  // As Windows answers a process run as administrator, or another account's.
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === process.pid && signal === 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });
  assert.equal(holderState(process.pid, null, "win32", undefined, claude), "foreign");
  assert.equal(holderState(process.pid, null, "win32", undefined, () => undefined), "foreign", "no listing: still held");
  assert.equal(holderState(process.pid, null, "win32", undefined, () => "notepad.exe"), "dead", "a pid Windows gave to another program");
  assert.equal(holderState(process.pid, null, "win32", undefined, () => null), "dead");
  assert.equal(holderState(process.pid, null, "win32", Date.now() - uptime() * 1000 - 5 * 60_000, claude), "dead", "left behind by a reboot");
  assert.equal(pidState(process.pid, "win32:node.exe", "win32", undefined, () => "node.exe"), "dead", "a run of Driver's own answers the check: that pid is another's now");
  assert.notEqual(holderState(process.pid, null, "linux"), "foreign", "elsewhere it's read as before");
  assert.notEqual(pidState(process.pid, null, "linux"), "dead");
  const [held] = registrySnapshot(h.config, undefined, "win32", claude).live;
  assert.deepEqual({ sessionId: held?.sessionId, foreign: held?.foreign, socket: held?.socket, status: held?.status, verified: held?.verified },
    { sessionId: id, foreign: true, socket: null, status: null, verified: false }, "no inbox and no status");
  assert.equal(registrySnapshot(h.config, undefined, "win32", claude).uncertain, false);
});

test("a follow-up to a session open where 10 & 2 can't reach it is refused in words, with nothing sent or resumed", async (t) => {
  const h = harness(t), f = h.completed();
  h.registry(f.id, "busy");
  await h.adapter.start();
  const row = (h.adapter as any).rows.get(f.id);
  const foreign = { ...row.live[0], foreign: true, socket: null, status: null, verified: false };
  assert.equal((h.adapter as any).followUpRefusal(f.id, { ...row, live: [foreign] }, false), "It's open where 10 & 2 can't reach it, such as an administrator terminal. Answer it there.");
  assert.match((h.adapter as any).followUpRefusal(f.id, { ...row, live: [{ ...foreign, foreign: false }] }, false), /older Claude Code/, "one without an inbox, as before");
});

test("a setup read checks that the current Claude Code transcript is still there", async (t) => {
  const h = harness(t, { adapter: { readCacheMs: 60_000 } }), f = h.completed();
  await h.adapter.start();
  assert.equal((await h.adapter.report(f.id, "setup")).text, "Synthetic answer.");
  const contents = readFileSync(f.path, "utf8");
  writeFileSync(f.path, contents.replace("Synthetic answer.", (s) => " ".repeat(s.length)));
  assert.equal((await h.adapter.report(f.id, "setup")).text.trim(), "", "a rewrite of the same length");
  writeFileSync(f.path, contents.replaceAll(h.cwd.replaceAll("\\", "\\\\"), "elsewhere"));
  await assert.rejects(h.adapter.report(f.id, "setup"), /isn't visible/);
  rmSync(f.path);
  await assert.rejects(h.adapter.report(f.id, "setup"), /isn't visible/);
});

test("Claude Code's folders for transcripts are named by its own rule, on every system", () => {
  assert.equal(projectFolder("/home/me/my_app.v2"), "-home-me-my-app-v2");
  assert.equal(projectFolder("/Users/me/My Project"), "-Users-me-My-Project");
  assert.equal(projectFolder("C:\\Users\\me\\proj"), "C--Users-me-proj");
  assert.equal(projectFolder("D:\\a\\10and2\\connector"), "D--a-10and2-connector");
  assert.equal(projectFolder("/" + "a".repeat(199)), "-" + "a".repeat(199));
  assert.equal(projectFolder("/" + "a".repeat(200)), null, "past 200 Claude Code adds a hash: found by id instead");
});

test("T3's folders are recognised without regard to case on Windows", () => {
  assert.equal(t3Cwd("C:\\Users\\Me\\.T3\\worktrees\\x", "win32", "c:\\users\\me"), true);
  assert.equal(t3Cwd("c:\\users\\me\\.t3", "win32", "C:\\Users\\Me"), true);
  assert.equal(t3Cwd("C:\\Users\\Me\\Workspaces\\driver\\T3-abc\\src", "win32", "C:\\Users\\Me"), true);
  assert.equal(t3Cwd("C:\\Users\\Me\\proj", "win32", "C:\\Users\\Me"), false);
  assert.equal(t3Cwd("/home/me/.T3/x", "linux", "/home/me"), false);
  assert.equal(t3Cwd("/home/me/.t3/x", "linux", "/home/me"), true);
});

test("unknown registry versions and missing procStart block writes without guessing a status", async (t) => {
  const h = harness(t), f = h.completed(); h.registry(f.id, "waiting", { version: "unrecognized" });
  await h.adapter.start();
  assert.equal((await h.adapter.list())[0]?.status, "idle");
  assert.equal((await h.adapter.list())[0]?.pendingQuestion, false);
  assert.match((await h.adapter.check({ kind: "follow_up", itemId: f.id, message: "x" }))!, /terminal/);
  // macOS and Windows still know a Claude Code by its program (ps, tasklist); Linux needs its start.
  h.registry(f.id, "busy", { procStart: null, procStartFt: null }); assert.equal(h.readRegistry()[0]?.status, ["darwin", "win32"].includes(process.platform) ? "busy" : null);
});

test("partial JSONL and split UTF-8 are read only after the newline, and old bytes are not parsed again", (t) => {
  const h = harness(t), f = h.transcript();
  const line = Buffer.from(JSON.stringify({ type: "assistant", uuid: "a", timestamp: new Date(h.clock.now).toISOString(), message: { content: [{ type: "text", text: "A 🦆 B" }], stop_reason: "end_turn" } }) + "\n");
  const split = line.indexOf(Buffer.from("🦆")) + 2;
  writeFileSync(f.path, line.subarray(0, split)); const reader = new Transcript(f.path); reader.read();
  assert.equal(reader.replies().length, 0); assert.equal(reader.offset, split);
  appendFileSync(f.path, line.subarray(split)); reader.read(); assert.equal(reader.reply?.text, "A 🦆 B");
  const offset = reader.offset; reader.read(); assert.equal(reader.offset, offset); assert.equal(reader.replies().length, 1);
  appendFileSync(f.path, '{"type":"future-record","timestamp":"2999-01-01T00:00:00Z"}\nnot json\n'); reader.read();
  assert.equal(reader.reply?.text, "A 🦆 B"); assert.notEqual(reader.updatedAt, "2999-01-01T00:00:00.000Z");
});

test("transcript replacement discards prior projection and partial line", (t) => {
  const h = harness(t), f = h.completed(), reader = new Transcript(f.path); reader.read(); assert.ok(reader.reply);
  const replacement = f.path + ".new"; writeFileSync(replacement, '{"type":"ai-title","aiTitle":"New conversation"}\n'); renameSync(replacement, f.path); reader.read();
  assert.equal(reader.reply, null); assert.equal(reader.title, "New conversation");
  writeFileSync(f.path, ""); reader.read(); assert.equal(reader.title, null);
});

test("final reply extraction keeps text and tool names, never tool inputs or thinking", async (t) => {
  const h = harness(t), f = h.completed();
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Next request." } });
  f.append({ type: "assistant", uuid: "tool", message: { content: [{ type: "thinking", thinking: "SECRET_THOUGHT" }, { type: "text", text: "Making progress." }, { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "SECRET_TOOL_INPUT" } }], stop_reason: "tool_use" } });
  h.registry(f.id, "waiting"); await h.adapter.start();
  const report = await h.adapter.report(f.id); assert.equal(report.text, "Synthetic answer."); assert.equal(report.question, "wants to run Bash");
  const item = (await h.adapter.list())[0]!; assert.equal(item.status, "waiting"); assert.equal(item.questionId, "tool-1");
  const publicData = JSON.stringify([item, report, await h.adapter.replies(f.id)]);
  assert.doesNotMatch(publicData, /SECRET_/);
  h.registry(f.id, "busy"); assert.equal((await h.adapter.report(f.id)).progress, "Making progress.");
});

test("what a waiting session waits on: a tool's permission is an approval, its own question input, and nothing says when it can't tell", async (t) => {
  const h = harness(t);
  const waiting = (tool: string | null) => {
    const f = h.completed();
    f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Next request." } });
    if (tool) f.append({ type: "assistant", uuid: `call-${tool}`, message: { content: [{ type: "tool_use", id: `tool-${tool}`, name: tool, input: tool === "AskUserQuestion" ? { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } : {} }], stop_reason: "tool_use" } });
    return f;
  };
  const bash = waiting("Bash"), ask = waiting("AskUserQuestion"), plan = waiting("ExitPlanMode"), unknown = waiting(null), idle = h.completed();
  // A tool that has its result isn't what it waits on: here, a question Claude Code hasn't written down yet.
  const ran = waiting("Read");
  ran.append({ type: "user", uuid: "result-1", message: { content: [{ type: "tool_result", tool_use_id: "tool-Read", content: "README" }] } });
  await h.adapter.start();
  const kinds: (string | undefined)[] = [];
  // The registry holds one session at a time here (one per process): each is the one waiting in turn.
  for (const f of [bash, ask, plan, unknown, ran, idle]) {
    h.registry(f.id, f === idle ? "idle" : "waiting");
    kinds.push((await h.adapter.list()).find((i) => i.id === f.id)?.questionKind);
    assert.equal((await h.adapter.report(f.id)).choices, null, "nothing the hook holds: no choices");
  }
  assert.deepEqual(kinds, ["approval", "input", "input", undefined, undefined, undefined]);
});

for (const [label, record, expected] of [
  ["API failure", { type: "system", subtype: "api_error" }, "failed"],
  ["assistant failure", { type: "assistant", isApiErrorMessage: true }, "failed"],
  ["interruption", { type: "user", interruptedByShutdown: true }, "cancelled"],
  ["aborted result", { type: "result", terminal_reason: "aborted_by_user" }, "cancelled"],
  ["unfinished prompt", { type: "user", message: { content: "Unfinished" } }, "idle"],
] as const) test(`status mapping: ${label}`, async (t) => {
  const h = harness(t), f = h.completed(); f.append(record); await h.adapter.start();
  assert.equal((await h.adapter.list())[0]?.status, expected);
});

test("a session started at its first record's time, and its first ask is the user's own first words", async (t) => {
  const h = harness(t), f = h.transcript(), at = (n: number) => new Date(h.clock.now - 60_000 + n * 1000).toISOString();
  f.append({ type: "permission-mode", permissionMode: "default", timestamp: at(0) });
  // Claude Code's own records before it: a caveat, a slash command and its output, a shell command, a background task's notification.
  f.append({ type: "user", isMeta: true, message: { content: "<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>" }, timestamp: at(1) });
  f.append({ type: "user", message: { content: "<command-name>/model</command-name>\n<command-message>model</command-message>" }, timestamp: at(2) });
  f.append({ type: "user", message: { content: "<local-command-stdout>Set model to Opus</local-command-stdout>" }, timestamp: at(3) });
  f.append({ type: "user", message: { content: "<bash-input>git status</bash-input>" }, timestamp: at(3) });
  f.append({ type: "user", origin: { kind: "task-notification" }, promptSource: "system", message: { content: "<task-notification>The tests finished.</task-notification>" }, timestamp: at(4) });
  f.append({ type: "user", uuid: "p1", promptId: "turn-1", origin: { kind: "human" }, promptSource: "typed", message: { content: "  Improve the screenshot stuff.\n" }, timestamp: at(5) });
  f.append({ type: "assistant", uuid: "r1", message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }, timestamp: at(6) });
  f.append({ type: "user", uuid: "p2", promptId: "turn-2", message: { content: `Now the tests. ${"x".repeat(9000)}` }, timestamp: at(7) });
  const live = randomUUID(); h.registry(live, "busy");
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.get(f.id)?.createdAt, at(0));
  assert.deepEqual(await h.adapter.firstAsk(f.id), { text: "Improve the screenshot stuff.", at: at(5), complete: true });
  assert.equal(await h.adapter.firstAsk(live), null, "a session with no transcript yet has no ask");
  assert.equal(items.get(live)?.createdAt, null);
  await assert.rejects(h.adapter.firstAsk(randomUUID()), /isn't visible/);
  // A long pasted log, then the question: its start and its end are kept.
  const long = h.transcript(); long.append({ type: "user", message: { content: `${"y".repeat(9000)}\nWhy does it fail?` } });
  const cut = (await h.adapter.firstAsk(long.id))!.text;
  assert.equal(cut.length, 8000);
  assert.ok(cut.startsWith("yyy") && cut.endsWith("\nWhy does it fail?"));
});

test("a first ask with a pasted image is the first, and a tool's result or an interruption never is", async (t) => {
  const h = harness(t), f = h.transcript(), at = (n: number) => new Date(h.clock.now - 60_000 + n * 1000).toISOString();
  f.append({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] }, timestamp: at(1) });
  f.append({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "A hook's note." }] }, timestamp: at(2) });
  f.append({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "Meta." }] }, timestamp: at(2) });
  f.append({ type: "user", isCompactSummary: true, message: { content: [{ type: "text", text: "A summary." }] }, timestamp: at(2) });
  f.append({ type: "user", origin: { kind: "task-notification" }, promptSource: "system", message: { content: [{ type: "text", text: "The tests finished." }] }, timestamp: at(2) });
  f.append({ type: "user", uuid: "p1", promptId: "turn-1", origin: { kind: "human" }, promptSource: "typed", imagePasteIds: [1],
    message: { content: [{ type: "text", text: " Why does this screen look wrong?\n" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }, timestamp: at(3) });
  f.append({ type: "assistant", uuid: "r1", message: { content: [{ type: "text", text: "The padding." }], stop_reason: "end_turn" }, timestamp: at(4) });
  f.append({ type: "user", uuid: "p2", promptId: "turn-2", origin: { kind: "human" }, promptSource: "typed", message: { content: "Fix it." }, timestamp: at(5) });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.firstAsk(f.id), { text: "Why does this screen look wrong?", at: at(3), complete: true });
  const typed = h.transcript();
  typed.append({ type: "user", message: { content: "[Request interrupted by user for tool use]" }, timestamp: at(1) });
  typed.append({ type: "user", message: { content: "Start over." }, timestamp: at(2) });
  assert.equal((await h.adapter.firstAsk(typed.id))?.text, "Start over.");
});

test("a first ask leaves out the IDE's context beside the user's words, and one that is only that isn't an ask", async (t) => {
  const h = harness(t), f = h.transcript(), at = (n: number) => new Date(h.clock.now - 60_000 + n * 1000).toISOString();
  f.append({ type: "user", message: { content: [{ type: "text", text: "<ide_opened_file>The user opened the file /home/u/app.ts in the IDE.</ide_opened_file>" }] }, timestamp: at(1) });
  f.append({ type: "user", message: { content: [
    { type: "text", text: "<ide_selection>The user selected lines 1 to 3:\nconst a = 1;</ide_selection>\n" },
    { type: "text", text: "Fix the login bug" },
  ] }, timestamp: at(2) });
  await h.adapter.start();
  assert.deepEqual(await h.adapter.firstAsk(f.id), { text: "Fix the login bug", at: at(2), complete: true });
});

test("busy, idle completed and live-only registry sessions map independently", async (t) => {
  const h = harness(t), f = h.completed(); h.registry(f.id, "busy"); await h.adapter.start();
  assert.equal((await h.adapter.list())[0]?.status, "running");
  h.registry(f.id, "idle"); assert.equal((await h.adapter.list())[0]?.status, "completed");
  const id = randomUUID(); h.registry(id, "waiting"); assert.equal((await h.adapter.list()).find((w) => w.id === id)?.pendingQuestion, true);
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = harness(t), f = h.completed(), ask = (n: number) => {
    h.clock.now += 61_234;
    f.append({ type: "user", uuid: `p${n}`, promptId: `run${n}`, message: { content: `Prompt ${n}` } });
    f.append({ type: "assistant", uuid: `a${n}`, message: { content: [{ type: "text", text: `Reply ${n}` }], stop_reason: "end_turn" } });
  };
  await h.adapter.start(); await countsEarlier(h.adapter, f.id, 0);
  ask(2); ask(3); await countsEarlier(h.adapter, f.id, 2);
  // After a restart too, before the older replies' words are read again.
  const again = h.reopen(); await again.start(); await countsEarlier(again, f.id, 2);
  for (let n = 4; n < 14; n++) ask(n); await countsEarlier(again, f.id, 9);
});

test("reply refs use the finishing assistant timestamp, one final reply per turn, newest first", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  f.append({ type: "user", uuid: "p2", promptId: "run2", message: { content: "Second prompt" } });
  f.append({ type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: "First part" }], stop_reason: "end_turn" } });
  f.append({ type: "assistant", uuid: "a3", message: { content: [{ type: "text", text: "Last part" }], stop_reason: "end_turn" } });
  f.append({ type: "cost-state", totalCostUSD: 1 });
  await h.adapter.start(); const replies = await h.adapter.replies(f.id);
  assert.equal(replies.length, 2); assert.equal(replies[0]?.text, "Last part"); assert.equal(replies[0]?.prompt, "Second prompt");
  assert.equal((await h.adapter.report(f.id)).reply?.runId, "run2");
  assert.equal((await h.adapter.list())[0]?.lastRunAt, replies[0]?.at);
});

test("unknown transcript version degrades to idle rather than inferring a completed turn", async (t) => {
  const h = harness(t), f = h.transcript();
  f.append({ type: "assistant", version: "unrecognized", uuid: "future", message: { content: [{ type: "text", text: "Future schema" }], stop_reason: "end_turn" } });
  await h.adapter.start(); assert.equal((await h.adapter.list())[0]?.status, "idle"); assert.equal((await h.adapter.report(f.id)).text, "");
});

test("sidechain records in a parent transcript never replace its reply or hide the parent", async (t) => {
  const h = harness(t), f = h.completed();
  f.append({ type: "assistant", isSidechain: true, uuid: "child", message: { content: [{ type: "text", text: "PRIVATE_CHILD_REPLY" }], stop_reason: "end_turn" } });
  await h.adapter.start(); assert.equal((await h.adapter.list()).length, 1); assert.equal((await h.adapter.report(f.id)).text, "Synthetic answer.");
});

test("unknown auxiliary versions are ignored and a current resumed turn recovers from an old schema", async (t) => {
  const h = harness(t), f = h.transcript();
  f.append({ type: "user", version: "1.0.0", message: { content: "Old" } });
  f.append({ type: "user", uuid: "current", message: { content: "Current" } });
  f.append({ type: "assistant", uuid: "current-reply", message: { content: [{ type: "text", text: "Current answer" }], stop_reason: "end_turn" } });
  f.append({ type: "future-record", version: "unrecognized" });
  await h.adapter.start(); assert.equal((await h.adapter.list())[0]?.status, "completed"); assert.equal((await h.adapter.report(f.id)).text, "Current answer");
});

test("the fourteen-day cutoff excludes old transcripts but always includes a live holder", async (t) => {
  const h = harness(t); h.clock.now -= 15 * 86_400_000; const f = h.completed(); const old = new Date(h.clock.now); utimesSync(f.path, old, old); h.clock.now += 15 * 86_400_000;
  await h.adapter.start(); assert.deepEqual(await h.adapter.list(), []);
  h.registry(f.id, "idle"); assert.equal((await h.adapter.list())[0]?.id, f.id);
});

test("policy hides sessions from list, report, replies, places and actions", async (t) => {
  const h = harness(t); const outside = join(h.root, "private"); mkdirSync(join(outside, ".git"), { recursive: true });
  const hidden = h.completed(randomUUID(), outside), allowed = h.completed(); await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.id), [allowed.id]);
  await assert.rejects(h.adapter.report(hidden.id), /visible/); await assert.rejects(h.adapter.replies(hidden.id), /visible/);
  assert.match((await h.adapter.check({ kind: "settle", itemId: hidden.id }))!, /visible/);
  assert.equal(h.adapter.places().length, 1); assert.notEqual(h.adapter.places()[0]?.id, h.cwd);
  h.policy.projects = []; assert.deepEqual(await h.adapter.list(), []); assert.deepEqual(h.adapter.places(), []);
});

test("disabled Claude policy reads no items, and a visible subfolder doesn't grant the git parent", async (t) => {
  const h = harness(t), sub = join(h.cwd, "sub"); mkdirSync(sub); h.completed(randomUUID(), sub); h.policy.projects = [sub];
  await h.adapter.start(); assert.equal((await h.adapter.list()).length, 1); assert.deepEqual(h.adapter.places(), []);
  h.policy.claude = false; assert.deepEqual(await h.adapter.list(), []);
});

test("T3's sessions, other programs' headless and SDK sessions and sidechains are left out; the user's own stay", async (t) => {
  const h = harness(t, { policy: { projects: "*" } });
  const own = h.completed(); own.append({ type: "system", entrypoint: "cli" });
  const sdk = h.completed(); sdk.append({ type: "system", entrypoint: "sdk-ts" });
  const headless = h.completed(); headless.append({ type: "system", entrypoint: "sdk-cli" });
  // T3 Code's own as it says now: its instructions are in an attachment, which isn't looked in.
  const t3Code = h.completed(); t3Code.append({ type: "user", entrypoint: "t3-code", message: { content: "Its prompt." } });
  const marked = h.completed(); marked.append({ type: "api-request-blob", request: { system: "## T3 Code orchestration\nInjected instructions" } });
  const t3 = join(h.root, "workspaces", "project", "t3-123"); mkdirSync(t3, { recursive: true }); h.completed(randomUUID(), t3);
  const side = h.transcript(); side.append({ type: "assistant", isSidechain: true });
  await h.adapter.start(); assert.deepEqual((await h.adapter.list()).map((w) => w.id), [own.id]);
});

test("a session T3 Code runs is T3's, though 10 & 2 once sent to it", async (t) => {
  const h = harness(t), f = h.completed(); f.append({ type: "user", entrypoint: "t3-code", message: { content: "Its prompt." } });
  (h.adapter as any).store.markStarted(f.id); await h.adapter.start(); assert.deepEqual(await h.adapter.list(), []);
});

test("a session of the user's own isn't listed while T3 Code has it open, so nothing sent to it reaches T3's", async (t) => {
  const h = harness(t, { policy: { projects: "*" } }), own = h.completed(); own.append({ type: "system", entrypoint: "cli" });
  const sub = join(h.root, "elsewhere"); mkdirSync(sub); h.completed(own.id, sub).append({ type: "user", entrypoint: "t3-code", message: { content: "Its prompt." } });
  h.registry(own.id, "busy", { entrypoint: "t3-code" }); await h.adapter.start(); assert.deepEqual(await h.adapter.list(), []);
  assert.match(await h.adapter.check({ kind: "follow_up", itemId: own.id, message: "Go on." } as any) ?? "", /isn't visible/);
  h.registry(own.id, "idle"); assert.deepEqual((await h.adapter.list()).map((w) => w.id), [own.id], "open in a terminal: the user's own again");
});

test("what it starts from inside T3 Code doesn't say it's T3's", (t) => {
  const h = harness(t), was = process.env.CLAUDE_CODE_ENTRYPOINT;
  t.after(() => { if (was === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT; else process.env.CLAUDE_CODE_ENTRYPOINT = was; });
  process.env.CLAUDE_CODE_ENTRYPOINT = "t3-code"; assert.equal((h.adapter as any).childEnv().CLAUDE_CODE_ENTRYPOINT, undefined);
});

test("T3's mark is found however its letters are written, and a record that can't hold it isn't written out again to look", (t) => {
  const h = harness(t), f = h.transcript();
  const user = (content: string) => JSON.stringify({ type: "user", version: "2.1.310", message: { content } }) + "\n";
  const marked = (lines: string) => { writeFileSync(f.path, lines); const r = new Transcript(f.path); r.read(); return r.t3; };
  // An escape of a letter is only a maybe; one of a colour or a quote isn't even that.
  const plain = user("Look at \u001b[31mthis\u001b[0m \"T3 Code\" 🦆.").repeat(50);
  const written = t.mock.method(JSON, "stringify");
  assert.equal(marked(plain), false);
  assert.equal(written.mock.callCount(), 0);
  t.mock.restoreAll();
  assert.equal(marked(user("An orchestra, t3_code_orchestration, # T3 Code orchestration")), false);
  assert.equal(marked(user("An orchestra").replace("chestra", "\\u0063hestra")), false);
  for (const mark of ["<t3_code_orchestration>", "<t3_code_orchestration_12 x", "## T3 Code orchestration"]) {
    assert.equal(marked(plain + user(mark)), true, mark);
    const escaped = (c: string, upper = false) => { const code = c.charCodeAt(0).toString(16).padStart(4, "0"); return `\\u${upper ? code.toUpperCase() : code}`; };
    for (let i = 0; i < mark.length; i++) assert.equal(marked(user("MARK").replace("MARK", () => mark.slice(0, i) + escaped(mark[i]!, i % 2 === 0) + mark.slice(i + 1))), true, `${mark} at ${i}`);
    assert.equal(marked(user("MARK").replace("MARK", () => [...mark].map((c) => escaped(c)).join(""))), true, `${mark}, all of it`);
    assert.equal(marked(JSON.stringify({ type: "api-request-blob", [mark]: 1 }) + "\n"), true, `${mark} as a key`);
    assert.equal(marked(user("MARK").replace("MARK", () => `a\\/b \\u003c\\u002F caf\\u00e9 \\u6F22\\uD83E\\udd86${escaped(mark[0]!)}${mark.slice(1).replace("chestr", `${escaped("c")}hestr`)}\\/\\u00E9`)), true, `${mark} among other escapes`);
  }
});

test("title prefers a user name over generated title and reports use meaningful timestamps", async (t) => {
  const h = harness(t), f = h.completed(); f.append({ type: "ai-title", aiTitle: "Generated", timestamp: undefined });
  f.append({ type: "agent-name", agentName: "Mine", timestamp: undefined }); f.append({ type: "ai-title", aiTitle: "Later", timestamp: undefined });
  await h.adapter.start(); const w = (await h.adapter.list())[0]!;
  assert.equal(w.title, "Mine"); assert.equal(w.updatedAt, new Date(h.clock.now - 1000).toISOString());
});

test("watch suppresses progress-only and untimestamped churn, emits urgent for a new question", async (t) => {
  const h = harness(t), f = h.completed(); await h.adapter.start(); const changes: { ids: string[]; urgent: boolean }[] = [];
  const off = h.adapter.watch((ids, urgent) => changes.push({ ids, urgent }));
  f.append({ type: "cost-state", timestamp: undefined }); await pause(80); assert.equal(changes.length, 0);
  h.registry(f.id, "busy"); await until(() => changes.length === 1); assert.equal(changes[0]?.urgent, false);
  f.append({ type: "assistant", uuid: "tool", message: { content: [{ type: "text", text: "Progress" }, { type: "tool_use", name: "Read", id: "q1", input: { private: true } }], stop_reason: "tool_use" } });
  await pause(80); assert.equal(changes.length, 1);
  h.registry(f.id, "waiting"); await until(() => changes.length === 2); assert.equal(changes[1]?.urgent, true);
  h.registry(f.id, "waiting"); await pause(80); assert.equal(changes.length, 2);
  off(); h.registry(f.id, "idle"); await pause(80); assert.equal(changes.length, 2);
});

test("overlay persists, repeats do not reset it, newer finished turns wake settle and snooze", async (t) => {
  const h = harness(t), f = h.completed(); await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: f.id }, "settle"), { ok: true });
  assert.equal((await h.adapter.list())[0]?.settled, true);
  await h.adapter.close(); const reopened = h.reopen(); await reopened.start(); assert.equal((await reopened.list())[0]?.settled, true);
  h.clock.now += 10_000; f.append({ type: "assistant", uuid: "new", message: { content: [{ type: "text", text: "New reply" }], stop_reason: "end_turn" } });
  assert.equal((await reopened.list())[0]?.settled, false);
  await reopened.execute({ kind: "settle", itemId: f.id }, "settle"); assert.equal((await reopened.list())[0]?.settled, false);
  const untilAt = new Date(h.clock.now + 60_000).toISOString();
  await reopened.execute({ kind: "snooze", itemId: f.id, until: untilAt }, "snooze"); assert.equal((await reopened.list())[0]?.snoozedUntil, untilAt);
  h.clock.now += 10_000; f.append({ type: "assistant", uuid: "newer", message: { content: [{ type: "text", text: "Newer reply" }], stop_reason: "end_turn" } });
  assert.equal((await reopened.list())[0]?.snoozedUntil, null);
  await reopened.execute({ kind: "archive", itemId: f.id }, "archive"); assert.deepEqual(await reopened.list(), []);
  assertPrivate(h.options.db);
});

test("snooze expires and a pending question wakes it without a newer reply", async (t) => {
  const h = harness(t), f = h.completed(); await h.adapter.start();
  await h.adapter.execute({ kind: "snooze", itemId: f.id, until: new Date(h.clock.now + 1000).toISOString() }, "s1");
  h.clock.now += 2000; assert.equal((await h.adapter.list())[0]?.snoozedUntil, null);
  await h.adapter.execute({ kind: "snooze", itemId: f.id, until: new Date(h.clock.now + 60_000).toISOString() }, "s2");
  h.registry(f.id, "waiting"); assert.equal((await h.adapter.list())[0]?.snoozedUntil, null);
});

test("removed transcripts disappear and unread marking is unsupported", async (t) => {
  const h = harness(t), f = h.completed(); await h.adapter.start(); rmSync(f.path);
  assert.deepEqual(await h.adapter.list(), []); assert.equal(await h.adapter.markRead(), "unsupported");
});


test("registry and transcripts accept versions above the schema floor and log each newer version once", async (t) => {
  const h = harness(t), f = h.transcript();
  f.append({ type: "user", version: "2.1.312", uuid: "p", message: { content: "New version" } });
  f.append({ type: "assistant", version: "2.1.312", uuid: "a", message: { content: [{ type: "text", text: "Still readable" }], stop_reason: "end_turn" } });
  h.registry(f.id, "busy", { version: "2.1.312" }); await h.adapter.start();
  assert.equal((await h.adapter.list())[0]?.status, "running");
  assert.equal((await h.adapter.report(f.id)).text, "Still readable");
  const logs: string[] = [];
  for (let i = 0; i < 3; i++) assert.equal(knownVersion("2.1.3456", (s) => logs.push(s)), true);
  assert.equal(logs.length, 1);
  assert.equal(knownVersion("2.1.279"), false);
  assert.equal(knownVersion("3.0.0", () => {}), true);
});

for (const stop_reason of ["end_turn", "stop_sequence", "refusal"]) test(`terminal reply is retained: ${stop_reason}`, async (t) => {
  const h = harness(t), f = h.transcript();
  f.append({ type: "user", uuid: "p", message: { content: "Prompt" } });
  f.append({ type: "assistant", uuid: "a", message: { content: [{ type: "text", text: "Terminal answer" }], stop_reason } });
  await h.adapter.start();
  assert.equal((await h.adapter.list())[0]?.status, "completed");
  assert.equal((await h.adapter.report(f.id)).text, "Terminal answer");
  assert.equal((await h.adapter.replies(f.id))[0]?.prompt, "Prompt");
});

test("Darwin ps parsing verifies Claude/node identity and detects reused pids", () => {
  const stamp = "Fri Oct 30 10:12:34 2026";
  const at = parsePsStart(stamp)!;
  assert.ok(Number.isFinite(at));
  assert.equal(parsePsStart("garbage"), null);
  assert.equal(darwinIdentity("/usr/local/bin/claude\n", stamp, `darwin:${at}`), "verified");
  assert.equal(darwinIdentity("/opt/homebrew/bin/node", stamp, null, new Date(at + 2000).toISOString()), "verified");
  assert.equal(darwinIdentity("node", stamp, `darwin:${at - 60_000}`), "dead");
  assert.equal(darwinIdentity("/usr/bin/python3", stamp, null), "dead");
  assert.equal(darwinIdentity("claude", stamp, null), "verified");
  // Claude Code's registry: `procStart` is ps's lstart in UTC, and `startedAt` can be 25 s later (the folder-trust
  // question came first, macOS, 2.1.325). The process's own start decides.
  assert.equal(at, Date.UTC(2026, 9, 30, 10, 12, 34));
  assert.equal(darwinIdentity("claude", stamp, stamp, at + 25_482), "verified");
  assert.equal(darwinIdentity("claude", stamp, "Fri Oct 30 10:11:34 2026", at), "dead");
  // A background session (`claude --bg`) titles itself; Claude Code claims it from a spare started earlier.
  assert.equal(darwinIdentity("claude bg-spare\n", stamp, stamp, at + 180_000), "verified");
  assert.equal(darwinIdentity("claudette", stamp, stamp), "dead");
});

test("a transcript whose first records rule it out is read no further, however big it grows", async (t) => {
  const h = harness(t);
  const own = h.completed();
  own.append({ type: "user", uuid: "x", entrypoint: "cli", message: { content: "Mine." } });
  const sdk = h.transcript();
  sdk.append({ type: "user", uuid: "s1", entrypoint: "sdk-ts", message: { content: "An app's prompt." } });
  // Megabytes of an app's run after its first record.
  const big = "y".repeat(64 * 1024);
  for (let n = 0; n < 32; n++) sdk.append({ type: "assistant", uuid: `a${n}`, message: { content: [{ type: "text", text: big }], stop_reason: "end_turn" } });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.id), [own.id], "only the user's own session is listed");
  const readers: Map<string, { offset: number }> = (h.adapter as any).readers;
  assert.equal(readers.has(sdk.path), false, "no reader is kept for the app's transcript");
  assert.ok((h.adapter as any).skipped.has(sdk.path), "it is remembered as left out");
  // More of it later isn't read either.
  sdk.append({ type: "assistant", uuid: "late", message: { content: [{ type: "text", text: big }], stop_reason: "end_turn" } });
  await h.adapter.list();
  assert.equal(readers.has(sdk.path), false);
});

// Receipts (docs/launch/spikes/run-receipts.md): what the reply's run ran of its checks, from Bash's exits as Claude Code
// writes them (is_error false; true with "Exit code N"), checked against this machine's transcripts: every one of 997
// results starting "Exit code" was is_error, and none that wasn't.
test("receipts: the reply's run's checks from its Bash exits: pass, fail, pass, then an edit; sidechains, pipes and refusals don't count", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  const bash = (id: string, command: string, extra: object = {}) => f.append({ type: "assistant", uuid: `u-${id}`, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command, description: "SECRET_DESCRIPTION", ...extra } }], stop_reason: "tool_use" } });
  const result = (id: string, ok: boolean, text: string, extra: object = {}) => f.append({ type: "user", uuid: `r-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: text }] }, toolUseResult: { stdout: text, stderr: "", interrupted: false, isImage: false }, ...extra });
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Fix the flaky test." } });
  // A filtered run isn't a whole run: its pass isn't counted (checks.ts `FULL`).
  bash("t1", "cd SECRET_DIR && pnpm test --filter SECRET_PKG"); result("t1", true, "SECRET_OUTPUT 12 passed");
  bash("t2", "pnpm test"); result("t2", false, "Exit code 1\nSECRET_FAILURE billing.test.ts");
  f.append({ type: "assistant", uuid: "u-e1", message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/SECRET_PATH", old_string: "a", new_string: "b" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-e1", message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] } });
  // Not counted: a piped test run whose output shows no summary (its exit is tail's): its result isn't known, so it
  // leaves no pass before it standing (checks.test.ts), and here the run before it failed.
  bash("p1", "pnpm test 2>&1 | tail -5"); result("p1", false, "Exit code 1\nx");
  bash("t3", "pnpm test"); result("t3", true, "SECRET_OUTPUT all passed");
  bash("b1", "npx tsc --noEmit"); result("b1", false, "Exit code 2\nSECRET_TYPE_ERROR");
  // Nor one a hook refused, one left in the background, or a subagent's.
  bash("h1", "pnpm test"); result("h1", false, "<tool_use_error>Blocked by a hook</tool_use_error>");
  bash("g1", "pnpm test", { run_in_background: true }); result("g1", true, "Command running in background with ID: x", { toolUseResult: { backgroundTaskId: "x" } });
  f.append({ type: "assistant", isSidechain: true, uuid: "side", message: { content: [{ type: "tool_use", id: "s1", name: "Bash", input: { command: "pnpm test" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", isSidechain: true, uuid: "side-r", message: { content: [{ type: "tool_result", tool_use_id: "s1", is_error: true, content: "Exit code 1" }] } });
  // Then an edit after the last test run: stale. The turn ends with a happy reply.
  f.append({ type: "assistant", uuid: "u-e2", message: { content: [{ type: "tool_use", id: "e2", name: "Write", input: { file_path: "/SECRET_PATH2", content: "x" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-e2", message: { content: [{ type: "tool_result", tool_use_id: "e2", content: "ok" }] } });
  f.append({ type: "assistant", uuid: "reply-2", message: { content: [{ type: "text", text: "All done! Tests pass." }], stop_reason: "end_turn" } });
  await h.adapter.start();
  const report = await h.adapter.report(f.id);
  assert.equal(report.text, "All done! Tests pass.");
  assert.deepEqual(report.checks, { tests: { ok: true, runs: 2, failed: 1, label: "pnpm test", stale: true, edited: true }, build: { ok: false, runs: 1, failed: 1, label: "tsc", stale: true, edited: true } });
  assert.doesNotMatch(JSON.stringify([report, await h.adapter.replies(f.id)]), /SECRET_|--filter|billing|Exit code/);
  // A new prompt starts a new run: its own reply has its own checks, here none.
  h.clock.now += 1000;
  f.append({ type: "user", uuid: "prompt-3", promptId: "turn-3", message: { content: "Thanks." } });
  f.append({ type: "assistant", uuid: "reply-3", message: { content: [{ type: "text", text: "You're welcome." }], stop_reason: "end_turn" } });
  assert.equal((await h.adapter.report(f.id)).checks, undefined);
});

// The Skeptic on 3.9 and 3.10: 10 & 2's follow-up reaches an open session through its inbox, which Claude Code 2.1.321
// writes as another session's message (isMeta, promptSource "system", origin peer; the record as the harness read it).
// It starts a run: before, the follow-up's reply had the previous run's tests, id and start.
test("receipts: a follow-up through the inbox is a run of its own: its reply has its own checks (none here) and id, and mid-run its own start", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Run the tests." } });
  f.append({ type: "assistant", uuid: "u-t1", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-t1", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }] } });
  f.append({ type: "assistant", uuid: "reply-2", message: { content: [{ type: "text", text: "Tests pass." }], stop_reason: "end_turn" } });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.report(f.id)).checks, { tests: { ok: true, runs: 1, failed: 0, label: "npm test" } });
  const peer = (uuid: string, promptId: string, words: string) => ({
    type: "user", uuid, promptId, isMeta: true, entrypoint: "cli", promptSource: "system", turnOrigin: "peer",
    origin: { kind: "peer", from: "unknown", name: "10 & 2", fromMode: "prompting", body: `${words}\n\n(Your user said this to 10 & 2, their voice assistant, and confirmed it.)` },
    message: { role: "user", content: `Another Claude session sent a message:\n<cross-session-message from-name="10 & 2" from-mode="prompting">\n${words}\n</cross-session-message>` },
  });
  h.clock.now += 1000;
  f.append(peer("peer-3", "turn-3", "Plain words, no tests."));
  f.append({ type: "assistant", uuid: "reply-3", message: { content: [{ type: "text", text: "Done, nothing to run." }], stop_reason: "end_turn" } });
  const after = await h.adapter.report(f.id);
  assert.equal(after.text, "Done, nothing to run.");
  assert.equal(after.checks, undefined, "not the previous run's tests");
  assert.equal(after.reply?.runId, "turn-3");
  assert.deepEqual((await h.adapter.replies(f.id)).map((r) => r.runId), ["turn-3", "turn-2", "turn-1"], "the earlier reply kept, not replaced");
  // Mid-run: a follow-up that runs the tests says when it started, so a pass after it isn't taken as queued behind it.
  h.clock.now += 1000;
  const since = new Date(h.clock.now - 1000).toISOString();
  f.append(peer("peer-4", "turn-4", "Run them again."));
  f.append({ type: "assistant", uuid: "u-t2", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-t2", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "ok" }] } });
  h.registry(f.id, "busy");
  const busy = await h.adapter.report(f.id);
  assert.deepEqual(busy.running, { tests: { ok: true, runs: 1, failed: 0, label: "npm test" } });
  assert.equal(busy.runningSince, since, "the follow-up's, not the earlier prompt's");
  assert.equal(busy.runningId, "turn-4", "its run, as its reply will carry it (F6)");
  assert.equal((await h.adapter.list()).find((i) => i.id === f.id)?.typed?.at ?? null, null, "never a person's write");
});

test("receipts: a check piped on (as agents run them) goes by its runner's summary, since its exit is tail's", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Run the tests." } });
  f.append({ type: "assistant", uuid: "u-p", message: { content: [{ type: "tool_use", id: "p", name: "Bash", input: { command: "cd /SECRET_DIR && node --test test/*.test.ts 2>&1 | tail -4" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-p", message: { content: [{ type: "tool_result", tool_use_id: "p", is_error: false, content: "ℹ tests 12\nℹ pass 11\nℹ fail 1\nℹ duration_ms 812" }] }, toolUseResult: { stdout: "x", stderr: "", interrupted: false, isImage: false } });
  f.append({ type: "assistant", uuid: "reply-2", message: { content: [{ type: "text", text: "Done: the suite runs." }], stop_reason: "end_turn" } });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.report(f.id)).checks, { tests: { ok: false, runs: 1, failed: 1, label: "node --test" } });
});

// The skeptic on 5828b30370cf: Claude Code's shell keeps the folder a `cd` left it in, and each record carries the folder
// as it was when written (a Bash result's, the folder after its command; as on this machine's 2.1.302 transcripts). A
// test run that failed in api, then one that passed back in the root, isn't the tests passing.
test("receipts: a test run in the folder an earlier cd left Claude Code's shell in is that folder's; another folder's pass never covers its failure", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  const root = h.cwd, api = join(h.cwd, "api");
  const bash = (id: string, command: string, cwd: string) => f.append({ type: "assistant", uuid: `u-${id}`, cwd, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }], stop_reason: "tool_use" } });
  const result = (id: string, ok: boolean, text: string, cwd: string) => f.append({ type: "user", uuid: `r-${id}`, cwd, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: text }] }, toolUseResult: { stdout: text, stderr: "", interrupted: false, isImage: false } });
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", cwd: root, message: { content: "Fix api's test." } });
  bash("c1", "cd api", root); result("c1", true, "", api);
  bash("t1", "npm test", api); result("t1", false, "Exit code 1\nℹ tests 1\nℹ pass 0\nℹ fail 1", api);
  f.append({ type: "assistant", uuid: "u-e1", cwd: api, message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/SECRET_PATH", old_string: "a", new_string: "b" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-e1", cwd: api, message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] } });
  bash("c2", "cd ..", api); result("c2", true, "", root);
  bash("t2", "npm test", root); result("t2", true, "ℹ tests 1\nℹ pass 1\nℹ fail 0", root);
  f.append({ type: "assistant", uuid: "reply-2", cwd: root, message: { content: [{ type: "text", text: "Fixed; tests pass." }], stop_reason: "end_turn" } });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.report(f.id)).checks, { tests: { ok: false, runs: 1, failed: 1, label: "npm test", stale: true } }, "was a pass");
  // Back in api, the same run passing is the tests passing.
  bash("c3", "cd api && npm test", root); result("c3", true, "ℹ tests 1\nℹ pass 1\nℹ fail 0", api);
  f.append({ type: "assistant", uuid: "reply-3", cwd: api, message: { content: [{ type: "text", text: "Now they pass." }], stop_reason: "end_turn" } });
  assert.deepEqual((await h.adapter.report(f.id)).checks, { tests: { ok: true, runs: 2, failed: 1, label: "npm test", edited: true } });
});

// One rule for a pass (engine.md): the transcript is read from its start, so each run's checks start where the
// session's runs before it left them: a pass in the root after a prompt never settles api's failure before it.
test("receipts: a run's checks start where the session's runs before it left them", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  const bash = (id: string, command: string) => f.append({ type: "assistant", uuid: `u-${id}`, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }], stop_reason: "tool_use" } });
  const result = (id: string, ok: boolean, text: string) => f.append({ type: "user", uuid: `r-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: text }] }, toolUseResult: { stdout: text, stderr: "", interrupted: false, isImage: false } });
  const edit = (id: string) => {
    f.append({ type: "assistant", uuid: `u-${id}`, message: { content: [{ type: "tool_use", id, name: "Edit", input: { file_path: "/x", old_string: "a", new_string: "b" } }], stop_reason: "tool_use" } });
    f.append({ type: "user", uuid: `r-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  };
  const turn = (n: number, reply: string, work: () => void) => {
    h.clock.now += 1000;
    f.append({ type: "user", uuid: `prompt-${n}`, promptId: `turn-${n}`, message: { content: `Prompt ${n}.` } });
    work();
    f.append({ type: "assistant", uuid: `reply-${n}`, message: { content: [{ type: "text", text: reply }], stop_reason: "end_turn" } });
  };
  turn(2, "api's tests fail.", () => { bash("t1", "cd api && npm test"); result("t1", false, "Exit code 1\nℹ fail 1"); });
  turn(3, "Fixed; the tests pass.", () => { edit("e1"); bash("t2", "npm test"); result("t2", true, "ℹ fail 0"); });
  await h.adapter.start();
  assert.equal((await h.adapter.report(f.id)).checks, undefined, "the root's pass leaves api's failure standing, so it isn't counted");
  turn(4, "Now api's pass.", () => { bash("t3", "cd api && npm test"); result("t3", true, "ℹ fail 0"); });
  assert.deepEqual((await h.adapter.report(f.id)).checks, { tests: { ok: true, runs: 1, failed: 0, label: "npm test" } });
  // The skeptic on 7717d10f3219: after a cd, a build through npm that failed is a failure (npm's banner, vite's error);
  // a check after a command that printed nothing and failed isn't, Claude Code's "Exit code 1" not being the command's.
  turn(5, "The build fails.", () => { bash("b1", "cd web && npm run build"); result("b1", false, "Exit code 1\n\n> web@1.0.0 build\n> vite build\n\nerror during build:\n[vite]: Rollup failed to resolve import \"./x\".\n"); });
  assert.deepEqual((await h.adapter.report(f.id)).checks, { build: { ok: false, runs: 1, failed: 1, label: "npm build" } }, "was none");
  turn(6, "Nothing to test.", () => { bash("t4", "test -d api2 && go test ./..."); result("t4", false, "Exit code 1"); });
  assert.equal((await h.adapter.report(f.id)).checks, undefined, "was a failed test run: test -d failed, and go never ran");
});

// "Call me when the tests pass" mid-run (the skeptic, 16 November): while the session is busy, its run's checks so far.
test("receipts: a busy session's report carries its run's checks so far as running; a finished one's doesn't", async (t) => {
  const h = harness(t), f = h.completed(); h.clock.now += 1000;
  f.append({ type: "user", uuid: "prompt-2", promptId: "turn-2", message: { content: "Fix the flaky test and run the tests." } });
  f.append({ type: "assistant", uuid: "u-t1", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-t1", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Exit code 1\nx" }] } });
  f.append({ type: "assistant", uuid: "u-t2", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } }], stop_reason: "tool_use" } });
  f.append({ type: "user", uuid: "r-t2", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "all passed" }] } });
  h.registry(f.id, "busy");
  await h.adapter.start();
  const busy = await h.adapter.report(f.id);
  assert.deepEqual(busy.running, { tests: { ok: true, runs: 2, failed: 1, label: "pnpm test" } });
  assert.equal(busy.checks, undefined, "the earlier reply's run ran none");
  h.registry(f.id, "idle");
  f.append({ type: "assistant", uuid: "reply-2", message: { content: [{ type: "text", text: "Fixed; tests pass." }], stop_reason: "end_turn" } });
  const done = await h.adapter.report(f.id);
  assert.equal(done.running, undefined);
  assert.deepEqual(done.checks, { tests: { ok: true, runs: 2, failed: 1, label: "pnpm test" } });
});
