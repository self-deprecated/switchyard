// The ACP adapter (Gemini CLI, Copilot CLI): their session files read into items and reports, a fake ACP agent
// (fixtures/acp/agent.mjs) continuing and starting sessions through the detached runner, and what a launch sets.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { delimiter, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { changes } from "../src/acp/turn.ts";
import { parseLsofCwd, parsePs, processes, readAnew, recentProcesses, sharedProcesses, windowsArgs, type Listed, type Proc, type ProcessList } from "../src/acp/processes.ts";
import { GeminiSession } from "../src/gemini/session.ts";
import { linuxStartMs } from "../src/claude/registry.ts";
import { AntigravitySource } from "../src/antigravity/source.ts";
import { GeminiSource, isGemini } from "../src/gemini/source.ts";
import { isAntigravity } from "../src/antigravity/source.ts";
import { askText, CopilotSession, parseWorkspace } from "../src/copilot/session.ts";
import { AGENT, CopilotSource, PLAN } from "../src/copilot/source.ts";
import { copilotExtensionStatus, installCopilotExtension, MARKER, uninstallCopilotExtension, updateCopilotExtension } from "../src/copilot/extension.ts";
import { readLive } from "../src/copilot/bridge.ts";
import { createServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import type { Action, LaunchProfile } from "../src/contract.ts";
import type { Policy } from "../src/policy.ts";
import { answered, leaveBehind, NEVER_MS, unknown } from "./fixtures/ending.ts";
import { NODE, nodeBin, nodeCommand, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const agentScript = resolve(import.meta.dirname, "fixtures", "acp", "agent.mjs");
const runner = resolve(import.meta.dirname, "fixtures", "acp", "turn.ts");
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(test: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms * SLOW;
  while (Date.now() < end) { if (await test()) return; await pause(20); }
  throw new Error("Expected condition did not arrive");
}
const lines = (...records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
const at = (s: number) => new Date(Date.UTC(2026, 10, 21, 10, 0, s)).toISOString();

test("a Gemini session file: its edits, rewinds and patches applied; Gemini's own context and slash commands left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "gemini-session-")), path = join(dir, "session-2026-11-21T10-00-abcdef12.jsonl");
  writeFileSync(path, lines(
    { sessionId: "abcdef12-0000-4000-8000-000000000000", projectHash: "h", startTime: at(0), lastUpdated: at(0), kind: "main" },
    { id: "ctx", timestamp: at(1), type: "user", content: [{ text: "<session_context>\nThis is the Gemini CLI." }] },
    { id: "u1", timestamp: at(2), type: "user", content: [{ text: "Fix the build" }] },
    { id: "g1", timestamp: at(3), type: "gemini", content: "Looking.", toolCalls: [{ id: "c1", name: "read_file" }] },
    { id: "g2", timestamp: at(4), type: "gemini", content: "Fixed it." },
    { $set: { lastUpdated: at(4), summary: "Fix the build" } },
    { id: "slash", timestamp: at(5), type: "user", content: [{ text: "/stats" }] },
    { id: "u2", timestamp: at(6), type: "user", content: [{ text: "And the tests?" }] },
    { id: "g3", timestamp: at(7), type: "gemini", content: "Wrong answer" },
    { $rewindTo: "g3" },
    { id: "g4", timestamp: at(8), type: "gemini", content: "Draft" },
    { $patch: { updates: [{ id: "g4", content: [{ text: "Tests pass." }] }] } },
  ));
  const s = new GeminiSession(path);
  s.read();
  assert.equal(s.id, "abcdef12-0000-4000-8000-000000000000");
  assert.equal(s.summary, "Fix the build");
  const p = s.projection;
  assert.equal(p.status, "completed");
  assert.deepEqual(p.first, { text: "Fix the build", at: at(2) });
  assert.deepEqual(p.replies.map((r) => [r.text, r.prompt]), [["Tests pass.", "And the tests?"], ["Fixed it.", "Fix the build"]]);
  assert.equal(s.userCount, 2);
  assert.ok(s.says("And the tests?", 1) && !s.says("Fix the build", 1));
  // Appended later: read from where it left off.
  appendFileSync(path, lines({ id: "u3", timestamp: at(9), type: "user", content: [{ text: "Now ship it" }] }));
  s.read();
  assert.equal(s.projection.status, "idle");
  assert.equal(s.projection.unanswered, true);
  // Releases before JSON lines wrote one object.
  const old = join(dir, "session-2026-01-01T00-00-11111111.json");
  writeFileSync(old, JSON.stringify({ sessionId: "11111111-0000-4000-8000-000000000000", projectHash: "h", startTime: at(0), lastUpdated: at(2),
    messages: [{ id: "a", timestamp: at(1), type: "user", content: "Hello" }, { id: "b", timestamp: at(2), type: "gemini", content: "Hi." }] }));
  const o = new GeminiSession(old); o.read();
  assert.equal(o.projection.replies[0]?.text, "Hi.");
  removeDir(dir);
});

test("an old-format Gemini file is parsed again only when it changed, or might have", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gemini-old-")), chats = join(dir, "tmp", "app", "chats"), id = "11111111-0000-4000-8000-000000000000";
  mkdirSync(chats, { recursive: true }); writeFileSync(join(dir, "tmp", "app", ".project_root"), dir);
  const path = join(chats, "session-2026-01-01T00-00-11111111.json");
  const file = (reply: string) => JSON.stringify({ sessionId: id, projectHash: "h", startTime: at(0), lastUpdated: at(2),
    messages: [{ id: "a", timestamp: at(1), type: "user", content: "Hello" }, { id: "b", timestamp: at(2), type: "gemini", content: reply }] });
  // An old time, whole seconds: put back below exactly, so only the file's change time tells of the rewrite.
  const old = new Date(at(0));
  writeFileSync(path, file("One.")); utimesSync(path, old, old);
  const real = JSON.parse, parse = t.mock.method(JSON, "parse").mock, source = new GeminiSource({ dir, processes: () => ({ procs: [], failed: false }) });
  /** The reply a scan finds, and how many times it parsed the file. */
  const scan = () => { const n = parse.callCount(); return [source.sessions(0, new Set())[0]?.projection.replies[0]?.text, parse.callCount() - n]; };
  // Just written: a second write could look the same to a coarse clock, so it's read every time.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.deepEqual(scan(), ["One.", 1]); assert.deepEqual(scan(), ["One.", 1]);
  now += 60_000;
  assert.deepEqual(scan(), ["One.", 1]); assert.deepEqual(scan(), ["One.", 0]); assert.deepEqual(scan(), ["One.", 0]);
  // A setup read is a fresh one, whatever the scans remember.
  const n = parse.callCount();
  assert.equal(source.find(id, "setup")?.projection.replies[0]?.text, "One."); assert.equal(parse.callCount() - n, 1);
  // Rewritten in place, as long as before and with its old time put back.
  await pause(50); // past the clock tick of the first write
  writeFileSync(path, file("Two.")); utimesSync(path, old, old);
  assert.deepEqual(scan(), ["Two.", 1]); assert.deepEqual(scan(), ["Two.", 0]);
  // Caught half-written: what was read before stays, and it's tried again even while it looks the same.
  truncateSync(path, 100);
  assert.deepEqual(scan(), ["Two.", 1]); assert.deepEqual(scan(), ["Two.", 1]);
  writeFileSync(path, file("Three."));
  // Rewritten while it's being read: this scan has the words it read, the next one the new ones.
  parse.mockImplementationOnce((s: string) => { writeFileSync(path, file("Four, and longer.")); return real(s); });
  assert.deepEqual(scan(), ["Three.", 1]); assert.deepEqual(scan(), ["Four, and longer.", 1]); assert.deepEqual(scan(), ["Four, and longer.", 0]);
  removeDir(dir);
});

test("a Copilot session: its workspace, the user's words only, a pending ask_user, an abort, and who holds it open", () => {
  const dir = mkdtempSync(join(tmpdir(), "copilot-session-")), id = randomUUID();
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\nname: "Fix: the build"\nuser_named: true\ncreated_at: ${at(0)}\n`);
  const e = (type: string, data: object, s: number) => ({ type, data, id: randomUUID(), timestamp: at(s), parentId: null });
  writeFileSync(join(dir, "events.jsonl"), lines(
    e("session.start", { sessionId: id, context: { cwd: "/work/app" } }, 0),
    e("user.message", { content: "Fix the build", transformedContent: "<current_datetime/>Fix the build" }, 1),
    e("assistant.message", { content: "", toolRequests: [{ toolCallId: "c1", name: "bash" }] }, 2),
    e("tool.execution_start", { toolCallId: "c1", toolName: "bash" }, 2),
    e("tool.execution_complete", { toolCallId: "c1", success: true }, 3),
    e("assistant.message", { content: "Done.", toolRequests: [] }, 4),
    e("user.message", { content: "keep going", isAutopilotContinuation: true }, 5),
    e("user.message", { content: "Which db?" }, 6),
    e("assistant.message", { content: "", toolRequests: [{ toolCallId: "q1", name: "ask_user" }] }, 7),
    e("tool.execution_start", { toolCallId: "q1", toolName: "ask_user", arguments: { message: "Which one?", requestedSchema: { properties: { pick: { type: "string", enum: ["Alpha", "Beta"] } } } } }, 7),
  ));
  writeFileSync(join(dir, `inuse.${process.pid}.lock`), String(process.pid));
  const s = new CopilotSession(dir); s.read();
  assert.equal(s.id, id); assert.equal(s.cwd, "/work/app"); assert.equal(s.name, "Fix: the build");
  assert.equal(s.waiting?.text, "Which one? Options: Alpha / Beta.");
  assert.equal(s.userCount, 2, "autopilot's own continuation isn't the user's");
  assert.deepEqual(s.projection.replies.map((r) => r.text), ["Done."]);
  assert.deepEqual(s.holders(), [process.pid]);
  appendFileSync(join(dir, "events.jsonl"), lines(e("tool.execution_complete", { toolCallId: "q1" }, 8), e("abort", { reason: "user" }, 9)));
  s.read();
  assert.equal(s.waiting, null);
  assert.equal(s.projection.status, "cancelled");
  assert.deepEqual(parseWorkspace("id: x\nname: 'it''s'\nuser_named: false\n"), { id: "x", name: "it's", user_named: "false" });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\nname: Fix the build\nuser_named: false\n`);
  s.read();
  assert.equal(s.name, null, "Copilot's own name for it is only its first words");
  assert.equal(askText({ message: "Go?" }), "Go?");
  removeDir(dir);
});

