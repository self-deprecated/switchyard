// The Cursor editor's chats: 10 & 2's real hook, installed and run as Cursor runs it by a stand-in for the editor, which
// (as Cursor 3.27 does) sends a stop hook's follow-up as the next message unless something newer was typed.
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import { cursorHookStatus, EditorChat, installCursorHook, MARKER, uninstallCursorHook } from "../src/cursor/editor.ts";
import type { Policy } from "../src/policy.ts";
import { nodeBin, removeDir, SLOW } from "./fixtures/platform.ts";
import { countsEarlier } from "./fixtures/earlier.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms * SLOW; Date.now() < end; await pause(20)) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
}

class Editor {
  readonly id = randomUUID();
  readonly prompts: string[] = [];
  /** Follow-ups that came too late, as Cursor drops them. */
  dropped = 0;
  version = "3.27.22";
  /** Held until this resolves: the moment between a hook's answer and Cursor acting on it. */
  reading: Promise<void> = Promise.resolve();
  private generation = "";
  readonly running = new Set<ReturnType<typeof spawn>>();
  private readonly cursorDir: string;
  private readonly cwd: string;
  constructor(cursorDir: string, cwd: string) { this.cursorDir = cursorDir; this.cwd = cwd; }
  hook(event: string, input: object = {}): Promise<any> {
    const set = JSON.parse(readFileSync(join(this.cursorDir, "hooks.json"), "utf8")).hooks[event] ?? [];
    return Promise.all(set.map((h: any) => new Promise((resolve) => {
      const child = spawn(h.command, { shell: true, stdio: ["pipe", "pipe", "inherit"] });
      this.running.add(child);
      let out = "";
      child.stdout!.on("data", (d) => out += d);
      child.on("close", () => { this.running.delete(child); try { resolve(JSON.parse(out)); } catch { resolve({}); } });
      child.stdin!.end(JSON.stringify({ conversation_id: this.id, generation_id: this.generation, hook_event_name: event, cursor_version: this.version, workspace_roots: [this.cwd], ...input }));
    }))).then((all) => Object.assign({}, ...all));
  }
  async type(prompt: string) { this.generation = randomUUID(); this.prompts.push(prompt); await this.hook("beforeSubmitPrompt", { prompt }); }
  /** Finishes the turn. As in Cursor, nothing waits for the stop hook. */
  async finish(text: string, status = "completed") {
    if (status === "completed") await this.hook("afterAgentResponse", { text });
    const generation = this.generation;
    void this.hook("stop", { status, loop_count: 0 }).then(async (r) => {
      if (!r.followup_message?.trim()) return;
      await this.reading;
      if (generation !== this.generation) { this.dropped++; return; }
      await this.type(r.followup_message);
    });
  }
}

/**
 * Cursor's CLI in a terminal, as 2026.12.23 behaves: it waits for the stop hook, holding what's typed meanwhile, writes
 * `turn_ended` only after it, and puts the hook's words in whatever chat it shows by then. No hook tells of those words,
 * nor of moving to another chat, but the one it leaves loses its `store.db-wal`.
 */
