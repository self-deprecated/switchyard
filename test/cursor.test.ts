// The Cursor CLI adapter against chat files laid out as Cursor's CLI writes them, and a fake `cursor-agent`
// (fixtures/cursor/cursor.mjs) for its runs. No real Cursor, no model, no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { CursorAdapter, modeFlags, shortTitle } from "../src/cursor/adapter.ts";
import { asked, CursorChat, sentAt } from "../src/cursor/chat.ts";
import { bucketOf, slugOf, transcriptPaths } from "../src/cursor/paths.ts";
import { isCursor, openChats } from "../src/cursor/open.ts";
import { chatSettings, parseModels, refusingPlugin, runArgs } from "../src/cursor/cli.ts";
import type { Policy, RuntimeMode } from "../src/policy.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import { nodeCommand, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const fake = resolve(import.meta.dirname, "fixtures", "cursor", "cursor.mjs");
const build: LaunchProfile = { name: "Build", runtimeMode: "full-access", workspace: "root", interactionMode: "default" };

function harness(t: TestContext, o: { ceiling?: RuntimeMode; open?: Set<string>; models?: boolean; acceptanceTimeoutMs?: number } = {}) {
  // Resolved: a Mac's temp folder is behind a symlink, and Cursor records the folder as the process sees it.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "10and2-cursor-")));
  const config = join(root, "cursor"), project = join(root, "project"), state = join(root, "state"), log = join(root, "runs.jsonl");
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  const open = o.open ?? new Set<string>();
  const policy: Policy = { brain: "wss://unused.invalid/connector", projects: [root], actions: ["follow_up", "settle", "snooze", "archive", "start_work"],
    maxRuntimeMode: o.ceiling ?? "full-access", claude: false, t3: false, codex: false, opencode: false, pi: false, cursor: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };
  const prior = { ...process.env };
  Object.assign(process.env, { FAKE_CURSOR_LOG: log });
  t.after(() => { for (const k of ["FAKE_CURSOR_LOG", "FAKE_CURSOR_FAIL", "FAKE_CURSOR_GROK", "FAKE_CURSOR_VERSION"]) if (prior[k] === undefined) delete process.env[k]; });
  // Every scan asks which chats are open: how many there have been.
  let scans = 0;
  const make = () => new CursorAdapter({ policy, db: join(state, "cursor.db"), stateDir: state, log: () => {}, configDir: config, dataDir: config,
    cursorCommand: nodeCommand(fake), readCacheMs: 0, acceptanceTimeoutMs: o.acceptanceTimeoutMs ?? 10_000, openChats: () => { scans++; return open; }, readModels: o.models ?? false });
  const adapter = make(), all = [adapter];
  // Closed before its folder is removed: Windows can't remove a folder while a file in it (its cursor.db) is open, and
  // node:test runs none of a test's later after hooks once one fails.
  t.after(async () => { for (const a of all) await a.close(); removeDir(root); });
  /** A chat as Cursor leaves it: its meta.json, and its transcript's lines. */
  const chat = (lines: object[], meta: Record<string, unknown> = {}, cwd = project) => {
    const id = randomUUID(), dir = join(config, "chats", bucketOf(cwd), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: Date.now() - 60_000, hasConversation: true, updatedAtMs: Date.now(), cwd, ...meta }));
    const path = transcriptPaths(config, cwd, id)[0]!;
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    return { id, dir, path };
  };
  const runs = () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { root, config, project, policy, adapter, reopen: () => { const a = make(); all.push(a); return a; }, chat, open, runs, scans: () => scans };
}
const user = (text: string, at = "Saturday, Nov 21, 2026, 12:38 PM (UTC+1)") => ({ role: "user", message: { content: [{ type: "text", text: `<timestamp>${at}</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
const assistant = (text: string, tools: string[] = []) => ({ role: "assistant", message: { content: [...(text ? [{ type: "text", text }] : []), ...tools.map((name) => ({ type: "tool_use", name, input: {} }))] } });
const ended = (status = "success") => ({ type: "turn_ended", status });

test("paths are Cursor's own: the folder's MD5 for chats, its slug for transcripts", () => {
  // The MD5 of the folder as resolved: on Windows a folder has a drive (there "/home/me/proj" is the current drive's).
  const [folder, md5] = WINDOWS ? ["C:\\home\\me\\proj", "e3e164de514d700f6d3dd135e008acb8"] : ["/home/me/proj", "1c76789e4940e3a34113521951d8a1ae"];
  assert.equal(bucketOf(folder), md5);
  assert.equal(bucketOf(folder + sep), bucketOf(folder));
  assert.equal(slugOf("/home/me/my.proj/x"), "home-me-my-proj-x");
  // Windows joins them with "\": the same layout.
  assert.deepEqual(transcriptPaths("/c", "/home/me/proj", "abc").map((p) => p.replaceAll(sep, "/")), ["/c/projects/home-me-proj/agent-transcripts/abc/abc.jsonl", "/c/projects/home-me-proj/agent-transcripts/abc.jsonl"]);
  assert.equal(asked("<user_info>OS</user_info>\n<user_query>\nFix it\n</user_query>"), "Fix it");
  assert.equal(asked("Plain words"), "Plain words");
});

test("a setup check refuses a Cursor transcript that disappeared while its chat is still visible", async (t) => {
  const h = harness(t), chat = h.chat([user("Ask"), assistant("Canary"), ended()]);
  await h.adapter.start();
  assert.equal((await h.adapter.report(chat.id, "setup")).text, "Canary");
  const contents = readFileSync(chat.path, "utf8");
  writeFileSync(chat.path, contents.replace("Canary", "      "));
  assert.equal((await h.adapter.report(chat.id, "setup")).text.trim(), "");
  unlinkSync(chat.path);
  assert.equal((await h.adapter.report(chat.id)).text, "Canary");
  await assert.rejects(h.adapter.report(chat.id, "setup"), /couldn't be read/);
});

test("chats are listed with their state, title and folder; subagents, empty, hidden and old ones aren't", async (t) => {
  const h = harness(t);
  const done = h.chat([user("Make it faster"), assistant("", ["Read"]), assistant("Done, it's faster."), ended()], { title: "Lap timer speed" });
  const failed = h.chat([user("Break"), ended("error")]);
  const aborted = h.chat([user("Stop me"), assistant("Partial"), ended("aborted")]);
  const pending = h.chat([user("A very long first message that goes on and on about what the lap timer should do next, and more")]);
  h.chat([user("sub")], { isSubagent: true });
  h.chat([], { hasConversation: false });
  const elsewhere = mkdtempSync(join(tmpdir(), "10and2-cursor-hidden-")); t.after(() => removeDir(elsewhere));
  h.chat([user("hidden"), assistant("x"), ended()], {}, elsewhere);
  h.chat([user("old"), assistant("x"), ended()], { updatedAtMs: Date.now() - 20 * 86_400_000 });
  await h.adapter.start();
  const items = new Map((await h.adapter.list()).map((i) => [i.id, i]));
  assert.equal(items.size, 4);
  assert.deepEqual([done, failed, aborted, pending].map((c) => items.get(c.id)!.status), ["completed", "failed", "cancelled", "idle"]);
  assert.equal(items.get(done.id)!.title, "Lap timer speed");
  assert.equal(items.get(pending.id)!.title, shortTitle("A very long first message that goes on and on about what the lap timer should do next, and more"));
  assert.equal(items.get(done.id)!.group, "project");
  assert.equal((await h.adapter.report(done.id)).text, "Done, it's faster.");
  assert.deepEqual(await h.adapter.firstAsk(done.id), { text: "Make it faster", at: items.get(done.id)!.createdAt, complete: true });
  assert.equal(h.adapter.places().length, 1);
  assert.equal(h.adapter.places()[0]!.name, "project");
});

test("in plan mode the plan is the reply", async (t) => {
  const h = harness(t);
  const plan = { role: "assistant", message: { content: [{ type: "tool_use", name: "CreatePlan", input: { name: "Add CHANGELOG", plan: "# Add CHANGELOG.md\n\n1. Create it." } }] } };
  const c = h.chat([user("Plan a changelog"), assistant("Checking the repo briefly so the plan can be concrete.", ["Read", "Glob"]), plan, ended()]);
  await h.adapter.start();
  assert.equal((await h.adapter.report(c.id)).text, "# Add CHANGELOG.md\n\n1. Create it.");
});

test("every finished turn's reply is kept, newest first, with the words that started it", async (t) => {
  const h = harness(t);
  const c = h.chat([user("One"), assistant("First reply"), ended(), user("Two"), assistant("Working"), assistant("Second reply"), ended(), user("Three")]);
  await h.adapter.start();
  const replies = await h.adapter.replies(c.id);
  assert.deepEqual(replies.map((r) => [r.text, r.prompt]), [["Second reply", "Two"], ["First reply", "One"]]);
  assert.ok(replies[0]!.at > replies[1]!.at);
  assert.equal(replies[1]!.at, "2026-11-21T11:38:00.000Z", "an older reply has its turn's own time");
  const item = (await h.adapter.list())[0]!;
  assert.equal(item.status, "idle", "an unfinished turn nothing has open is idle");
  appendFileSync(c.path, JSON.stringify(ended("error")) + "\n");
  const { status, lastRunAt } = (await h.adapter.list())[0]!;
  assert.deepEqual([status, lastRunAt], ["failed", new Date(Math.floor(statSync(c.path).mtimeMs)).toISOString()], "a turn that failed ran last, not the one that has the newest reply");
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = harness(t), turns = (n: number) => Array.from({ length: n }, (_, i) => [user(`Ask ${i}`, `Saturday, Nov 21, 2026, 12:${10 + i} PM (UTC+1)`), assistant(`Reply ${i}`), ended()]).flat();
  const one = h.chat(turns(1)), three = h.chat(turns(3)), many = h.chat(turns(13));
  // An older Cursor doesn't say when a message was sent; and one still being answered.
  const untimed = h.chat([user("One", ""), assistant("First"), ended(), user("Two", ""), assistant("Second"), ended(), user("Three", ""), assistant("Working")]);
  await h.adapter.start();
  await countsEarlier(h.adapter, one.id, 0); await countsEarlier(h.adapter, three.id, 2); await countsEarlier(h.adapter, many.id, 9); await countsEarlier(h.adapter, untimed.id, 1);
});

/** Cursor's stamp for a message sent then: its minute, no more. */
const stamp = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).replace(/(\d{4}) at /, "$1, ").replace(/\s(?=[AP]M)/, " ") + " (UTC)";

test("a reply that came after the last one heard is never dated before it, though both came within a minute", async (t) => {
  const h = harness(t), noon = Date.parse("2026-11-21T12:00:00Z"), turn = (words: string, s: number) => [user(words, stamp(noon + s * 1000)), assistant(`Reply ${words}`), ended()];
  const c = h.chat(turn("O", -600)), now = async (s: number, ...lines: object[]) => {
    appendFileSync(c.path, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    writeFileSync(join(c.dir, "meta.json"), JSON.stringify({ createdAtMs: noon - 660_000, updatedAtMs: noon + s * 1000, hasConversation: true, cwd: h.project }));
    return Object.fromEntries((await h.adapter.replies(c.id)).map((r) => [r.text.at(-1), r.at]));
  };
  (h.adapter as any).now = () => noon + 600_000;
  await h.adapter.start();
  // A is heard, and followed up within its minute. B comes, unheard, and then C, asked for a minute later.
  const heard = (await now(20, ...turn("A", -90))).A!;
  // Its words are there a moment before the chat says it changed.
  await now(20, ...turn("B", 30)); assert.ok((await now(40)).B! > heard, "B is new as it comes");
  const at = await now(100, ...turn("C", 70));
  assert.ok(at.B! > heard, `B, at ${at.B}, is still new once C is there: A was heard at ${heard}`);
  assert.ok(at.A! <= heard, "and A isn't new again");
  assert.deepEqual((await h.adapter.report(c.id)).earlier, [at.B, at.A, at.O]);
});

test("whichever reply was heard, and whenever, one that came later is new until it's heard; one heard is new again only where Cursor can't say", () => {
  const start = Date.parse("2026-11-21T12:00:00Z"), gaps = [1, 25_000, 70_000], turns = 4, minute = (ms: number) => Math.floor(ms / 60_000);
  // Cursor says when each was sent; or an older one didn't, for any of them or until it was updated.
  // Its transcript's own time is right, or a copy's, a day later.
  for (const untimed of [0, turns, 2]) for (const dated of [true, false]) for (let n = 0; n < gaps.length ** (turns * 2 - 1); n++) {
    // Each message is sent, and each reply comes, one of the gaps after what was before it.
    let ms = start; const times = Array.from({ length: turns * 2 }, (_, i) => i ? ms += gaps[Math.floor(n / gaps.length ** (i - 1)) % gaps.length]! : ms);
    const said = times.map((at, i) => i / 2 < untimed ? "" : stamp(at));
    // What the chat shows after each, and between the chat's time moving on and the transcript having what came: every reply
    // so far, the oldest first. Cursor marks the chat changed for a message too.
    const shown = times.flatMap((updatedAtMs, last) => [last - 1, last].map((last) => {
      const chat = new CursorChat("c", "/c"); chat.meta = { createdAtMs: start, updatedAtMs, hasConversation: true, isSubagent: false, title: null, cwd: "/p" }; (chat as any).wrote = times[last]! + (dated ? 0 : 86_400_000);
      for (let i = 0; i <= last; i++) for (const l of i % 2 ? [assistant(`Reply ${i}`), ended()] : [user("Go", said[i]!)]) chat.apply(l);
      return chat.projection.replies.map((r) => Date.parse(r.at)).reverse();
    }));
    shown.forEach((now, i) => {
      const why = () => `sent and answered at ${times.map((x) => (x - start) / 1000)} s, ${untimed} untimed, ${dated ? "" : "copied"}; shown after ${i / 2}`;
      assert.ok(now.every((at, k) => !k || at > now[k - 1]!), `in order: ${why()}`);
      for (const later of shown.slice(i + 1)) now.forEach((heard, k) => {
        assert.ok(later.slice(k + 1).every((at) => at > heard), `none is hidden by reply ${k}: ${why()}`);
        const asked = times[k * 2]!, came = times[k * 2 + 1]!;
        if (!untimed && dated && i === k * 4 + 3 && (k === 0 || minute(asked) !== minute(came))) assert.ok(later[k]! <= heard, `reply ${k} isn't new again: ${why()}`);
      });
    });
  }
});