test("the Copilot source lists sessions with something said, and one is open while a running Copilot holds its lock", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-home-")), source = new CopilotSource({ dir: home });
  const make = (said: boolean, pid?: number) => {
    const id = randomUUID(), dir = join(home, "session-state", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: /work/app\n`);
    writeFileSync(join(dir, "events.jsonl"), said ? lines({ type: "user.message", data: { content: "Hi" }, id: "1", timestamp: at(1) }) : "");
    if (pid) writeFileSync(join(dir, `inuse.${pid}.lock`), String(pid));
    return id;
  };
  const open = make(true, process.pid), gone = make(true, 2 ** 22 + 12345), empty = make(false);
  const found = source.sessions(0, new Set());
  assert.deepEqual(new Set(found.filter((f) => f.started).map((f) => f.id)), new Set([open, gone]));
  assert.ok(found.some((f) => f.id === empty && !f.started), "read, but not started");
  assert.deepEqual([...source.open(found, new Set())], [open], "a lock whose Copilot is gone doesn't count");
  assert.deepEqual([...source.open(found, new Set([process.pid]))], [], "nor does one of Driver's own runs");
  assert.equal(source.find(open)?.cwd, "/work/app");
  removeDir(home);
});

test("a Copilot session a terminal holds is open, even just after 10 & 2's own run of it", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "copilot-held-"))), cwd = join(home, "project"), id = randomUUID();
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const dir = join(home, "session-state", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: ${JSON.stringify(cwd)}\n`);
  writeFileSync(join(dir, "events.jsonl"), lines({ type: "user.message", data: { content: "Hi" }, id: "1", timestamp: new Date().toISOString() },
    { type: "assistant.message", data: { content: "Hello.", toolRequests: [] }, id: "2", timestamp: new Date().toISOString() }));
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command: nodeCommand(agentScript) }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  t.after(async () => { await adapter.close(); removeDir(home); });
  await adapter.start();
  // 10 & 2's own run of it has just ended, having written it...
  (adapter as any).ran(id, Date.now());
  assert.equal(await adapter.check(follow(id, "x")), null);
  // ...and the user resumes it in a terminal, whose Copilot holds its lock before writing anything.
  writeFileSync(join(dir, `inuse.${process.pid}.lock`), String(process.pid));
  assert.match(await adapter.check(follow(id, "x")) ?? "", /open in Copilot CLI/);
  assert.equal((await adapter.report(id, "setup")).text, "Hello.");
  unlinkSync(join(dir, "events.jsonl"));
  await assert.rejects(adapter.report(id, "setup"), { message: "That session couldn't be read." });
});

