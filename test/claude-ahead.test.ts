// A long first start parses on other threads (src/claude/ahead.ts). Each test counts threads and the bytes this one reads,
// and compares with what a start without threads says, whatever goes wrong with them.
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import threads, { type WorkerOptions } from "node:worker_threads";
import { ClaudeAdapter, type Options } from "../src/claude/adapter.ts";
import { projectFolder } from "../src/claude/transcript.ts";
import { harness } from "./fixtures/claude/helpers.ts";
import { removeDir } from "./fixtures/platform.ts";

const MB = 1024 * 1024, { Worker } = threads;
let root: string, config: string, cwd: string;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** A session of a few runs, each with a long tool result: `size` bytes and a little. */
function session(n: number, size: number, more: object = {}) {
  const lines: string[] = [];
  let at = Date.now() - 3_600_000;
  const say = (record: object) => lines.push(JSON.stringify({ version: "2.1.310", cwd, entrypoint: "cli", timestamp: new Date(at += 1000).toISOString(), ...record, ...more }) + "\n");
  for (let run = 0; run < 4; run++) {
    say({ type: "user", uuid: `p${run}`, promptId: `t${run}`, promptSource: "typed", permissionMode: "default", message: { content: `Ask ${n}.${run} 🦆` } });
    say({ type: "assistant", uuid: `c${run}`, message: { content: [{ type: "tool_use", id: `b${run}`, name: "Bash", input: { command: "npm test" } }], stop_reason: "tool_use" } });
    say({ type: "user", uuid: `r${run}`, message: { content: [{ type: "tool_result", tool_use_id: `b${run}`, is_error: run === 1, content: `Exit code ${run % 2}\n${"x".repeat(size / 4)}` }] } });
    say({ type: "assistant", uuid: `a${run}`, message: { content: [{ type: "text", text: `Reply ${n}.${run}` }, { type: "tool_use", id: `w${run}`, name: "Write", input: { file_path: "/x/plan.md" } }], stop_reason: "end_turn" } });
  }
  const path = join(config, "projects", projectFolder(cwd)!, `${id(n)}.jsonl`);
  writeFileSync(path, lines.join(""));
  return path;
}
before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "claude-ahead-"))); config = join(root, "config"); cwd = join(root, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(join(config, "projects", projectFolder(cwd)!), { recursive: true }); mkdirSync(join(config, "sessions"));
  for (let n = 0; n < 5; n++) session(n, 11 * MB + n * MB / 4);
  session(5, 1000);
  // Another program's: as long, and never read past its start, on any thread.
  session(6, 11 * MB, { entrypoint: "sdk-ts" });
  // Its last line is still being written.
  appendFileSync(join(config, "projects", projectFolder(cwd)!, `${id(4)}.jsonl`), `{"type":"ai-title","aiTitle":"Not yet`);
});
after(() => removeDir(root));

/** What a new adapter with an empty cache says, the threads it started, and the bytes of transcripts this thread read. */
async function start(t: TestContext, { cores = 4, Thread = Worker, projects = "*", ...options }: Partial<Options> & { cores?: number; Thread?: typeof Worker; projects?: "*" | string[] } = {}) {
  const started: InstanceType<typeof Worker>[] = [], ended: Promise<unknown>[] = [], { availableParallelism } = os, { readSync } = fs;
  let bytes = 0;
  threads.Worker = class extends Thread {
    constructor(url: string | URL, o?: WorkerOptions) { super(url, o); started.push(this); ended.push(new Promise((r) => this.once("exit", r))); }
  };
  os.availableParallelism = () => cores;
  fs.readSync = ((...args: Parameters<typeof readSync>) => { const n = readSync(...args); bytes += n; return n; }) as typeof readSync;
  syncBuiltinESMExports();
  const h = harness(t, { policy: { projects }, adapter: { configDir: config, listenHooks: false, ...options } }), a = h.adapter;
  try {
    await a.start();
    const read = bytes, said = [];
    for (const i of await a.list()) said.push([i, await a.report(i.id), await a.firstAsk(i.id), a.personWrites(i.id), a.docContext(i.id), await a.replies(i.id)]);
    await a.close();
    // What the cache keeps too: the next start goes on from it.
    const db = new DatabaseSync(join(h.options.stateDir, "transcripts.db"));
    const kept = (db.prepare("SELECT path, body FROM transcripts ORDER BY path").all() as { path: string; body: string }[]).map((r) => [r.path, JSON.parse(r.body)]);
    db.close();
    return { said: JSON.parse(JSON.stringify(said)), kept, started, ended, read, logs: h.logs };
  } finally { threads.Worker = Worker; os.availableParallelism = availableParallelism; fs.readSync = readSync; syncBuiltinESMExports(); }
}

