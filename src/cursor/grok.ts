// Grok Build's sessions on disk (measured on 2.0.31), read without starting it: one folder each, `sessions/<id>/` in a store
// (host.ts `storeRoots`), with `meta.json` (folder, title, times) and the conversation in `session.sqlite`. Cursor became Grok
// Build on 30 November 2026. An old Cursor chat it goes on with is copied here under the same id.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { project, type Msg, type Projection } from "../acp/session.ts";
import { sessionId } from "../claude/registry.ts";
import type { RuntimeMode } from "../policy.ts";
import { digestOf, newest, type Write } from "../typed.ts";
import { stampOf, statOf, unchanged, type Stamp } from "../work.ts";
import { execFileCommand } from "../command.ts";
import { Reader, type Turn } from "./conversation.ts";
import { storeRoots } from "./host.ts";
import type { CodingModel } from "../contract.ts";

/** A time as it's told; one that isn't a time is the first there was. */
const iso = (ms: number) => { const d = new Date(ms); return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString(); };

export class GrokChat {
  readonly id: string;
  /** Its store, and its own folder there. */
  readonly root: string;
  readonly dir: string;
  cwd: string | null = null;
  title: string | null = null;
  archived = false;
  createdAt = iso(0);
  updatedAt = iso(0);
  turns: Turn[] = [];
  seen: Stamp | null = null;
  private readonly reader: Reader;
  private cached: Projection | null = null;
  constructor(id: string, root: string) { this.id = id; this.root = root; this.dir = join(root, "sessions", id); this.reader = new Reader(join(this.dir, "session.sqlite")); }
  private stamp() { return stampOf(...["meta.json", "session.sqlite", "session.sqlite-wal"].map((f) => statOf(this.dir + sep + f))); }
  unchanged(): boolean { return this.seen !== null && unchanged(this.seen, this.stamp()); }
  read(): void {
    const stamp = this.stamp();
    this.seen = null; this.cached = null;
    let m: any;
    try { m = JSON.parse(readFileSync(join(this.dir, "meta.json"), "utf8")); } catch { return; }
    this.cwd = typeof m?.workspacePaths?.[0] === "string" ? m.workspacePaths[0] : null;
    this.title = typeof m?.title === "string" && m.title.trim() ? m.title.trim() : null;
    this.archived = m?.isArchived === true;
    if (Number.isFinite(m?.createdAtMs)) this.createdAt = iso(m.createdAtMs);
    // The desktop app leaves it out.
    this.updatedAt = iso(Number.isFinite(m?.updatedAtMs) ? m.updatedAtMs : Math.floor(statOf(join(this.dir, "meta.json"))?.mtimeMs ?? Date.parse(this.createdAt)));
    const c = this.reader.read();
    if (!c) return;
    this.turns = c.turns; this.seen = stamp;
  }
  /** How it stands and each finished turn's reply. A turn cut off when Grok was closed has no end, and isn't one that failed. */
  get projection(): Projection {
    if (this.cached) return this.cached;
    const msgs: Msg[] = [];
    this.turns.forEach((t, i) => {
      const at = iso(t.ask?.at ?? t.run?.started ?? Date.parse(this.createdAt)), id = t.ask?.id || `${this.id}:${i}`, end = iso(t.run?.ended ?? Date.parse(at)), later = i < this.turns.length - 1;
      if (t.ask?.text.trim()) msgs.push({ id, at, k: "u", text: t.ask.text });
      if (t.run?.status === "failed" || t.run?.status === "cancelled") msgs.push({ id: `${id}:end`, at: end, k: "e", cancelled: t.run.status === "cancelled" });
      else if (t.run?.status === "completed" || later) msgs.push({ id: `${id}:reply`, at: end, k: "a", text: t.text, final: true });
      else msgs.push({ id: `${id}:note`, at, k: "a", text: t.text, final: false });
    });
    return this.cached = project(msgs);
  }
  /** Whether it holds these words as asked since `at`. */
  asked(words: string, at: number): boolean { return this.turns.some((t) => t.ask?.at && t.ask.at >= at && t.ask.text.trim() === words); }
  get writes(): Write[] {
    // From this computer or a phone paired with it (`/remote`): which isn't said.
    return newest(this.turns.flatMap((t, i) => t.ask?.typed && t.ask.at && t.ask.text.trim() ? [{ at: iso(t.ask.at), digest: digestOf(t.ask.text), desk: false, ...(i === 0 ? { first: true } : {}) }] : []));
  }
}

