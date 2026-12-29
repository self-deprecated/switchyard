// Antigravity CLI: its transcripts read into items and reports, which conversations are open, and what a run may do.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { AntigravitySession } from "../src/antigravity/session.ts";
import { AntigravitySource, folderOfUris, isAntigravity } from "../src/antigravity/source.ts";
import type { Policy } from "../src/policy.ts";
import type { Proc } from "../src/acp/processes.ts";
import { removeDir } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const at = (s: number) => new Date(Date.UTC(2026, 11, 25, 10, 0, s)).toISOString();
const user = (i: number, text: string) => ({ step_index: i, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(i),
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>` });
const says = (i: number, content: string, tool?: [string, object]) => ({ step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(i), content,
  ...(tool ? { tool_calls: [{ name: tool[0], args: Object.fromEntries(Object.entries(tool[1]).map(([k, v]) => [k, JSON.stringify(v)])) }] } : {}) });
const result = (i: number, status = "DONE", error?: string) => ({ step_index: i, source: "MODEL", type: "GENERIC", status, created_at: at(i), content: "Done", ...(error ? { error } : {}) });
const lines = (...r: object[]) => r.map((x) => JSON.stringify(x) + "\n").join("");

function transcript(t: TestContext, ...records: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "agy-transcript-")), path = join(dir, "transcript.jsonl");
  t.after(() => removeDir(dir));
  writeFileSync(path, lines(...records));
  const s = new AntigravitySession(path);
  s.read();
  return { s, path };
}

test("a transcript: the user's own words, each turn's reply, tools in between, and steps taken back", (t) => {
  const { s, path } = transcript(t, user(0, "Fix the build"), says(1, "Looking.", ["run_command", { CommandLine: "make" }]), result(2), says(3, "Fixed it."), user(4, "And the docs?"), says(5, "Wrong"));
  assert.equal(s.projection.status, "completed");
  assert.deepEqual(s.projection.replies.map((r) => [r.text, r.prompt]), [["Wrong", "And the docs?"], ["Fixed it.", "Fix the build"]]);
  assert.deepEqual(s.projection.first, { text: "Fix the build", at: at(0) });
  assert.ok(s.says("And the docs?", 1) && !s.says("Fix the build", 1));
  // The second turn undone and asked again: what followed step 4 goes with it.
  appendFileSync(path, lines(user(4, "And the tests?")));
  s.read();
  assert.equal(s.userCount, 2);
  assert.equal(s.projection.unanswered, true);
  assert.deepEqual(s.projection.replies.map((r) => r.text), ["Fixed it."]);
});

test("long words, whose middle the transcript leaves out, are still told from others", (t) => {
  const long = Array.from({ length: 1500 }, (_, i) => `w${i}`).join(" "), other = `${long.slice(0, 5000)}x${long.slice(5001)} more`;
  const cut = (text: string, from: number, to: number) => `${text.slice(0, from)}\n<truncated ${to - from} bytes>\n${text.slice(to)}`;
  const whole = `<USER_REQUEST>\n${long}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
  for (const content of [cut(whole, 2000, 5000), cut(whole, 2000, whole.length - 20)]) {
    const { s } = transcript(t, { ...user(0, ""), content });
    assert.ok(s.says(long) && !s.says(long.slice(0, 1500)) && !s.says(`y${long}`));
    assert.ok(s.projection.first!.text.startsWith("w0 w1 "));
  }
  assert.ok(!transcript(t, { ...user(0, ""), content: cut(whole, 2000, 5000) }).s.says(other));
});

test("of two replies within one second, the later one is the newest", (t) => {
  const { s } = transcript(t, user(0, "One"), { ...says(1, "First."), created_at: at(0) }, { ...user(2, "Two"), created_at: at(0) }, { ...says(3, "Second."), created_at: at(0) });
  assert.deepEqual(s.projection.replies.map((r) => r.text), ["Second.", "First."]);
});

