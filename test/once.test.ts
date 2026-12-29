// What a one-shot request starts: only the agent programs whose answers it uses. Through request() and createAdapters,
// with the synthetic agents (fixtures) on PATH and every program this process starts counted.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import child_process from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAdapters, Ledger, parsePolicy, request, type AgentName, type Request } from "../src/index.ts";
import { projectFolder } from "../src/claude/transcript.ts";
import { AGENTS } from "../src/policy.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import { FakeCodex } from "./fixtures/codex/fake-daemon.ts";
import { NODE, removeDir, WINDOWS } from "./fixtures/platform.ts";
import { system } from "./fixtures/system.ts";

const FAKES = { claude: "claude/claude.mjs", gemini: "acp/agent.mjs", copilot: "acp/agent.mjs", agy: "acp/agent.mjs", "cursor-agent": "cursor/cursor.mjs" };
const id = "abcdef12-0000-4000-8000-000000000000";
const at = (s: number) => new Date(Date.now() - 3600_000 + s * 1000).toISOString();
const put = (path: string, ...records: object[]) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, records.map((r) => JSON.stringify(r) + "\n").join("")); };

/** A home with one finished session each in Claude Code, Gemini CLI and Cursor, the fakes on PATH, and what's started. */
function home(t: TestContext, extra: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "switchyard-once-"))), bin = join(root, "bin"), cwd = join(root, "project"), state = join(root, "state");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(bin);
  for (const [name, file] of Object.entries(FAKES)) {
    const script = join(bin, name + ".mjs");
    writeFileSync(script, `import ${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "fixtures", file)).href)};\n`);
    // On Windows as npm writes a package's command (command.ts reads which script it runs).
    if (WINDOWS) writeFileSync(join(bin, name + ".cmd"), `@node "%~dp0\\${name}.mjs" %*\r\n`);
    else writeFileSync(join(bin, name), `#!/bin/sh\nexec "${NODE}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const config = join(root, ".claude"), gemini = join(root, ".gemini"), cursor = join(root, ".cursor"), acpLog = join(root, "acp.jsonl");
  const record = { version: "2.1.310", sessionId: id, cwd, permissionMode: "default" };
  put(join(config, "projects", projectFolder(cwd)!, `${id}.jsonl`), { ...record, type: "user", uuid: "u1", promptId: "p1", timestamp: at(0), message: { content: "Do it" } },
    { ...record, type: "assistant", uuid: "a1", timestamp: at(1), message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } });
  put(join(gemini, "tmp", "project", "chats", `session-2026-11-21T10-00-${id.slice(0, 8)}.jsonl`), { sessionId: id, projectHash: "h", startTime: at(0), lastUpdated: at(1), kind: "main" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "Do it" }] }, { id: "g1", timestamp: at(1), type: "gemini", content: "Done." });
  writeFileSync(join(gemini, "tmp", "project", ".project_root"), cwd);
  // Last written when it says: a Gemini begun since, another test's, can't have it open, wherever that runs.
  utimesSync(join(gemini, "tmp", "project", "chats", `session-2026-11-21T10-00-${id.slice(0, 8)}.jsonl`), new Date(at(1)), new Date(at(1)));
  put(join(cursor, "chats", bucketOf(cwd), id, "meta.json"), { schemaVersion: 1, createdAtMs: Date.now() - 60_000, updatedAtMs: Date.now(), hasConversation: true, cwd });
  put(transcriptPaths(cursor, cwd, id)[0]!, { role: "user", message: { content: [{ type: "text", text: "Do it" }] } }, { role: "assistant", message: { content: [{ type: "text", text: "Done." }] } }, { type: "turn_ended", status: "success" });

  const env: Record<string, string> = { HOME: root, USERPROFILE: root, PATH: bin + delimiter + process.env.PATH, CLAUDE_CONFIG_DIR: config, GEMINI_CLI_HOME: root, COPILOT_HOME: join(root, ".copilot"),
    CURSOR_CONFIG_DIR: cursor, CURSOR_DATA_DIR: cursor, XDG_RUNTIME_DIR: join(root, "run"), FAKE_GEMINI_DIR: gemini, FAKE_ACP_LOG: acpLog, ...extra };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  // Counted as they're started, not as the fakes would say: one stopped at once may never get to say anything.
  const starts: string[][] = [];
  for (const name of ["spawn", "execFile"] as const) {
    const original = child_process[name] as (...args: any[]) => any;
    t.mock.method(child_process, name, (...args: any[]) => {
      const words = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].map(String);
      const agent = words.findIndex((w, n) => n < 2 && basename(w).replace(/\.mjs$/, "") in FAKES);
      if (agent !== -1) starts.push([basename(words[agent]!).replace(/\.mjs$/, ""), ...words.slice(agent + 1)]);
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    removeDir(root);
  });
  const policyFile = (agent: AgentName) => {
    const path = join(root, `${agent}.json`);
    writeFileSync(path, JSON.stringify({ projects: [cwd], actions: ["follow_up", "start_work"], maxRuntimeMode: "auto-accept-edits", agents: { [agent]: true } }));
    return path;
  };
  return { root, starts, acpLog,
    ask: (agent: AgentName, r: { action: "list" } | { action: "read" } | { action: "send"; key: string; message: string }) => {
      starts.length = 0;
      return request({ version: 1, agent, ...(r.action === "list" ? {} : { id: `${agent}:${id}` }), ...r } as Request, policyFile(agent), state);
    },
    /** A host that stays: its own adapters, with nothing said about one request. */
    host: (agent: AgentName) => {
      const policy = parsePolicy(JSON.stringify({ ...JSON.parse(readFileSync(policyFile(agent), "utf8")), brain: "ws://localhost", answer: false }));
      for (const other of AGENTS) if (other !== agent) policy[other] = false;
      const directory = join(root, "host", agent), ledger = new Ledger(directory);
      starts.length = 0;
      return { ...createAdapters({ directory, policy, ledger, log: () => {} }), ledger };
    } };
}
const isModels = (args: string[]) => args.includes("--strict-mcp-config");

test("a one-shot list or read of Claude Code starts no `claude`", async (t) => {
  const h = home(t);
  const list = await h.ask("claude", { action: "list" });
  assert.ok("sessions" in list);
  assert.deepEqual(list.sessions.map((s) => [s.id, s.status]), [[`claude:${id}`, "completed"]]);
  assert.deepEqual(h.starts, []);
  assert.deepEqual(await h.ask("claude", { action: "read" }), { ok: true, report: { text: "Done.", progress: null, question: null } });
  assert.deepEqual(h.starts, []);
});

for (const [how, env] of [["as a background session where Claude Code has them", { FAKE_CLAUDE_BG: "1" }], ["headless where it hasn't", {}]] as const) {
  test(`a one-shot send to Claude Code asks what it can do, not its models, and goes ${how}`, async (t) => {
    const h = home(t, env);
    assert.deepEqual(await h.ask("claude", { action: "send", key: "k1", message: "And this" }), { ok: true });
    assert.deepEqual(h.starts.slice(0, 2), [["claude", "--version"], ["claude", "--help"]]);
    assert.equal(h.starts.length, 3);
    const args = h.starts[2]!.slice(1);
    assert.deepEqual(args, "FAKE_CLAUDE_BG" in env
      ? ["--bg", "--permission-mode", "default", "--settings", JSON.stringify({ worktree: { bgIsolation: "none" } }), "--resume", id, "--", "And this"]
      : ["-p", "--resume", id, "--permission-mode", "default", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"]);
  });
}

test("a one-shot request starts no agent to list its models, and leaves no unused session in it", async (t) => {
  const h = home(t);
  for (const agent of ["gemini", "copilot", "antigravity", "cursor"] as const) {
    assert.equal((await h.ask(agent, { action: "list" })).ok, true);
    assert.deepEqual(h.starts, [], `${agent} list`);
  }
  for (const agent of ["gemini", "cursor"] as const) {
    assert.deepEqual(await h.ask(agent, { action: "read" }), { ok: true, report: { text: "Done.", progress: null, question: null } });
    assert.deepEqual(h.starts, [], `${agent} read`);
  }
  // A send starts the one turn: Cursor's from here (once it's known to be Cursor), Gemini's from the detached runner, in the session it's for.
  assert.deepEqual(await h.ask("cursor", { action: "send", key: "k1", message: "And this" }), { ok: true });
  assert.deepEqual(h.starts.map((s) => s.slice(0, 2)), [["cursor-agent", "--version"], ["cursor-agent", "-p"]]);
  assert.deepEqual(await h.ask("gemini", { action: "send", key: "k1", message: "And this" }), { ok: true });
  assert.deepEqual(h.starts, []);
  assert.deepEqual(readFileSync(h.acpLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).method).filter((m) => /^session\/(new|load|prompt)$/.test(m)), ["session/load", "session/prompt"]);
  assert.equal(existsSync(join(h.root, "state", "sessions", "gemini", "gemini", "models")), false);
});

test("a one-shot send to Gemini isn't held up by one of another folder that ends as it's listed", { skip: system?.platform !== "darwin" && "only macOS looks a process's folder up after listing it (systems.test.ts)" }, async (t) => {
  const h = home(t); let ended = 0;
  // One whose folder can't be told, and that's still there, could be in any.
  system!.procs.set(960_000, { pid: 960_000, args: ["gemini"], cwd: null, startMs: Date.now() - 7200_000 });
  assert.deepEqual(await h.ask("gemini", { action: "send", key: "k0", message: "And this" }), { ok: false, code: "refused", unknown: false }); system!.procs.clear();
  // Another Gemini, begun before the session was last written, is there for ps and gone for lsof: each time one's listed.
  const begin = () => { system!.procs.set(950_000 + ++ended, { pid: 950_000 + ended, args: ["gemini"], cwd: "/elsewhere", startMs: Date.now() - 7200_000 }); };
  begin(); system!.onBegin = (name) => { if (name === "lsof") { system!.procs.clear(); } else if (name === "ps" && !system!.procs.size) begin(); }; t.after(() => { system!.onBegin = null; system!.procs.clear(); });
  assert.deepEqual(await h.ask("gemini", { action: "send", key: "k1", message: "And this" }), { ok: true }); assert.ok(ended >= 2);
});

// FakeCodex exposes a Unix socket. On Windows the adapter needs an installed Codex proxy.
test("a one-shot request doesn't read Codex's models", { skip: WINDOWS }, async (t) => {
  const h = home(t), fake = await FakeCodex.start(), previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fake.home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await fake.stop(); removeDir(fake.home);
  });
  fake.thread(join(h.root, "project"));
  const list = await h.ask("codex", { action: "list" });
  assert.ok("sessions" in list && list.sessions.length === 1);
  assert.equal(fake.count("thread/list") > 0, true);
  assert.equal(fake.count("model/list"), 0);
});

test("a host that stays asks as before: Claude Code's version, flags and models, and each agent's models", async (t) => {
  const h = home(t, { FAKE_CLAUDE_BG: "1" });
  for (const agent of ["claude", "gemini", "cursor"] as const) {
    const { adapter, start, ledger } = h.host(agent);
    try {
      await start();
      if (agent === "claude") {
        assert.equal(h.starts.length, 3);
        assert.ok(h.starts.some((s) => s[1] === "--version") && h.starts.some((s) => s[1] === "--help") && h.starts.some(isModels));
        assert.equal(adapter.places()[0]!.models!.length, 4);
      } else if (agent === "gemini") assert.deepEqual(h.starts, [["gemini", "--acp"]]);
      else {
        // Whose list it is depends on whether it's still Cursor's own program.
        for (const end = Date.now() + 10_000; h.starts.length < 2 && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(h.starts, [["cursor-agent", "--version"], ["cursor-agent", "models"]]);
      }
    } finally { await adapter.close(); await ledger.close(); }
  }
});
