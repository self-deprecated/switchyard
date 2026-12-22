import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { allows, answers, ceilingFor, ceilingRefusal, loadPolicy, parsePolicy, registeredPlaces, steers, viewCheck, visible, withinCeiling, type ProjectCheck } from "../src/policy.ts";
import { windowsFolders } from "../src/windows-folders.ts";

const base = { brain: "wss://brain.example/connector" };

test("the fallback defaults to 30 seconds and accepts only whole seconds that fit a Node timer", () => {
  const parse = (pollSeconds?: unknown) => parsePolicy(JSON.stringify({ ...base, pollSeconds }));
  assert.equal(parse().pollSeconds, 30);
  for (const seconds of [1, 5, 60, 2_147_483]) assert.equal(parse(seconds).pollSeconds, seconds);
  for (const bad of [0, -1, 1.5, 2_147_484, null, false, "5", [], {}]) {
    assert.throws(() => parse(bad), /pollSeconds must be a whole number/, JSON.stringify(bad));
  }
});

test("an empty policy sees nothing, does nothing and launches nothing wider than approval-required", () => {
  const p = parsePolicy(JSON.stringify(base));
  assert.equal(visible(p, "/home/x/project"), false);
  assert.equal(allows(p, "settle"), false);
  assert.equal(withinCeiling(p, { runtimeMode: "approval-required" }), true);
  assert.equal(withinCeiling(p, { runtimeMode: "full-access" }), false);
  assert.equal(p.claude, false);
});

test("a folder makes itself and what's inside it visible, and nothing beside it", () => {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  mkdirSync(join(root, "work", "a"), { recursive: true });
  mkdirSync(join(root, "workshop"), { recursive: true });
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] }));
  assert.equal(visible(p, join(root, "work")), true);
  assert.equal(visible(p, join(root, "work", "a")), true);
  assert.equal(visible(p, join(root, "workshop")), false);
  assert.equal(visible(p, root), false);
  assert.equal(visible(p, null), false);
});

test("on Windows a folder's case doesn't matter, and a folder beside it is still not inside it", () => {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  mkdirSync(join(root, "Work", "a"), { recursive: true });
  mkdirSync(join(root, "Workshop"), { recursive: true });
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] }));
  assert.equal(visible(p, join(root, "Work", "a"), "win32"), true);
  assert.equal(visible(p, join(root, "WORK"), "win32"), true);
  assert.equal(visible(p, join(root, "Workshop"), "win32"), false);
  // Linux's folders are told apart by case.
  if (process.platform === "linux") assert.equal(visible(p, join(root, "Work", "a"), "linux"), false);
});

test("a symlink inside a visible folder that points outside it isn't visible", () => {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  mkdirSync(join(root, "work"));
  mkdirSync(join(root, "secret"));
  symlinkSync(join(root, "secret"), join(root, "work", "link"));
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] }));
  assert.equal(visible(p, join(root, "work", "link")), false);
});

test("a `..` after a symlink is followed as the system follows it, from the link's target", { skip: process.platform === "win32" && "Windows resolves .. by the text, before links" }, () => {
  const root = mkdtempSync(join(tmpdir(), "policy-"));
  mkdirSync(join(root, "work", "x"), { recursive: true });
  mkdirSync(join(root, "outside", "deep"), { recursive: true });
  mkdirSync(join(root, "outside", "x"));
  symlinkSync(join(root, "outside", "deep"), join(root, "work", "link"));
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] }));
  // Built by hand: join() would collapse the `..` as the old check did, to work/x.
  assert.equal(visible(p, `${join(root, "work", "link")}${sep}..${sep}x`), false, "outside/x, not work/x");
  assert.equal(visible(p, `${join(root, "work", "link")}${sep}..${sep}new`), false, "a missing one there too");
  assert.equal(visible(p, `${join(root, "work", "x")}${sep}..${sep}x`), true);
  assert.equal(visible(p, `${join(root, "work", "gone")}${sep}..${sep}x`), false, "a `..` in a missing tail isn't followed");
});