class Terminal {
  id = "";
  /** Every message, with the chat it went to. */
  readonly got: [string, string][] = [];
  private readonly editor: Editor;
  private readonly cursor: string;
  private readonly cwd: string;
  private queue: string[] = [];
  private held = false;
  constructor(h: { editor: Editor; cursor: string; cwd: string }) { this.editor = h.editor; this.cursor = h.cursor; this.cwd = h.cwd; h.editor.version = "2026.12.23-045d656"; this.newChat(); }
  dir(id = this.id) { return join(this.cursor, "chats", bucketOf(this.cwd), id); }
  get transcript() { return transcriptPaths(this.cursor, this.cwd, this.id)[0]!; }
  newChat() {
    if (this.id) rmSync(join(this.dir(), "store.db-wal"));
    this.id = randomUUID(); (this.editor as { id: string }).id = this.id;
    mkdirSync(this.dir(), { recursive: true }); mkdirSync(join(this.transcript, ".."), { recursive: true });
    writeFileSync(join(this.dir(), "store.db-wal"), "");
  }
  line(o: object) { appendFileSync(this.transcript, JSON.stringify(o) + "\n"); }
  private turn(text: string) {
    this.got.push([this.id, text]);
    writeFileSync(join(this.dir(), "meta.json"), JSON.stringify({ schemaVersion: 1, createdAtMs: Date.now() - 1000, hasConversation: true, updatedAtMs: Date.now(), cwd: this.cwd }));
    this.line({ role: "user", message: { content: [{ type: "text", text: `<user_query>\n${text}\n</user_query>` }] } });
  }
  async type(text: string) {
    await this.editor.hook("beforeSubmitPrompt", { prompt: text });
    if (this.held) this.queue.push(text); else this.turn(text);
  }
  /** Ends the turn; resolves once Cursor has gone on from its stop hook. */
  async finish(text: string, status = "completed", tools: object[] = []) {
    this.line({ role: "assistant", message: { content: [...tools.map((input) => ({ type: "tool_use", name: "Shell", input })), { type: "text", text }] } });
    this.held = true;
    const { transcript } = this, r = await this.editor.hook("stop", { status, loop_count: 0, transcript_path: transcript });
    this.held = false;
    appendFileSync(transcript, JSON.stringify({ type: "turn_ended", status: "success" }) + "\n");
    // It takes none from the hook of a turn that failed or was stopped.
    if (status === "completed" && r.followup_message?.trim()) this.queue.push(r.followup_message);
    const next = this.queue.shift();
    if (next !== undefined) this.turn(next);
  }
}

async function harness(t: TestContext, over: Partial<Policy> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-editor-"))), cursor = join(root, ".cursor"), cwd = join(root, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(cursor);
  installCursorHook(cursor, nodeBin);
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, cursor: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over };
  // The terminals' chats that are open, by the same file as Cursor's own.
  const chats = join(cursor, "chats"), openChats = () => { try { return new Set(readdirSync(chats).flatMap((b) => readdirSync(join(chats, b)).filter((id) => existsSync(join(chats, b, id, "store.db-wal"))))); } catch { return new Set<string>(); } };
  const adapter = new CursorAdapter({ policy, db: join(root, "cursor.db"), stateDir: join(root, "state"), configDir: cursor, dataDir: cursor, grokHome: join(root, "grok"), log: () => {}, readCacheMs: 0, readModels: false, openChats, acceptanceTimeoutMs: 4000 * SLOW });
  const editor = new Editor(cursor, cwd);
  t.after(async () => { await adapter.close(); for (const c of editor.running) c.kill(); uninstallCursorHook(cursor); await until("the hooks to end", () => !editor.running.size); removeDir(root); });
  await adapter.start();
  return { adapter, editor, cursor, cwd, root };
}
/** A hook finds its chat in the Cursor folder it runs for, whatever this computer's own environment says. */
delete process.env.CURSOR_CONFIG_DIR; delete process.env.XDG_CONFIG_HOME;
const waits = (h: { cursor: string; editor: Editor }) => until("the chat to wait", () => existsSync(join(h.cursor, "10and2", "waiting", `${h.editor.id}.json`)));

