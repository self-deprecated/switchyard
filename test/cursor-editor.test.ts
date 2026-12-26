// The Cursor editor's chats: 10 & 2's real hook, installed and run as Cursor runs it by a stand-in for the editor, which
// (as Cursor 3.27 does) sends a stop hook's follow-up as the next message unless something newer was typed.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/cursor/adapter.ts";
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

async function harness(t: TestContext, over: Partial<Policy> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-editor-"))), cursor = join(root, ".cursor"), cwd = join(root, "project");
  mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(cursor);
  installCursorHook(cursor, nodeBin);
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [cwd], actions: ["follow_up", "settle", "snooze", "archive"], maxRuntimeMode: "approval-required",
    claude: false, t3: false, codex: false, opencode: false, pi: false, cursor: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...over };
  const adapter = new CursorAdapter({ policy, db: join(root, "cursor.db"), stateDir: join(root, "state"), configDir: cursor, dataDir: cursor, log: () => {}, readCacheMs: 0, readModels: false, openChats: () => new Set(), acceptanceTimeoutMs: 4000 * SLOW });
  const editor = new Editor(cursor, cwd);
  t.after(async () => { await adapter.close(); for (const c of editor.running) c.kill(); uninstallCursorHook(cursor); await until("the hooks to end", () => !editor.running.size); removeDir(root); });
  await adapter.start();
  return { adapter, editor, cursor, cwd, root };
}
const waits = (h: { cursor: string; editor: Editor }) => until("the chat to wait", () => existsSync(join(h.cursor, "10and2", "waiting", `${h.editor.id}.json`)));

test("a chat in the editor is listed as it goes, and takes words once it's done", async (t) => {
  const h = await harness(t), itemId = h.editor.id, follow = (message: string) => ({ kind: "follow_up", itemId, message }) as const;
  await h.editor.type("Fix the build");
  let [item] = await h.adapter.list();
  assert.equal(item?.id, itemId); assert.equal(item?.title, "Fix the build"); assert.equal(item?.group, "project"); assert.equal(item?.status, "running");
  assert.match(await h.adapter.check(follow("x")) ?? "", /still working in Cursor/);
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

test("Cursor's CLI and background agents are left alone: nothing kept, nothing waiting", async (t) => {
  const h = await harness(t);
  h.editor.version = "2026.12.15-99da7c2";
  await h.editor.type("From the CLI");
  assert.deepEqual(await h.editor.hook("stop", { status: "completed" }), {});
  h.editor.version = "3.27.22";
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
