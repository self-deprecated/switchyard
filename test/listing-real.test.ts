// What the fakes of listing.test.ts take for granted, asked of this system itself: the real ps and lsof (macOS), tasklist
// and PowerShell (Windows), and /proc (Linux), through the adapters, on real processes started here. How long each command
// takes is printed, never judged: a busy computer's first PowerShell can take longer than its limit, so each is tried again.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { sharedProcesses } from "../src/acp/processes.ts";
import { holderState, pidListing, procStart, windowsImageListing } from "../src/claude/registry.ts";
import { GeminiSource, isGemini } from "../src/gemini/source.ts";
import type { Action } from "../src/contract.ts";
import { filetime, harness } from "./fixtures/claude/helpers.ts";
import { NODE, nodeCommand, removeDir } from "./fixtures/platform.ts";

const { platform } = process, WINDOWS = platform === "win32", ROUNDS = process.platform === "win32" ? 3 : 5;
const follow = (itemId: string): Action => ({ kind: "follow_up", itemId, message: "Go on." });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The longest each command took to start since last told: the one part of a listing nothing else can go on during. */
const starts = new Map<string, number>(), { execFile } = childProcess;
(childProcess as any).execFile = (file: string, ...rest: any[]) => {
  const from = performance.now(), name = file.split(/[\\/]/).at(-1)!;
  try { return (execFile as any)(file, ...rest); } finally { starts.set(name, Math.max(starts.get(name) ?? 0, performance.now() - from)); }
};
syncBuiltinESMExports();
/** What `ask` gives once it isn't "can't tell", for up to a minute and a half. */
async function told(ask: () => Promise<string | null>): Promise<string | null> {
  for (const end = Date.now() + 90_000; ; await pause(200)) { const why = await ask(); if (!/can't tell/.test(why ?? "") || Date.now() > end) return why; }
}
/**
 * A folder with a program that only waits, at a path like Gemini CLI's, and Nodes running it. `ends`: what else has something
 * in the folder open. A test's `after`s run in the order they were made, and Windows removes nothing that's open.
 */
function programs(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "listing-real-"))), script = join(root, "gemini-cli", "bundle", "gemini.js"), ends: (() => Promise<void>)[] = [];
  mkdirSync(join(root, "gemini-cli", "bundle"), { recursive: true }); writeFileSync(script, "console.log('up'); setTimeout(() => {}, 300_000);\n");
  t.after(async () => { for (const end of ends) await end(); removeDir(root); });
  const start = async (cwd: string, ...args: string[]) => {
    const startedAt = Date.now(), child = spawn(NODE, [script, ...args], { cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }), gone = new Promise<void>((r) => child.once("exit", () => r()));
    const end = async () => { child.kill("SIGKILL"); await gone; }; ends.push(end);
    await new Promise((r) => child.stdout.once("data", r));
    return { pid: child.pid!, startedAt, end };
  };
  return { root, start, ends };
}
/** How often everything else had its turn while `p` was under way, and the longest it waited for one. */
async function meanwhile(p: Promise<unknown>) {
  let turns = 0, longest = 0, last = performance.now(), on = true; const from = last;
  const turn = () => { const now = performance.now(); turns++; longest = Math.max(longest, now - last); last = now; if (on) setImmediate(turn); };
  setImmediate(turn); await p; on = false;
  return { ms: performance.now() - from, turns, longest };
}
const say = (t: TestContext, what: string, took: { ms: number; longest: number }[], failed: number) => {
  const ms = took.map((x) => x.ms).sort((a, b) => a - b), of = (n: number) => n.toFixed(0);
  t.diagnostic(`${platform} ${what}: ${took.map((x) => of(x.ms)).join(", ")} ms (median ${of(ms[ms.length >> 1] ?? NaN)}); longest anything else waited ${of(Math.max(...took.map((x) => x.longest)))} ms (starting ${[...starts].map(([name, ms]) => `${name} ${of(ms)}`).join(", ")}); ${failed} failed`);
  starts.clear();
};