test('"*" sees everything; actions and the ceiling are what it says', () => {
  const p = parsePolicy(JSON.stringify({ ...base, projects: "*", actions: ["settle", "follow_up"], maxRuntimeMode: "auto" }));
  assert.equal(visible(p, "/anywhere"), true);
  assert.equal(visible(p, "~"), true);
  assert.equal(allows(p, "settle"), true);
  assert.equal(allows(p, "archive"), false);
  assert.equal(allows(p, "unsettle"), true, "undoing a settle wherever settling is allowed");
  assert.equal(allows(p, "unsnooze"), false, "and a snooze only where snoozing is");
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, actions: ["unsnooze"] })), /actions must be a list of/, "a policy names only the five");
  assert.equal(withinCeiling(p, { runtimeMode: "auto" }), true);
  assert.equal(withinCeiling(p, { runtimeMode: "full-access" }), false);
});

test("a missing checkout resolves through a directory only, never through a dangling link or a file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "file"), link = join(dir, "link"), target = join(dir, "target");
  writeFileSync(file, "");
  mkdirSync(target);
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const policies = ["*", [dir]].map((projects) => parsePolicy(JSON.stringify({ ...base, projects })));
  for (const p of policies) {
    assert.equal(visible(p, join(link, "missing", "child")), true);
    assert.equal(visible(p, join(file, "missing", "child")), false);
    if (process.platform !== "win32") assert.equal(visible(p, join(dir, "missing") + "/../target"), false);
  }
  rmSync(target, { recursive: true });
  for (const p of policies) {
    for (const path of [link, link + sep, link + sep + sep, join(link, "missing", "child")]) assert.equal(visible(p, path), false, path);
    assert.equal(visible(p, join(target, "missing", "child")), true);
  }
});

test("an inaccessible parent is not mistaken for a deleted checkout", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-denied-"));
  const parent = join(dir, "private");
  mkdirSync(join(parent, "repo"), { recursive: true });
  t.after(() => { chmodSync(parent, 0o700); rmSync(dir, { recursive: true, force: true }); });
  chmodSync(parent, 0);
  for (const projects of ["*", [dir]]) {
    const p = parsePolicy(JSON.stringify({ ...base, projects }));
    const read = (check: ProjectCheck) => [check(p, join(parent, "repo")), check(p, join(parent, "missing"))];
    const check = viewCheck(p);
    assert.deepEqual(read(visible), [false, false]);
    assert.deepEqual(check.batch ? check.batch(read) : read(check), [false, false]);
  }
});

test("a view agrees with separate checks for sibling folders, missing children and links to other parents", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-siblings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), outside = join(dir, "workshop");
  const link = (to: string, from: string) => symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");
  for (const root of [work, outside]) {
    mkdirSync(join(root, "first", "child"), { recursive: true });
    mkdirSync(join(root, "second", "target"), { recursive: true });
    writeFileSync(join(root, "file"), "");
  }
  link(work, join(dir, "alias"));
  link(join(outside, "second", "target"), join(work, "first", "link"));
  link(join(work, "second", "target"), join(outside, "first", "link"));
  link(join(outside, "first"), join(work, "out"));
  link(join(work, "second"), join(outside, "in"));
  link(join(work, "out"), join(work, "chain"));
  link(join(work, "missing"), join(work, "broken"));
  link(join(outside, "second") + sep, join(work, "trailing"));
  if (process.platform !== "win32") {
    symlinkSync("../workshop/first", join(work, "relative"));
    symlinkSync(join(outside, "file"), join(work, "file-link"));
  }
  const folders = [work, outside, join(dir, "alias")].flatMap((root) => [
    root, join(root, "first"), join(root, "FIRST"), join(root, "second"), join(root, "missing"), join(root, "missing", "child"),
    join(root, "first", "child"), join(root, "FIRST", "child"), join(root, "first", "link"), join(root, "second", "target"),
    join(root, "file-link"), join(root, "trailing"),
    join(root, "file", "child"), join(root, "in"), join(root, "out"), join(root, "out", "missing"),
    join(root, "chain"), join(root, "broken"), join(root, "broken") + sep, join(root, "relative"),
    join(root, "out") + sep + ".." + sep + "second",
  ]);
  const allowed = [[work], [outside], [join(work, "first"), join(outside, "second")], []];
  if (process.platform !== "win32") {
    // Backslashes can be literal. On a case-insensitive Mac only the native resolver restores the spelling.
    const literal = join(work, "One\\..\\Test");
    mkdirSync(literal);
    folders.push(join(work, "one\\..\\test"));
    allowed.push([literal]);
  }
  for (const projects of allowed) {
    const policy = parsePolicy(JSON.stringify({ ...base, projects }));
    const expected = folders.map((root) => visible(policy, root));
    const read = (check: ProjectCheck) => folders.map((root) => check(policy, root));
    const check = viewCheck(policy);
    assert.deepEqual(check.batch ? check.batch(read) : read(check), expected);
    assert.deepEqual(read(check), expected, "places and icons see the same decisions");
  }
  const inside = parsePolicy(JSON.stringify({ ...base, projects: [work] }));
  const other = parsePolicy(JSON.stringify({ ...base, projects: [outside] }));
  link(join(work, "first"), join(work, "back"));
  const mixed = ["out", "back", "second", "trailing", "broken", "chain"].map((name) => join(work, name));
  const check = viewCheck(inside);
  const read = (lookup: ProjectCheck) => mixed.map((path) => lookup(inside, path));
  assert.deepEqual(check.batch ? check.batch(read) : read(check), [false, true, true, false, false, false]);
  assert.deepEqual(mixed.map((path) => check(other, path)), [true, false, false, true, false, true], "another policy starts fresh");
});

