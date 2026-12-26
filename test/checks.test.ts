// What a check's output says (src/checks.ts), and how little is done to find out: each pattern is matched only when the
// output holds the text every match of it has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { noneRan, verdictOf, type CheckKind } from "../src/checks.ts";

/** An output for each way a runner has of saying it passed or failed. */
const SAID: [CheckKind, string, boolean][] = [
  ["test", "ℹ fail 0", true], ["test", "# fail 2", false], ["test", "ℹ fail 0\nℹ cancelled 1", false],
  ["test", " 0 fail", true], ["test", "3 fail", false], ["test", "  2 failing", false], ["test", "  4 passing (1s)", true],
  ["test", "Tests  4 passed (4)", true], ["test", "Tests:       1 failed, 4 passed, 5 total", false], ["test", "Test Suites: 1 failed, 2 passed\nTests: 4 passed", false],
  ["test", "=== 4 passed in 0.12s ===", true], ["test", "1 failed, 4 passed in 0.12s", false], ["test", "  congratulations :) (1.2 seconds)", true],
  ["test", "test result: ok. 3 passed", true], ["test", "test result: FAILED. 1 passed", false],
  ["test", "ok  \tpkg/a\t0.1s", true], ["test", "ok\tpkg/a\t(cached)", true], ["test", "FAIL\tpkg/a", false], ["test", "--- FAIL: TestX", false],
  ["test", "Test Suite 'All tests' passed", true], ["test", "Test Suite 'All tests' failed", false],
  ["test", "Test run with 3 tests in 2 suites passed", true], ["test", "Test run with 1 test failed", false],
  ["test", "** TEST SUCCEEDED **", true], ["test", "** TEST FAILED **", false], ["test", "BUILD SUCCESSFUL in 1s", true], ["test", "BUILD FAILED", false],
  ["test", "There were failing tests", false], ["test", "[INFO] Tests run: 3, Failures: 0, Errors: 0", true], ["test", "Tests run: 3, Failures: 1, Errors: 0", false],
  ["test", "[ERROR] There are test failures", false], ["test", "[ERROR] There were test failures", false],
  ["build", "** BUILD SUCCEEDED **", true], ["build", "** BUILD FAILED **", false], ["build", "a.ts(1,2): error TS2345: no", false], ["build", "Found 3 errors in 1 file", false],
  ["build", "error: could not compile `x`", false], ["build", "    Finished `dev` profile", true], ["build", "BUILD SUCCESS", true], ["build", "BUILD FAILURE", false],
  ["lint", "✖ 3 problems", false], ["lint", "Found 1 error.", false], ["lint", "All checks passed!", true],
  // Something that ran several runs, after its last one passed.
  ...["npm error Lifecycle script `test` failed", "npm ERR! Test failed", "npm error code ELIFECYCLE", "npm error command failed", "[ELIFECYCLE]  Test failed", "ELIFECYCLE Command failed",
    "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL", "ERR_PNPM_RECURSIVE_FAIL", "error Command failed with exit code 1", "make: *** [test] Error 1", "gmake[2]: [test] Error 1 (ignored)",
    "error: test failed, to rerun", "error: 2 targets failed:", "  py312: FAIL code 1 (2 seconds)", "  evaluation failed :( (1 second)"].map((s): [CheckKind, string, boolean] => ["test", `${s}\nℹ fail 0`, false]),
];

test("each runner's way of saying it passed or failed is found, in colour, among other lines and on its own", () => {
  for (const [kind, said, ok] of SAID) {
    for (const output of [said, `one\ntwo\n${said}\nthree`, `one\r\n${said}\r\n`, `\x1b[1m${said}\x1b[0m\n`, said.replace(/ (?=\w)/, " \x1b[31m")]) assert.equal(verdictOf(output, kind), ok, output);
  }
});

test("each runner's way of saying no test ran is found", () => {
  for (const said of ["ok  \tpkg/a\t0.1s [no tests to run]", "?   \tpkg/a\t[no test files]", "ℹ tests 0", "# tests 0", "Tests:       2 skipped, 2 total", "Tests  no tests", "No tests found, exiting with code 0",
    "No test files found", "=== no tests ran in 0.01s ===", "2 deselected in 0.10s", "test result: ok. 0 passed; 0 failed; 0 ignored", "  0 passing (1ms)", "Ran 0 tests in 0.0s",
    "Executed 0 tests, with 0 failures", "Test run with 0 tests passed", "Tests run: 0, Failures: 0, Errors: 0"]) {
    for (const output of [said, `one\n${said}\ntwo`, `\x1b[1m${said}\x1b[0m`]) assert.equal(noneRan(output), true, output);
  }
  assert.equal(noneRan("? \tpkg/a\t[no test files]\nok  \tpkg/b\t0.1s"), false);
});

test("an output that names no runner is matched against no pattern", (t) => {
  const output = "const value = await read(path);\n".repeat(100);
  const exec = t.mock.method(RegExp.prototype, "exec");
  for (const kind of ["test", "build", "lint"] as const) assert.equal(verdictOf(output, kind), null);
  assert.equal(noneRan(output), false);
  const patterns = new Set(exec.mock.calls.map((c) => String(c.this)));
  t.mock.restoreAll();
  assert.deepEqual([...patterns], [String(/\x1b\[[0-9;?]*[A-Za-z]/g)], "only its colours are looked for");
});