test("a chat a process has open is listed as running, and a follow-up to it is refused in words", async (t) => {
  const open = new Set<string>();
  const h = harness(t, { open });
  const c = h.chat([user("Work"), assistant("Reading files")]);
  open.add(c.id);
  await h.adapter.start();
  const item = (await h.adapter.list()).find((i) => i.id === c.id)!;
  assert.equal(item.status, "running");
  assert.equal((await h.adapter.report(c.id)).progress, "Reading files");
  const action: Action = { kind: "follow_up", itemId: c.id, message: "More" };
  assert.match((await h.adapter.check(action))!, /open in Cursor/);
  assert.match(h.adapter.refusals()[c.id]!.follow_up!, /open in Cursor/);
  assert.equal(h.runs().length, 0);
});

test("a closed chat is continued: its words on stdin, its own permissions within the ceiling, sent once", async (t) => {
  const h = harness(t, { ceiling: "auto" });
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  const action: Action = { kind: "follow_up", itemId: c.id, message: "Now add tests" };
  assert.deepEqual(await h.adapter.execute(action, "k1"), { ok: true });
  const run = h.runs().at(-1);
  assert.equal(run.words, "Now add tests");
  assert.ok(!run.args.includes("Now add tests"), "the words aren't on the command line");
  assert.deepEqual(run.args.slice(0, 6), ["-p", "--output-format", "stream-json", "--trust", "--resume", c.id]);
  // No settings of its own (no store.db): it runs as Cursor's default, not as the ceiling.
  assert.ok(!run.args.includes("--auto-review") && !run.args.includes("--force"));
  assert.equal((await h.adapter.report(c.id)).text, "ACK Now add tests");
  assert.deepEqual(await h.adapter.execute(action, "k1"), { ok: true }, "the same key returns its receipt");
  assert.equal(h.runs().length, 1, "and isn't sent again");
  assert.match((await h.adapter.execute({ ...action, message: "Other" }, "k1") as { error: string }).error, /already used/);
});

