// Verify the exact consumer layout outside this checkout, including the bin link and the SDK types.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} finally { rmSync(cwd, { recursive: true, force: true }); }