export class GrokStore {
  private readonly home: string;
  private readonly chats = new Map<string, GrokChat>();
  constructor(home: string) { this.home = home; }
  get(id: string): GrokChat | undefined { return this.chats.get(id); }
  /** Where an id's session is or would be made. */
  chat(id: string): GrokChat { return this.chats.get(id) ?? new GrokChat(id, join(this.home, "agent-host")); }
  dirs(): string[] { return storeRoots(this.home).flatMap((r) => [r, join(r, "sessions")]); }
  /** Those written since `sinceMs`, and those in `also`; one kept in two stores is the newest. `look`: only what changed is read. */
  scan(sinceMs: number, also: (id: string) => boolean, look = false, only?: string): GrokChat[] {
    const at = new Map<string, { root: string; mtime: number }>();
    for (const root of storeRoots(this.home)) {
      let ids: string[];
      try { ids = only ? [only] : readdirSync(join(root, "sessions")); } catch { continue; }
      const base = join(root, "sessions") + sep;
      for (const id of ids) {
        if (!sessionId(id)) continue;
        let mtime: number;
        try { mtime = statSync(`${base}${id}${sep}meta.json`).mtimeMs; } catch { continue; }
        if ((mtime >= sinceMs || also(id)) && mtime >= (at.get(id)?.mtime ?? 0)) at.set(id, { root, mtime });
      }
    }
    for (const id of this.chats.keys()) if (!at.has(id)) this.chats.delete(id);
    for (const [id, { root }] of at) {
      let chat = this.chats.get(id);
      if (chat?.root !== root) { chat = new GrokChat(id, root); this.chats.set(id, chat); }
      if (!look || !chat.unchanged()) chat.read();
    }
    return [...this.chats.values()];
  }
}

/**
 * One turn without a window, the words on stdin. Grok itself refuses what needs approval there. Its "default" still runs
 * commands it sandboxes, so with the least access they're refused too, and edits by a rule as well, as the turn then goes on
 * and says so where Grok would end it. It refuses edits in "acceptEdits" unless a rule allows them, here in the session's
 * folder alone. `resume`: go on with session `id`, else make it.
 */
export function grokArgs(o: { id: string; resume: boolean; mode: RuntimeMode; plan?: boolean; model?: string }): string[] {
  const mode = o.plan ? ["plan"] : o.mode === "full-access" ? ["bypassPermissions"] : o.mode === "auto" ? ["auto"] : o.mode === "auto-accept-edits" ? ["acceptEdits", "--allow", "Edit(./**)"] : ["default"];
  return ["-p", "--output-format", "stream-json", o.resume ? "--resume" : "--session-id", o.id, "--permission-mode", ...mode, ...(o.mode === "approval-required" ? ["--deny", "Bash", ...(o.plan ? [] : ["--deny", "Edit"])] : []), ...(o.model ? ["--model", o.model] : [])];
}
/**
 * What a turn that's a message's own may use, by the ids Grok gives its tools (it refuses a name it doesn't know): to look,
 * ask and plan, and to edit where that's allowed. None for more: all it has.
 */
export function toolsFor(most: RuntimeMode): string[] | undefined {
  const look = ["read", "grep", "glob", "ls", "read_lints", "sem_search", "ask_question", "update_todos", "read_todos", "create_plan"], edit = ["edit", "delete"];
  return most === "approval-required" || most === "auto-accept-edits" ? [...look, ...(most === "auto-accept-edits" ? edit : [])].map((t) => `${t}_tool_call`) : undefined;
}
/** The most a session's own window starts with (`[ui] permission_mode`), so going on with it unseen never has more. Unset, Grok's is "auto". */
export function grokMode(home: string): RuntimeMode {
  let text = "";
  try { text = readFileSync(join(home, "config.toml"), "utf8"); } catch { /* its default */ }
  let table = "", set: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s*\[+\s*([^\]]+?)\s*\]/.exec(line);
    if (head) { table = head[1]!.replace(/["'\s]/g, ""); continue; }
    const m = /^\s*([\w."'\s-]+?)\s*=\s*(.*)$/.exec(line), key = m?.[1]!.replace(/["'\s]/g, ""), full = key && (table ? `${table}.${key}` : key);
    if (full === "ui.permission_mode") set = /^["']([\w-]+)["']/.exec(m![2]!)?.[1] ?? "unread";
    // `ui = { … }`
    else if (full === "ui" && /permission_mode/.test(m![2]!)) set = "unread";
  }
  set = set?.toLowerCase().replace(/[-_]/g, "") ?? "auto";
  return ["alwaysapprove", "bypasspermissions", "yolo"].includes(set) ? "full-access" : set === "auto" ? "auto" : set === "acceptedits" ? "auto-accept-edits" : "approval-required";
}

const run = (command: string[], args: string[], env: NodeJS.ProcessEnv) => new Promise<string>((resolve, reject) => {
  const [bin, ...prefix] = command as [string, ...string[]];
  execFileCommand(bin, [...prefix, ...args], { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (e, out) => e ? reject(e) : resolve(out));
});
/** Whether a command is Grok Build with Cursor's agent in it (2.0 on), not xAI's earlier `grok`, which keeps sessions otherwise. */
export const isGrok = async (command: string[], env: NodeJS.ProcessEnv) => /^grok (?:[2-9]|\d\d+)\.\d+\.\d+/m.test(await run(command, ["--version"], env).catch(() => ""));
/** `grok models`' list: `* <id>` or `- <id>` lines under "Available models:". */
export function parseGrokModels(text: string): CodingModel[] {
  const at = text.indexOf("Available models:");
  return at < 0 ? [] : text.slice(at).split("\n").slice(1).flatMap((l) => { const m = /^\s+[*-]\s+([\w.:/[\]=,-]{1,200})(?:\s+-\s+(.+?))?\s*(?:\(default\))?\s*$/.exec(l); return m ? [{ id: m[1]!, name: m[2] ?? m[1]! }] : []; });
}
export const grokModels = async (command: string[], env: NodeJS.ProcessEnv) => parseGrokModels(await run(command, ["models"], env));