test("a chat whose permissions can't be read runs as Cursor's default, never as a full-access ceiling", async (t) => {
  const h = harness(t, { ceiling: "full-access" });
  const meta = (dir: string, value: string) => {
    const db = new DatabaseSync(join(dir, "store.db"));
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('0', ?)").run(value);
    db.close();
  };
  const hex = (m: object) => Buffer.from(JSON.stringify(m)).toString("hex");
  const cases: [string, (dir: string) => void, string[]][] = [
    ["no store.db", () => {}, []],
    ["metadata that isn't hex JSON", (dir) => meta(dir, "not hex"), []],
    ["a store.db that isn't a database", (dir) => writeFileSync(join(dir, "store.db"), "garbage"), []],
    ["an allowlist chat", (dir) => meta(dir, hex({ isRunEverything: false, approvalMode: "allowlist" })), []],
    ["a chat that ran everything", (dir) => meta(dir, hex({ isRunEverything: true })), ["--force"]],
  ];
  const chats = cases.map(([what, setUp]) => { const c = h.chat([user("Start"), assistant("Started"), ended()]); setUp(c.dir); return { what, c }; });
  await h.adapter.start();
  for (const [i, { what, c }] of chats.entries()) {
    assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: "Go on" }, `k${i}`), { ok: true }, what);
    const args: string[] = h.runs().at(-1).args;
    assert.deepEqual(args.filter((a) => a === "--force" || a === "--auto-review"), cases[i]![2], what);
  }
});

