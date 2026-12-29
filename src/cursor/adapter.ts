// Cursor's CLI agent (`cursor-agent`, measured on 2026.12.23) as a work system. Its chats are read from their own files
// (chat.ts): `meta.json` for where and when, the transcript for what was said. A chat a Cursor process has open (its
// `store.db` held by `cursor-agent`, open.ts) is reached through 10 & 2's hook, if it's installed (editor.ts): as its next
// message once it's done, or as the turn it's on ends. A chat nothing has open is continued, and new work started, by a
// detached `cursor-agent -p --resume <id>` of 10 & 2's own, within this computer's ceiling. Settle, snooze and archive are
// kept here (cursor.db), as Cursor has none. The Cursor editor's own chats are listed and reached by the same hook.
import { watch, existsSync, readdirSync, statSync, mkdirSync, openSync, closeSync, unlinkSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Action, Adapter, CodingModel, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, ceilingFor, ceilingRefusal, registeredPlaces, steers, visible, withinCeiling } from "../policy.ts";
import type { Policy, ProjectCheck, RuntimeMode } from "../policy.ts";
import { isOverlay, Store } from "../claude/store.ts";
import { pidState, procStart, sessionId } from "../claude/registry.ts";
import { spawnCommand } from "../command.ts";
import type { ThreadDocContext } from "../documents.ts";
import type { Write } from "../typed.ts";
import { addWorktree, earlierThan, finished, firstAsk, folderOf, gitRoot, isThere, lastActive, seenFolders, Soon, whenEnded, type Held, type Stamp } from "../work.ts";
import { CursorChat, PROMPT_CHARS } from "./chat.ts";
import { bucketOf, cursorConfigDir, cursorDataDir } from "./paths.ts";
import { chatOpen, openChats } from "./open.ts";
import { chatSettings, createChat, cursorRelease, listModels, REFUSES, refusingPlugin, runArgs } from "./cli.ts";
import { CursorEditor, cursorHookStatus, type EditorChat } from "./editor.ts";