test("a refused permission ends the turn as cancelled, a tool's own error doesn't, and a failure is told by the step it left out", (t) => {
  assert.equal(transcript(t, user(0, "Go"), says(1, "Working.", ["run_command", {}]), result(2, "CANCELED")).s.projection.status, "cancelled");
  assert.equal(transcript(t, user(0, "Go"), says(1, "Working.", ["run_command", {}]), result(2, "ERROR", "permission check failed: user denied permission to run")).s.projection.status, "cancelled");
  const mid = transcript(t, user(0, "Go"), says(1, "Working.", ["run_command", {}]), result(2, "ERROR", "no such file")).s;
  assert.equal(mid.projection.unanswered, true);
  const { s } = transcript(t, user(0, "Go"));
  assert.equal(s.projection.status, "idle");
  s.read((last) => 2 > last + 1);
  assert.equal(s.projection.status, "failed");
  s.read();
  assert.equal(s.projection.status, "idle", "a new turn running isn't the old failure");
});

test("what it waits on: a question with its options, or a permission by the tool's own summary, never the command", (t) => {
  const ask = transcript(t, user(0, "Go"), says(1, "", ["ask_question", { questions: [{ question: "Which one?", options: ["Alpha", "Beta"] }] }])).s;
  assert.equal(ask.waiting(() => true)?.text, "Which one? Options: Alpha / Beta.");
  assert.equal(ask.waiting(() => false), null);
  const run = transcript(t, user(0, "Go"), says(1, "", ["run_command", { CommandLine: "deploy --token hunter2", toolSummary: "Deploy the site" }])).s;
  assert.equal(run.waiting(() => true)?.text, "It needs your permission: Deploy the site.");
  assert.equal(transcript(t, user(0, "Go"), says(1, "Done.")).s.waiting(() => true), null);
});

/** Antigravity's folder as it keeps it, a project, and an adapter over them (no `agy` runs). */
function home(t: TestContext, over: Partial<Policy> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-home-"))), dir = join(root, "antigravity-cli"), cwd = join(root, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(join(dir, "conversations"), { recursive: true });
  const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, last_modified_time datetime, status text, step_count integer, parent_conversation_id text)");
  const procs: Proc[] = [], broken = { now: false };
  /** Databases a test has open: closed before the folder goes, which Windows won't remove otherwise. */
  const opened: DatabaseSync[] = [];
  const source = new AntigravitySource({ dir, processes: () => ({ procs, failed: broken.now }), command: [process.execPath, "-e", ""] });
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "start_work"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, antigravity: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over };
  const adapter = new AcpAdapter({ policy, source, db: join(root, "agy.db"), stateDir: join(root, "state"), readCacheMs: 0, log: () => {} });
  t.after(async () => { for (const d of [db, ...opened]) if (d.isOpen) d.close(); await adapter.close(); removeDir(root); });
  function conversation(records: object[], o: { parent?: string; status?: string; steps?: number; folder?: string } = {}) {
    const id = randomUUID(), logs = join(dir, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, "transcript.jsonl"), lines(...records));
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)").run(id, "A title", JSON.stringify([pathToFileURL(o.folder ?? cwd).href]),
      new Date().toISOString().replace("T", " ").replace("Z", "123456+00:00"), o.status ?? "CASCADE_RUN_STATUS_IDLE", o.steps ?? records.length, o.parent ?? "");
    return id;
  }
  /** Something has it open: its database, with its newest step's status, and the file SQLite keeps meanwhile. */
  function hold(id: string, status = 3) {
    const file = join(dir, "conversations", `${id}.db`), held = new DatabaseSync(file);
    opened.push(held);
    held.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps (idx integer, status integer)");
    held.prepare("INSERT INTO steps VALUES(1, ?)").run(status);
    return { wal: `${file}-wal`, release: () => held.close() };
  }
  return { dir, cwd, root, source, adapter, conversation, hold, procs, broken, opened };
}
const agy: Proc = { pid: 999_999, args: ["agy"], cwd: null, startMs: 0 };