test("a prompt longer than a chat keeps of the user's words is still confirmed once it's there", async (t) => {
  const h = harness(t);
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  // A dictated prompt can be up to 22,000 characters; the chat keeps 20,000 of each.
  const long = `${"word ".repeat(4200)}end`;
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: long }, "l1"), { ok: true });
  assert.equal(h.runs().at(-1).words, long, "sent whole");
});

test("a run that fails says so, and one with no evidence is unknown and never resent", async (t) => {
  const h = harness(t);
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  process.env.FAKE_CURSOR_FAIL = "1";
  const r = await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: "x" }, "f1");
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /signed in/);
});

test("a run that fails after it printed the words may have sent them: unknown, not refused", async (t) => {
  const h = harness(t, { acceptanceTimeoutMs: 1500 * SLOW });
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  process.env.FAKE_CURSOR_FAIL = "said";
  const action = { kind: "follow_up", itemId: c.id, message: "x" } as const, r = await h.adapter.execute(action, "f2");
  assert.equal(r.ok, false); assert.equal((r as { unknown?: boolean }).unknown, true);
  assert.deepEqual(await h.adapter.execute(action, "f2"), r);
  assert.equal(h.runs().filter((run) => run.words === "x").length, 1);
});

test("new work: a chat made by Cursor first, run in the project, listed by its id", async (t) => {
  const h = harness(t, { models: true });
  h.chat([user("Earlier"), assistant("Done"), ended()]);
  await h.adapter.start();
  await new Promise((r) => setTimeout(r, 1500));
  const place = h.adapter.places()[0]!;
  assert.deepEqual(place.models, [{ id: "auto", name: "Auto" }, { id: "gpt-5.5", name: "GPT-5.5" }, { id: "claude-opus-5-5-thinking", name: "Opus 5.5 Thinking" }]);
  const start: Action = { kind: "start_work", placeId: place.id, message: "Build the thing", profile: { ...build, interactionMode: "plan" }, model: "gpt-5.5" } as Action;
  const r = await h.adapter.execute(start, "s1") as { ok: true; itemId: string };
  assert.equal(r.ok, true);
  const run = h.runs().at(-1);
  assert.equal(run.cwd, resolve(h.project));
  assert.ok(run.args.includes("--force") && run.args.includes("--plan"));
  assert.deepEqual(run.args.slice(run.args.indexOf("--model"), run.args.indexOf("--model") + 2), ["--model", "gpt-5.5"]);
  const item = (await h.adapter.list()).find((i) => i.id === r.itemId)!;
  assert.equal(item.title, "Fake chat");
  assert.equal((await h.adapter.report(r.itemId)).text, "ACK Build the thing");
  assert.match((await h.adapter.check({ ...start, model: "nope" } as Action))!, /doesn't offer that model/);
});

test("permissions: Cursor's flags for each mode, and below editing without asking a plugin that refuses", async (t) => {
  const never = () => assert.fail("no plugin for this mode");
  assert.deepEqual(modeFlags("full-access", never), ["--force"]);
  assert.deepEqual(modeFlags("auto", never), ["--auto-review"]);
  assert.deepEqual(modeFlags("auto-accept-edits", never), []);
  const h = harness(t, { ceiling: "approval-required" });
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: "x" }, "k1"), { ok: true });
  const started = await h.adapter.execute({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "y", profile: { ...build, runtimeMode: "approval-required" } }, "k2");
  assert.equal(started.ok, true);
  const turns = h.runs().filter((r) => r.args.includes("-p"));
  assert.equal(turns.length, 2);
  assert.throws(() => refusingPlugin(h.root, process.execPath, { CURSOR_ENABLE_AUTHLESS: "1" }), /leave the plugin out/);
  // Where that hasn't been seen to refuse everything, nothing runs.
  process.env.FAKE_CURSOR_VERSION = "2026.11.19-aaaaaaa";
  const old = await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: "z" }, "k3");
  assert.equal(old.ok, false); assert.match((old as { error: string }).error, /Update it/); assert.equal(h.runs().filter((r) => r.args.includes("-p")).length, 2);
  for (const { args } of turns) {
    assert.ok(!args.includes("--force") && !args.includes("--auto-review"));
    const dir = args[args.indexOf("--plugin-dir") + 1];
    assert.equal(JSON.parse(readFileSync(join(dir, ".cursor-plugin", "plugin.json"), "utf8")).hooks, "hooks/hooks.json");
    const [hook] = JSON.parse(readFileSync(join(dir, "hooks", "hooks.json"), "utf8")).hooks.preToolUse;
    assert.equal(hook.failClosed, true);
    const says = (input: string) => JSON.parse(spawnSync(hook.command, { shell: true, input, encoding: "utf8" }).stdout);
    // Looking is left to Cursor's own rules, never allowed here; anything else is refused, whatever it's called.
    assert.deepEqual(says(JSON.stringify({ tool_name: "Read" })), {});
    for (const input of ["Write", "Delete", "Shell", "Task", "MCP:x", "SomethingNew"].map((tool_name) => JSON.stringify({ tool_name })).concat("{}", "not json")) assert.equal(says(input).permission, "deny", input);
  }
});

