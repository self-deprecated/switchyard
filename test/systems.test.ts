// Tests run again on Linux as if on macOS, where commands list what runs (fixtures/system.ts): a change that only breaks there
// is found before it gets there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NODE, removeDir } from "./fixtures/platform.ts";

test("one-shot requests, as if on macOS", { skip: process.platform !== "linux" && "it's played on Linux only" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "as-system-")), here = (f: string) => join(import.meta.dirname, f), { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { failed, out } = await new Promise<{ failed: boolean; out: string }>((done) => {
    execFile(NODE, ["--import", pathToFileURL(here("fixtures/system.ts")).href, "--test", "--test-reporter=spec", "--test-timeout=100000", "--test-force-exit", here("once.test.ts")],
      { cwd, env: { ...env, AS_SYSTEM: "darwin", AS_FAILS: "0" }, maxBuffer: 64 * 1024 * 1024 }, (e, stdout) => done({ failed: !!e, out: stdout }));
  });
  removeDir(cwd);
  assert.ok(!failed && /^ℹ pass [1-9]/m.test(out), out.slice(Math.max(0, out.indexOf("failing tests"))).slice(0, 6000));
});
