// Verify the exact consumer layout outside this checkout, including the bin link and the SDK types.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cwd = mkdtempSync(join(tmpdir(), "switchyard-install-"));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: "utf8" });
try {
  const file = npm("pack", "--silent", "--ignore-scripts", "--pack-destination", cwd).trim();
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  npm("install", "--prefix", cwd, "--no-audit", "--no-fund", "--ignore-scripts", join(cwd, file));
  assert.ok(existsSync(join(cwd, "node_modules/.bin", process.platform === "win32" ? "switchyard.cmd" : "switchyard")));
  const example = join(cwd, "example.ts");
  writeFileSync(example, `import { agents, request, shortfall } from "@self-deprecated/switchyard";
if (agents.length !== 10 || !shortfall("t3", "0.0.45")) throw new Error("bad registry");
const result = await request({version: 1, agent: "codex", action: "list"}, "policy.json", ".");
if (result.ok || result.code !== "disabled") throw new Error("unexpected access");
`);
  writeFileSync(join(cwd, "policy.json"), "{}");
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--ignoreConfig", "--module", "nodenext",
    "--skipLibCheck", "--noEmit", "--strict", example], { stdio: "inherit" });
  execFileSync(process.execPath, [example], { cwd });
  const result = spawnSync(process.execPath, [join(cwd, "node_modules/@self-deprecated/switchyard/dist/cli.js"), join(cwd, "policy.json"), cwd], {
    input: JSON.stringify({ version: 1, agent: "t3", action: "list" }), cwd, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, code: "disabled" });
  const version = spawnSync(process.execPath, [join(cwd, "node_modules/@self-deprecated/switchyard/dist/cli.js"), "--version"], { encoding: "utf8" });
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync("package.json", "utf8")).version);
  // A long first start of Claude's parses on threads (src/claude/ahead.ts), whose file has to be in the package too.
  const folder = join(cwd, "config", "projects", "-work");
  mkdirSync(folder, { recursive: true });
  for (let n = 0; n < 4; n++) {
    const record = (text) => JSON.stringify({ type: "user", version: "2.1.310", entrypoint: "cli", cwd: join(cwd, "work"), timestamp: new Date().toISOString(), message: { content: text } }) + "\n";
    writeFileSync(join(folder, `00000000-0000-4000-8000-00000000000${n}.jsonl`), record("Hello") + record("x".repeat(14 * 1024 * 1024)));
  }
  const long = join(cwd, "long.mjs");
  writeFileSync(long, `import os from "node:os";
import threads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
let parsed = 0;
os.availableParallelism = () => 4;
threads.Worker = class extends threads.Worker { constructor(...a) { super(...a); this.on("message", (m) => { if (m) parsed++; }); } };
syncBuiltinESMExports();
const { ClaudeAdapter } = await import("@self-deprecated/switchyard/claude/adapter");
const policy = { brain: "ws://localhost", projects: "*", actions: [], maxRuntimeMode: "approval-required", claude: true };
const a = new ClaudeAdapter({ configDir: "config", policy, db: "claude.db", stateDir: "claude", listenHooks: false, log: () => {}, claudeCommand: [process.execPath, "-e", "0"] });
await a.start();
console.log(JSON.stringify({ sessions: (await a.list()).length, parsed }));
await a.close();
`);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [long], { cwd, encoding: "utf8", timeout: 60_000 })), { sessions: 4, parsed: 4 });
} finally { rmSync(cwd, { recursive: true, force: true }); }