test("a chat in the editor is listed as it goes, and takes words once it's done", async (t) => {
  const h = await harness(t), itemId = h.editor.id, follow = (message: string) => ({ kind: "follow_up", itemId, message }) as const;
  await h.editor.type("Fix the build");
  let [item] = await h.adapter.list();
  assert.equal(item?.id, itemId); assert.equal(item?.title, "Fix the build"); assert.equal(item?.group, "project"); assert.equal(item?.status, "running");
  await h.editor.finish("Fixed it."); await waits(h);
  [item] = await h.adapter.list();
  assert.equal(item?.status, "completed");
  assert.equal((await h.adapter.report(itemId)).text, "Fixed it.");
  assert.equal((await h.adapter.report(itemId, "setup")).text, "Fixed it.");
  assert.equal((await h.adapter.firstAsk(itemId))?.text, "Fix the build");
  assert.deepEqual(await h.adapter.execute(follow("And the \"docs\"\ntoo?"), "k1"), { ok: true });
  assert.deepEqual(h.editor.prompts, ["Fix the build", "And the \"docs\"\ntoo?"]);
  assert.equal((await h.adapter.list())[0]?.status, "running");
  assert.deepEqual(await h.adapter.execute(follow("And the \"docs\"\ntoo?"), "k1"), { ok: true });
  assert.equal(h.editor.prompts.length, 2, "the same key is never sent twice");
  // And again: Cursor's own limit on follow-ups in a row is lifted.
  await h.editor.finish("Docs too."); await waits(h);
  assert.deepEqual((await h.adapter.replies(itemId)).map((r) => [r.text, r.prompt]), [["Docs too.", "And the \"docs\"\ntoo?"], ["Fixed it.", "Fix the build"]]);
  await countsEarlier(h.adapter, itemId, 1);
  assert.equal(JSON.parse(readFileSync(join(h.cursor, "hooks.json"), "utf8")).hooks.stop[0].loop_limit, null);
});

test("what's typed in Cursor comes first: the hook that waited ends, having sent nothing", async (t) => {
  const h = await harness(t);
  await h.editor.type("One"); await h.editor.finish("Done one."); await waits(h);
  await h.editor.type("Two");
  await until("the hook to end", () => h.editor.running.size === 0);
  assert.equal(h.editor.dropped, 0); assert.deepEqual(h.editor.prompts, ["One", "Two"]);
  await h.editor.finish("", "aborted"); await waits(h);
  assert.equal((await h.adapter.list())[0]?.status, "cancelled");
  await h.editor.type("Three"); await h.editor.finish("", "error"); await waits(h);
  assert.equal((await h.adapter.list())[0]?.status, "failed");
});

test("words Cursor dropped aren't said to be sent", async (t) => {
  const h = await harness(t);
  let read!: () => void;
  h.editor.reading = new Promise((r) => { read = r; });
  await h.editor.type("One"); await h.editor.finish("Done one."); await waits(h);
  const sending = h.adapter.execute({ kind: "follow_up", itemId: h.editor.id, message: "From the car" }, "k1");
  // The person's own words land between the hook taking 10 & 2's and Cursor reading its answer.
  const log = join(h.cursor, "10and2", "chats", `${h.editor.id}.jsonl`);
  await until("the hook to take them", () => readFileSync(log, "utf8").includes('"sent"'));
  await h.editor.type("At the desk");
  read();
  const r = await sending;
  await until("Cursor to drop it", () => h.editor.dropped === 1);
  assert.ok(!h.editor.prompts.includes("From the car"));
  assert.equal(r.ok, false); assert.match((r as any).error, /moved on/);
});

test("words for a chat that's working go in as its turn ends, or are taken back", async (t) => {
  const h = await harness(t), follow = { kind: "follow_up", itemId: h.editor.id, message: "Then the docs" } as const;
  await h.editor.type("One");
  assert.equal(await h.adapter.check(follow), null);
  const sending = h.adapter.execute(follow, "k1"), left = join(h.cursor, "10and2", "outbox", `${h.editor.id}.json`);
  await until("them to be left", () => existsSync(left));
  await h.editor.finish("Done one.");
  assert.deepEqual(await sending, { ok: true });
  assert.deepEqual(h.editor.prompts, ["One", "Then the docs"]);
  // This turn outlasts the wait: nothing goes, then or later.
  const r = await h.adapter.execute({ ...follow, message: "Too late" }, "k2");
  assert.equal(r.ok, false); assert.match((r as any).error, /nothing was sent/); assert.ok(!(r as any).unknown);
  await h.editor.finish("Docs."); await waits(h);
  assert.deepEqual(h.editor.prompts, ["One", "Then the docs"]);
  // Left by a sender that died: past its time, it's never taken, nor in the way.
  await h.editor.type("Three");
  writeFileSync(left, JSON.stringify({ text: "Stale", until: Date.now() - 1 }));
  const next = h.adapter.execute({ ...follow, message: "Fresh" }, "k3");
  await until("it to be replaced", () => { try { return readFileSync(left, "utf8").includes("Fresh"); } catch { return false; } });
  await h.editor.finish("Three done.");
  assert.deepEqual(await next, { ok: true });
  assert.equal(h.editor.prompts.at(-1), "Fresh"); assert.ok(!h.editor.prompts.includes("Stale"));
});