test("conversations are listed with their title and folder; subagents', empty ones and other folders' aren't", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  h.conversation([user(0, "Look"), says(1, "Looked.")], { parent: id });
  h.conversation([]);
  h.conversation([user(0, "Elsewhere"), says(1, "Yes.")], { folder: "/somewhere/else" });
  await h.adapter.start();
  const items = await h.adapter.list();
  assert.deepEqual(items.map((i) => [i.id, i.title, i.group, i.status]), [[id, "A title", "project", "completed"]]);
  assert.equal((await h.adapter.report(id)).text, "Fixed.");
  assert.equal((await h.adapter.report(id, "setup")).text, "Fixed.");
  assert.equal(folderOfUris("[\"https://example.com\"]"), null);
  assert.equal(folderOfUris("nonsense"), null);
});

test("work in a worktree Antigravity made belongs to its project, and the worktree isn't a project of its own", async (t) => {
  const h = home(t), tree = join(h.cwd, ".antigravity", "worktrees", "10and2-1a2b3c");
  mkdirSync(tree, { recursive: true }); writeFileSync(join(tree, ".git"), "gitdir: elsewhere");
  h.conversation([user(0, "Fix it"), says(1, "Fixed.")], { folder: tree });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.group), ["project"]);
  assert.deepEqual(h.adapter.places().map((p) => p.name), ["project"]);
});

test("a report says when the replies before its own finished, nine at most, each as `replies` has it", async (t) => {
  const h = home(t), turns = (n: number) => Array.from({ length: n }, (_, i) => [user(i * 2, `Ask ${i}`), says(i * 2 + 1, `Reply ${i}`)]).flat();
  const one = h.conversation(turns(1)), three = h.conversation(turns(3)), many = h.conversation(turns(13));
  // Its times are whole seconds: a reply in the same one as the latest can't be told from it, and isn't said to be none.
  const close = h.conversation([...turns(1), { ...user(2, "And?"), created_at: at(1) }, { ...says(3, "That too."), created_at: at(1) }]);
  await h.adapter.start();
  await countsEarlier(h.adapter, one, 0); await countsEarlier(h.adapter, three, 2); await countsEarlier(h.adapter, many, 9);
  assert.equal("earlier" in await h.adapter.report(close), false);
});

test("an open conversation is never sent to, reading a closed one doesn't make it look open, and a crash's leftover doesn't count", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  await h.adapter.start();
  const follow = { kind: "follow_up", itemId: id, message: "x" } as const;
  assert.equal(await h.adapter.check(follow), null);
  const held = h.hold(id);
  assert.ok(existsSync(held.wal));
  assert.equal(await h.adapter.check(follow), null, "left behind by a crash: no agy runs");
  h.procs.push(agy);
  assert.match(await h.adapter.check(follow) ?? "", /open in Antigravity/);
  held.release();
  assert.ok(!existsSync(held.wal));
  await h.adapter.list();
  assert.ok(!existsSync(held.wal), "reading it leaves nothing behind");
  assert.equal(await h.adapter.check(follow), null);
});

test("an open conversation isn't sent to while processes can't be listed; a closed one, which nothing holds, still is", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]), closed = h.conversation([user(0, "Tidy"), says(1, "Tidied.")]);
  await h.adapter.start();
  h.hold(id); h.broken.now = true;
  assert.match(await h.adapter.check({ kind: "follow_up", itemId: id, message: "x" }) ?? "", /can't verify whether a terminal holds/);
  assert.equal(await h.adapter.check({ kind: "follow_up", itemId: closed, message: "x" }), null, "no listing needed to tell");
  h.procs.push(agy);
  assert.match(await h.adapter.check({ kind: "follow_up", itemId: id, message: "x" }) ?? "", /open in Antigravity/, "the last good listing had an agy");
});

