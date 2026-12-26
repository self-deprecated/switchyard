// The tests of every look, run again on Linux as if on macOS and Windows, where commands list what runs (fixtures/system.ts):
// listings take a while, some fail, and a run of 10 & 2's own begins after the last one. On those systems the same tests
// run by themselves; here a change that only breaks there is found before it gets there.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NODE, removeDir } from "./fixtures/platform.ts";

/** They wait for real file events or real seconds, which no listing has a part in. */
const SLOW = "on a real file system|before a new watch|a watch the system refuses|a change whose event was lost|after a second looks|streams isn't written";
const LOOKS = ["acp-rescan", "claude-rescan", "cursor-rescan", "pi-rescan"];
/** The files run as they are; `only`: of one, just the tests so named. `fails`: how many listings in a hundred fail. */
const RUNS: { system: "darwin" | "win32"; files: string[]; only?: string; fails?: number }[] = (["darwin", "win32"] as const).flatMap((system) => [
  ...LOOKS.map((f) => ({ system, files: [f] })),
  { system, files: LOOKS, only: "^after any changes|: after any changes", fails: 30 },
  // Windows' own paths are asked for by the others in these.
  { system, files: ["killed", "listing"], ...(system === "win32" ? { only: "killed in the middle|^gemini: |^claude: " } : {}) },
  ...(system === "darwin" ? [{ system, files: ["once"] }] : []),
]);

describe("as if on another system", { skip: process.platform !== "linux" && "it's played on Linux only", concurrency: 2 }, () => {
  for (const { system, files, only, fails = 0 } of RUNS) test(`${system}: ${files.join(", ")}${fails ? `, ${fails}% of the listings failing` : ""}`, async () => {
    // A folder of its own: where a pipe is a socket there.
    const cwd = mkdtempSync(join(tmpdir(), "as-system-")), here = (f: string) => join(import.meta.dirname, f), { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const { failed, out } = await new Promise<{ failed: boolean; out: string }>((done) => {
      execFile(NODE, ["--import", pathToFileURL(here("fixtures/system.ts")).href, "--test", "--test-reporter=spec", "--test-concurrency=2", "--test-timeout=100000", "--test-force-exit", `--test-skip-pattern=${SLOW}`, ...(only ? [`--test-name-pattern=${only}`] : []), ...files.map((f) => here(`${f}.test.ts`))],
        { cwd, env: { ...env, AS_SYSTEM: system, AS_FAILS: String(fails) }, maxBuffer: 64 * 1024 * 1024 }, (e, stdout) => done({ failed: !!e, out: stdout }));
    });
    removeDir(cwd);
    assert.ok(!failed && /^ℹ pass [1-9]/m.test(out), out.slice(Math.max(0, out.indexOf("failing tests"))).slice(0, 6000));
  });
});