test("Windows folder checks preserve junction spelling and check traversal on every visit", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, (t) => {
  const folders = windowsFolders();
  if (process.versions.bun || process.permission || process.execArgv.includes("--no-addons") || process.env.NODE_OPTIONS?.includes("--no-addons")) {
    assert.equal(folders, undefined);
    return;
  }
  assert.ok(folders, "the native module must load on x64 Node");
  const dir = mkdtempSync(join(tmpdir(), "policy-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const name of ["relative", "\\\\server\\share", "\\\\?\\C:\\work", "C:\\file:stream", "C:\\tail.", "C:\\bad\0name", "C:\\" + "x".repeat(512)]) {
    assert.equal(folders.supports(name), false);
  }
  if (!folders.supports(dir)) return t.skip("temporary folder is outside the local NTFS fast path");
  const { inspect } = folders;
  const target = join(dir, "Project É 目录"), link = join(dir, "junction"), file = join(dir, "file");
  mkdirSync(target);
  writeFileSync(file, "");
  symlinkSync(target, link, "junction");
  assert.equal(inspect(target), "");
  assert.equal(inspect(link), readlinkSync(link));
  assert.equal(inspect(file), undefined);
  assert.equal(inspect(target + "\0suffix"), undefined);
  assert.equal(inspect(target + "x".repeat(512)), undefined);
  rmSync(target, { recursive: true });
  assert.equal(inspect(link), undefined, "a readable junction with no target cannot grant access");
  mkdirSync(target);
  assert.equal(inspect(link), readlinkSync(link));
});

test("a later checkout may move outside the allowlist while earlier projects are being checked", {
  skip: !!process.versions.bun || !!process.permission || (process.platform !== "darwin" && process.platform !== "win32"),
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-later-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const allow = join(dir, "allowed"), other = join(dir, "other");
  const first = join(allow, "team-a", "one"), later = join(allow, "team-b", "two");
  const link = join(dir, "link");
  for (const path of [first, later, other]) mkdirSync(path, { recursive: true });
  const point = (target: string, from: string) => symlinkSync(target, from, process.platform === "win32" ? "junction" : "dir");
  point(later, link);
  const p = parsePolicy(JSON.stringify({ ...base, projects: [allow] }));
  const check = viewCheck(p);
  assert.ok(check.batch);
  let moved = false;
  const result = check.batch((lookup) => {
    const a = lookup(p, first);
    if (!moved) {
      renameSync(later, join(dir, "old"));
      point(other, later);
      moved = true;
    }
    return [a, lookup(p, later), lookup(p, link)];
  });
  assert.deepEqual(result, [true, false, false]);
  assert.equal(check(p, link), false);
  unlinkSync(later);
  mkdirSync(later);
  const next = viewCheck(p);
  assert.ok(next.batch);
  assert.equal(next.batch((lookup) => lookup(p, link)), true, "the next view sees the restored target");
});

test("when a parent moves during a batch, discard its decisions before reporting any projects", {
  skip: !!process.versions.bun || !!process.permission || (process.platform !== "darwin" && process.platform !== "win32"),
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), other = join(dir, "outside"), alias = join(dir, "alias");
  for (const parent of [work, other]) for (const child of ["a", "b"]) mkdirSync(join(parent, child), { recursive: true });
  const point = (target: string) => symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  point(work);
  const policy = parsePolicy(JSON.stringify({ ...base, projects: [work] }));
  const check = viewCheck(policy);
  assert.ok(check.batch);
  let passes = 0;
  const result = check.batch((lookup) => {
    const a = lookup(policy, join(alias, "a"));
    if (++passes === 1) { unlinkSync(alias); point(other); }
    return [a, lookup(policy, join(alias, "b"))];
  });
  assert.equal(passes, 2);
  assert.deepEqual(result, [false, false]);
  assert.equal(check(policy, join(alias, "a")), false);
  // The projects can also have distinct parents and share only the directory above them.
  for (const root of [work, other]) for (const team of ["a", "b"]) mkdirSync(join(root, team, "repo"));
  unlinkSync(alias);
  point(work);
  const teams = viewCheck(policy);
  assert.ok(teams.batch);
  let visits = 0;
  assert.deepEqual(teams.batch((lookup) => {
    const first = lookup(policy, join(alias, "a", "repo"));
    if (++visits === 1) { unlinkSync(alias); point(other); }
    return [first, lookup(policy, join(alias, "b", "repo"))];
  }), [false, false]);
  assert.equal(visits, 2);
  assert.equal(teams(policy, join(alias, "a", "repo")), false);
  unlinkSync(alias);
  point(work);
  const fresh = viewCheck(policy);
  assert.ok(fresh.batch);
  assert.throws(() => fresh.batch!((lookup) => {
    assert.equal(lookup(policy, join(alias, "a")), true);
    unlinkSync(alias);
    point(other);
    throw new Error("cancelled");
  }), /cancelled/);
  assert.equal(fresh(policy, join(alias, "a")), false, "an aborted batch leaves no provisional answers");
});