test("Copilot: a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "copilot-earlier-"))), cwd = join(home, "project"), now = Date.now();
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const make = (turns: number) => {
    const id = randomUUID(), dir = join(home, "session-state", id), at = (n: number) => new Date(now - 600_000 + n * 1234).toISOString();
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: ${JSON.stringify(cwd)}\n`);
    writeFileSync(join(dir, "events.jsonl"), lines(...Array.from({ length: turns }, (_, n) => [{ type: "user.message", data: { content: `Ask ${n}` }, id: `u${n}`, timestamp: at(n * 2) },
      { type: "assistant.message", data: { content: `Reply ${n}`, toolRequests: [] }, id: `a${n}`, timestamp: at(n * 2 + 1) }]).flat()));
    return id;
  };
  const one = make(1), three = make(3), many = make(13);
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: [], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command: nodeCommand(agentScript) }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  t.after(async () => { await adapter.close(); removeDir(home); });
  await adapter.start();
  await countsEarlier(adapter, one, 0); await countsEarlier(adapter, three, 2); await countsEarlier(adapter, many, 9);
});

test("a launch's mode and approvals: exact for new work, kept where the ceiling allows and lowered where it doesn't", () => {
  const gemini = new GeminiSource({ dir: "/nonexistent" }), copilot = new CopilotSource({ dir: "/nonexistent" });
  assert.deepEqual(gemini.launch("full-access", false), { mode: "yolo" });
  assert.deepEqual(gemini.launch("auto-accept-edits", false), { mode: "autoEdit" });
  assert.deepEqual(gemini.launch("approval-required", false), { mode: "default" });
  assert.deepEqual(gemini.launch("full-access", true), { mode: "plan" });
  assert.deepEqual(copilot.launch("auto", false), { mode: AGENT, options: { allow_all: "off" } }, "Copilot has no edits-only mode: below full access it asks, and Driver refuses");
  assert.deepEqual(copilot.launch("full-access", true), { mode: PLAN, options: { allow_all: "on" } });
  // A session the user ran in YOLO, continued under an auto-accept-edits ceiling, is lowered; one in plan mode is kept.
  const lowered = { settings: gemini.launch("auto-accept-edits", false), exact: false, allowed: gemini.allowed("auto-accept-edits") };
  assert.deepEqual(changes({ command: [], cwd: "", message: "", ...lowered }, { mode: "yolo", options: {} }), [["mode", "mode", "autoEdit"]]);
  assert.deepEqual(changes({ command: [], cwd: "", message: "", ...lowered }, { mode: "plan", options: {} }), []);
  // Copilot's allow_all on is turned off below full access; an autopilot session leaves autopilot and sets it again.
  const cp = { settings: copilot.launch("approval-required", false), exact: false, allowed: copilot.allowed("approval-required") };
  assert.deepEqual(changes({ command: [], cwd: "", message: "", ...cp }, { mode: AGENT, options: { allow_all: "on" } }), [["option", "allow_all", "off"]]);
  assert.deepEqual(changes({ command: [], cwd: "", message: "", ...cp }, { mode: `${AGENT.slice(0, -5)}autopilot`, options: { allow_all: "off" } }), [["mode", "mode", AGENT], ["option", "allow_all", "off"]]);
  assert.deepEqual(changes({ command: [], cwd: "", message: "", settings: copilot.launch("full-access", false), exact: true }, { mode: AGENT, options: { allow_all: "off" } }), [["option", "allow_all", "on"]]);
});

test("processes: a Gemini CLI is told by its command, and macOS's ps and lsof are read", () => {
  assert.ok(isGemini(["node", "/usr/lib/node_modules/@google/gemini-cli/bundle/gemini.js"]));
  assert.ok(isGemini(["/nix/store/x-gemini-cli-0.70.0/bin/.gemini-wrapped", "--resume", "abc"]));
  assert.ok(isGemini(["gemini"]));
  assert.ok(!isGemini(["node", "/home/me/gemini-notes/server.js"]) && !isGemini(["vim", "gemini.md"]));
  // Windows gives each process's command line as one string, quoted as Windows quotes it: npm's launcher, and the
  // worker Gemini starts with more memory.
  const win = String.raw`C:\Users\a b\AppData\Roaming\npm\node_modules\@google\gemini-cli\bundle\gemini.js`;
  assert.ok(isGemini(windowsArgs(String.raw`"node"  "${win}" --resume 5feaeb47`)));
  assert.ok(isGemini(windowsArgs(String.raw`"C:\Program Files\nodejs\node.exe" --max-old-space-size=8192 --no-warnings=DEP0040 ${win.replace("a b", "ab")}`)));
  assert.ok(!isGemini(windowsArgs(String.raw`"C:\Program Files\nodejs\node.exe" --max-old-space-size=8192 C:\Users\ab\gemini-notes\server.js`)));
  assert.deepEqual(windowsArgs(String.raw`a "b c" d\"e "f\\" g\h`), ["a", "b c", 'd"e', "f\\", "g\\h"]);
  const ps = parsePs("  412 Sat Nov 21 10:00:05 2026     node /opt/homebrew/bin/gemini --resume 5feaeb47\n 9 junk\n");
  assert.equal(ps.length, 1); assert.equal(ps[0]!.pid, 412); assert.deepEqual(ps[0]!.args.slice(1), ["/opt/homebrew/bin/gemini", "--resume", "5feaeb47"]);
  assert.deepEqual(parsePs("  412   1 Sat Nov 21 10:00:05 2026     pi\n").map((p) => [p.pid, p.ppid, p.args]), [[412, 1, ["pi"]]]);
  assert.deepEqual([...parseLsofCwd("p412\nfcwd\nn/Users/me/app\np413\nn/tmp\n")], [[412, "/Users/me/app"], [413, "/tmp"]]);
});

test("processes on Linux: a process's start from its start ticks and the computer's, not from when its /proc entry was made", async (t) => {
  // /proc/<pid>'s own times are when the kernel made the entry, which can be days after the process started.
  assert.equal(linuxStartMs("12345", "cpu  1 2 3\nbtime 1763719200\nprocesses 9\n"), 1763719200_000 + 123_450);
  assert.equal(linuxStartMs(null, "btime 1763719200\n"), null);
  assert.equal(linuxStartMs("12345", "cpu  1 2 3\n"), null);
  if (process.platform !== "linux") return;
  const marker = `acp-start-${randomUUID()}`, spawnedAt = Date.now();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", marker], { stdio: "ignore" });
  t.after(() => child.kill());
  await until(() => !!processes((args) => args.includes(marker))?.length);
  const [p] = processes((args) => args.includes(marker)) ?? [];
  assert.equal(p?.pid, child.pid);
  // btime is in whole seconds.
  assert.ok(Math.abs(p!.startMs - spawnedAt) < 1500, `started ${p!.startMs - spawnedAt} ms from when it was spawned`);
});

/** A `powershell.exe` on PATH that answers with `say`'s processes, or fails while they're null. */
function fakePowershell(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "fake-powershell-")), answer = join(dir, "answer.json");
  writeFileSync(join(dir, "powershell.exe"), `#!/bin/sh\necho x >> "${dir}/starts"\nsleep 0.2\nexec cat "${answer}"\n`);
  chmodSync(join(dir, "powershell.exe"), 0o755);
  const say = (procs: { pid: number; line: string; startMs: number }[] | null) => {
    if (procs) writeFileSync(answer, JSON.stringify(procs.map((p) => ({ ProcessId: p.pid, CommandLine: p.line, Start: new Date(p.startMs).toISOString() }))));
    else if (existsSync(answer)) unlinkSync(answer);
  };
  t.after(() => removeDir(dir));
  return { say, starts: () => existsSync(join(dir, "starts")) ? readFileSync(join(dir, "starts"), "utf8").length / 2 : 0, env: { PATH: `${dir}${delimiter}${process.env.PATH}` } };
}