export type Options = {
  policy: Policy; db: string; stateDir: string; log: (m: string) => void; now?: () => number;
  /** A one-shot call's session: no other chat is read (adapters.ts `AdapterOptions`). */
  only?: string;
  /** Cursor's config folder (chats) and data folder (transcripts); both ~/.cursor unless moved. */
  configDir?: string;
  dataDir?: string;
  /** How Cursor's CLI is run: `cursor-agent` on PATH, or a program and its first arguments (tests). */
  cursorCommand?: string[];
  /** How long inactive chats remain in the briefing. Open ones are always included. */
  days?: number;
  /** The bounded wait for evidence a message arrived; never causes a resend. */
  acceptanceTimeoutMs?: number;
  /** How old a scan reads may reuse (1 s). Tests use 0. */
  readCacheMs?: number;
  /** Which chats a process has open (tests replace it). */
  openChats?: (chatsDir: string) => Set<string>;
  /** Whether the models are read (`cursor-agent models` asks Cursor's servers). On by default. */
  readModels?: boolean;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const UNKNOWN: Receipt = { ok: false, unknown: true, error: "I can't tell whether Cursor received that. 10 & 2 won't send it again." };
const OPEN = "It's open in Cursor, where 10 & 2 can't reach it now. Say it there, or close it there and ask again. With 10 & 2's Cursor hook, a chat opened after that takes messages.";
const NOT_CURSOR = "`cursor-agent` on this machine is now the Grok Build CLI, which 10 & 2 can't run yet. `cursor-agent update --channel cursor` goes back to Cursor's.";
const NOT_STARTED = "10 & 2 couldn't start Cursor's CLI (cursor-agent) on this machine. Check that `cursor-agent` is installed and on PATH.";
const TOO_OLD = `Before ${REFUSES}, 10 & 2 can't be sure Cursor refuses edits that need approval, as this computer's settings ask. Update it (cursor-agent update), or raise \`maxRuntimeMode\` to \`auto-accept-edits\` in its policy file.`;
const MODELS_MS = 6 * 3600_000;

/** `seen`: which read of the chat it was made from (`CursorChat.seen`). */
type Row = { chat: CursorChat; seen: Stamp | null; /** What the hook had told of it. */ told: string | null; editor?: undefined; cwd: string; open: boolean; item: WorkItem } | { chat?: undefined; editor: EditorChat; cwd: string; open: boolean; item: WorkItem };
const WORKING = "It's still working in Cursor, which takes a message only as its turn ends, so nothing was sent. Ask again then, or say it there.";
const BEYOND = "That chat runs with more access in Cursor than this computer's `maxRuntimeMode` allows, so nothing was sent.";
const NO_STEER = "It's open in Cursor, and this computer doesn't let 10 & 2 send to open chats.";
const UNREACHED = "10 & 2 can't reach that chat in Cursor now. Say something in it there first.";
/** The replies and asks a chat holds, whichever way it was read. */
const projectionOf = (r: Row) => (r.editor ?? r.chat).projection;

/** Cursor's own permission settings for a run, from the most a run may have here: `--force` runs every command, `--auto-review` lets Cursor's classifier run safe ones, and its default runs edits in the folder and allowlisted commands. Below that, 10 & 2's own plugin refuses whatever needs approval (`refusingPlugin`, in the folder `refuse` gives). */
export function modeFlags(mode: RuntimeMode, refuse: () => string): string[] {
  if (mode === "full-access") return ["--force"];
  if (mode === "auto") return ["--auto-review"];
  if (mode === "auto-accept-edits") return [];
  return ["--plugin-dir", refuse()];
}

export class CursorAdapter implements Adapter {
  readonly name = "cursor";
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly configDir: string;
  readonly dataDir: string;
  private readonly opts: Options;
  private readonly store: Store;
  private readonly now: () => number;
  private loaded = false;
  private closed = false;
  private closing = false;
  private shutdown: Promise<void> | null = null;
  private chats = new Map<string, CursorChat>();
  private readonly editor: CursorEditor;
  private rows = new Map<string, Row>();
  private roots = new Map<string, string>();
  private keys = new Map<string, string>();
  private watchers = new Map<string, FSWatcher>();
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private rescan: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private modelsTimer: NodeJS.Timeout | null = null;
  private writes = new Set<Promise<Receipt>>();
  private models: CodingModel[] = [];
  private scannedAt = 0;
  /** 10 & 2's own records as the rows were last made from them (`Store.version`). */
  private records = "";

  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now;
    this.configDir = resolve(opts.configDir ?? cursorConfigDir());
    this.dataDir = resolve(opts.dataDir ?? cursorDataDir());
    this.editor = new CursorEditor(this.dataDir);
    this.store = new Store(opts.db);
  }
  private get chatsDir() { return join(this.configDir, "chats"); }
  private get command() { return this.opts.cursorCommand ?? ["cursor-agent"]; }
  /** Cursor's environment, naming its folders when they aren't its defaults. */
  private childEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (this.configDir !== resolve(cursorConfigDir(process.env))) env.CURSOR_CONFIG_DIR = this.configDir;
    if (this.dataDir !== resolve(cursorDataDir(process.env))) env.CURSOR_DATA_DIR = this.dataDir;
    return env;
  }

  async start(): Promise<void> {
    if (this.closed || this.closing) throw new Error("Cursor adapter is closed");
    if (this.loaded) return;
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    for (const run of this.store.runs()) if (run.pid === null) this.store.ended(run.sessionId);
    for (const name of readdirSync(this.opts.stateDir)) {
      if (!/^[a-f0-9]{24}\.(?:out|err)\.log$/.test(name)) continue;
      const path = join(this.opts.stateDir, name);
      try { if (statSync(path).mtimeMs < this.now() - 7 * 86_400_000) unlinkSync(path); } catch { /* pruned next time */ }
    }
    this.scan(); this.loaded = true;
    this.rescan = setInterval(() => this.safeScan(), 30_000); this.rescan.unref();
    if (this.opts.readModels !== false) {
      void this.readModels();
      this.modelsTimer = setInterval(() => void this.readModels(), MODELS_MS); this.modelsTimer.unref();
    }
  }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && !this.closed && !this.closing && !!this.opts.policy.cursor && (existsSync(this.chatsDir) || this.roots.size > 0 || cursorHookStatus(this.dataDir) !== "missing"); }

  /** What `cursor-agent models` offers: Cursor's servers say, for the signed-in account. */
  private async readModels(): Promise<void> {
    try {
      const models = await listModels(this.command, this.childEnv());
      if (!this.closed && JSON.stringify(models) !== JSON.stringify(this.models)) { this.models = models; this.notifyAll(); }
    } catch (e) { this.opts.log(`cursor: couldn't read Cursor's models (${(e as Error).message}); new work starts on its own`); }
  }
  private notifyAll() { const ids = [...this.rows.keys()]; for (const l of this.listeners) l(ids, false); }

  private schedule = () => {
    if (this.closed || this.closing || this.debounce) return;
    this.debounce = setTimeout(() => { this.debounce = null; this.safeScan(true); }, 250); this.debounce.unref();
  };
  private fresh() { if (Date.now() - this.scannedAt >= (this.opts.readCacheMs ?? 1000)) this.scan(true); }
  private safeScan(look = false) { if (!this.closed) { try { this.scan(look); } catch { this.opts.log("cursor: local scan failed; will retry"); } } }

  /**
   * `look`, for reads and file events: the same scan, but a chat whose files haven't changed isn't read again, nor its row
   * made again while all else it's made from is as it was. A computer can keep thousands, and a running one writes many
   * times a second. What sends, stops or starts anything, and the rescan every 30 s, read everything.
   */
  private scan(look = false): void {
    if (this.closed) return;
    this.scannedAt = Date.now();
    const policy = this.opts.policy; this.dropEnded();
    const runs = new Set(this.store.runs().map((r) => r.sessionId)), records = this.store.version(), folders = seenFolders(policy);
    // A one-shot call (`only`) never looks twice: it reads its one chat whenever it's asked.
    const { only } = this.opts, prior = this.rows; look &&= !only;
    const kept = look && records === this.records ? prior : null;
    const open = this.opts.openChats?.(this.chatsDir) ?? openChats(this.chatsDir, undefined, only);
    const cutoff = this.cutoff();
    const wanted = new Set<string>([this.configDir, this.chatsDir]);
    const seen = new Set<string>();
    let buckets: string[] = [];
    try { buckets = readdirSync(this.chatsDir); } catch { /* no chats yet */ }
    for (const b of buckets) {
      const bucket = join(this.chatsDir, b);
      let ids: string[];
      try { ids = readdirSync(bucket); } catch { continue; }
      wanted.add(bucket);
      for (const id of ids) {
        if (!sessionId(id) || (only && id !== only)) continue;
        // Added up by hand: with thousands of chats, `join` takes as long as looking at them.
        const dir = bucket + sep + id, ours = runs.has(id);
        try { if (statSync(`${dir}${sep}meta.json`).mtimeMs < cutoff && !open.has(id) && !ours) continue; } catch { if (!ours) continue; }
        let chat = this.chats.get(id);
        if (!chat || chat.dir !== dir) { chat = new CursorChat(id, dir); this.chats.set(id, chat); }
        if (!look || !chat.unchanged()) chat.read(this.dataDir);
        seen.add(id);
      }
    }
    for (const id of this.chats.keys()) if (!seen.has(id)) this.chats.delete(id);
    const next = new Map<string, Row>(), hooked = policy.cursor ? this.editor.scan(cutoff, only) : [];
    for (const [id, chat] of this.chats) {
      const row = this.rowOf(chat, open.has(id), runs.has(id), cutoff, folders, kept?.get(id));
      if (!row) continue;
      next.set(id, row);
      // Its folder: Cursor rewrites meta.json there as the chat changes, and its WAL comes and goes as it's opened.
      wanted.add(chat.dir);
    }
    for (const chat of hooked) {
      const row = chat.cli || next.has(chat.id) ? null : this.editorRow(chat, folders);
      if (row) next.set(chat.id, row);
    }
    for (const dir of this.editor.dirs()) if (existsSync(dir)) wanted.add(dir);
    this.rows = next; this.records = records;
    this.refreshPlaces(folders);
    if (!this.closing) this.watchPaths(wanted);
    this.announce([...next].filter(([id, row]) => prior.get(id) !== row), [...this.keys.keys()].filter((id) => !next.has(id)));
  }
  private cutoff() { return this.now() - (this.opts.days ?? 14) * 86_400_000; }
  private dropEnded() { for (const run of this.store.runs()) if (run.pid && pidState(run.pid, run.procStart) === "dead") this.store.ended(run.sessionId, run.pid); }
  /**
   * Before an action that sends nothing (`isOverlay`): what a full scan would say of its chat, from a look at that one, or
   * at everything when it isn't listed or that can't tell. The others are looked at once after, however many actions come
   * in a row.
   */
  private lookAt(id: string) {
    let told = false;
    try { told = this.one(id); } catch { /* The look at everything says what still fails. */ }
    if (!told) this.scan(true);
    this.schedule();
  }
  /**
   * A chat whose run of 10 & 2's own has just ended is looked at by itself, and its turn's end told well before the next look
   * at everything. Nothing else is: a chat open in Cursor may be between two writes, or about to take a message queued in
   * it, which that look, still due, tells of whole.
   */
  private soon = new Soon((id, records) => { if (!this.closed && !this.closing) this.one(id, records ?? this.records); });
  /** 10 & 2's run of a chat has ended. */
  private over(id: string, pid: number) {
    this.soon.add(id, this.store.after(this.records, () => this.store.ended(id, pid)));
    this.schedule();
  }
  /**
   * Looks at one listed chat alone, and makes its row again if anything it's made from has changed; false when it can't.
   * `early`: and nothing is changed or told but that its turn is over; the records it may be made from, if all that was
   * written to them since is that its run ended.
   */
  private one(id: string, early?: string): boolean {
    this.dropEnded();
    const was = this.rows.get(id), cutoff = this.cutoff(), folders = seenFolders(this.opts.policy), records = this.store.version();
    if (!was || !this.opts.policy.cursor || (records !== this.records && records !== early)) return false;
    let row: Row | null;
    if (was.editor) {
      if (statSync(was.editor.path).mtimeMs < cutoff) return false;
      was.editor.read(); row = this.editorRow(was.editor, folders);
    } else {
      const { chat } = was, held = this.held(chat), ours = !!this.store.run(id);
      if (statSync(join(chat.dir, "meta.json")).mtimeMs < cutoff && !held && !ours) return false;
      if (!chat.unchanged()) chat.read(this.dataDir);
      this.editor.get(id)?.read();
      row = this.rowOf(chat, held, ours, cutoff, folders, early === undefined ? was : undefined);
    }
    if (!row || (early !== undefined && (row.open || !finished(row.item)))) return false;
    this.rows.set(id, row); this.records = records; this.announce([[id, row]]);
    return true;
  }
  /** Just after such an action was written: its chat's row and notice, as a full scan would have them. */
  private written(id: string) {
    const was = this.rows.get(id)!, folders = seenFolders(this.opts.policy);
    const row = was.editor ? this.editorRow(was.editor, folders) : this.rowOf(was.chat, this.held(was.chat), !!this.store.run(id), this.cutoff(), folders);
    if (row) this.rows.set(id, row); else { this.rows.delete(id); this.refreshPlaces(folders); }
    this.announce(row ? [[id, row]] : [], row ? [] : [id]);
  }
  private held(chat: CursorChat) { return this.opts.openChats?.(this.chatsDir).has(chat.id) ?? chatOpen(chat.dir); }
  /** A CLI chat's row, or null for one 10 & 2 doesn't list. `held`: a Cursor has it open; `ours`: 10 & 2 runs it. `was`: the one it had, kept while all it's made from is as it was. */
  private rowOf(chat: CursorChat, held: boolean, ours: boolean, cutoff: number, folders: ReturnType<typeof seenFolders>, was?: Row): Row | null {
    const { id, meta: m } = chat, cwd = m?.cwd;
    const log = this.editor.get(id), told = log ? `${log.finishedAt} ${log.busy}` : null;
    // A subagent's chat belongs to its parent's turn; one with nothing said yet isn't work.
    if (!this.opts.policy.cursor || !m || m.isSubagent || !cwd || !folders(cwd)) return null;
    if (was?.chat && was.chat === chat && was.seen === chat.seen && chat.seen && was.told === told && !ours && was.open === held && was.item.group === folders(cwd)!.group
      && !(was.item.snoozedUntil && Date.parse(was.item.snoozedUntil) <= this.now()) && Date.parse(was.item.updatedAt) >= cutoff) return was;
    // The chat is filed under its folder's hash: one filed elsewhere isn't where its meta says.
    if (basename(join(chat.dir, "..")) !== bucketOf(cwd)) return null;
    const overlay = this.store.overlay(id);
    if (overlay.archived) return null;
    chat.hook(log?.finishedAt ?? null);
    const run = ours ? this.store.run(id) : undefined, p = chat.projection;
    if (!m.hasConversation && !run && !held) return null;
    const updatedAt = new Date(m.updatedAtMs ?? m.createdAtMs).toISOString();
    if (!held && !run && Date.parse(updatedAt) < cutoff) return null;
    const lastRunAt = p.status === "completed" || p.status === "failed" || p.status === "cancelled" ? p.ranAt : null;
    const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
    const running = (held || !!run?.pid) && p.open;
    const title = m.title ?? (chat.first ? shortTitle(chat.first) : null) ?? `a Cursor chat in ${folders(cwd)!.group}`;
    const item: WorkItem = {
      id, title, group: folders(cwd)!.group, status: running ? "running" : p.open ? "idle" : p.status,
      updatedAt, settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: false, questionId: null, lastRunAt, wroteAt: p.prompt ? updatedAt : null, createdAt: new Date(m.createdAtMs).toISOString(),
    };
    return { chat, seen: chat.seen, told, cwd, open: held && !run, item };
  }
  private refreshPlaces(folders: ReturnType<typeof seenFolders>) {
    const roots = new Set([...this.rows.values()].flatMap((row) => folders(row.cwd)?.root ?? []));
    this.roots.clear();
    for (const root of roots) if (folders(root)) this.roots.set(hash(root).slice(0, 12), root);
    for (const root of registeredPlaces(this.opts.policy)) {
      const id = hash(root).slice(0, 12);
      if (!this.roots.has(id)) this.roots.set(id, root);
    }
  }
  /** Tells the listeners which of these rows changed in a way they show, and which chats are `gone`. */
  private announce(rows: [string, Row][], gone: string[] = []) {
    const changed: string[] = [];
    for (const [id, row] of rows) {
      const w = row.item, reply = projectionOf(row).replies[0];
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.lastRunAt, row.open, reply?.messageId]);
      if (this.keys.get(id) !== key) changed.push(id);
      this.keys.set(id, key);
    }
    for (const id of gone) { changed.push(id); this.keys.delete(id); }
    this.watchHeld();
    if (changed.length) for (const listener of this.listeners) listener(changed, false);
  }
  /** A chat of the editor's: open there by nature, and reached only while its hook waits. */
  private editorRow(chat: EditorChat, folders: ReturnType<typeof seenFolders>): Row | null {
    const cwd = chat.cwd, p = chat.projection, overlay = this.store.overlay(chat.id), folder = cwd && p.first && !overlay.archived ? folders(cwd) : null;
    if (!cwd || !p.first || !folder) return null;
    const newer = (at: string | null) => !!at && !!p.lastRunAt && p.lastRunAt > at;
    return { editor: chat, cwd, open: !chat.closed, item: {
      id: chat.id, title: shortTitle(p.first.text) || `a Cursor chat in ${folder.group}`, group: folder.group, status: chat.busy ? "running" : p.status, updatedAt: chat.updatedAt,
      settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: false, questionId: null, lastRunAt: p.lastRunAt, wroteAt: p.wroteAt, createdAt: chat.createdAt,
    } };
  }
  private watchPaths(wanted: Set<string>) {
    let added = false;
    for (const [path, watcher] of this.watchers) if (!wanted.has(path)) { watcher.close(); this.watchers.delete(path); }
    for (const path of wanted) {
      if (this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, (event) => {
          // A folder that's gone is let go, and watched again by a scan once it's back. On Windows its watcher would
          // report it gone without end, a busy loop that keeps the process up (measured on Windows 10, Node 26).
          if (event === "rename" && !existsSync(path)) { watcher.close(); this.watchers.delete(path); }
          this.schedule();
        });
        watcher.on("error", () => { watcher.close(); this.watchers.delete(path); this.schedule(); });
        this.watchers.set(path, watcher); added = true;
      } catch { /* the periodic scan covers it */ }
    }
    // A one-shot call is over before it matters.
    if (!added || this.opts.only) return;
    // On macOS a new watch is live only a moment after it's made (pi/adapter.ts): one more look sees what changed meanwhile,
    // no sooner than that takes, whatever was already due. That one watches nothing new, so it's the last.
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null; this.schedule();
  }

  places(check: ProjectCheck = visible): Place[] {
    if (!this.loaded || this.closed || !this.opts.policy.cursor || !allows(this.opts.policy, "start_work", "cursor")) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.cwd, at: r.item.updatedAt })), undefined, check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(root) ?? null, models: this.models }));
  }
  async list(): Promise<WorkItem[]> { this.fresh(); return [...this.rows.values()].map((r) => ({ ...r.item })); }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.cwd)) throw new Error("That chat isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, row.cwd)) return null;
    return { agent: "cursor", cwd: row.cwd, projectRoot: gitRoot(row.cwd, check) ?? row.cwd };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      // A chat can still be listed from its metadata after the transcript disappears.
      const { chat, cwd, editor } = this.row(id);
      if (editor) { editor.read(); return { text: editor.projection.replies[0]?.text ?? "", question: null }; }
      const fresh = new CursorChat(id, chat.dir);
      fresh.read(this.dataDir, cwd);
      if (!fresh.path) throw new Error("Cursor's transcript couldn't be read.");
      return { text: fresh.projection.replies[0]?.text ?? "", question: null };
    }
    this.fresh();
    const r = this.row(id), p = projectionOf(r), last = p.replies[0] ?? null;
    return { text: last?.text ?? "", progress: r.item.status === "running" ? p.progress : null, question: null,
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...earlierThan(last?.at, p.replies) };
  }
  async replies(id: string): Promise<PastReply[]> { this.fresh(); return projectionOf(this.row(id)).replies.map((r) => ({ ...r })); }
  async firstAsk(id: string): Promise<FirstAsk | null> {
    this.fresh();
    const r = this.row(id);
    if (r.editor) { const f = r.editor.projection.first; return f ? firstAsk(f.text, f.at, true) : null; }
    return r.chat.first ? firstAsk(r.chat.first, new Date(r.chat.meta!.createdAtMs).toISOString(), true) : null;
  }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  /** What was typed in a chat, from the hook's log: a transcript has Cursor's own notices as the user's messages too. */
  personWrites(id: string): Write[] { return this.editor.get(id)?.writes ?? []; }
  /** Only the editor's hook tells of 10 & 2's own words as typed. */
  sendLeftOut(action: Action): boolean { return action.kind === "start_work" || (action.kind === "follow_up" && !this.rows.get(action.itemId)?.editor); }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    this.listeners.add(onChange); this.watchHeld();
    return () => { this.listeners.delete(onChange); this.watchHeld(); };
  }
  /** The same as Claude's, for Driver's own runs: which process has another chat open can't be told (open.ts). */
  private watchHeld() {
    whenEnded(this.schedule, this.closing || !this.listeners.size ? [] : this.store.runs().flatMap((r): Held[] => r.pid ? [[r.pid, r.procStart]] : []));
  }

  async check(action: Action): Promise<string | null> { return this.preflight(action); }
  private preflight(action: Action): string | null {
    if (this.closed || this.closing || !this.loaded) return "Cursor chats aren't loaded right now.";
    if (isOverlay(action)) this.lookAt(action.itemId); else this.scan();
    const policy = this.opts.policy;
    if (!policy.cursor) return "Cursor chats are disabled on this machine.";
    if (!allows(policy, action.kind, "cursor")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      const root = this.roots.get(action.placeId);
      if (!root) return "That project isn't visible to 10 & 2.";
      if (action.model !== undefined && !this.models.some((m) => m.id === action.model)) return "Cursor doesn't offer that model now.";
      if (action.profile.workspace === "worktree" && existsSync(join(root, ".cursor", "worktrees")) && !visible(policy, join(root, ".cursor", "worktrees"))) return "That project's worktree folder is outside 10 & 2's visible folders.";
      if (!withinCeiling(policy, action.profile, "cursor")) return ceilingRefusal(policy, action.profile, "cursor", "Cursor");
      return null;
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That chat isn't visible to 10 & 2.";
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return this.followUpRefusal(action.itemId, row);
    if (action.kind === "stop") return this.stopRefusal(action.itemId, row);
    return null;
  }
  private stopRefusal(id: string, row: Row): string | null {
    if (row.editor) return row.item.status === "running" ? "It's open in Cursor, where 10 & 2 can't stop it. Stop it there." : "That chat isn't running right now.";
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") return null;
    if (row.item.status !== "running" && row.item.status !== "waiting") return "That chat isn't running right now.";
    if (row.open) return "It's open in Cursor, where 10 & 2 can't stop it. Stop it there.";
    return "10 & 2 can't stop that Cursor chat.";
  }
  private followUpRefusal(id: string, row: Row, check?: ProjectCheck): string | null {
    const reached = () => this.editor.reachable(id) || !!this.editor.get(id)?.busy;
    if (row.editor) return !steers(this.opts.policy, "cursor") ? NO_STEER : reached() ? null : UNREACHED;
    if (this.store.run(id)) return "10 & 2 is already running that chat, or can't yet tell that its last run ended.";
    if (row.open) return !steers(this.opts.policy, "cursor") ? NO_STEER : !reached() ? OPEN : this.beyond(id, row.cwd) ? BEYOND : null;
    if (!isThere(row.cwd, check)) return "That chat's folder isn't on this computer anymore.";
    return null;
  }
  /**
   * Whether a chat open in a terminal is set to run commands without asking, which this computer's ceiling doesn't allow:
   * words from here would run with that too. Cursor's default, which asks there before a command it wasn't told of, isn't.
   */
  private beyond(id: string, cwd: string): boolean {
    const { runtimeMode } = chatSettings(join(this.chatsDir, bucketOf(cwd), id)), ceiling = ceilingFor(this.opts.policy, "cursor");
    return (runtimeMode === "auto" || runtimeMode === "full-access") && lower(runtimeMode, ceiling) !== runtimeMode;
  }
  refusals(check?: ProjectCheck): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "cursor")) return {};
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) { const why = this.followUpRefusal(id, row, check); if (why) out[id] = { follow_up: why }; }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: "Cursor adapter is closed." };
    const digest = hash(JSON.stringify(action));
    const prior = this.repeat(key, digest);
    if (prior) return prior;
    const why = this.preflight(action);
    if (why) return { ok: false, error: why };
    if (isOverlay(action)) {
      const { receipt, version } = this.store.overlaid(this.records, key, digest, action, this.now());
      if (!receipt) return this.repeat(key, digest) ?? { ok: false, error: "That operation key was already used." };
      this.records = version; this.written(action.itemId); return receipt;
    }
    if (action.kind === "stop") return this.tracked(this.stopChat(action.itemId, key, digest));
    if (action.kind === "follow_up") {
      const row = this.rows.get(action.itemId)!, open = row.editor ?? (row.open ? this.editor.get(action.itemId) : undefined);
      if (open) return this.tracked(this.tell(open, row.chat, action.message, key, digest));
      if (!this.store.begin(key, digest, action.itemId)) return this.repeat(key, digest) ?? { ok: false, error: "10 & 2 is already running that chat." };
      return this.tracked(this.launch(action, key, action.itemId, this.rows.get(action.itemId)!.cwd));
    }
    return this.tracked(this.startWork(action, key, digest));
  }
  private repeat(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : UNKNOWN;
  }
  private async tracked(pending: Promise<Receipt>): Promise<Receipt> {
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }

  /** Words to an open chat, as its next message: the editor's, or `cli` in a terminal, which keeps them cut as `launch` says. */
  private async tell(chat: EditorChat, cli: CursorChat | undefined, message: string, key: string, digest: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    const sent = await this.editor.send(chat, message, this.opts.acceptanceTimeoutMs ?? 30_000,
      cli && ((n) => { cli.read(this.dataDir); const kept = message.trim().slice(0, PROMPT_CHARS).trim(); return cli.asksSince(n).map((a) => a === kept ? message.trim() : a); }));
    const receipt = this.store.finish(key, sent === "ok" ? { ok: true } : sent === "unknown" ? UNKNOWN : { ok: false, error: sent === "unreachable" ? cli ? OPEN : UNREACHED : sent === "busy" ? WORKING : "That chat has moved on in Cursor. Nothing was sent. Check it before replying." });
    this.scan();
    return receipt;
  }

  /** Stops a running Cursor chat started by 10 & 2. */
  private async stopChat(id: string, key: string, digest: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") {
      try { process.kill(run.pid, process.platform === "win32" ? "SIGTERM" : "SIGINT"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return this.store.finish(key, { ok: false, error: "10 & 2 couldn't stop that Cursor chat." }); }
      this.store.ended(id, run.pid);
      this.scan();
      return this.store.finish(key, { ok: true });
    }
    return this.store.finish(key, { ok: false, error: "That chat isn't running right now." });
  }

  /** New work: a chat made first (`cursor-agent create-chat`, no model call), so its id is known before anything runs. */
  private async startWork(action: Extract<Action, { kind: "start_work" }>, key: string, digest: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    let cwd = this.roots.get(action.placeId)!;
    if (action.profile.workspace === "worktree") {
      try { cwd = await addWorktree(cwd, join(".cursor", "worktrees"), hash(key).slice(0, 12), this.opts.policy.worktreeBase ?? "HEAD"); }
      catch (e) { return this.store.finish(key, { ok: false, error: (e as Error).message }); }
    }
    let id: string;
    // Grok Build would take `create-chat` for a prompt.
    if (await cursorRelease(this.command, this.childEnv()).catch(() => undefined) === null) return this.store.finish(key, { ok: false, error: NOT_CURSOR });
    try { id = await createChat(this.command, cwd, this.childEnv()); }
    catch { return this.store.finish(key, { ok: false, error: "Cursor's CLI (cursor-agent) couldn't be started. Install cursor-agent from https://cursor.com/cli and sign in with `cursor-agent login` on this machine." }); }
    this.store.db.prepare("INSERT OR IGNORE INTO claude_runs(sessionId) VALUES(?)").run(id);
    return this.launch(action, key, id, cwd);
  }

  /**
   * A turn of a chat nothing has open, or of new work: a detached `cursor-agent -p --resume <id>` that carries on if the
   * connector stops. It counts as sent once the chat's transcript records the words as a new user message.
   */
  private async launch(action: Extract<Action, { kind: "start_work" | "follow_up" }>, key: string, id: string, cwd: string): Promise<Receipt> {
    const starting = action.kind === "start_work";
    const ceiling = ceilingFor(this.opts.policy, "cursor");
    // A follow-up runs as the chat last ran, never above the ceiling; new work as its profile asks. A chat whose
    // settings can't be read (none yet, or a Cursor release that keeps them differently) runs as Cursor's default, the
    // least any run here has: the ceiling is the most it may have, not what it's known to have had.
    const mode: RuntimeMode = starting ? action.profile.runtimeMode : lower(chatSettings(join(this.chatsDir, bucketOf(cwd), id)).runtimeMode ?? "auto-accept-edits", ceiling);
    const before = this.chats.get(id)?.projection.asks ?? 0;
    const args = (flags: string[]) => runArgs({ id, flags, plan: starting && action.profile.interactionMode === "plan", model: starting ? action.model : undefined });
    const token = hash(key).slice(0, 24), out = join(this.opts.stateDir, `${token}.out.log`), err = join(this.opts.stateDir, `${token}.err.log`);
    const finish = (receipt: Receipt): Receipt => {
      const saved = this.store.finish(key, receipt);
      if (receipt.ok || !receipt.unknown) { for (const f of [out, err]) { try { unlinkSync(f); } catch { /* pruned at startup */ } } }
      this.scan();
      return saved;
    };
    const release = await cursorRelease(this.command, this.childEnv()).catch(() => undefined);
    const no = release === undefined ? NOT_STARTED : release === null ? NOT_CURSOR : mode === "approval-required" && release < REFUSES ? TOO_OLD : null;
    if (no) { this.store.ended(id); return finish({ ok: false, error: no }); }
    let flags: string[];
    try { flags = modeFlags(mode, () => refusingPlugin(this.opts.stateDir)); }
    catch { this.store.ended(id); return finish({ ok: false, error: "10 & 2 couldn't write what refuses permissions for that run." }); }
    let outFd: number, errFd: number;
    try { outFd = openSync(out, "wx", 0o600); errFd = openSync(err, "wx", 0o600); }
    catch { this.store.ended(id); return finish({ ok: false, error: "10 & 2 couldn't create a private run log." }); }
    const [command, ...prefix] = this.command as [string, ...string[]];
    let child: ChildProcess;
    try {
      child = spawnCommand(command, [...prefix, ...args(flags)], { cwd, detached: true, env: this.childEnv(), stdio: ["pipe", outFd, errFd] });
    } catch {
      closeSync(outFd); closeSync(errFd); this.store.ended(id);
      return finish({ ok: false, error: NOT_STARTED });
    }
    closeSync(outFd); closeSync(errFd);
    const pid = child.pid;
    if (pid) this.store.started(id, pid, procStart(pid)); else this.store.ended(id);
    let failed = false, code: number | null | undefined;
    child.on("error", () => { failed = true; if (!this.closed) this.store.ended(id); });
    child.on("exit", (c) => { code = c; if (!this.closed && pid) this.over(id, pid); });
    // The words go on stdin, so they never show in a process list.
    child.stdin!.on("error", () => {});
    child.stdin!.end(action.message);
    child.unref();
    const deadline = Date.now() + (this.opts.acceptanceTimeoutMs ?? 30_000);
    // As the chat keeps them: a long prompt is cut there.
    const words = action.message.trim().slice(0, PROMPT_CHARS).trim();
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      let chat = this.chats.get(id);
      if (!chat) { const dir = join(this.chatsDir, bucketOf(cwd), id); chat = new CursorChat(id, dir); this.chats.set(id, chat); }
      chat.read(this.dataDir);
      if (chat.asksSince(before).includes(words)) return finish(starting ? { ok: true, itemId: id } : { ok: true });
      if (failed) return finish({ ok: false, error: "Cursor's CLI (cursor-agent) couldn't be started. Install cursor-agent from https://cursor.com/cli and make sure it's on PATH." });
      // Cursor prints the words just before it sends them, so only a run that printed nothing surely didn't.
      if (code !== undefined && code !== 0 && isEmpty(out)) return finish({ ok: false, error: "Cursor's CLI (cursor-agent) stopped before taking that. Check that `cursor-agent` is signed in on this machine (`cursor-agent login`)." });
      await new Promise((r) => setTimeout(r, code === undefined ? 100 : 200));
    }
    return finish(UNKNOWN);
  }

  async close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.shutdown = (async () => {
      if (this.rescan) clearInterval(this.rescan);
      this.watchHeld();
      if (this.debounce) clearTimeout(this.debounce); this.soon.stop();
      if (this.modelsTimer) clearInterval(this.modelsTimer);
      for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear();
      await Promise.allSettled([...this.writes]);
      this.closed = true; this.loaded = false; this.listeners.clear();
      this.store.close();
    })();
    return this.shutdown;
  }
}

/** Whether a file is there and empty; one that can't be looked at isn't. */
const isEmpty = (path: string) => { try { return statSync(path).size === 0; } catch { return false; } };
const ORDER: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];
const lower = (a: RuntimeMode, b: RuntimeMode): RuntimeMode => (ORDER.indexOf(a) < ORDER.indexOf(b) ? a : b);

/** A title from the first words, when the chat has none: its first line, cut at a word to about 60 characters. */
export function shortTitle(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, " ") ?? "";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30))}…`;
}