test("a bad policy is refused rather than read loosely", () => {
  assert.throws(() => parsePolicy("{"), /isn't JSON/);
  assert.throws(() => parsePolicy(JSON.stringify({ brain: "https://x" })), /brain/);
  assert.throws(() => parsePolicy(JSON.stringify({ brain: "ws://brain.example/connector" })), /wss/);
  assert.doesNotThrow(() => parsePolicy(JSON.stringify({ brain: "ws://127.0.0.1:8790/connector" })));
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, projects: ["relative/dir"] })), /absolute/);
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, actions: ["delete"] })), /actions/);
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, maxRuntimeMode: "yolo" })), /maxRuntimeMode/);
});

test("T3 is read unless turned off, and a machine must read something", () => {
  assert.equal(parsePolicy(JSON.stringify(base)).t3, true);
  const claudeOnly = parsePolicy(JSON.stringify({ ...base, t3: false, claude: true }));
  assert.equal(claudeOnly.t3, false);
  assert.equal(claudeOnly.claude, true);
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, t3: false })), /nothing to connect/);
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, t3: "yes" })), /t3 must be/);
});

test("new worktrees start from the checkout unless the policy names a branch, and only a branch name or HEAD", () => {
  assert.equal(parsePolicy(JSON.stringify(base)).worktreeBase, "HEAD");
  assert.equal(parsePolicy(JSON.stringify({ ...base, worktreeBase: "main" })).worktreeBase, "main");
  assert.equal(parsePolicy(JSON.stringify({ ...base, worktreeBase: "release/2.0" })).worktreeBase, "release/2.0");
  for (const bad of ["", "-f", "main..dev", "main@origin", "a b", "trunk()", "x/", 3]) {
    assert.throws(() => parsePolicy(JSON.stringify({ ...base, worktreeBase: bad })), /worktreeBase/, String(bad));
  }
});