test("processes as macOS and Windows list them: a process's true start, whatever the time zone, and on macOS its folder", async (t) => {
  // The real ps, lsof or PowerShell. Linux's ps takes the same arguments as macOS's.
  const marker = `acp-list-${randomUUID()}`, cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-list-"))), zone = process.env.TZ, spawnedAt = Date.now();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 100000)", marker], { stdio: "ignore", cwd });
  t.after(async () => {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    await new Promise((r) => { child.once("exit", r); child.kill(); }); removeDir(cwd);
  });
  const mine = (args: string[]) => args.includes(marker), list = sharedProcesses([mine], WINDOWS ? "win32" : "darwin", 0);
  for (const TZ of WINDOWS ? ["UTC"] : ["Asia/Tokyo", "America/New_York", "UTC"]) {
    process.env.TZ = TZ;
    // A first PowerShell can take longer than its time limit.
    await until(async () => { await list.begin(); return !list(mine).failed && list(mine).procs.length > 0; }, 20_000);
    const [p] = list(mine).procs;
    assert.equal(p?.pid, child.pid);
    assert.ok(Math.abs(p!.startMs - spawnedAt) < 3000 * SLOW, `${TZ}: started ${p!.startMs - spawnedAt} ms from when it was spawned`);
    // Linux may have no lsof; Windows doesn't say.
    if (process.platform === "darwin") assert.equal(p!.cwd, cwd);
    if (WINDOWS) assert.equal(p!.cwd, null);
  }
});

test("Gemini and Antigravity share one listing, made in the background, one at a time, and only when a session could be open", { skip: WINDOWS && "the fake is a shell script" }, async (t) => {
  const shell = fakePowershell(t), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  Object.assign(process.env, shell.env);
  shell.say([{ pid: 7, line: "gemini", startMs: 0 }, { pid: 8, line: String.raw`"C:\Program Files\agy.exe" acp`, startMs: 0 }, { pid: 9, line: "notepad.exe", startMs: 0 }]);
  let clock = 0, ticks = 0;
  const list = sharedProcesses([isGemini, isAntigravity], "win32", 10_000, () => clock), pids = (match: (args: string[]) => boolean) => list(match).procs.map((p) => p.pid);
  assert.deepEqual(list(isGemini), { procs: [], failed: true }, "nothing listed yet: can't tell");
  assert.equal(list.ready(() => false), undefined);
  assert.equal(shell.starts(), 0, "no session to tell open: no listing");
  const timer = setInterval(() => ticks++, 10);
  await Promise.all([list.ready(() => true), list.ready(() => true)]);
  clearInterval(timer);
  assert.equal(shell.starts(), 1); assert.ok(ticks >= 3, `everything else went on meanwhile (${ticks} ticks)`);
  assert.deepEqual([pids(isGemini), pids(isAntigravity)], [[7], [8]]);
  clock = 9_999; assert.equal(list.ready(() => { throw new Error("not asked while the listing is recent"); }), undefined);
  clock = 10_000; await list.ready(() => true); assert.equal(shell.starts(), 2);
  shell.say(null); await list.begin();
  assert.deepEqual([pids(isGemini), list(isGemini).failed], [[7], true], "a failed one keeps the last answer, and says so");
});

test("processes are listed at most once in a while, and not at all when there's no Gemini session to tell open", () => {
  let clock = 0, lists = 0;
  const procs: Proc[] = [{ pid: process.pid, args: ["gemini"], cwd: "/p", startMs: 0 }];
  const recent = recentProcesses(() => { lists++; return procs; }, 10_000, () => clock);
  assert.equal(recent(isGemini).procs, procs); assert.equal(recent(isGemini).procs, procs);
  assert.equal(lists, 1, "a burst of scans lists once");
  clock = 10_000; recent(isGemini);
  assert.equal(lists, 2, "listed again once it's old");
  // For a send it's read anew, once, and one that fails still keeps the last that worked.
  let broken = false; const quick = recentProcesses(() => { lists++; return broken ? null : procs; }, 10_000, () => clock);
  quick(isGemini); readAnew(); quick(isGemini); quick(isGemini); assert.equal(lists, 4); broken = true; readAnew();
  assert.deepEqual([quick(isGemini).procs, quick(isGemini).failed], [procs, true]);
  let asked = 0;
  const source = new GeminiSource({ dir: "/nonexistent", processes: () => { asked++; return { procs, failed: false }; } });
  assert.deepEqual([...source.open([], new Set())], []);
  assert.equal(asked, 0, "no sessions: no process listing");
});

test("a send's check on Linux sees a Gemini or Antigravity that opened its session just before, which a read may not yet", { skip: process.platform !== "linux" && "elsewhere listing processes takes too long to do each time" }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-anew-"))), cwd = join(root, "project"), gemini = join(root, ".gemini"), agy = join(root, "antigravity"), id = randomUUID();
  const chats = join(gemini, "tmp", "project", "chats"), logs = join(agy, "brain", id, ".system_generated", "logs"), now = new Date().toISOString();
  for (const d of [join(cwd, ".git"), chats, logs, join(agy, "conversations")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(gemini, "tmp", "project", ".project_root"), cwd);
  writeFileSync(join(chats, `session-2026-11-21T10-00-${id.slice(0, 8)}.jsonl`), lines({ sessionId: id, projectHash: "h", startTime: now, lastUpdated: now, kind: "main" }, { id: "u", timestamp: now, type: "user", content: "Ask" }, { id: "g", timestamp: now, type: "gemini", content: "Reply" }));
  writeFileSync(join(logs, "transcript.jsonl"), lines({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: now, content: "<USER_REQUEST>\nAsk\n</USER_REQUEST>" }, { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now, content: "Reply" }));
  writeFileSync(join(agy, "conversations", `${id}.db-wal`), "");
  const db = new DatabaseSync(join(agy, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text)");
  db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)").run(id, "A title", JSON.stringify([pathToFileURL(cwd).href]), now.replace("T", " ").replace("Z", "123456+00:00"), "CASCADE_RUN_STATUS_IDLE", 2, ""); db.close();
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle"], maxRuntimeMode: "full-access", claude: false, t3: false, codex: false, opencode: false, pi: false, gemini: true, antigravity: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const children: ChildProcess[] = [], adapters: AcpAdapter[] = [];
  t.after(async () => { for (const a of adapters) await a.close(); for (const c of children) c.kill("SIGKILL"); removeDir(root); });
  // The real listing, less whatever else runs on this computer: any other `agy` would count as having the session open.
  const here = () => recentProcesses((match) => processes(match)?.filter((p) => p.cwd === cwd) ?? null);
  for (const [name, source] of [["gemini", new GeminiSource({ dir: gemini, command: nodeCommand(agentScript), processes: here() })], ["agy", new AntigravitySource({ dir: agy, command: nodeCommand(agentScript), processes: here() })]] as const) {
    const adapter = new AcpAdapter({ policy, source, db: join(root, `${name}.db`), stateDir: join(root, name), log: () => {}, readCacheMs: 0 }); adapters.push(adapter);
    await adapter.start(); assert.equal(await adapter.check(follow(id, "x")), null, "nothing has it open");
    // The program itself, by its name, in the session's project.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", "--resume", id], { argv0: name, cwd, stdio: "ignore" }); children.push(child);
    await until(() => readFileSync(`/proc/${child.pid}/cmdline`, "utf8").startsWith(`${name}\0`));
    await adapter.list(); assert.deepEqual(adapter.refusals(), {}, "a read goes by what ran up to 10 s ago");
    assert.equal(await adapter.check({ kind: "settle", itemId: id }), null); assert.deepEqual(adapter.refusals(), {}, "and so does what sends nothing");
    const why = await adapter.check(follow(id, "x")); assert.match(why ?? "", /It's open in/); assert.deepEqual(await adapter.execute(follow(id, "x"), "k"), { ok: false, error: why });
    child.kill("SIGKILL"); await new Promise((r) => child.once("exit", r)); assert.equal(await adapter.check(follow(id, "x")), null, "and when it's closed");
  }
});

type Opts = { policy?: Partial<Policy>; procs?: Proc[]; processes?: ProcessList | ((match: (args: string[]) => boolean) => Listed); env?: Record<string, string>; runner?: string; command?: string[]; acceptanceTimeoutMs?: number };
/** A private Gemini folder, a project, the fake ACP agent as `gemini --acp`, and an adapter over them. */
function harness(t: TestContext, opts: Opts = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-test-"))), gemini = join(root, ".gemini"), cwd = join(root, "project"), log = join(root, "acp.jsonl");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(join(gemini, "tmp"), { recursive: true }); writeFileSync(log, "");
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_GEMINI_DIR: gemini, FAKE_ACP_LOG: log }, opts.env ?? {});
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, gemini: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...opts.policy };
  const procs = opts.procs ?? [];
  const source = new GeminiSource({ dir: gemini, command: opts.command ?? nodeCommand(agentScript), processes: opts.processes ?? (() => ({ procs, failed: false })) });
  const logs: string[] = [];
  const adapter = new AcpAdapter({ policy, source, db: join(root, "gemini.db"), stateDir: join(root, "state"), nodeBin, entryScript: opts.runner ?? runner, readCacheMs: 0,
    log: (s) => logs.push(s), acceptanceTimeoutMs: opts.acceptanceTimeoutMs ?? 8000 * SLOW });
  /** Whether a turn's runner is still going. It runs in the project, as its agent does, and goes on when the adapter closes. */
  const running = () => (adapter as any).store.runs().length > 0;
  t.after(async () => {
    // Windows removes no folder a process runs in.
    try { await until(() => !running(), 10_000); }
    finally { await adapter.close(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); removeDir(root); }
  });
  /** A session the user had in a terminal, as Gemini writes it. */
  function session(text: string, reply: string, id = randomUUID()) {
    const chats = join(gemini, "tmp", "project", "chats");
    mkdirSync(chats, { recursive: true }); writeFileSync(join(gemini, "tmp", "project", ".project_root"), cwd);
    const path = join(chats, `session-2026-11-21T10-00-${id.slice(0, 8)}.jsonl`), now = Date.now();
    writeFileSync(path, lines({ sessionId: id, projectHash: "h", startTime: new Date(now - 60_000).toISOString(), lastUpdated: new Date(now).toISOString(), kind: "main" },
      { id: "u", timestamp: new Date(now - 50_000).toISOString(), type: "user", content: [{ text }] },
      { id: "g", timestamp: new Date(now - 40_000).toISOString(), type: "gemini", content: reply }));
    return { id, path };
  }
  const requests = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { adapter, cwd, root, session, requests, logs, procs, running };
}
const follow = (itemId: string, message: string): Action => ({ kind: "follow_up", itemId, message });
const profile = (p: Partial<LaunchProfile> = {}): LaunchProfile => ({ name: "Build", workspace: "root", runtimeMode: "full-access", interactionMode: "default", ...p });