test("while agy holds its list locked, conversations are as last read, and a setup check says it couldn't read", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  await h.adapter.start();
  const agyDb = new DatabaseSync(join(h.dir, "conversation_summaries.db"));
  h.opened.push(agyDb);
  agyDb.exec("BEGIN EXCLUSIVE");
  assert.equal(h.source.find(id)?.id, id);
  assert.equal((await h.adapter.list()).length, 1);
  await assert.rejects(h.adapter.report(id, "setup"));
  agyDb.exec("ROLLBACK");
  assert.equal((await h.adapter.report(id, "setup")).text, "Fixed.");
});

test("a permission it waits on is read out and can't be answered from here", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Ship it"), says(1, "", ["run_command", { toolSummary: "Deploy the site" }])], { status: "CASCADE_RUN_STATUS_RUNNING" });
  h.procs.push(agy);
  h.hold(id, 9);
  await h.adapter.start();
  const [item] = await h.adapter.list();
  assert.equal(item?.status, "waiting"); assert.equal(item?.pendingQuestion, true);
  assert.equal((await h.adapter.report(id)).question, "It needs your permission: Deploy the site.");
  assert.match(await h.adapter.check({ kind: "follow_up", itemId: id, message: "yes", replyPrompt: { kind: "approval", id: item!.questionId! } }) ?? "", /waiting for your approval in Antigravity/);
  assert.equal(item?.questionKind, "approval");
});

test("a run isn't started when the user's own setting would let it do more than it's allowed", async (t) => {
  const h = home(t), id = h.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  await h.adapter.start();
  const start = (runtimeMode: "approval-required" | "auto" | "full-access", interactionMode: "default" | "plan" = "default") => h.adapter.check({ kind: "start_work", placeId: h.adapter.places()[0]!.id, message: "x",
    profile: { name: "Build", workspace: "root", runtimeMode, interactionMode } });
  assert.equal(await start("approval-required"), null);
  writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ toolPermission: "always-proceed" }));
  assert.match(await start("approval-required") ?? "", /set to run commands without asking/);
  assert.match(await start("auto") ?? "", /set to run commands without asking/);
  assert.match(await start("full-access", "plan") ?? "", /set to run commands without asking/, "a plan is never allowed to run things");
  assert.equal(await start("full-access"), null);
  assert.equal(await h.adapter.check({ kind: "follow_up", itemId: id, message: "x" }), null, "this computer allows full access");
  writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ toolPermission: "proceed-in-sandbox" }));
  assert.equal(await start("auto"), null);
  assert.match(await start("approval-required") ?? "", /without asking/);
  writeFileSync(join(h.dir, "settings.json"), "{");
  assert.match(await start("approval-required") ?? "", /couldn't be read/);
  rmSync(join(h.dir, "settings.json"));
  const low = home(t, { maxRuntimeMode: "approval-required" }), other = low.conversation([user(0, "Fix it"), says(1, "Fixed.")]);
  writeFileSync(join(low.dir, "settings.json"), JSON.stringify({ toolPermission: "always-proceed" }));
  await low.adapter.start();
  assert.match(await low.adapter.check({ kind: "follow_up", itemId: other, message: "x" }) ?? "", /without asking/);
});

test("what a launch sets, and which processes are agy", () => {
  const s = new AntigravitySource({ dir: "/nonexistent" });
  assert.deepEqual(s.launch("full-access", false), { mode: "default", args: ["--dangerously-skip-permissions"] });
  assert.deepEqual(s.launch("full-access", true), { mode: "plan" });
  assert.deepEqual(s.launch("auto", false), { mode: "accept-edits" });
  assert.deepEqual(s.launch("approval-required", false), { mode: "default" });
  assert.deepEqual(s.allowed("approval-required").modes, ["default", "plan"]);
  assert.ok(isAntigravity(["/nix/store/x/bin/agy", "acp"]) && isAntigravity([String.raw`C:\Tools\agy.exe`]) && !isAntigravity(["vim", "agy"]));
});