test("a deleted directory under an excluded symlink target stays invisible", (t) => {
  const root = mkdtempSync(join(tmpdir(), "policy-deleted-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work")); mkdirSync(join(root, "secret", "deleted"), { recursive: true });
  symlinkSync(join(root, "secret"), join(root, "work", "link"));
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] }));
  rmSync(join(root, "secret", "deleted"), { recursive: true });
  assert.equal(visible(p, join(root, "work", "link", "deleted", "child")), false);
  symlinkSync("loop", join(root, "work", "loop"));
  symlinkSync(join(root, "absent"), join(root, "work", "dangling"));
  for (const name of ["loop", "dangling"]) {
    assert.equal(visible(p, join(root, "work", name, "child")), false);
    assert.equal(visible({ ...p, projects: "*" }, join(root, "work", name)), false);
  }
});

test("plaintext endpoints use parsed loopback hosts and never accept user-info", () => {
  for (const brain of ["ws://127.0.0.1", "ws://localhost", "ws://[::1]:8790/connector", "wss://remote.example"]) {
    assert.doesNotThrow(() => parsePolicy(JSON.stringify({ brain })));
  }
  for (const brain of ["ws://127.0.0.1:80@evil.example/", "ws://localhost@evil.example/", "ws://localhost.evil/", "ws://[::2]/", "wss://user:pass@remote.example/", "ws://localhost:bad/"]) {
    assert.throws(() => parsePolicy(JSON.stringify({ brain })), /brain/);
  }
});

test("agents: each on or off, or narrowed; the older top-level booleans still read the same", () => {
  const brain = "wss://b.example/connector";
  const p = parsePolicy(JSON.stringify({ brain, projects: "*", actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access",
    agents: { claude: true, codex: { steer: false, actions: ["follow_up", "settle"], maxRuntimeMode: "auto" }, pi: { answer: false }, opencode: false, t3: false } }));
  assert.deepEqual([p.t3, p.claude, p.codex, p.opencode, p.pi], [false, true, true, false, true]);
  assert.equal(steers(p, "claude"), true);
  assert.equal(steers(p, "codex"), false, "codex can't steer");
  assert.equal(answers(p, "pi"), false);
  assert.equal(answers(p, "codex"), true);
  assert.equal(allows(p, "start_work", "codex"), false, "its own list only narrows");
  assert.equal(allows(p, "start_work", "claude"), true);
  assert.equal(allows(p, "unsettle", "codex"), true, "undoing follows doing");
  assert.equal(ceilingFor(p, "codex"), "auto");
  assert.equal(ceilingFor(p, "claude"), "full-access");
  assert.equal(withinCeiling(p, { runtimeMode: "full-access" }, "codex"), false);

  const narrow = parsePolicy(JSON.stringify({ brain, actions: ["settle"], steer: false, agents: { claude: { actions: ["follow_up", "settle"] } } }));
  assert.equal(allows(narrow, "follow_up", "claude"), false, "an agent never gets more than the machine");
  assert.equal(steers(narrow, "claude"), false);

  const old = parsePolicy(JSON.stringify({ brain, claude: true, t3: false }));
  assert.deepEqual([old.t3, old.claude, old.codex, old.steer, old.answer], [false, true, false, true, true]);
  // Every agent reads in the older format, Gemini CLI and Copilot CLI too.
  const gemini = parsePolicy(JSON.stringify({ brain, t3: false, gemini: true }));
  assert.deepEqual([gemini.t3, gemini.gemini, gemini.copilot, gemini.claude], [false, true, false, false]);
  assert.equal(parsePolicy(JSON.stringify({ brain, t3: false, copilot: true })).copilot, true);

  assert.throws(() => parsePolicy(JSON.stringify({ brain, agents: { aider: true } })), /no agent called "aider"/);
  assert.throws(() => parsePolicy(JSON.stringify({ brain, agents: { claude: { steer: "no" } } })), /agents.claude.steer must be true or false/);
  assert.throws(() => parsePolicy(JSON.stringify({ brain, agents: { t3: false, claude: false } })), /every coding agent is off/);
});