test("a setup read checks the current Gemini session, even just after a scan", async (t) => {
  const h = harness(t), s = h.session("Ask", "Canary");
  await h.adapter.start();
  assert.equal((await h.adapter.report(s.id, "setup")).text, "Canary");
  unlinkSync(s.path);
  await assert.rejects(h.adapter.report(s.id, "setup"), { message: "That session couldn't be read." });
});

test("Gemini: a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = harness(t), one = h.session("Ask", "Reply"), more = h.session("Ask", "Reply"), at = (n: number) => new Date(Date.now() - 30_000 + n * 123).toISOString();
  const ask = (n: number) => appendFileSync(more.path, lines({ id: `u${n}`, timestamp: at(n * 2), type: "user", content: [{ text: `Ask ${n}` }] }, { id: `g${n}`, timestamp: at(n * 2 + 1), type: "gemini", content: `Reply ${n}` }));
  ask(1); ask(2);
  await h.adapter.start();
  await countsEarlier(h.adapter, one.id, 0); await countsEarlier(h.adapter, more.id, 2);
  for (let n = 3; n < 13; n++) ask(n);
  await countsEarlier(h.adapter, more.id, 9);
});

test("Gemini through ACP: listed and read; a closed session continued; new work started on a chosen model; tidy kept here", async (t) => {
  const h = harness(t), s = h.session("Fix the flaky test", "Fixed it: the clock was real.");
  await h.adapter.start();
  const [item] = await h.adapter.list();
  assert.equal(item?.id, s.id); assert.equal(item?.title, "Fix the flaky test"); assert.equal(item?.status, "completed"); assert.equal(item?.group, "project");
  assert.equal((await h.adapter.report(s.id)).text, "Fixed it: the clock was real.");
  const asked = await h.adapter.firstAsk(s.id);
  assert.equal(asked?.text, "Fix the flaky test"); assert.equal(asked?.complete, true);
  // The models a new session can start on, read from the agent's own list (the one it would use first).
  await until(() => (h.adapter.places()[0]?.models ?? []).length > 0);
  assert.deepEqual(h.adapter.places()[0]!.models, [{ id: "m-flash", name: "Flash" }, { id: "m-pro", name: "Pro" }]);

  // A closed session the user had: continued as it was, Gemini's own mode kept within the ceiling.
  assert.equal(await h.adapter.check(follow(s.id, "x")), null);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "And the other one?"), "k1"), { ok: true });
  await until(async () => (await h.adapter.report(s.id)).text === "ACK And the other one? [default/m-flash]");
  assert.ok(!h.requests().some((r) => r.method === "session/set_mode"), "a mode within the ceiling is kept");
  assert.deepEqual(await h.adapter.execute(follow(s.id, "And the other one?"), "k1"), { ok: true }, "the same key is the same receipt");

  // New work on a chosen model, full access: YOLO, titled as the brain named it.
  const place = h.adapter.places()[0]!.id;
  const started = await h.adapter.execute({ kind: "start_work", placeId: place, title: "Speed up CI", message: "/make it fast", profile: profile(), model: "m-pro" }, "k2");
  assert.equal(started.ok, true, JSON.stringify(started));
  const id = started.ok ? started.itemId! : "";
  await until(async () => (await h.adapter.report(id)).text === "ACK /make it fast [yolo/m-pro]");
  assert.equal((await h.adapter.list()).find((i) => i.id === id)?.title, "Speed up CI");
  // Its follow-up runs as it was started.
  await until(async () => (await h.adapter.check(follow(id, "x"))) === null);
  assert.deepEqual(await h.adapter.execute(follow(id, "PERM touch it"), "k3"), { ok: true });
  await until(async () => (await h.adapter.report(id)).text.startsWith("ACK PERM touch it (permission: no) [yolo"), 8000);

  for (const [kind, key] of [["settle", "k4"], ["archive", "k5"]] as const) assert.deepEqual(await h.adapter.execute({ kind, itemId: s.id }, key), { ok: true });
  assert.ok(!(await h.adapter.list()).some((i) => i.id === s.id), "archived here, never in Gemini's own files");
});