test("long transcripts are parsed on other threads, which say what this one would, and end", async (t) => {
  const alone = await start(t, { cores: 1 }), ahead = await start(t);
  assert.equal(alone.started.length, 0); assert.equal(ahead.started.length, 3, "one core is left for this thread");
  assert.equal(alone.said.length, 6); assert.deepEqual(ahead.said, alone.said); assert.deepEqual(ahead.kept, alone.kept);
  assert.ok(alone.read > 55 * MB, `${alone.read}`);
  assert.ok(ahead.read < 8 * MB, `${ahead.read} bytes: only starts, and samples for the cache`);
  await Promise.all(ahead.ended);
});

test("no thread is started for one session, on two cores, or once they're kept", async (t) => {
  const one = await start(t, { only: id(3) });
  assert.equal(one.started.length, 0); assert.equal(one.said.length, 1);
  assert.equal((await start(t, { cores: 2 })).started.length, 0);
  const stateDir = join(root, "kept");
  assert.equal((await start(t, { stateDir })).started.length, 3);
  assert.equal((await start(t, { stateDir })).started.length, 0);
});

test("whatever happens to the threads, the same is said", async (t) => {
  const { said, kept } = await start(t, { cores: 1 }), elsewhere = (file: string) => new URL(file, import.meta.url);
  const bad: Record<string, typeof Worker> = {
    "can't start": class extends Worker { constructor(url: string | URL, o?: WorkerOptions) { super(url, o); void this.terminate(); throw new Error("No threads here"); } },
    "no worker file": class extends Worker { constructor(_: string | URL, o?: WorkerOptions) { super(elsewhere("./missing.js"), o); } },
    "another version's file": class extends Worker { constructor(url: string | URL, o?: WorkerOptions) { super(url, { ...o, workerData: { ...o!.workerData, version: "0.0.1" } }); } },
    "out of memory": class extends Worker { constructor(url: string | URL, o?: WorkerOptions) { super(url, { ...o, resourceLimits: { maxOldGenerationSizeMb: 8, maxYoungGenerationSizeMb: 1 } }); } },
    "dies at its second transcript": class extends Worker { sent = 0; override postMessage(m: unknown) { super.postMessage(m); if (++this.sent === 2) void this.terminate(); } },
    "says what can't be read": class extends Worker { override on(name: string, f: (...a: any[]) => void) { return super.on(name === "message" ? "never" : name === "messageerror" ? "message" : name, f); } },
  };
  for (const [what, Thread] of Object.entries(bad)) {
    const r = await start(t, { Thread });
    assert.ok(r.read > 20 * MB, `${what}: ${r.read} bytes read here`);
    assert.deepEqual(r.said, said, what); assert.deepEqual(r.kept, kept, what);
    await Promise.all(r.ended);
  }
});

test("a transcript replaced while a thread reads it is read again here", async (t) => {
  const { said } = await start(t, { cores: 1 }), path = join(config, "projects", projectFolder(cwd)!, `${id(3)}.jsonl`), was = `${path}.was`;
  let swapped = false;
  const swap = class extends Worker {
    override postMessage(m: unknown) {
      if (!swapped && m === path) { swapped = true; fs.renameSync(path, was); session(3, 1000); }
      super.postMessage(m);
    }
  };
  try {
    const now = await start(t, { Thread: swap });
    assert.ok(swapped); assert.deepEqual(now.said, (await start(t, { cores: 1 })).said); assert.notDeepEqual(now.said, said);
  } finally { fs.rmSync(path); fs.renameSync(was, path); }
});