test("the real listing of an agent's processes: the right pid, start and folder, one for two who ask, with everything else going on", async (t) => {
  // Linux's ps and lsof take the arguments macOS's do, so they stand in there; it may have no lsof.
  const x = programs(t), folder = join(x.root, "a folder"); mkdirSync(folder);
  const mine = await x.start(folder, "--resume", "5feaeb47"), list = sharedProcesses([isGemini], WINDOWS ? "win32" : "darwin", 0), took = []; let failed = 0;
  for (const end = Date.now() + 90_000; took.length < ROUNDS && Date.now() < end;) {
    const before = list.count, both = Promise.all([list.ready(() => true), list.ready(() => true), list.begin()]);
    const one = list.count - before, went = await meanwhile(both);
    if (list(isGemini).failed) { failed++; continue; }
    // The third asked for one begun after it did. After one that failed, reads don't wait, so that's the only one.
    assert.equal(one, 1, "one at a time"); assert.ok(list.count - before <= 2);
    const [p] = list(isGemini).procs.filter((p) => p.pid === mine.pid);
    assert.ok(p, "found"); assert.ok(p.args.includes("5feaeb47"), p.args.join(" | "));
    assert.ok(Math.abs(p.startMs - mine.startedAt) < 5000, `started ${p.startMs - mine.startedAt} ms from when it was`);
    if (WINDOWS) assert.equal(p.cwd, null); else if (platform === "darwin" || p.cwd) assert.equal(p.cwd, folder);
    assert.ok(went.turns > 10, `${went.turns} turns in ${went.ms} ms`); took.push({ ms: went.ms / (list.count - before), longest: went.longest });
  }
  say(t, WINDOWS ? "PowerShell" : "ps and lsof", took, failed); assert.equal(took.length, ROUNDS);
  await mine.end(); let still = true; for (let n = 0; still && n < 20; n++) { await list.begin(); still = list(isGemini).failed || list(isGemini).procs.some((p) => p.pid === mine.pid); } assert.equal(still, false, "gone once it ended");
});

test("the real listing of pids: a process verified as it runs, another program's told apart, with everything else going on", { skip: !WINDOWS && platform !== "darwin" && "Linux reads /proc" }, async (t) => {
  const x = programs(t), mine = await x.start(x.root), pids = pidListing(windowsImageListing())!, took = []; let failed = 0;
  for (const end = Date.now() + 90_000; took.length < ROUNDS && Date.now() < end;) {
    const before = pids.count, went = await meanwhile(Promise.all([pids.begin(), pids.ready([mine.pid])]));
    if (!pids.since(before)) { failed++; continue; }
    assert.equal(pids.count, before + 1, "one for both"); assert.ok(went.turns > 10, `${went.turns} turns in ${went.ms} ms`); took.push(went);
    const start = procStart(mine.pid, platform, pids as any, pids as any), state = (start: string | null) => holderState(mine.pid, start, platform, undefined, pids as any, pids as any);
    assert.ok(start); assert.equal(state(start), "verified"); if (!WINDOWS) assert.ok(Math.abs(Number(start.slice(7)) - mine.startedAt) < 5000, start);
    assert.equal(state(WINDOWS ? "win32:claude.exe" : `darwin:${mine.startedAt - 3_600_000}`), "dead", "one that had its pid before");
  }
  say(t, WINDOWS ? "tasklist" : "ps", took, failed); assert.equal(took.length, ROUNDS);
});