for (const [label, line, expected] of [
  ["that the words were going makes it unknown, not refused", { sending: true }, { ok: false, unknown: true, error: "I can't tell whether Gemini CLI received that. 10 & 2 won't send it again." }],
  ["why nothing was sent is still a refusal, in its words", { error: "Session not found" }, { ok: false, error: "Gemini CLI said: Session not found" }],
] as const) {
  test(`a runner's last line, written after its exit: ${label}`, async (t) => {
    // The runner ends at once; the line comes from a process it leaves its output to, well after. That one is detached:
    // Windows ends any other with the runner, and the output would end with no line at all.
    const dir = mkdtempSync(join(tmpdir(), "acp-late-")), late = join(dir, "late.cjs");
    t.after(() => removeDir(dir));
    writeFileSync(late, `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => console.log(${JSON.stringify(JSON.stringify(line))}), 400)`)}], { detached: true, windowsHide: true, stdio: ["ignore", "inherit", "ignore"] }).unref(); process.exit(1);`);
    const h = harness(t, { runner: late, acceptanceTimeoutMs: 2500 * SLOW }), s = h.session("Ask", "Answer");
    await h.adapter.start();
    assert.deepEqual(await h.adapter.execute(follow(s.id, "Did it go?"), "late"), expected);
  });

  test(`a runner's last line, written just before its exit and both read late: ${label}`, async (t) => {
    // What really happens: the runner writes and ends while this process is busy with another child's output. On Linux its
    // exit is then always seen first, as exits are collected after the output that was waiting when the busy turn began.
    const dir = mkdtempSync(join(tmpdir(), "acp-busy-")), script = join(dir, "runner.cjs"), at = (name: string) => join(dir, name);
    t.after(() => removeDir(dir));
    const nap = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
    const frozenUntil = (name: string) => { for (let n = 0; n < 1000 && !existsSync(at(name)); n++) nap(10); assert.ok(existsSync(at(name)), name); nap(200); };
    writeFileSync(script, `const fs = require("node:fs"), file = (n) => require("node:path").join(__dirname, n);
      fs.writeFileSync(file("ready"), "");
      for (let n = 0; n < 2000 && !fs.existsSync(file("go")); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      console.log(${JSON.stringify(JSON.stringify(line))}); fs.writeFileSync(file("written"), ""); process.exit(1);`);
    const h = harness(t, { runner: script, acceptanceTimeoutMs: 4000 * SLOW }), s = h.session("Ask", "Answer");
    await h.adapter.start();
    const receipt = h.adapter.execute(follow(s.id, "Did it go?"), "busy");
    await until(() => existsSync(at("ready")));
    const other = spawn(NODE, ["-e", `console.log("busy"); require("node:fs").writeFileSync(${JSON.stringify(at("other"))}, "")`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    other.stdout.once("data", () => { writeFileSync(at("go"), ""); frozenUntil("written"); });
    frozenUntil("other");
    assert.deepEqual(await receipt, expected);
  });
}

/** An ACP agent that loads a session and answers its prompt with an error; what it does besides is `then` (JavaScript, with the prompt's `text`). */
function refusing(t: TestContext, then: string) {
  const dir = mkdtempSync(join(tmpdir(), "acp-refuse-")), script = join(dir, "agent.cjs");
  t.after(() => removeDir(dir));
  writeFileSync(script, `const fs = require("node:fs"), lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", (l) => { const m = JSON.parse(l), prompt = m.method === "session/prompt", text = prompt && m.params.prompt[0].text;
      if (prompt) { fs.appendFileSync(process.env.FAKE_ACP_LOG, l + "\\n"); ${then} }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(prompt ? { error: { code: -32000, message: "Quota" } } : { result: {} }) })); });`);
  return [NODE, script];
}

test("a Gemini that refuses the words and ends is answered then, not at the deadline, and never sent again", { skip: WINDOWS && "there its runner can't show that Gemini ended" }, async (t) => {
  const h = harness(t, { command: refusing(t, ""), acceptanceTimeoutMs: NEVER_MS }), s = h.session("Ask", "Answer");
  await h.adapter.start();
  const first = await answered(h.adapter.execute(follow(s.id, "Anyone there?"), "ended")); unknown(first);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "Anyone there?"), "ended"), first);
  assert.equal(h.requests().length, 1);
});

test("words a Gemini writes after its runner has ended still count", { skip: WINDOWS && "Windows can't say what a process left behind" }, async (t) => {
  const late = leaveBehind("process.env.LATE_FILE", `JSON.stringify({ id: "late", timestamp: new Date().toISOString(), type: "user", content: [{ text }] }) + "\\n"`);
  const h = harness(t, { command: refusing(t, late), acceptanceTimeoutMs: NEVER_MS }), s = h.session("Ask", "Answer");
  process.env.LATE_FILE = s.path;
  await h.adapter.start();
  assert.deepEqual(await answered(h.adapter.execute(follow(s.id, "Late but taken"), "late")), { ok: true });
});

test("a turn's run ends only once its agent has, even one that doesn't end when its input closes", async (t) => {
  const h = harness(t, { command: refusing(t, "fs.writeFileSync(process.env.AGENT_PID, String(process.pid)); setInterval(() => {}, 1000);"), acceptanceTimeoutMs: 2000 * SLOW }), s = h.session("Ask", "Answer");
  const file = process.env.AGENT_PID = join(h.root, "agent.pid");
  await h.adapter.start();
  const sent = h.adapter.execute(follow(s.id, "Anyone there?"), "stays");
  await until(() => existsSync(file)); await until(() => !h.running(), 10_000);
  let pid = Number(readFileSync(file, "utf8")); t.after(() => { if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the agent has exited"); pid = 0; // Windows can give it to another process now.
  await sent;
});

test("only an agent known to write its own sessions is taken at its end", () => {
  assert.equal(new GeminiSource({ dir: "/nonexistent" }).writesItself, true);
  for (const s of [new CopilotSource({ dir: "/nonexistent" }), new AntigravitySource({ dir: "/nonexistent" })]) assert.ok(!(s as { writesItself?: boolean }).writesItself, s.agent);
});

test("Gemini through ACP: a permission is never granted, a plan starts in plan mode, and a session open in a terminal isn't sent to", async (t) => {
  const h = harness(t, { policy: { maxRuntimeMode: "auto-accept-edits" } }), s = h.session("Tidy the docs", "Tidied.");
  await h.adapter.start();
  const place = h.adapter.places()[0]!.id;
  assert.match(await h.adapter.check({ kind: "start_work", placeId: place, message: "x", profile: profile() }) ?? "", /more access than this machine allows/);
  const started = await h.adapter.execute({ kind: "start_work", placeId: place, message: "PERM plan it", profile: profile({ runtimeMode: "auto-accept-edits", interactionMode: "plan" }) }, "p1");
  assert.equal(started.ok, true, JSON.stringify(started));
  const id = started.ok ? started.itemId! : "";
  await until(async () => (await h.adapter.report(id)).text === "ACK PERM plan it (permission: no) [plan/m-flash]");

  // A Gemini running in the project since before the session was last written has it open.
  h.procs.push({ pid: 999_999, args: ["gemini"], cwd: h.cwd, startMs: Date.now() - 3_600_000 });
  const refused = await h.adapter.check(follow(s.id, "x"));
  assert.match(refused ?? "", /open in Gemini CLI/);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "x"), "p2"), { ok: false, error: refused });
  // Not what Driver's own run wrote, though: that's its own (once that run has ended).
  await until(async () => (await h.adapter.check(follow(id, "x"))) === null);
});

