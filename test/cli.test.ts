// The command as a person meets it: help, the version, and what's wrong with a request or policy, never a session's words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../src/version.ts";
import { Ledger } from "../src/ledger.ts";
import { removeDir } from "./fixtures/platform.ts";

const cli = resolve(import.meta.dirname, "../src/cli.ts");
const run = (args: string[], input = "", over: NodeJS.ProcessEnv = {}) => new Promise<{ code: number | null; out: string; err: string }>((done, fail) => {
  // No managed settings of this computer's own decide the answer.
  const { TENANDTWO_MANAGED_CONFIG: _, ...env } = process.env;
  // Node 22 says on stderr that its SQLite is experimental: Node's words, not the command's.
  const child = spawn(process.execPath, [cli, ...args], { env: { ...env, NODE_NO_WARNINGS: "1", ...over } });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; });
  child.on("error", fail); child.on("close", (code) => done({ code, out: out.trim(), err: err.trim() }));
  child.stdin.on("error", () => {}); child.stdin.end(input);
});

test("help and the version are printed, and paths that aren't absolute are said", async () => {
  const [help, version, none, relative] = await Promise.all([run(["--help"]), run(["--version"]), run([]), run(["policy.json", "state"])]);
  assert.equal(help.code, 0); assert.match(help.out, /^usage: switchyard [^]*"action":"send"/);
  assert.deepEqual(version, { code: 0, out: VERSION, err: "" });
  for (const r of [none, relative]) { assert.equal(r.code, 2); assert.match(r.err, /^usage: [^]*must be absolute/); }
});

test("a request or policy that can't be used says why, on stderr alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "switchyard-cli-")), state = join(root, "state");
  let held: Ledger | undefined;
  // Closed first: Windows removes no folder with an open file in it.
  t.after(async () => { await held?.close(); removeDir(root); });
  const file = (name: string, text: string) => { const path = join(root, name); writeFileSync(path, text); return path; };
  const good = file("good.json", '{"agents":{"pi":true}}'), list = '{"version":1,"agent":"pi","action":"list"}';
  const cases: [string, string, RegExp][] = [
    [good, "{", /^The request on stdin isn't valid JSON\.$/],
    [good, "null", /^Unsupported version: /],
    [good, '{"version":1,"agent":"vim","action":"list"}', /^Unsupported agent: .*codex/],
    [good, '{"version":1,"agent":"pi","action":"lst"}', /^Invalid action: .*list, read, send or answer/],
    [good, '{"version":1,"agent":"pi","action":"send","id":"pi:a","message":"Hi","key":"a b"}', /^Invalid follow-up: key /],
    [join(root, "none.json"), list, /^Can't read the policy file \(ENOENT\)\.$/],
    [file("bad.json", "{"), list, /^The policy file isn't valid JSON\.$/],
    [file("relative.json", '{"agents":{"pi":true},"projects":["work"]}'), list, /^Policy file: project folder "work" must be absolute/],
  ];
  const got = await Promise.all(cases.map(([policy, input]) => run([policy, state], input)));
  got.forEach((r, i) => { assert.equal(r.code, 1); assert.equal(r.out, ""); assert.match(r.err, cases[i]![2]); });

  held = new Ledger(join(state, "sessions", "pi"));
  assert.match((await run([good, state], list)).err, /^Another request for this agent is using the state directory/);
});

test("extensions are installed, told of and removed, and a file that isn't ours is left alone", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-ext-")); t.after(() => removeDir(home));
  const env = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COPILOT_HOME: join(home, ".copilot"), PI_CODING_AGENT_DIR: join(home, "pi") };
  const ext = (...args: string[]) => run(args, "", env);
  const none = "Copilot CLI: not installed\nCursor: not installed\nOpenCode: not installed\nPi: not installed";
  assert.deepEqual(await ext("status"), { code: 0, out: none, err: "" });
  const added = await ext("install", "copilot", "cursor", "opencode", "pi");
  assert.equal(added.code, 0, added.err); assert.match(added.out, /^Copilot CLI: installed\. .*experimental[^]*\nPi: installed\. Restart Pi\.$/);
  assert.equal((await ext("status")).out, none.replaceAll("not installed", "installed"));
  assert.equal((await ext("uninstall", "copilot", "cursor", "opencode", "pi")).out, none);

  const path = join(home, "pi", "extensions", "10and2.ts");
  mkdirSync(join(home, "pi", "extensions"), { recursive: true }); writeFileSync(path, "// mine\n");
  const kept = await ext("install", "pi", "opencode");
  assert.equal(kept.code, 1); assert.match(kept.err, /^Pi: .*another extension/); assert.match(kept.out, /^OpenCode: installed/);
  assert.equal(readFileSync(path, "utf8"), "// mine\n");
  for (const args of [["install"], ["install", "codex"], ["status", "vim"]]) {
    const r = await ext(...args); assert.equal(r.code, 2); assert.match(r.err, /^usage: switchyard [^]*copilot, cursor, opencode, pi\.$/);
  }
  assert.ok(!existsSync(join(home, ".cursor", "10and2")));
});