test("background agents are left alone: nothing kept, nothing waiting", async (t) => {
  const h = await harness(t);
  assert.deepEqual(await h.editor.hook("stop", { status: "completed", is_background_agent: true }), {});
  assert.deepEqual(await h.adapter.list(), []);
  assert.ok(!existsSync(join(h.cursor, "10and2", "chats")));
});

test("a chat the hook no longer waits for can't be sent to; nor can any without the policy's leave, or in a hidden folder", async (t) => {
  const h = await harness(t), follow = { kind: "follow_up", itemId: h.editor.id, message: "x" } as const;
  await h.editor.type("One"); await h.editor.finish("Done."); await waits(h);
  for (const c of h.editor.running) c.kill();
  await h.editor.hook("sessionEnd");
  await until("it to be out of reach", async () => /can't reach that chat/.test(await h.adapter.check(follow) ?? ""));
  assert.match(h.adapter.refusals()[h.editor.id]!.follow_up!, /can't reach/);
  const no = await harness(t, { steer: false });
  await no.editor.type("One"); await no.editor.finish("Done."); await waits(no);
  assert.match(await no.adapter.check({ ...follow, itemId: no.editor.id }) ?? "", /doesn't let 10 & 2 send/);
  const hidden = await harness(t, { projects: ["/somewhere/else"] });
  await hidden.editor.type("One");
  assert.deepEqual(await hidden.adapter.list(), []);
});

test("the log and what waits are the user's alone", { skip: process.platform === "win32" }, async (t) => {
  const h = await harness(t), dir = join(h.cursor, "10and2");
  await h.editor.type("One"); await h.editor.finish("Done."); await waits(h);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const d of ["chats", "waiting"]) for (const f of readdirSync(join(dir, d))) assert.equal(statSync(join(dir, d, f)).mode & 0o077, 0, f);
  assert.equal(statSync(JSON.parse(readFileSync(join(dir, "waiting", `${h.editor.id}.json`), "utf8")).socket).mode & 0o077, 0);
});

test("installing keeps the user's own hooks, twice is once, and uninstalling leaves only theirs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-hooks-"));
  t.after(() => removeDir(dir));
  const own = { version: 1, hooks: { stop: [{ command: "./mine.sh" }], afterFileEdit: [{ command: "fmt" }] }, other: true };
  assert.equal(cursorHookStatus(dir), "missing");
  writeFileSync(join(dir, "dotfiles.json"), JSON.stringify(own)); symlinkSync(join(dir, "dotfiles.json"), join(dir, "hooks.json"));
  installCursorHook(dir); installCursorHook(dir);
  assert.equal(cursorHookStatus(dir), "installed");
  const set = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"));
  assert.equal(set.hooks.stop.length, 2); assert.deepEqual(set.hooks.stop[0], { command: "./mine.sh" }); assert.equal(set.other, true);
  assert.ok(lstatSync(join(dir, "hooks.json")).isSymbolicLink(), "a linked file stays linked");
  writeFileSync(join(dir, "10and2", "hook.mjs"), MARKER + "\nold");
  assert.equal(cursorHookStatus(dir), "outdated");
  installCursorHook(dir, join(dir, "old-node"));
  assert.equal(cursorHookStatus(dir), "outdated", "the Node it names is gone");
  uninstallCursorHook(dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")), own);
  assert.ok(!existsSync(join(dir, "10and2")));
  writeFileSync(join(dir, "hooks.json"), "{ // mine");
  assert.throws(() => installCursorHook(dir), /left it alone/);
  assert.equal(readFileSync(join(dir, "hooks.json"), "utf8"), "{ // mine");
});