test("Gemini through ACP: a process listing that fails isn't an answer: nothing is sent, and the list keeps the last good one", { skip: WINDOWS && "the fake is a shell script" }, async (t) => {
  const shell = fakePowershell(t), other = { pid: 4, line: "System", startMs: 0 }, open = { pid: 999_999, line: "gemini", startMs: Date.now() - 3_600_000 };
  const h = harness(t, { env: shell.env, processes: sharedProcesses([isGemini], "win32", 0) }), s = h.session("Tidy the docs", "Tidied.");
  // Nothing has been listed yet: a terminal could hold it.
  await h.adapter.start();
  const unknown = "10 & 2 can't tell whether that session is open elsewhere, so it won't send to it: PowerShell didn't list what's running on this computer. Try again in a moment. If it keeps happening, PowerShell may be blocked here.";
  assert.equal(await h.adapter.check(follow(s.id, "x")), unknown);
  assert.deepEqual(await h.adapter.execute(follow(s.id, "x"), "f1"), { ok: false, error: unknown });
  assert.deepEqual(h.adapter.refusals(), { [s.id]: { follow_up: unknown } });
  assert.equal((await h.adapter.list())[0]?.status, "completed", "still listed");
  shell.say([other]);
  assert.equal(await h.adapter.check(follow(s.id, "x")), null, "listed, and no Gemini runs");
  shell.say([other, open]);
  assert.match(await h.adapter.check(follow(s.id, "x")) ?? "", /open in Gemini CLI/);
  shell.say(null);
  assert.match(await h.adapter.check(follow(s.id, "x")) ?? "", /open in Gemini CLI/, "as the last good listing had it, not closed");
  assert.ok(!h.requests().some((r) => r.method === "session/prompt"));
  // PowerShell can fail and still exit 0, with nothing or an empty list written.
  shell.say([]);
  assert.match(await h.adapter.check(follow(s.id, "x")) ?? "", /open in Gemini CLI/);
});

test("Gemini through ACP: a mode the agent refuses stops the turn before anything is sent, and says why", async (t) => {
  const h = harness(t, { env: { FAKE_UNTRUSTED: "1" } });
  h.session("Start", "Started.");
  await h.adapter.start();
  const r = await h.adapter.execute({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "go", profile: profile() }, "u1");
  assert.deepEqual(r, { ok: false, error: "Gemini CLI said: Cannot enable privileged approval modes in an untrusted folder." });
  assert.ok(!h.requests().some((q) => q.method === "session/prompt"));
});

test("10 & 2's Copilot extension: installed with only Copilot's extensions turned on, kept up to date, removed with them off again", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-ext-"));
  assert.equal(copilotExtensionStatus(home).state, "missing");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ theme: "dark" }));
  assert.equal(installCopilotExtension(home).state, "installed");
  assert.deepEqual(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")), { theme: "dark", enabledFeatureFlags: { EXTENSIONS: true } }, "the user's own settings kept, and nothing else of Copilot's turned on");
  assert.ok(readFileSync(join(home, "extensions", "10and2", "extension.mjs"), "utf8").startsWith(MARKER));
  // Turned off by hand: Copilot loads no extension, which status says.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ theme: "dark", enabledFeatureFlags: { OTHER: true, EXTENSIONS: false } }));
  assert.equal(copilotExtensionStatus(home).state, "off");
  installCopilotExtension(home);
  writeFileSync(join(home, "extensions", "10and2", "extension.mjs"), `${MARKER}\nold`);
  assert.equal(copilotExtensionStatus(home).state, "outdated");
  assert.equal(updateCopilotExtension(home), true);
  assert.equal(copilotExtensionStatus(home).state, "installed");
  // Removed: extensions off again, as 10 & 2 turned them on.
  assert.equal(uninstallCopilotExtension(home).state, "missing");
  assert.deepEqual(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")), { theme: "dark", enabledFeatureFlags: { OTHER: true } });
  // On already: left on when it goes. Someone else's file there, or settings that aren't plain JSON: never touched.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ experimental: true }));
  installCopilotExtension(home); uninstallCopilotExtension(home);
  assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).experimental, true);
  // From before, when 10 & 2 turned on all the experimental features: those go off again, and only extensions stay on.
  const folder = join(home, "extensions", "10and2"), settings = () => JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  const before = () => { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "extension.mjs"), `${MARKER}\nold`); writeFileSync(join(folder, "experimental-turned-on-by-10and2"), ""); writeFileSync(join(home, "settings.json"), JSON.stringify({ theme: "dark", experimental: true })); };
  before(); assert.equal(installCopilotExtension(home).state, "installed"); assert.deepEqual(settings(), { theme: "dark", enabledFeatureFlags: { EXTENSIONS: true } });
  uninstallCopilotExtension(home); assert.deepEqual(settings(), { theme: "dark" });
  before(); uninstallCopilotExtension(home); assert.deepEqual(settings(), { theme: "dark" });
  // The user turned extensions off in Copilot itself: that stands.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ extensions: { enabled: false } }));
  assert.equal(installCopilotExtension(home).state, "off"); assert.deepEqual(settings().extensions, { enabled: false }); uninstallCopilotExtension(home);
  mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "extension.mjs"), "// mine");
  assert.equal(copilotExtensionStatus(home).state, "foreign");
  assert.throws(() => installCopilotExtension(home), /another extension/);
  assert.equal(uninstallCopilotExtension(home).state, "foreign");
  const other = mkdtempSync(join(tmpdir(), "copilot-ext-"));
  writeFileSync(join(other, "settings.json"), "// comments\n{}");
  assert.throws(() => installCopilotExtension(other), /isn't plain JSON/);
  removeDir(home); removeDir(other);
});