test("where `cursor-agent` has become Grok Build, nothing is run", async (t) => {
  const h = harness(t), c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  process.env.FAKE_CURSOR_GROK = "1";
  for (const [key, action] of Object.entries({ k1: { kind: "follow_up", itemId: c.id, message: "x" }, k2: { kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "y", profile: build } } as Record<string, Action>)) {
    const r = await h.adapter.execute(action, key);
    assert.equal(r.ok, false); assert.match((r as { error: string }).error, /Grok Build/); assert.ok(!(r as { unknown?: boolean }).unknown);
  }
  assert.deepEqual(h.runs(), []);
  delete process.env.FAKE_CURSOR_GROK;
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: c.id, message: "x" }, "k3"), { ok: true }, "and the chat isn't left held");
});

test("a chat's own settings: how it last ran, from its store.db metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-store-")); t.after(() => removeDir(dir));
  const write = (m: object) => {
    const db = new DatabaseSync(join(dir, "store.db"));
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('0', ?)").run(Buffer.from(JSON.stringify(m)).toString("hex"));
    db.close();
  };
  assert.deepEqual(chatSettings(dir), { runtimeMode: null, mode: null });
  write({ agentId: "x", mode: "plan", isRunEverything: false, approvalMode: "allowlist" });
  assert.deepEqual(chatSettings(dir), { runtimeMode: "auto-accept-edits", mode: "plan" });
  write({ agentId: "x", mode: "default", isRunEverything: true });
  assert.equal(chatSettings(dir).runtimeMode, "full-access");
  write({ agentId: "x", mode: "default", isRunEverything: false, approvalMode: "auto-review" });
  assert.equal(chatSettings(dir).runtimeMode, "auto");
});

