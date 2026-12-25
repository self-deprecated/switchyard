// The Cursor editor's agent chats, through Cursor's own hooks (extensions/cursor/10and2.mjs; measured against Cursor
// 3.27): the hook keeps a private log of each chat, and waits once a chat has finished so words can go in as its next
// message. Cursor offers nothing else to other programs: its CLI can't open an editor chat, and its remote control is
// for its own phone app. So a chat is known from its first message after the hook is installed, one that's working takes
// nothing until it's done, and what it asks in the middle (a question, a permission) isn't seen.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { JsonLines, project, type Msg, type Projection } from "../acp/session.ts";
import { talk } from "../pi/bridge.ts";
import { pidState } from "../claude/registry.ts";
import { replaceFile } from "../util.ts";

/** The first line of 10 & 2's copy: a file without it is someone else's and is never replaced or removed. */
export const MARKER = "// 10and2 Cursor hook (installed by `10and2 cursor install`)";
const EVENTS = ["beforeSubmitPrompt", "afterAgentResponse", "stop", "sessionEnd"] as const;
/** Longer than the hook waits by itself (8 hours), in seconds. */
const TIMEOUT_S = 9 * 3600;

export const hookDir = (cursorDir: string) => join(cursorDir, "10and2");
const installedPath = (cursorDir: string) => join(hookDir(cursorDir), "hook.mjs");
const read = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } };
/** Writes a file whole or not at all, through a link to where it really is (a hooks.json kept in dotfiles). */
function write(path: string, text: string) {
  let real = path;
  try { real = realpathSync(path); } catch { /* new */ }
  const part = `${real}.${process.pid}.tmp`;
  writeFileSync(part, text, { mode: 0o600 });
  replaceFile(part, real);
}
/** The hook's source: beside the sources (src/cursor/ → extensions/cursor/) or beside the bundle (dist/). */
function hookSource(): string {
  const here = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url));
  const found = [join(here, "..", "..", "extensions", "cursor", "10and2.mjs"), join(here, "..", "extensions", "cursor", "10and2.mjs")].find((p) => existsSync(p));
  if (!found) throw new Error("10and2's Cursor hook is missing from this installation. Reinstalling 10and2 fixes that.");
  return readFileSync(found, "utf8");
}
const ours = (hook: any) => typeof hook?.command === "string" && /[/\\]10and2[/\\]hook\.mjs/.test(hook.command);
function settings(cursorDir: string): any {
  const text = read(join(cursorDir, "hooks.json"));
  if (text === null || !text.trim()) return { version: 1, hooks: {} };
  let set: any;
  try { set = JSON.parse(text); } catch { throw new Error("Cursor's hooks.json isn't valid JSON, so 10 & 2 left it alone."); }
  if (!set || typeof set !== "object" || Array.isArray(set) || (set.hooks !== undefined && (!set.hooks || typeof set.hooks !== "object" || Array.isArray(set.hooks)))) throw new Error("Cursor's hooks.json isn't laid out as Cursor describes, so 10 & 2 left it alone.");
  return set;
}
const without = (hooks: any) => Object.fromEntries(Object.entries(hooks ?? {}).flatMap(([k, v]) => {
  const left = Array.isArray(v) ? v.filter((x) => !ours(x)) : v;
  return Array.isArray(v) && v.length && !(left as unknown[]).length ? [] : [[k, left]];
}));

export type HookState = "missing" | "installed" | "outdated";
export function cursorHookStatus(cursorDir: string): HookState {
  const copy = read(installedPath(cursorDir));
  let set: any;
  try { set = settings(cursorDir); } catch { return "missing"; }
  const mine = EVENTS.map((e) => Array.isArray(set.hooks?.[e]) ? set.hooks[e].find(ours) : undefined), on = mine.filter(Boolean).length;
  // It names the Node that installed it, which an upgrade can remove.
  const runs = mine.every((h) => !h || existsSync(/^"([^"]+)"/.exec(h.command)?.[1] ?? ""));
  if (!copy?.startsWith(MARKER) || !on) return "missing";
  return copy === hookSource() && on === EVENTS.length && runs ? "installed" : "outdated";
}
/** Adds 10 & 2's hook beside whatever hooks are there. Cursor takes it up by itself. */
export function installCursorHook(cursorDir: string, node = process.execPath): void {
  const set = settings(cursorDir), path = installedPath(cursorDir), there = read(path);
  if (there !== null && !there.startsWith(MARKER)) throw new Error(`${path} isn't 10 & 2's, so it was left alone.`);
  mkdirSync(hookDir(cursorDir), { recursive: true, mode: 0o700 });
  write(path, hookSource());
  const hooks: Record<string, any> = without(set.hooks), command = `"${node}" "${path}"`;
  // No limit on follow-ups in a row: each is something the user said, not an agent talking to itself.
  for (const e of EVENTS) hooks[e] = [...(hooks[e] ?? []), { command, ...(e === "stop" ? { timeout: TIMEOUT_S, loop_limit: null } : { timeout: 10 }) }];
  write(join(cursorDir, "hooks.json"), JSON.stringify({ version: 1, ...set, hooks }, null, 2) + "\n");
}
export function uninstallCursorHook(cursorDir: string): void {
  if (read(join(cursorDir, "hooks.json")) !== null) {
    const set = settings(cursorDir);
    write(join(cursorDir, "hooks.json"), JSON.stringify({ ...set, hooks: without(set.hooks) }, null, 2) + "\n");
  }
  // The chats' logs and anything waiting go too.
  if (read(installedPath(cursorDir))?.startsWith(MARKER)) rmSync(hookDir(cursorDir), { recursive: true, force: true });
}