test("a policy saved by Windows PowerShell (a byte-order mark, or UTF-16) is read as the JSON it is", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  const json = JSON.stringify({ ...base, actions: ["settle"] });
  writeFileSync(join(dir, "bom.json"), "\uFEFF" + json);
  writeFileSync(join(dir, "utf16.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")]));
  for (const f of ["bom.json", "utf16.json"]) assert.deepEqual(loadPolicy(join(dir, f)).actions, ["settle"], f);
});

test("a listed folder that can't be resolved (a dangling link, a drive that isn't there) is left out and said, not a refusal", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "policy-unresolved-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  // A link to a drive that's unmounted now (or a folder renamed away).
  symlinkSync(join(root, "Volumes", "External", "code"), join(root, "external"));
  const p = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work"), join(root, "external")] }));
  assert.deepEqual(p.unresolved, [join(root, "external")]);
  assert.equal(visible(p, join(root, "work", "app")), true, "the rest still seen");
  assert.equal(visible(p, join(root, "external", "app")), false);
  // Every one gone: it runs, and sees nothing.
  const none = parsePolicy(JSON.stringify({ ...base, projects: [join(root, "external")] }));
  assert.deepEqual(none.projects, []); assert.deepEqual(none.unresolved, [join(root, "external")]);
  assert.equal(parsePolicy(JSON.stringify({ ...base, projects: [join(root, "work")] })).unresolved, undefined);
  // A folder deleted since it was listed still resolves (through its parent): seen again once it's back.
  assert.deepEqual(parsePolicy(JSON.stringify({ ...base, projects: [join(root, "gone")] })).projects, [join(root, "gone")]);
});

test("registeredProjects round-trips without narrowing projects visibility, and registeredPlaces filters to existing visible folders", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "policy-reg-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, "allowed"), app = join(allowed, "new-app"), hidden = join(root, "hidden"), missing = join(allowed, "missing"), file = join(allowed, "note.txt");
  mkdirSync(app, { recursive: true });
  mkdirSync(hidden, { recursive: true });
  writeFileSync(file, "not a dir");

  // With projects: "*", registering a folder never hides other folders.
  const wide = parsePolicy(JSON.stringify({ ...base, projects: "*", registeredProjects: [app, app, hidden, missing, file] }));
  assert.equal(wide.projects, "*");
  assert.equal(visible(wide, join(root, "anything-else")), true);
  assert.deepEqual(wide.registeredProjects, [app, hidden, missing, file], "deduplicated on parse");
  assert.deepEqual(registeredPlaces(wide), [app, hidden], "missing paths and non-directories are excluded");

  // With an allowlist in projects, registeredProjects still respects visibility.
  const scoped = parsePolicy(JSON.stringify({ ...base, projects: [allowed], registeredProjects: [app, hidden] }));
  assert.deepEqual(registeredPlaces(scoped), [app], "a hidden folder in registeredProjects is never exposed");

  assert.throws(() => parsePolicy(JSON.stringify({ ...base, registeredProjects: "not-an-array" })), /registeredProjects/);
  assert.throws(() => parsePolicy(JSON.stringify({ ...base, registeredProjects: ["relative/path"] })), /absolute/);
});

test("ceilingRefusal explains what happened and tells the user how to raise the ceiling", () => {
  const machine = parsePolicy(JSON.stringify({ ...base, maxRuntimeMode: "approval-required" }));
  const msg = ceilingRefusal(machine, { name: "Build", runtimeMode: "full-access" });
  assert.match(msg, /Build profile \(full-access\)/);
  assert.match(msg, /permission ceiling: approval-required/);
  assert.match(msg, /10and2 agents/);
  assert.match(msg, /maxRuntimeMode/);

  const agentCapped = parsePolicy(JSON.stringify({ ...base, maxRuntimeMode: "full-access", agents: { codex: { maxRuntimeMode: "auto" } } }));
  const agentMsg = ceilingRefusal(agentCapped, { name: "Build", runtimeMode: "full-access" }, "codex", "Codex");
  assert.match(agentMsg, /for Codex/);
  assert.match(agentMsg, /permission ceiling: auto/);
  assert.match(agentMsg, /agents\.codex\.maxRuntimeMode/);
});