test("settle, snooze and archive are kept here", async (t) => {
  const h = harness(t);
  const c = h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  assert.deepEqual(await h.adapter.execute({ kind: "settle", itemId: c.id }, "t1"), { ok: true });
  assert.equal((await h.adapter.list())[0]!.settled, true);
  assert.deepEqual(await h.adapter.execute({ kind: "archive", itemId: c.id }, "t2"), { ok: true });
  assert.equal((await h.adapter.list()).length, 0);
});

test("a chat that's only renamed stays settled, snoozed and heard, in this process and the next; one with a new reply doesn't", async (t) => {
  // Cursor gives the chat's time as it writes the turn's end, or a moment after; or before the user's hooks, which it waits for.
  for (const gap of [0, 7, -7, -8000, -61_000]) {
    const h = harness(t), came = Date.now() - 5000, meta = { createdAtMs: came - 120_000, updatedAtMs: came + gap };
    const chats = [1, 2].map(() => h.chat([user("Go"), assistant("First"), ended(), user("On"), assistant("Done"), ended()], meta)), [settled, snoozed] = chats as [typeof chats[0], typeof chats[0]];
    // Half a millisecond in: a file's time has more to it than the chat's.
    const wrote = (ms: number) => { for (const c of chats) utimesSync(c.path, (ms + 0.5) / 1000, (ms + 0.5) / 1000); }; wrote(came);
    const change = (more: object) => { for (const c of chats) writeFileSync(join(c.dir, "meta.json"), JSON.stringify({ ...meta, hasConversation: true, cwd: h.project, ...more })); };
    const said = async (a: CursorAdapter) => { const items = new Map((await a.list()).map((i) => [i.id, i])); return Promise.all(chats.map(async (c) => {
      const { title, settled, snoozedUntil, lastRunAt } = items.get(c.id)!; return { title, settled, snoozed: !!snoozedUntil, lastRunAt, at: (await a.report(c.id)).reply!.at };
    })); };
    change({ title: "Old" }); await h.adapter.start();
    await h.adapter.execute({ kind: "settle", itemId: settled.id }, "k1"); await h.adapter.execute({ kind: "snooze", itemId: snoozed.id, until: new Date(Date.now() + 3_600_000).toISOString() }, "k2");
    const was = await said(h.adapter); assert.deepEqual(was.map((c) => [c.settled, c.snoozed]), [[true, false], [false, true]]);
    // Past a minute it may as well be a copy's time: the chat's own is gone by, until that's later.
    const time = new Date(gap < -60_000 ? came + gap : came).toISOString(); assert.deepEqual(was.map((c) => [c.lastRunAt, c.at]), [[time, time], [time, time]], `${gap} ms`);
    const named = was.map((c) => ({ ...c, title: "New", ...(gap < -60_000 ? { lastRunAt: new Date(came).toISOString(), at: new Date(came).toISOString() } : {}) })), later = Date.now() + 60_000; change({ title: "New", updatedAtMs: later });
    assert.deepEqual(await said(h.adapter), named, `renamed, ${gap} ms`);
    const next = h.reopen(); await next.start(); assert.deepEqual(await said(next), named, `and restarted, ${gap} ms`);
    for (const c of chats) appendFileSync(c.path, [user("More"), assistant("New"), ended()].map((l) => JSON.stringify(l) + "\n").join("")); wrote(later + 1000); change({ title: "New", updatedAtMs: later + 1000 });
    for (const c of await said(next)) assert.deepEqual([c.settled, c.snoozed, c.lastRunAt, c.at], [false, false, new Date(later + 1000).toISOString(), new Date(later + 1000).toISOString()], "a new reply");
  }
});