type Event = { e: string; at: string; gen: string | null; text?: string; roots?: unknown; status?: string };
type Waiting = { pid: number; socket: string; token: string };

export class EditorChat {
  readonly id: string;
  readonly path: string;
  private readonly lines: JsonLines;
  private events: Event[] = [];
  private cached: { msgs: Msg[]; projection: Projection } | null = null;
  constructor(id: string, path: string) { this.id = id; this.path = path; this.lines = new JsonLines(path); }
  read(): void {
    const { records, reset } = this.lines.read();
    if (reset) this.events = [];
    if (records.length || reset) this.cached = null;
    for (const r of records) if (typeof r?.e === "string" && Number.isFinite(Date.parse(r.at))) this.events.push(r);
  }
  /** Its folder: the first of the window's when it was last written in. */
  get cwd(): string | null {
    const roots = this.events.findLast((e) => e.e === "ask" && Array.isArray(e.roots) && e.roots.length > 0)?.roots as unknown[] | undefined;
    const root = typeof roots?.[0] === "string" ? roots[0] : null;
    // Cursor gives a Windows folder as a URI's path: /c:/work.
    return root && /^\/[A-Za-z]:/.test(root) ? root.slice(1) : root;
  }
  get updatedAt(): string { return this.events.at(-1)?.at ?? new Date(0).toISOString(); }
  get createdAt(): string { return this.events[0]?.at ?? this.updatedAt; }
  get closed(): boolean { return this.events.at(-1)?.e === "closed"; }
  /** A turn has started and its end hasn't been told. */
  get busy(): boolean { return this.events.findLastIndex((e) => e.e === "ask") > this.events.findLastIndex((e) => e.e === "end" || e.e === "closed"); }
  private view() {
    if (this.cached) return this.cached;
    const msgs: Msg[] = [];
    let said = false;
    this.events.forEach((e, i) => {
      const id = `${this.id}:${i}`, text = String(e.text ?? "").trim();
      if (e.e === "ask" && text) { msgs.push({ id, at: e.at, k: "u", text }); said = false; }
      // Several replies in one turn: the last is what it came to.
      else if (e.e === "said" && text) { msgs.push({ id, at: e.at, k: "a", text, final: true }); said = true; }
      else if (e.e === "end" && e.status !== "completed") msgs.push({ id, at: e.at, k: "e", cancelled: e.status === "aborted" });
      else if (e.e === "end" && !said && msgs.length) msgs.push({ id, at: e.at, k: "a", text: "", final: true });
    });
    return this.cached = { msgs, projection: project(msgs) };
  }
  get projection(): Projection { return this.view().projection; }
  get asks(): string[] { return this.view().msgs.flatMap((m) => m.k === "u" ? [m.text] : []); }
}

export type Sent = "ok" | "unknown" | "moved on" | "unreachable";

export class CursorEditor {
  readonly dir: string;
  private readonly chats = new Map<string, EditorChat>();
  constructor(cursorDir: string) { this.dir = hookDir(cursorDir); }
  /** Folders whose changes mean the chats should be read again. */
  dirs(): string[] { return [join(this.dir, "chats"), join(this.dir, "waiting")]; }
  scan(sinceMs: number, only?: string): EditorChat[] {
    let files: string[];
    try { files = readdirSync(join(this.dir, "chats")).filter((f) => f.endsWith(".jsonl") && (!only || f === `${only}.jsonl`)); } catch { files = []; }
    const seen = new Set<string>();
    for (const f of files) {
      const id = f.slice(0, -6), path = join(this.dir, "chats", f);
      try { if (statSync(path).mtimeMs < sinceMs) continue; } catch { continue; }
      seen.add(id);
      if (!this.chats.has(id)) this.chats.set(id, new EditorChat(id, path));
      this.chats.get(id)!.read();
    }
    for (const id of this.chats.keys()) if (!seen.has(id)) this.chats.delete(id);
    return [...this.chats.values()];
  }
  private waiting(id: string): Waiting | null {
    try {
      const w = JSON.parse(readFileSync(join(this.dir, "waiting", `${id}.json`), "utf8"));
      return Number.isInteger(w?.pid) && typeof w.socket === "string" && typeof w.token === "string" && pidState(w.pid, null) !== "dead" ? w : null;
    } catch { return null; }
  }
  reachable(id: string): boolean { return this.waiting(id) !== null; }
  /** Sends words as the chat's next message. It counts once Cursor's own prompt hook has told of them. */
  async send(chat: EditorChat, words: string, timeoutMs: number): Promise<Sent> {
    const w = this.waiting(chat.id);
    if (!w) return "unreachable";
    chat.read();
    const before = chat.asks.length, end = Date.now() + timeoutMs;
    const r = await talk(w.socket, { id: randomUUID(), type: "user", token: w.token, text: words }, Math.min(timeoutMs, 10_000));
    if (r === "unreachable") return "unreachable";
    if (r !== "silent" && r?.type !== "ack") return "moved on";
    while (Date.now() < end) {
      chat.read();
      const asks = chat.asks.slice(before);
      if (asks.includes(words.trim())) return "ok";
      // Cursor drops it when something newer was typed there first.
      if (asks.length) return "moved on";
      await new Promise((r) => setTimeout(r, 50));
    }
    return "unknown";
  }
}