test("a Windows folder is read from the path Cursor gives for it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-win-")), path = join(dir, "a.jsonl");
  t.after(() => removeDir(dir));
  writeFileSync(path, JSON.stringify({ e: "ask", at: new Date().toISOString(), gen: "1", text: "Hi", roots: ["/c:/work/app"] }) + "\n");
  const chat = new EditorChat("a", path); chat.read();
  assert.equal(chat.cwd, "c:/work/app");
});

test("a chat in a terminal takes words once it's done, as the user's next message", async (t) => {
  const h = await harness(t), term = new Terminal(h), itemId = term.id, follow = (message: string) => ({ kind: "follow_up", itemId, message }) as const;
  await term.type("Fix the build");
  assert.equal((await h.adapter.list())[0]?.status, "running");
  const over = term.finish("Fixed it."); await waits(h);
  const [item] = await h.adapter.list(), at = item!.lastRunAt;
  assert.equal(item!.id, itemId); assert.equal(item!.status, "completed", "though Cursor hasn't written that the turn ended");
  assert.equal((await h.adapter.report(itemId)).text, "Fixed it.");
  assert.deepEqual(await h.adapter.execute(follow("And the docs?"), "k1"), { ok: true });
  await over;
  assert.deepEqual(term.got, [[itemId, "Fix the build"], [itemId, "And the docs?"]]);
  assert.equal((await h.adapter.list())[0]?.status, "running");
  assert.deepEqual(h.adapter.personWrites(itemId).length, 1, "only what was typed counts as typed");
  assert.deepEqual(await h.adapter.execute(follow("And the docs?"), "k1"), { ok: true });
  assert.equal(term.got.length, 2, "the same key is never sent twice");
  // What's typed while the hook waits goes at once, and the reply heard before isn't new again.
  const second = term.finish("Docs too."); await waits(h);
  await term.type("Thanks"); await second;
  assert.deepEqual(term.got.at(-1), [itemId, "Thanks"]);
  assert.deepEqual((await h.adapter.replies(itemId)).map((r) => r.text), ["Docs too.", "Fixed it."]);
  assert.ok(at);
});

test("the reply of a terminal chat keeps its time when Cursor writes the turn's end later", async (t) => {
  const h = await harness(t), term = new Terminal(h);
  await term.type("One"); const over = term.finish("Done."); await waits(h);
  const before = (await h.adapter.list())[0]!.lastRunAt;
  await pause(1200);
  // As for a chat that others have pushed out of reach: its hook lets go, and Cursor writes the end.
  rmSync(join(h.cursor, "10and2", "waiting", `${term.id}.json`));
  await over;
  const [item] = await h.adapter.list();
  assert.equal(item!.status, "completed"); assert.equal(item!.lastRunAt, before);
});

test("words for a terminal chat that's working go in as its turn ends; a turn that was stopped takes none", async (t) => {
  const h = await harness(t), term = new Terminal(h), follow = { kind: "follow_up", itemId: term.id, message: "Then this" } as const, left = join(h.cursor, "10and2", "outbox", `${term.id}.json`);
  await term.type("One");
  assert.equal(await h.adapter.check(follow), null);
  const sending = h.adapter.execute(follow, "k1"); await until("them to be left", () => existsSync(left));
  await term.finish("Done.");
  assert.deepEqual(await sending, { ok: true });
  assert.deepEqual(term.got.map(([, text]) => text), ["One", "Then this"]);
  const late = h.adapter.execute({ ...follow, message: "And this" }, "k2"); await until("them to be left", () => existsSync(left));
  await term.finish("", "aborted");
  const r = await late;
  assert.equal(r.ok, false); assert.ok(!(r as any).unknown); assert.equal(term.got.length, 2);
  assert.ok(!existsSync(join(h.cursor, "10and2", "waiting", `${term.id}.json`)));
});