test("a transcript's time that can't be right isn't gone by: the chat's own is, so a new reply is never taken for an old one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-chat-")); t.after(() => removeDir(dir));
  const cwd = join(dir, "p"), id = randomUUID(), chatDir = join(dir, "chats", bucketOf(cwd), id), path = transcriptPaths(dir, cwd, id)[0]!, noon = Date.parse("2026-11-21T12:00:00Z"), now = noon + 90_000;
  mkdirSync(chatDir, { recursive: true }); mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(join(chatDir, "meta.json"), JSON.stringify({ createdAtMs: noon - 60_000, updatedAtMs: now, hasConversation: true, cwd }));
  const at = (sent: string, wrote: number) => {
    writeFileSync(path, [user("Go", sent), assistant("Done"), ended()].map((l) => JSON.stringify(l) + "\n").join("")); utimesSync(path, wrote / 1000, wrote / 1000);
    const chat = new CursorChat(id, chatDir); chat.read(dir); return Date.parse(chat.projection.replies[0]!.at) - now;
  };
  for (const sent of [stamp(noon + 60_000), ""]) {
    assert.equal(at(sent, now - 86_400_000), 0, "before it was asked: restored, or its clock was behind");
    assert.equal(at(sent, now + 86_400_000), 0, "long after the chat last changed: copied");
    assert.equal(at(sent, now - 20_000), -20_000, "one that can be right");
  }
  writeFileSync(join(chatDir, "meta.json"), JSON.stringify({ createdAtMs: noon - 60_000, hasConversation: true, cwd }));
  assert.equal(at("", now - 20_000), -20_000, "a chat that doesn't say when it changed");
  assert.equal(at("", now - 86_400_000), noon - 60_000 - now, "nor its transcript: when it was made");
});

test("a chats folder that's removed is let go, and watched again once it's made again", async (t) => {
  const h = harness(t);
  h.chat([user("Start"), assistant("Started"), ended()]);
  await h.adapter.start();
  const chats = join(h.config, "chats"), heard = new Set<string>();
  h.adapter.watch((ids) => { for (const id of ids) heard.add(id); });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms * SLOW));
  removeDir(chats);
  await wait(500);
  const scans = h.scans();
  await wait(500);
  assert.equal(h.scans(), scans, "once it's read as gone, nothing more is read (Windows reported a removed folder without end)");
  mkdirSync(chats);
  await h.adapter.list();
  // The scans its making brings have run: the new chat is heard of only if the folder itself is watched.
  await wait(500);
  const c = h.chat([user("Again"), assistant("Back"), ended()]);
  for (const end = Date.now() + 5000 * SLOW; !heard.has(c.id) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  assert.ok(heard.has(c.id), "a new chat there is heard of at once, not at the next periodic scan");
});

test("open chats are the ones with SQLite's WAL beside their store.db, while Cursor runs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-open-")); t.after(() => removeDir(dir));
  for (const id of ["a1", "b2"]) mkdirSync(join(dir, "bucket", id), { recursive: true });
  writeFileSync(join(dir, "bucket", "a1", "store.db"), ""); writeFileSync(join(dir, "bucket", "a1", "store.db-wal"), "");
  writeFileSync(join(dir, "bucket", "b2", "store.db"), "");
  assert.deepEqual([...openChats(dir, () => true)], ["a1"]);
  assert.deepEqual([...openChats(dir, () => false)], [], "a WAL a crash left behind, with no Cursor running");
  assert.deepEqual([...openChats(join(dir, "none"), () => true)], []);
  assert.ok(isCursor("/nix/store/x-cursor-cli/share/cursor-agent/node --use-system-ca /nix/store/x/share/cursor-agent/index.js"));
  assert.ok(!isCursor("/nix/store/x/share/cursor-agent/node /nix/store/x/share/cursor-agent/index.js worker-server"), "what it leaves running has no chat open");
  assert.ok(isCursor("/home/me/.local/bin/cursor-agent --resume x"));
  assert.ok(!isCursor("node /usr/lib/10and2/dist/10and2.js run") && !isCursor("vim cursor-agent.md"));
});

test("a turn's time is the minute Cursor stamps on the words", () => {
  assert.equal(new Date(sentAt("<timestamp>Saturday, Nov 21, 2026, 12:38 PM (UTC+1)</timestamp>\n<user_query>x</user_query>")!).toISOString(), "2026-11-21T11:38:00.000Z");
  assert.equal(new Date(sentAt("<timestamp>Monday, Jan 5, 2027, 12:05 AM (UTC-5:30)</timestamp>")!).toISOString(), "2027-01-05T05:35:00.000Z");
  assert.equal(new Date(sentAt("<timestamp>Monday, Jan 5, 2027, 9:05 AM (UTC)</timestamp>")!).toISOString(), "2027-01-05T09:05:00.000Z");
  assert.equal(sentAt("no stamp"), null);
});

test("models and a turn's arguments", () => {
  assert.deepEqual(parseModels("\x1b[1mAvailable models\x1b[0m\n\nauto - Auto\ngpt-5.5 - GPT-5.5  (current)\ngrok-4.7-low-fast - Grok 4.7  Low Fast\u200b\u200b\nauto - Auto (default)\n\nTip: use --model <id>"), [{ id: "auto", name: "Auto" }, { id: "gpt-5.5", name: "GPT-5.5" }, { id: "grok-4.7-low-fast", name: "Grok 4.7 Low Fast" }]);
  assert.deepEqual(runArgs({ id: "x", flags: ["--force"] }), ["-p", "--output-format", "stream-json", "--trust", "--resume", "x", "--force"]);
});