test("a real Gemini CLI in a terminal: never sent to while it runs, by its folder or the session it names, and sent to once it's closed", { skip: platform === "linux" && "there /proc is read at most every 10 s" }, async (t) => {
  const x = programs(t), dir = join(x.root, ".gemini"), project = join(x.root, "project"), elsewhere = join(x.root, "elsewhere"), chats = join(dir, "tmp", "project", "chats"), id = randomUUID(), file = join(chats, `session-2026-12-01T00-00-${id.slice(0, 8)}.jsonl`);
  for (const d of [join(project, ".git"), elsewhere, chats]) mkdirSync(d, { recursive: true }); writeFileSync(join(dir, "tmp", "project", ".project_root"), project);
  const write = (o: object) => appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n");
  write({ sessionId: id, projectHash: "h", startTime: new Date().toISOString(), lastUpdated: new Date().toISOString(), kind: "main" }); write({ id: "u", type: "user", content: "Ask" }); write({ id: "g", type: "gemini", content: "Reply" });
  const adapter = new AcpAdapter({ policy: { brain: "wss://brain.invalid/connector", projects: [project], actions: ["follow_up"], maxRuntimeMode: "full-access", gemini: true, claude: false, t3: false, codex: false, opencode: false, pi: false, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" },
    source: new GeminiSource({ dir, command: nodeCommand("none") }), db: join(x.root, "g.db"), stateDir: join(x.root, "state"), log: () => {}, readModels: false, readCacheMs: 0 });
  x.ends.push(() => adapter.close()); await adapter.start(); const sent: string[] = [];
  (adapter as any).launch = async (_: Action, key: string, run: string) => { sent.push(key); (adapter as any).store.ended(run); return (adapter as any).store.finish(key, { ok: true }); };
  const took: { ms: number; longest: number }[] = [], check = () => told(async () => { let why: string | null = null; took.push(await meanwhile(adapter.check(follow(id)).then((w) => { why = w; }))); return why; });
  // Windows doesn't say a process's folder, so there one anywhere counts, as does any Gemini this computer runs besides.
  const away = await x.start(elsewhere); write({ id: "g2", type: "gemini", content: "More" });
  if (WINDOWS) assert.match(await check() ?? "", /open in Gemini CLI/); else assert.equal(await check(), null);
  await away.end(); assert.equal(await check(), null);
  const here = await x.start(project); await pause(20); write({ id: "g3", type: "gemini", content: "Here" });
  assert.match(await check() ?? "", /open in Gemini CLI/); assert.equal((await adapter.execute(follow(id), "k1")).ok, false); await here.end();
  const named = await x.start(elsewhere, "--resume", id); assert.match(await check() ?? "", /open in Gemini CLI/); await named.end();
  assert.equal(await check(), null); for (let n = 0; !sent.length && n < 20; n++) await adapter.execute(follow(id), `k${n + 2}`); assert.equal(sent.length, 1);
  say(t, "a check of a send to Gemini", took, 0);
});

test("a real process with a Claude Code session open: held while it runs, and closed once it ends or its pid is another's", async (t) => {
  const x = programs(t), h = harness(t), f = h.completed(), mine = await x.start(h.cwd), a = h.adapter as any, entry = join(h.config, "sessions", `${mine.pid}.json`);
  // The harness knows this process by itself where a tasklist can be slow. Here it's the real one.
  if (WINDOWS) a.images = windowsImageListing();
  const start = WINDOWS ? { procStartFt: filetime(mine.startedAt) } : { procStart: platform === "darwin" ? execFileSync("ps", ["-o", "lstart=", "-p", String(mine.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim() : procStart(mine.pid) };
  const put = (o: object = {}) => writeFileSync(entry, JSON.stringify({ pid: mine.pid, sessionId: f.id, cwd: h.cwd, ...start, version: "2.1.310", kind: "interactive", entrypoint: "cli", status: "busy", statusUpdatedAt: Date.now(), startedAt: mine.startedAt, ...o }));
  put(); await a.start(); const took: { ms: number; longest: number }[] = [], live = () => a.rows.get(f.id).live[0];
  const check = async () => { let why: string | null = null; took.push(await meanwhile(a.check(follow(f.id)).then((w: string | null) => { why = w; }))); return why as string | null; };
  for (let n = 0; !live()?.verified && n < 20; n++) await check();
  assert.equal(live().pid, mine.pid); assert.equal(live().verified, true); assert.equal((await h.adapter.list())[0]!.status, "running"); assert.match(await check() ?? "", /older Claude Code/);
  // As one left behind, whose pid this process has now. Windows tells only by the program, which is the same here.
  if (platform === "darwin") { put({ procStart: "Thu Jan  1 00:00:00 2026" }); assert.equal(await check(), null); put(); assert.notEqual(await check(), null); }
  await mine.end(); assert.equal(await check(), null); rmSync(entry); assert.equal(await check(), null);
  say(t, "a check of a send to Claude", took, 0);
});