test("once the terminal shows another chat, nothing for the old one goes into it", async (t) => {
  const h = await harness(t), term = new Terminal(h), old = term.id;
  await term.type("One"); const over = term.finish("Done."); await waits(h);
  const w = JSON.parse(readFileSync(join(h.cursor, "10and2", "waiting", `${old}.json`), "utf8"));
  term.newChat();
  // At once, before the hook has looked again: straight to its socket, as a send already under way would.
  const { talk } = await import("../src/pi/bridge.ts");
  const r = await talk(w.socket, { id: "1", type: "user", token: w.token, text: "Stray" }, 4000);
  assert.ok(r === "unreachable" || (r as any).type === "error");
  await over;
  assert.deepEqual(term.got, [[old, "One"]]);
});

test("in a terminal, the hook lets Cursor go on with its own next turn", { skip: process.platform === "win32" && "a command's end can't be watched there" }, async (t) => {
  const h = await harness(t), term = new Terminal(h), waiting = () => existsSync(join(h.cursor, "10and2", "waiting", `${term.id}.json`));
  // A command it left running: the wait ends with it. This process stands for Cursor, as the hook's shell's parent.
  const job = spawn("sh", ["-c", "sleep 9; exit 0"]);
  // And one of the spare shells Cursor keeps, which comes to nothing.
  const spare = spawn("sh", ["-c", "read x; exit 0"]);
  t.after(() => { job.kill(); spare.kill(); });
  await term.type("One");
  const began = Date.now(), over = term.finish("Started it.", "completed", [{ command: "make", block_until_ms: 0 }]); await waits(h);
  await over;
  assert.ok(Date.now() - began < 15_000 * SLOW); assert.ok(!waiting());
  // Another hook's shell, which Cursor runs as this turn ends too, isn't one: it was taken for one, and nobody waited.
  await term.type("Again"); const other = spawn("sh", ["-c", "sleep 1; exit 0"]), gone = new Promise((r) => other.once("close", r)), again = term.finish("Again."); await waits(h);
  await gone; await pause(6500); spare.kill(); await pause(1500); assert.ok(waiting(), "still within reach");
  assert.deepEqual(await h.adapter.execute({ kind: "follow_up", itemId: term.id, message: "Hello" }, "k0"), { ok: true }); await again; await term.finish("Hi.", "aborted");
  // A goal or a background subagent can't be watched: no waiting, but words left for it still go.
  await term.type("Two"); term.line({ role: "assistant", message: { content: [{ type: "tool_use", name: "CreateGoal", input: {} }] } });
  await term.finish("Goal set."); assert.ok(!waiting());
  await term.type("Three");
  const sending = h.adapter.execute({ kind: "follow_up", itemId: term.id, message: "Also this" }, "k1");
  await until("them to be left", () => existsSync(join(h.cursor, "10and2", "outbox", `${term.id}.json`)));
  await term.finish("Three."); assert.deepEqual(await sending, { ok: true }); assert.equal(term.got.at(-1)![1], "Also this");
});

test("a terminal chat that runs with more access than this computer allows takes no words", async (t) => {
  const h = await harness(t), term = new Terminal(h), follow = { kind: "follow_up", itemId: term.id, message: "And the docs?" } as const;
  await term.type("Fix the build");
  const over = term.finish("Fixed it."); await waits(h);
  const db = new DatabaseSync(join(term.dir(), "store.db"));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  const set = (m: object) => { db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('0', ?)").run(Buffer.from(JSON.stringify(m)).toString("hex")); };
  for (const more of [{ isRunEverything: true }, { approvalMode: "unrestricted" }, { approvalMode: "auto-review" }]) {
    set(more);
    assert.match((await h.adapter.check(follow))!, /more access in Cursor/);
    assert.equal((await h.adapter.execute(follow, JSON.stringify(more))).ok, false);
  }
  assert.equal(term.got.length, 1);
  set({ approvalMode: "allowlist" }); db.close();
  assert.deepEqual(await h.adapter.execute(follow, "k1"), { ok: true });
  await over;
});