test("a transcript Cursor rewrites from the start is read again", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-chat-")); t.after(() => removeDir(dir));
  const cwd = join(dir, "p"), id = randomUUID(), chatDir = join(dir, "chats", bucketOf(cwd), id);
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(chatDir, "meta.json"), JSON.stringify({ createdAtMs: 1, updatedAtMs: 2, hasConversation: true, cwd }));
  const path = transcriptPaths(dir, cwd, id)[0]!;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, [user("a"), assistant("long reply here"), ended()].map((l) => JSON.stringify(l)).join("\n") + "\n");
  const chat = new CursorChat(id, chatDir);
  chat.read(dir);
  assert.equal(chat.projection.replies[0]!.text, "long reply here");
  writeFileSync(path, JSON.stringify(user("b")) + "\n");
  chat.read(dir);
  assert.equal(chat.projection.replies.length, 0);
  assert.equal(chat.projection.prompt, "b");
  appendFileSync(path, JSON.stringify(assistant("ok")) + "\n" + JSON.stringify(ended()) + "\n");
  chat.read(dir);
  assert.equal(chat.projection.replies[0]!.text, "ok");
  assert.ok(existsSync(path));
});

test("a resumed chat's transcript, rewritten in place without the older turn's end, keeps its replies and their ids", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-chat-")); t.after(() => removeDir(dir));
  const cwd = join(dir, "p"), id = randomUUID(), chatDir = join(dir, "chats", bucketOf(cwd), id);
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(chatDir, "meta.json"), JSON.stringify({ createdAtMs: 1, updatedAtMs: 2, hasConversation: true, cwd }));
  const path = transcriptPaths(dir, cwd, id)[0]!;
  mkdirSync(join(path, ".."), { recursive: true });
  const write = (lines: object[]) => writeFileSync(path, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  // What Cursor wrote (measured on 2026.11.19): the first turn with its end, then, resumed, the whole file again.
  write([user("Reply with exactly: ACK ONE"), assistant("ACK ONE"), ended()]);
  const chat = new CursorChat(id, chatDir);
  chat.read(dir);
  const first = chat.projection.replies[0]!;
  assert.equal(chat.projection.asks, 1);
  write([user("Reply with exactly: ACK ONE"), assistant("ACK ONE"), user("Now reply with exactly: ACK TWO")]);
  chat.read(dir);
  assert.deepEqual(chat.projection.replies.map((r) => r.text), ["ACK ONE"], "the first turn ended when the second was asked");
  assert.equal(chat.projection.replies[0]!.messageId, first.messageId);
  assert.equal(chat.projection.open, true);
  assert.deepEqual(chat.asksSince(1), ["Now reply with exactly: ACK TWO"]);
  appendFileSync(path, JSON.stringify(assistant("ACK TWO")) + "\n" + JSON.stringify(ended()) + "\n");
  chat.read(dir);
  assert.deepEqual(chat.projection.replies.map((r) => r.text), ["ACK TWO", "ACK ONE"]);
  assert.equal(chat.projection.replies[1]!.messageId, first.messageId);
  assert.equal(chat.projection.status, "completed");
});

test("a transcript with nothing new is read into no buffer; one rewritten or replaced at the same length is read again", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "10and2-cursor-chat-")); t.after(() => removeDir(dir));
  const cwd = join(dir, "p"), id = randomUUID(), chatDir = join(dir, "chats", bucketOf(cwd), id), path = transcriptPaths(dir, cwd, id)[0]!;
  mkdirSync(chatDir, { recursive: true }); mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(join(chatDir, "meta.json"), JSON.stringify({ createdAtMs: 1, updatedAtMs: 2, hasConversation: true, cwd }));
  const said = (reply: string) => [user("Go"), assistant(reply), ended()].map((l) => JSON.stringify(l) + "\n").join(""), whole = said("One"), half = whole.length - 5;
  const chat = new CursorChat(id, chatDir), replies = () => { chat.read(dir); return chat.projection.replies.map((r) => r.text); };
  writeFileSync(path, whole.slice(0, half));
  assert.deepEqual(replies(), []);
  const made = t.mock.method(Buffer, "alloc");
  assert.deepEqual([replies(), replies()], [[], []]);
  assert.deepEqual(made.mock.calls.map((c) => c.arguments[0]).filter((size) => size >= 64 * 1024), []);
  t.mock.restoreAll();
  appendFileSync(path, whole.slice(half));
  assert.deepEqual(replies(), ["One"], "its last line was finished");
  writeFileSync(path, [user("Go"), ended(), assistant("Two")].map((l) => JSON.stringify(l) + "\n").join(""));
  assert.equal(readFileSync(path).length, whole.length);
  chat.read(dir); assert.equal(chat.projection.status, "completed"); assert.deepEqual(chat.projection.replies, [], "rewritten in place");
  writeFileSync(`${path}.new`, said("Six")); renameSync(`${path}.new`, path);
  assert.deepEqual(replies(), ["Six"], "replaced");
  truncateSync(path, 0);
  assert.deepEqual(replies(), [], "cut short");
});