test("a transcript rewritten in place while a thread reads it is judged by the next start on where it says it began now", async (t) => {
  const path = join(config, "projects", projectFolder(cwd)!, `${id(3)}.jsonl`), stateDir = join(root, "rewritten"), projects = [cwd]; let rewritten = false;
  // The same file, begun in a folder 10 & 2 may not see, and only later in this one: what was read of its start here is no longer so.
  const rewrite = class extends Worker {
    override postMessage(m: unknown) {
      if (!rewritten && m === path) {
        rewritten = true; session(3, 12 * MB); const lines = readFileSync(path, "utf8").split("\n"), here = JSON.stringify(cwd), hidden = JSON.stringify(join(root, "hidden"));
        writeFileSync(path, lines.map((l, n) => n < 8 ? l.replace(`"cwd":${here}`, `"cwd":${hidden}`) : l).join("\n"));
      }
      super.postMessage(m);
    }
  };
  try {
    await start(t, { Thread: rewrite, stateDir, projects }); const alone = await start(t, { cores: 1, projects });
    assert.ok(rewritten); assert.ok(!alone.said.some(([i]: any) => i.id === id(3)));
    assert.deepEqual((await start(t, { cores: 1, stateDir, projects })).said, alone.said);
  } finally { session(3, 11 * MB + 3 * MB / 4); }
});

test("a thread that says nothing is given up on, one that goes on slowly isn't, and what it says too late counts for nothing", async (t) => {
  const { said, kept } = await start(t, { cores: 1 }), setInterval = globalThis.setInterval;
  // The looks at whether a thread said anything, made by hand; every other timer is as it is. The last one made is of the
  // thread whose messages are listened to next.
  const looks: (() => void)[] = [];
  t.mock.method(globalThis, "setInterval", (f: () => void, ms: number) => { if (ms !== 60_000) return setInterval(f, ms); looks.push(f); return setInterval(() => {}, 1e6); });
  let words = 0;
  const late: (() => void)[] = [], slow = class extends Worker {
    // One look for each word: it says it's going on, so none of them gives up on it.
    override on(name: string, f: (...a: any[]) => void) { const look = looks.at(-1)!; return super.on(name, name !== "message" ? f : (m) => { if (m === null) { words++; look(); } f(m); }); }
  };
  const going = await start(t, { Thread: slow });
  assert.ok(words > 50, `${words}`); assert.deepEqual(going.said, said); assert.ok(going.read < 8 * MB, `${going.read} bytes read here`);
  looks.length = 0;
  const silent = class extends Worker {
    override on(name: string, f: (...a: any[]) => void) {
      return super.on(name, name !== "message" ? f : (m) => { if (m === null) return; late.push(() => f(m)); if (late.length === 3) { for (const look of [...looks, ...looks]) look(); for (const say of late) say(); } });
    }
  };
  const given = await start(t, { Thread: silent });
  assert.equal(late.length, 3); assert.deepEqual(given.said, said); assert.deepEqual(given.kept, kept);
  assert.ok(given.read > 55 * MB, `${given.read} bytes read here`);
  await Promise.all(given.ended);
});

test("closing while threads parse ends them, and the start", async (t) => {
  let a: ClaudeAdapter;
  const closes = class extends Worker { override postMessage(m: unknown) { super.postMessage(m); void a.close(); } };
  const h = harness(t, { policy: { projects: "*" }, adapter: { configDir: config, listenHooks: false } }), { availableParallelism } = os, ended: Promise<unknown>[] = [];
  threads.Worker = class extends closes { constructor(url: string | URL, o?: WorkerOptions) { super(url, o); ended.push(new Promise((r) => this.once("exit", r))); } };
  os.availableParallelism = () => 4; syncBuiltinESMExports();
  a = h.adapter;
  try { await assert.rejects(a.start(), /closed/); } finally { threads.Worker = Worker; os.availableParallelism = availableParallelism; syncBuiltinESMExports(); }
  assert.ok(ended.length); await Promise.all(ended);
});

test("a one-shot list parses on threads and exits", () => {
  const policy = join(root, "policy.json");
  writeFileSync(policy, JSON.stringify({ projects: "*", agents: { claude: {} } }));
  const r = spawnSync(process.execPath, [resolve(import.meta.dirname, "../src/cli.ts"), policy, join(root, "cli")], { input: JSON.stringify({ version: 1, agent: "claude", action: "list" }),
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, PATH: join(root, "nothing") }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).sessions.length, 6);
});