test("through 10 & 2's Copilot extension, an open session is sent to (steered while busy) and its question answered", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "copilot-live-"))), cwd = join(home, "project"), id = randomUUID();
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const dir = join(home, "session-state", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), `id: ${id}\ncwd: ${JSON.stringify(cwd)}\n`);
  writeFileSync(join(dir, "events.jsonl"), lines({ type: "user.message", data: { content: "Hi" }, id: "1", timestamp: new Date().toISOString() },
    { type: "assistant.message", data: { content: "Hello.", toolRequests: [] }, id: "2", timestamp: new Date().toISOString() }));
  // The extension's end: its registry entry and socket, answering as the real one does.
  mkdirSync(join(home, "10and2"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\10and2-copilot-${randomUUID()}` : join(home, "10and2", `${process.pid}.sock`);
  const got: any[] = [];
  const entry = (o: object) => writeFileSync(join(home, "10and2", `${process.pid}.json`), JSON.stringify({ sessionId: id, cwd, pid: process.pid, status: "idle", questions: [], socket, updatedAt: new Date().toISOString(), ...o }));
  const server = createServer((c) => c.on("data", (b) => { for (const line of b.toString().split("\n").filter(Boolean)) { const m = JSON.parse(line); got.push(m); c.write(JSON.stringify(m.type === "answer" && m.value === "taken" ? { type: "error", id: m.id, error: "answered" } : { type: "ack", id: m.id }) + "\n"); } }));
  await new Promise<void>((r) => server.listen(socket, r));
  entry({});
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command: nodeCommand(agentScript) }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  t.after(async () => { await adapter.close(); server.close(); removeDir(home); });
  await adapter.start();
  assert.equal(readLive(home).get(id)?.socket, socket);
  assert.equal(await adapter.check(follow(id, "x")), null);
  assert.deepEqual(await adapter.execute(follow(id, "Carry on"), "l1"), { ok: true });
  assert.deepEqual({ type: got[0].type, text: got[0].text }, { type: "user", text: "Carry on" });
  entry({ status: "busy" });
  assert.equal((await adapter.list())[0]!.status, "running");
  // An answer never goes as a message in its place, where the extension tells of no question.
  const stale = { kind: "follow_up", itemId: id, message: "Alpha", questionId: "gone" } as const;
  assert.match((await adapter.check(stale))!, /can't answer that question/);
  assert.equal((await adapter.execute(stale, "none")).ok, false);
  assert.equal(got.length, 1);
  // A question: read out, and the option the user named sent as the answer.
  entry({ status: "waiting", questions: [{ questionId: "q1", title: "Which one?", options: ["Alpha", "Beta"] }] });
  const [w] = await adapter.list();
  assert.equal(w!.status, "waiting"); assert.equal(w!.pendingQuestion, true);
  assert.equal((await adapter.report(id)).question, "Which one? Options: Alpha / Beta.");
  assert.equal((await adapter.execute({ kind: "follow_up", itemId: id, message: "Alpha", replyPrompt: null }, "unseen")).ok, false);
  entry({ status: "waiting", questions: [{ questionId: "q2", title: "Which one?", options: ["Alpha", "Beta"] }] });
  const prompt = { kind: "unknown", id: w!.questionId! } as const;
  assert.notEqual((await adapter.list())[0]!.questionId, prompt.id);
  assert.equal((await adapter.execute({ kind: "follow_up", itemId: id, message: "Alpha", replyPrompt: prompt }, "changed")).ok, false);
  assert.equal(got.length, 1, "same words, different question");
  entry({ status: "waiting", questions: [{ questionId: "q1", title: "Which one?", options: ["Alpha", "Beta"] }] });
  assert.deepEqual(await adapter.execute(follow(id, "beta please"), "l2"), { ok: true });
  assert.deepEqual({ type: got[1].type, questionId: got[1].questionId, value: got[1].value }, { type: "answer", questionId: "q1", value: "Beta" });
  assert.deepEqual(await adapter.execute(follow(id, "taken"), "l3"), { ok: false, error: "That question was already answered in Copilot CLI." });
  // This computer's settings say no: refused in words, nothing sent.
  (policy as any).answer = false;
  assert.match(await adapter.check(follow(id, "Alpha")) ?? "", /doesn't let 10 & 2 answer/);
  entry({}); (policy as any).steer = false;
  assert.match(await adapter.check(follow(id, "x")) ?? "", /doesn't let 10 & 2 send to open sessions/);
  assert.equal(got.length, 3);
});

test("the models tell watchers as they come, with no session changed: a project is offered without them until then", async (t) => {
  const h = harness(t), told: [string[], number][] = [];
  h.session("Ask", "Reply");
  h.adapter.watch((ids) => told.push([ids, h.adapter.places()[0]?.models?.length ?? 0]));
  await h.adapter.start();
  await until(() => (h.adapter.places()[0]?.models ?? []).length > 0);
  assert.deepEqual(told.at(-1), [[], 2]);
  const times = told.length;
  await (h.adapter as any).readModels();
  assert.equal(told.length, times, "the same models again aren't news");
});

test("closing stops an agent still being asked for its models, so nothing of the adapter's runs on in its folder", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-close-")));
  // An agent that never answers: unless closing stops it, it runs on (in the adapter's state folder) for the read's minute.
  const command = [NODE, "-e", "setInterval(() => {}, 1000)"];
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [home], actions: [], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: false, answer: false, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  await adapter.start();
  const agent: ChildProcess = (adapter as any).modelsClient.child;
  assert.ok(agent.pid);
  await adapter.close();
  assert.ok(agent.exitCode !== null || agent.signalCode !== null, "the agent has exited");
  removeDir(home);
});

test("closing also stops a worker the agent's launcher started, as Gemini's does on Windows", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-close-")));
  // A launcher that runs the agent as a process of its own, sharing its input. The worker is told by what it writes while
  // it runs, never by its pid, which Windows soon gives to another process.
  const beats = join(home, "beats");
  const worker = `process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); setInterval(() => require("node:fs").appendFileSync(${JSON.stringify(beats)}, "."), 25);`;
  const launcher = `const w = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "inherit" }); w.on("exit", (c) => process.exit(c ?? 0));`;
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [home], actions: [], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: false, answer: false, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command: [NODE, "-e", launcher] }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  await adapter.start();
  await until(() => existsSync(beats));
  await adapter.close();
  const count = () => readFileSync(beats, "utf8").length;
  await until(async () => { const before = count(); await pause(400); return count() === before; });
  removeDir(home);
});

test("on Windows closing ends the agent before its input, so the pid taskkill is given is still the agent's", { skip: process.platform !== "win32" && "taskkill is Windows'" }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-close-")));
  const ready = join(home, "ready"), sawEnd = join(home, "saw-end");
  // An agent that ends on its input, as an ACP agent does: had its input closed first, it would end by itself while
  // taskkill starts, and Windows could give its pid to the next process started, which taskkill would end instead.
  const fs = `require("node:fs")`;
  const command = [NODE, "-e", `process.stdin.resume(); process.stdin.on("end", () => { ${fs}.writeFileSync(${JSON.stringify(sawEnd)}, ""); process.exit(0); }); ${fs}.writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000);`];
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [home], actions: [], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: false, answer: false, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  await adapter.start();
  const agent: ChildProcess = (adapter as any).modelsClient.child;
  for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(ready), "the agent started");
  await adapter.close();
  assert.ok(agent.exitCode !== null || agent.signalCode !== null, "the agent has exited");
  assert.equal(existsSync(sawEnd), false, "ended by taskkill, not by its input closing");
  removeDir(home);
});

test("closing doesn't wait for good on an agent that ignores SIGTERM", { skip: process.platform === "win32" && "Windows ends a process whatever it handles" }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "acp-close-")));
  const ready = join(home, "ready");
  const command = [NODE, "-e", `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000);`];
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [home], actions: [], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, copilot: true, steer: false, answer: false, limits: {}, worktreeBase: "HEAD" };
  const adapter = new AcpAdapter({ policy, source: new CopilotSource({ dir: home, command }), db: join(home, "c.db"), stateDir: join(home, "state"), log: () => {}, readCacheMs: 0 });
  await adapter.start();
  const agent: ChildProcess = (adapter as any).modelsClient.child;
  for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  await adapter.close();
  // SIGKILL comes after 3 s; a busy computer takes longer over it.
  assert.ok(Date.now() - started < 10_000, `closed in ${Date.now() - started} ms`);
  assert.equal(agent.signalCode, "SIGKILL");
  removeDir(home);
});
