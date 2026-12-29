// Pi (the `pi` coding agent, measured on 1.5.1 and 1.11.0): its sessions, read from their files; what an open Pi is doing,
// from 10 & 2's Pi extension (extensions/pi/10and2.ts, `10and2 pi install`); follow-ups through that extension's socket to
// a session that's open, and headless turns (`10and2 pi-turn`) for one nothing has open and for new work. Those need
// nothing installed: with no Pi running but the ones the extension registered, every other session is closed (open.ts).
import { watch, existsSync, readdirSync, readFileSync, statSync, mkdirSync, openSync, closeSync, readSync, unlinkSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { Action, ActionKind, Adapter, CodingModel, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingFor, ceilingRefusal, registeredPlaces, RUNTIME_MODES, steers, visible, withinCeiling } from "../policy.ts";
import type { Policy, ProjectCheck, RuntimeMode } from "../policy.ts";
import type { ThreadDocContext } from "../documents.ts";
import { addWorktree, changedAt, earlierThan, finished, firstAsk, folderOf, gitRoot, isThere, lastActive, listedAt, seenFolders, Soon, whenEnded, type Held } from "../work.ts";
import { isOverlay, Store } from "../claude/store.ts";
import { pidState, procStart } from "../claude/registry.ts";
import { agentProcesses, readAnew } from "../acp/processes.ts";
import { Waits, type Lister, type Proof, type Rests } from "../listing.ts";
import { answersFor } from "../claude/adapter.ts";
import { ended } from "../command.ts";
import { ANSWERED, choicesOf, describe, promptRefusal } from "../util.ts";
import { PiSession, textOf } from "./session.ts";
import { PiCache } from "./cache.ts";
import { piSessionId, readRegistry, talk } from "./bridge.ts";
import type { Live } from "./bridge.ts";
import { piAgentDir, piPath } from "./extension.ts";
import { isPi } from "./open.ts";
import { piModels } from "./models.ts";
import { NOT_LIMITED, NOT_STARTED } from "./turn.ts";
import type { Turn } from "./turn.ts";
import type { Write } from "../typed.ts";

export type Options = {
  policy: Policy; db: string; stateDir: string; log: (m: string) => void; now?: () => number;
  /** Pi's agent folder ($PI_CODING_AGENT_DIR, else ~/.pi/agent). */
  agentDir?: string;
  /** A one-shot call's session: no other is read past its header (adapters.ts `AdapterOptions`). */
  only?: string;
  /** With `only`: every file's header is read, whatever its name, so each copy of the session is found (a send's). */
  exact?: boolean;
  /** Where Pi keeps sessions ($PI_CODING_AGENT_SESSION_DIR, the `sessionDir` setting, else <agentDir>/sessions). */
  sessionsDir?: string;
  /** How long inactive sessions remain in the briefing. Open ones are always included. */
  days?: number;
  /** Tests and slow machines can adjust the bounded acceptance wait; never causes a resend. */
  acceptanceTimeoutMs?: number;
  /** How old a scan reads may reuse (1 s); file events and the periodic rescan keep it current. Tests use 0. */
  readCacheMs?: number;
  /** The command that runs Pi, as its program and any arguments before Pi's own (`pi`, found on PATH, by default). */
  piCommand?: string[];
  /** The headless runner: `<nodeBin> <entryScript> pi-turn` (this Node and the connector's own command by default). */
  nodeBin?: string;
  entryScript?: string;
  /** The system it's on (tests try Windows' way on Linux). */
  platform?: NodeJS.Platform;
  /** How running Pis are told (acp/processes.ts): shared with the other agents' where a command lists them. */
  processes?: ReturnType<typeof agentProcesses>;
  /** Whether Pi is asked which models it has, which starts one for a moment. */
  readModels?: boolean;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** New work's session id, from its operation key: the same key always names the same session. */
export function sessionForKey(key: string): string {
  const bytes = createHash("sha256").update("driver:pi:start_work:v1\0" + key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** Pi's session folder for a working folder: `--<path without its leading separator, / \ : as ->--`. */
export const sessionFolder = (cwd: string) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
/** A title from the first words, when the session has no name: its first line, cut at a word to about 60 characters. */
export function shortTitle(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, " ") ?? "";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30))}…`;
}

/** A session file's name as Pi writes it: when it was made, then the session's id. */
const PI_NAME = /^\d{4}-\d\d-\d\dT[\d-]+Z?_/;
/** The id in such a name: the time before it has no underscore. */
const idIn = (name: string) => name.slice(name.indexOf("_") + 1);
/** How much of a new session file is read before deciding whether it's one Driver lists (its header says where it ran). */
const HEAD_BYTES = 64 * 1024;
const UNKNOWN: Receipt = { ok: false, unknown: true, error: "I can't tell whether Pi received that. 10 & 2 won't send it again." };
const NO_STEERING = "It's open in Pi, and this computer doesn't let 10 & 2 send to open sessions.";
const NO_ANSWERING = "It's waiting for an answer in Pi, and this computer doesn't let 10 & 2 answer.";
const OTHER_DIALOG = "It's waiting for an answer in Pi that 10 & 2 can't give. Answer it in Pi.";
const MAYBE_OPEN = "A Pi without 10 & 2's extension is running on this computer, and it could have that session open. Close it, or install the extension and start that Pi again.";
const UNLISTED = "10 & 2 can't tell whether that session is open in Pi: it couldn't list what's running on this computer.";
const MODELS_EVERY_MS = 6 * 3_600_000, MODELS_AGAIN_MS = 5 * 60_000;
const UNREACHABLE = "10 & 2 couldn't reach that session. Is it still open?";

type Row = { session: PiSession | null; cwd: string; live: Live | null; item: WorkItem };

export class PiAdapter implements Adapter {
  readonly name = "pi";
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly agentDir: string;
  readonly sessionsDir: string;
  private readonly opts: Options;
  private readonly store: Store;
  /** What the session files were parsed to, for the next process (cache.ts). */
  private readonly cache: PiCache;
  private readonly now: () => number;
  private loaded = false;
  private closed = false;
  private closing = false;
  private shutdown: Promise<void> | null = null;
  private readers = new Map<string, PiSession>();
  /** The same readers by session id, as the last scan met them: a session can be in more than one file, or open with none. */
  private copies = new Map<string, PiSession[]>();
  /**
   * Files left out on their header (another folder, not a session), with the file id they had: a bigint, since a
   * Windows one (NTFS's, with a sequence number in its high bits) is too big for a number to hold exactly.
   */
  private skipped = new Map<string, bigint>();
  private rows = new Map<string, Row>();
  private roots = new Map<string, string>();
  private keys = new Map<string, string>();
  private questions = new Map<string, string | null>();
  private watchers = new Map<string, FSWatcher>();
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private rescan: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private writes = new Set<Promise<Receipt>>();
  /** Sends that answered a question, which is no message at all (`sendLeftOut`). */
  private answered = new Set<string>();
  private readonly processes: ReturnType<typeof agentProcesses>;
  private models: CodingModel[] = [];
  /** The Pi being asked for them. */
  private modelsPid: number | undefined;
  private modelsTimer: NodeJS.Timeout | null = null;
  private readonly modelsStop = new AbortController();
  /** No file named for `only` held it: every file is read, as without it. */
  private wide = false;
  private scannedAt = 0;

  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now;
    this.agentDir = resolve(opts.agentDir ?? piAgentDir());
    const envSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    this.sessionsDir = resolve(opts.sessionsDir ?? (envSessions ? piPath(envSessions) : null) ?? this.settingsSessionDir() ?? join(this.agentDir, "sessions"));
    this.store = new Store(opts.db); this.cache = new PiCache(join(opts.stateDir, "sessions.db"), opts.policy.checks);
    this.processes = opts.processes ?? agentProcesses([isPi]);
    // What Driver started a session with, so a follow-up never runs with more.
    this.store.db.exec("CREATE TABLE IF NOT EXISTS pi_started (sessionId TEXT PRIMARY KEY, runtime TEXT NOT NULL)");
  }
  /** The `sessionDir` setting in Pi's settings.json, when it names one. */
  private settingsSessionDir(): string | null {
    try {
      const dir = JSON.parse(readFileSync(join(this.agentDir, "settings.json"), "utf8"))?.sessionDir;
      if (typeof dir !== "string" || !dir.trim()) return null;
      const expanded = piPath(dir);
      // Pi reads a relative one from wherever it starts; there's no one folder to read then.
      return isAbsolute(expanded) ? expanded : null;
    } catch { return null; }
  }

  /** The runner's (and so Pi's) environment: its own, naming the folders Driver reads when they aren't Pi's defaults. */
  private childEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (this.agentDir !== resolve(piAgentDir(process.env))) env.PI_CODING_AGENT_DIR = this.agentDir;
    if (this.opts.sessionsDir) env.PI_CODING_AGENT_SESSION_DIR = this.sessionsDir;
    return env;
  }

  async start(): Promise<void> {
    if (this.closed || this.closing) throw new Error("Pi adapter is closed");
    if (this.loaded) return;
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    // A crash between reservation and spawn leaves no runner to wait for; its operation stays unknown, never resent.
    for (const run of this.store.runs()) if (run.pid === null) this.store.ended(run.sessionId);
    for (const name of readdirSync(this.opts.stateDir)) {
      if (!/^[a-f0-9]{24}\.stderr\.log$/.test(name)) continue;
      const path = join(this.opts.stateDir, name);
      try { if (statSync(path).mtimeMs < this.now() - 7 * 86_400_000) unlinkSync(path); }
      catch { /* An old log that can't be removed mustn't stop startup. */ }
    }
    this.scan(); this.loaded = true;
    this.rescan = setInterval(() => this.safeScan(), 30_000); this.rescan.unref();
    if (this.opts.readModels) void this.readModels();
  }
  /** What new work can start on, asked in a private folder of the connector's, so no project's settings are read. */
  private async readModels(): Promise<void> {
    const dir = join(this.opts.stateDir, "models"), limit = AbortSignal.any([this.modelsStop.signal, AbortSignal.timeout(30_000)]);
    let again = MODELS_EVERY_MS;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const models = await piModels(this.command(), dir, this.childEnv(), limit, (child) => { this.modelsPid = child.pid; child.once("close", () => { this.modelsPid = undefined; }); });
      if (JSON.stringify(models) !== JSON.stringify(this.models)) { this.models = models; for (const l of this.listeners) l([], false); }
    } catch (e) {
      again = MODELS_AGAIN_MS;
      if (!this.closing) this.opts.log(`pi: couldn't read its models (${describe(e)}); new work starts on its own`);
    }
    if (this.closing) return;
    this.modelsTimer = setTimeout(() => void this.readModels(), again); this.modelsTimer.unref();
  }
  private command() { return (this.opts.piCommand ?? ["pi"]) as [string, ...string[]]; }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean {
    return this.loaded && !this.closed && !this.closing && this.opts.policy.pi && (existsSync(this.sessionsDir) || existsSync(join(this.agentDir, "10and2")) || this.roots.size > 0);
  }
  private schedule = () => {
    if (this.closed || this.closing || this.debounce) return;
    // A running Pi appends to its session as each message ends; one look covers a burst.
    this.debounce = setTimeout(() => { this.debounce = null; this.safeScan(() => this.look()); }, 250); this.debounce.unref();
  };
  /** Reads use the last look when it's under a second old; file events and the periodic rescan keep it current. */
  private fresh() { if (Date.now() - this.scannedAt >= (this.opts.readCacheMs ?? 1000)) this.look(); }
  private safeScan(scan = () => this.scan()) { if (!this.closed) { try { scan(); } catch { this.opts.log("pi: local scan failed; will retry"); } } }
  /**
   * Something may have changed: whatever has, wherever the event came from. An event only says to look, never what
   * changed, since systems word them differently, leave names out, and lose some.
   */
  private look() { if (!this.short()) this.scan(); }
  /**
   * News that lasts is told well before the next look at everything: of a session whose open Pi has just said how it stands
   * (10 & 2's extension writes that whole, once Pi has settled), or whose run of Driver's own has just ended (`over`). Never
   * anything else, which that look, still due, tells: what's told sooner could be half of what's being written.
   */
  private soon = new Soon((id, records) => { if (!this.closed && !this.closing && this.rows.has(id)) this.refresh(id, records ?? this.records); });
  /** The turn is over, or a question waits that Driver can answer. */
  private lasts(row: Row) { return row.item.pendingQuestion ? !!row.live?.questions.length : finished(row.item); }
  /** Driver's run of a session has ended. */
  private over(id: string, pid: number) {
    this.soon.add(id, this.store.after(this.records, () => this.store.ended(id, pid)));
    this.schedule();
  }
  /** `refresh`, where one that fails leaves it to a full scan, which reads it all again and says what still fails. */
  private short(only?: string): boolean { try { return this.refresh(only); } catch { return false; } }
  /**
   * Before an action that sends nothing (`isOverlay`): what a full scan would say of its session, from a look at that one,
   * or at everything when it isn't listed or more than it has changed. The others are looked at once after, however many
   * actions come in a row.
   */
  private lookAt(id: string) {
    if (!this.rows.has(id) || !this.short(id)) this.look();
    this.schedule();
  }
  /** Just after such an action was written: its session's row and notice, as a full scan would have them. */
  private written(id: string) {
    const seen = seenFolders(this.opts.policy), row = this.rowOf(id, this.copies.get(id)!, this.rows.get(id)!.live, this.cutoff(), seen);
    if (row) this.rows.set(id, row); else { this.rows.delete(id); this.refreshPlaces(seen); }
    this.announce(row ? new Map([[id, row]]) : new Map(), row ? [] : [id]);
  }

  /** What decided which files the last full scan read, besides the files (`holders`); null for the next look to be a full scan. */
  private held: string | null = null;
  /** Driver's own records as the rows were last made from them (`Store.version`). */
  private records = "";
  /** When the sessions folder and each folder in it last had a file made, moved or deleted, as the last full scan saw it. */
  private folders = new Map<string, number | undefined>();
  /** Session files the last full scan left out as too old. */
  private old: string[] = [];
  /** What the last full scan wanted watched. */
  private wanted = new Set<string>();
  /** Who has which session open, dropping Driver's runs that have ended; `held` differs once a scan could read other files. */
  private holders(): { live: Map<string, Live>; held: string; records: string } {
    const live = readRegistry(this.agentDir, this.opts.platform);
    for (const run of this.store.runs()) if (run.pid && pidState(run.pid, run.procStart) === "dead") this.store.ended(run.sessionId, run.pid);
    return { live, held: JSON.stringify([this.opts.policy.pi, [...live.values()].map((l) => [l.sessionId, l.sessionFile])]), records: this.store.version() };
  }
  private cutoff() { return this.now() - (this.opts.days ?? 14) * 86_400_000; }
  /** Whether a file last written then is left out: nobody has its session open, and Driver isn't running it. */
  private tooOld(live: Map<string, Live>, cutoff: number) {
    const held = new Set([...live.keys(), ...this.store.runs().map((r) => r.sessionId)]);
    return (mtimeMs: number, path: string) => mtimeMs < cutoff && !held.has(idIn(basename(path, ".jsonl")));
  }

  /** Session files at both levels: `sessions/--<cwd>--/*.jsonl`, and older ones directly in `sessions/`. `complete`: every folder could be read. */
  private sessionFiles() {
    const files: string[] = [], folders = new Map<string, number | undefined>();
    let complete = true;
    const list = (folder: string) => { folders.set(folder, listedAt(folder)); return readdirSync(folder, { withFileTypes: true }); };
    try {
      for (const d of list(this.sessionsDir)) {
        const p = join(this.sessionsDir, d.name);
        if (d.isFile() && d.name.endsWith(".jsonl")) files.push(p);
        else if (d.isDirectory()) {
          try { for (const f of list(p)) if (f.isFile() && f.name.endsWith(".jsonl")) files.push(join(p, f.name)); }
          catch { complete = false; /* gone meanwhile */ }
        }
      }
    } catch { complete = !existsSync(this.sessionsDir); /* No sessions yet: the periodic scan finds them. */ }
    return { files, folders, complete };
  }
  /** Whether a file's header leaves it out: it isn't a session's, or Driver may not see its folder. */
  private hidden(s: PiSession): boolean { return s.invalid || (s.cwd !== null && !visible(this.opts.policy, s.cwd)); }
  /** With `only`: another session's by the id in its header, so it's read no further, nor kept. */
  private other(id: string | null): boolean { return !!this.opts.only && !this.wide && id !== null && id !== this.opts.only; }
  /** A session file met for the first time, from where the cache has it, or null for one Driver may not see. */
  private open(path: string): PiSession | null {
    let reader = this.cache.load(path, (id) => this.other(id));
    // It was left out, and isn't now.
    if (reader?.stub && !this.other(reader.id) && !this.hidden(reader)) reader = null;
    if (!reader) {
      // Sessions can be hundreds of MB. The header says where it ran, so one Driver may not see is read no further.
      reader = new PiSession(path, this.opts.policy.checks);
      reader.read(HEAD_BYTES);
    }
    if (!reader.offset || !this.hidden(reader)) return reader;
    this.cache.save(reader, () => true, true);
    return null;
  }
  /** Reads what's new in a session, whole when it was only known by its header, and keeps it for the next process. */
  private readOn(s: PiSession) {
    if (s.more || s.stub || this.readers.get(s.path) === s) s.read();
    if (s.stub && !this.hidden(s)) s.whole();
    // What's new can have one from the cache read again from its start, and be found another's, or elsewhere: known now, as
    // whoever asked goes by its id and folder.
    if (!s.stub) void s.projection;
    this.cache.save(s, () => this.hidden(s));
  }

  private scan(): void {
    if (this.closed) return;
    this.scannedAt = Date.now(); this.held = null;
    const { live, held, records } = this.holders(), { files, folders, complete } = this.sessionFiles();
    const cutoff = this.cutoff(), tooOld = this.tooOld(live, cutoff);
    const only = this.wide ? undefined : this.opts.only;
    const paths = new Set<string>(), old: string[] = [];
    // A one-shot call (`only`) leaves files out, which says nothing of them: there's nothing to compare a look with.
    let whole = complete && !this.opts.only;
    for (const path of files) {
      // Another session's by a name of Pi's own form. A copy's ("<id> copy") or any other says less: its header is read.
      const name = basename(path, ".jsonl");
      if (only && !this.opts.exact && !idIn(name).startsWith(only) && PI_NAME.test(name)) continue;
      try {
        const st = statSync(path, { bigint: true });
        if (tooOld(Number(st.mtimeMs), path)) { old.push(path); continue; }
        if (this.skipped.get(path) === st.ino) continue;
      } catch { whole = false; continue; }
      paths.add(path);
    }
    // An open session's file can be somewhere else (`--session-dir`); it's read wherever it is.
    for (const l of live.values()) if ((!only || this.opts.exact || l.sessionId === only) && l.sessionFile && existsSync(l.sessionFile)) paths.add(l.sessionFile);
    for (const path of this.readers.keys()) if (!paths.has(path)) this.readers.delete(path);
    for (const path of this.skipped.keys()) if (!existsSync(path)) this.skipped.delete(path);
    const copies = new Map<string, PiSession[]>();
    for (const path of paths) {
      const known = this.readers.get(path), reader = known ?? this.open(path);
      if (!reader) {
        try { this.skipped.set(path, statSync(path, { bigint: true }).ino); } catch { /* gone: the next scan drops it */ }
        continue;
      }
      if (known && this.other(reader.id)) reader.read(HEAD_BYTES); // replaced since, perhaps
      if (!this.other(reader.id)) this.readOn(reader);
      this.readers.set(path, reader);
      if (this.other(reader.id)) continue;
      if (!reader.id || !piSessionId(reader.id)) continue;
      const others = copies.get(reader.id);
      if (others) others.push(reader); else copies.set(reader.id, [reader]);
    }
    // Too old, hidden, open with no file yet, or in a file named for another: only reading them all says which. Unless
    // every header was read.
    if (only && !this.opts.exact && !copies.has(only)) { this.wide = true; return this.scan(); }
    for (const id of live.keys()) if (!copies.has(id)) copies.set(id, []);
    const next = new Map<string, Row>(), seen = seenFolders(this.opts.policy);
    for (const [id, sessions] of copies) { const row = this.rowOf(id, sessions, live.get(id) ?? null, cutoff, seen); if (row) next.set(id, row); }
    this.rows = next; this.copies = copies; this.folders = folders; this.old = old;
    this.wanted = new Set([this.agentDir, join(this.agentDir, "10and2"), this.sessionsDir, ...folders.keys()]);
    // A folder or file that couldn't be looked at leaves nothing to compare the next look with.
    this.held = whole ? held : null; this.records = records;
    // A one-shot call (`only`) read no other session, so it says nothing of theirs.
    if (!this.opts.only) this.cache.sweep((path) => this.readers.has(path) || this.skipped.has(path), !this.loaded, complete);
    this.refreshPlaces(seen);
    this.announce(next, [...this.keys.keys()].filter((id) => !next.has(id)));
  }
  /**
   * What a full scan would give, reading only the sessions that changed: a computer can keep thousands, and every read
   * and every file event of a running one looks. It compares everything a full scan goes by with what the last one saw
   * or was read since: each file's size and time, the old ones' too, each folder of them, who has what open, Driver's own
   * records, and for every row its folder, snooze and age. False when more than what's in the listed sessions has
   * changed: a full scan does it all then. `only`: of files and rows, just that listed session's, which is right as far as
   * it goes, but for a file that was another session's and has been written over in place as this one's, which Pi never does.
   * `early`: and nothing is changed or told unless it's news that lasts (`lasts`); the records it may be made from, if all
   * that was written to them since is that its run ended.
   */
  private refresh(only?: string, early?: string): boolean {
    if (this.closed || this.held === null) return false;
    const at = Date.now(), { live, held, records } = this.holders();
    if (held !== this.held || (records !== this.records && records !== early)) return false;
    // What an early look reads and doesn't tell, the next makes the row from: of a session that's open, or whose run has ended.
    if (early !== undefined && !live.has(only!) && records === this.records) return false;
    // A file made, moved, deleted or replaced changes its folder.
    for (const [folder, was] of this.folders) if (changedAt(folder) !== was) return false;
    const cutoff = this.cutoff(), tooOld = this.tooOld(live, cutoff), written = new Set<string>();
    for (const path of this.old) if ((only === undefined || path.includes(only)) && !tooOld(statSync(path).mtimeMs, path)) return false;
    // An open session's file can be in a folder not looked at, so it's always read: only what's new in it.
    const open = new Set([...live.values()].flatMap((l) => l.sessionFile ?? []));
    for (const reader of only === undefined ? this.readers.values() : this.copies.get(only)!) {
      const { path } = reader;
      if (!open.has(path)) {
        // As the reader takes them: without bigints, Node rounds a file's time to another millisecond.
        const st = statSync(path, { bigint: true });
        if (tooOld(Number(st.mtimeMs), path)) return false;
        if (Number(st.size) === reader.offset && st.mtime.toISOString() === reader.mtime) continue;
      }
      // What's read here isn't new to the next look: unless this one makes the rows from it, that one is a full scan.
      const { id } = reader; this.held = null; this.readOn(reader);
      if (reader.id !== id) return false;
      if (id) written.add(id);
    }
    // One that wasn't there, or that Driver couldn't see, can be read now.
    for (const path of open) if (!this.readers.has(path) && existsSync(path) && this.open(path)) return false;
    const next = new Map<string, Row>(), seen = seenFolders(this.opts.policy);
    for (const [id, sessions] of only === undefined ? this.copies : [[only, this.copies.get(only)!] as const]) {
      const row = this.rows.get(id), l = live.get(id) ?? null;
      // The same as it was: nothing written, not open, its folder still there and its project's, not woken, not too old.
      if (row && !l && !written.has(id) && early === undefined && seen(row.cwd)?.group === row.item.group && !(row.item.snoozedUntil && Date.parse(row.item.snoozedUntil) <= this.now())
        && Date.parse(row.item.updatedAt) >= cutoff) continue;
      const now = this.rowOf(id, sessions, l, cutoff, seen);
      if (!now !== !row) return false;
      // The next look makes this row again, as ever.
      if (early !== undefined && now && !this.lasts(now)) { this.held = held; return false; }
      if (now) next.set(id, now);
    }
    for (const [id, row] of next) this.rows.set(id, row);
    this.held = held; this.records = records;
    if (only === undefined) { this.scannedAt = at; this.refreshPlaces(seen); }
    this.announce(next);
    return true;
  }
  /** A session's row, from the newest of its files and the Pi that has it open; null for one 10 & 2 doesn't list. */
  private rowOf(id: string, sessions: PiSession[], l: Live | null, cutoff: number, seen: ReturnType<typeof seenFolders>): Row | null {
    const policy = this.opts.policy, session = sessions.length ? sessions.reduce((newest, s) => s.mtime > newest.mtime ? s : newest) : null;
    const cwd = session?.cwd ?? l?.cwd;
    const folder = policy.pi && cwd ? seen(cwd) : null;
    if (!cwd || !folder || (l && !seen(l.cwd))) return null;
    // A program's Pi that keeps no session (one asked for its models, say) is nobody's work.
    if (!session && l?.mode === "rpc" && !l.sessionFile) return null;
    const overlay = this.store.overlay(id);
    if (overlay.archived) return null;
    const p = session?.projection ?? null;
    const run = this.store.run(id);
    const pending = !!l && (l.status === "waiting" || l.questions.length > 0);
    // A headless Pi takes its entry away a moment before its runner ends. The run's own turn is over by then, if the file
    // says so: its newest entry ends one, and not the one that had ended before the run.
    const over = !!run && run.before !== null && !!p && p.status !== "idle" && (p.lastRunAt ?? "") !== run.before;
    const busy = l?.status === "busy" || (!l && !!run?.pid && !over);
    const updatedAt = [p?.updatedAt, l?.updatedAt].filter((x): x is string => !!x).sort().at(-1) ?? session?.mtime ?? new Date(this.now()).toISOString();
    if (!l && !run && Date.parse(updatedAt) < cutoff) return null;
    const questionId = !pending ? null : l!.questions[0]?.questionId ?? hash(id + (l!.prompt?.since ?? l!.updatedAt ?? "waiting")).slice(0, 16);
    const lastRunAt = p?.lastRunAt ?? null;
    const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
    const title = session?.name ?? l?.name ?? (session?.first ? shortTitle(session.first.text) : null) ?? `a Pi session in ${folder.group}`;
    const item: WorkItem = {
      id, title: title || `a Pi session in ${folder.group}`, group: folder.group,
      status: pending ? "waiting" : busy ? "running" : p?.status ?? "idle",
      updatedAt, settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !pending && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: pending, questionId, lastRunAt, wroteAt: p?.wroteAt ?? null, createdAt: session?.createdAt ?? null,
      // The extension's question is the user's to answer; another extension's yes-or-no dialog ("Allow rm -rf build?")
      // is an approval, answered in Pi; any other dialog can't be told.
      ...(!pending ? {} : l!.questions.length ? { questionKind: "input" as const } : l!.prompt?.kind === "confirm" ? { questionKind: "approval" as const } : {}),
    };
    return { session, cwd, live: l, item };
  }
  private refreshPlaces(seen: ReturnType<typeof seenFolders>) {
    const roots = new Set([...this.rows.values()].flatMap((row) => seen(row.cwd)?.root ?? []));
    this.roots.clear();
    // A visible subfolder must not grant a launch into its hidden repository parent.
    for (const root of roots) if (seen(root)) this.roots.set(hash(root).slice(0, 12), root);
    for (const root of registeredPlaces(this.opts.policy)) {
      const id = hash(root).slice(0, 12);
      if (!this.roots.has(id)) this.roots.set(id, root);
    }
  }
  /** Watches what the last scan wanted, and tells the listeners which of these rows changed in a way they show, and which sessions are `gone`. */
  private announce(rows: Map<string, Row>, gone: string[] = []) {
    const changed: string[] = []; let urgent = false;
    for (const [id, row] of rows) {
      const w = row.item, reply = row.session?.projection.replies[0];
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.questionId, w.lastRunAt, reply?.messageId, reply?.text]);
      if (this.keys.get(id) !== key) {
        changed.push(id);
        urgent ||= w.pendingQuestion && this.questions.get(id) !== w.questionId;
      }
      this.keys.set(id, key); this.questions.set(id, w.questionId ?? null);
    }
    for (const id of gone) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    if (!this.closing) this.watchPaths(this.wanted);
    this.watchHeld();
    if (changed.length) for (const listener of this.listeners) listener(changed, urgent);
  }
  /** Folders only: a folder's watch reports its files being written as well as created. */
  private watchPaths(wanted: Set<string>) {
    let added = false;
    for (const [path, watcher] of this.watchers) if (!wanted.has(path)) { watcher.close(); this.watchers.delete(path); }
    for (const path of wanted) {
      if (this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, (_, name) => {
          if (path === join(this.agentDir, "10and2") && name?.endsWith(".json")) this.soon.add(name.slice(0, -5));
          this.schedule();
        });
        watcher.on("error", () => { watcher.close(); this.watchers.delete(path); this.schedule(); });
        this.watchers.set(path, watcher); added = true;
      } catch { /* Missing paths and exhausted watch limits are covered by the periodic scan. */ }
    }
    // A one-shot call is over before it matters.
    if (!added || this.opts.only) return;
    // On macOS a folder's watch is live only once a thread has begun one stream for them all again, a moment after it's
    // made. What changed since this look read it is told by nobody, so one more look follows, no sooner than that takes,
    // whatever was already due: this look has just seen to it. That one watches nothing new, so it's the last.
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null; this.schedule();
  }

  /** Where a process 10 & 2 starts for this would work: new work's project, or a session nothing has open (local.ts). */
  workFolder(kind: ActionKind, id: string): string | null {
    if (kind === "start_work") return this.roots.get(id) ?? null;
    const row = kind === "follow_up" ? this.rows.get(id) : undefined;
    return row && !row.live ? row.cwd : null;
  }
  places(check: ProjectCheck = visible): Place[] {
    if (!this.loaded || this.closed || !this.opts.policy.pi || !allows(this.opts.policy, "start_work", "pi")) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.cwd, at: r.item.updatedAt })), undefined, check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(root) ?? null, models: this.models.map((m) => ({ ...m })) }));
  }
  async list(): Promise<WorkItem[]> { this.fresh(); return [...this.rows.values()].map((r) => ({ ...r.item })); }
  /** It reads its sessions' test runs (`Report.checks`). */
  readonly readsChecks = true;
  /** What a person typed in a session (session.ts's `writes`): `WorkItem.typed`. */
  personWrites(id: string): Write[] { return this.rows.get(id)?.session?.projection.writes ?? []; }
  /**
   * Whether send `key` answered Pi's question (its extension's dialog), which is no message at all (the Ledger then drops
   * its row, so it can't claim your same words later); asked once, after it went. A steer, a turn or new work is written
   * as the user's, which the row takes.
   */
  sendLeftOut(_action: Action, key: string): boolean { return this.answered.delete(key); }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.cwd)) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, row.cwd)) return null;
    return { agent: "pi", cwd: row.cwd, projectRoot: gitRoot(row.cwd, check) ?? row.cwd };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      const { session, cwd } = this.row(id);
      if (!session) return { text: "", question: null };
      const fresh = new PiSession(session.path);
      fresh.read(HEAD_BYTES);
      if (fresh.id !== id || fresh.cwd !== cwd) throw new Error("That session isn't visible to 10 & 2.");
      fresh.read();
      if (fresh.id !== id || fresh.cwd !== cwd) throw new Error("That session isn't visible to 10 & 2.");
      return { text: fresh.projection.replies[0]?.text ?? "", question: null };
    }
    this.fresh();
    const r = this.row(id), p = r.session?.projection, last = p?.replies[0] ?? null, q = r.live?.questions[0];
    const question = !r.item.pendingQuestion ? null
      : q ? `${q.title}${q.options.length ? ` Options: ${q.options.join(" / ")}.` : ""}`
      : r.live?.prompt?.title ?? "Pi needs your input in its terminal.";
    // Pi asks one question at a time, each with its own id: a tap answers the one asked now.
    return { text: last?.text ?? "", progress: r.item.status === "running" ? p?.progress ?? null : null, question,
      choices: r.item.pendingQuestion && q ? choicesOf([q]) : null,
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...earlierThan(last?.at, p?.times ?? []),
      ...(p?.checks ? { checks: p.checks } : {}), ...(r.item.status === "running" && p?.soFar ? { running: p.soFar, ...(p.askedId ? { runningId: p.askedId } : {}), ...(p.wroteAt ? { runningSince: p.wroteAt } : {}) } : {}) };
  }
  async replies(id: string): Promise<PastReply[]> {
    this.fresh();
    const { session } = this.row(id);
    /** All that its row and notice say of it, and how far it's read. */
    const read = () => { if (!session) return ""; const { id, cwd, name, first, offset, mtime, projection: { replies, ...p } } = session; return JSON.stringify([id, cwd, name, first, offset, mtime, p, replies[0]?.messageId, replies[0]?.text]); };
    const was = read();
    // After a restart only the newest reply is at hand: the first ask reads this one session whole. Should that say
    // otherwise than its row, or read what's been written since, which the next look then wouldn't find new, all are made again.
    session?.whole();
    if (read() !== was) this.scan();
    return (this.row(id).session?.projection.replies ?? []).map((r) => ({ ...r }));
  }
  /** Read from the file's start, so it's complete. */
  async firstAsk(id: string): Promise<FirstAsk | null> { this.fresh(); const f = this.row(id).session?.first; return f?.at ? firstAsk(f.text, f.at, true) : null; }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    this.listeners.add(onChange); this.watchHeld();
    return () => { this.listeners.delete(onChange); this.watchHeld(); };
  }
  /** The same as Claude's, for open Pis and Driver's own runs. */
  private watchHeld() {
    whenEnded(this.schedule, this.closing || !this.listeners.size ? [] : [...[...this.rows.values()].flatMap((r): Held[] => r.live ? [[r.live.pid, null]] : []),
      ...this.store.runs().flatMap((r): Held[] => r.pid ? [[r.pid, r.procStart]] : [])]);
  }

  /** Which Pis could have any session open: running ones that aren't registered, nor Driver's own (its runs', by their runner, and the one asked for models). Any other that this process started counts: its host may run Pis too. */
  private strangers(): { some: boolean; failed: boolean } {
    const { procs, failed } = this.processes(isPi), known = new Set([this.modelsPid, ...[...readRegistry(this.agentDir, this.opts.platform).values()].map((l) => l.pid)]), ours = new Set(this.store.runs().flatMap((r) => r.pid ?? []));
    return { some: procs.some((p) => !known.has(p.pid) && !(p.ppid !== undefined && ours.has(p.ppid))), failed };
  }
  private listing(): Lister | null { return "begin" in this.processes ? this.processes : null; }
  /** A send to a session that looks closed rests on a listing of what runs begun after its check, where a command makes it; not on Linux. */
  private rests(action: Action): Rests {
    const listing = this.listing(), row = action.kind === "follow_up" ? this.rows.get(action.itemId) : undefined;
    if (!listing || !row || row.live) return { needs: [], mark: "" };
    return { needs: [listing], mark: JSON.stringify([row.session?.mtime, row.session?.offset, this.store.run(row.item.id)?.pid ?? null]) };
  }
  private readonly waits = new Waits<Action>({ ready: () => undefined, rests: (a) => this.rests(a), preflight: (a, proof) => this.preflight(a, proof), up: () => this.loaded && !this.closing, policy: () => this.opts.policy });

  async check(action: Action): Promise<string | null> { return (await this.waits.checked(action)).why; }
  private preflight(action: Action, proof: Proof | null): string | null {
    if (this.closed || this.closing || !this.loaded) return "Pi sessions aren't loaded right now.";
    if (isOverlay(action)) this.lookAt(action.itemId);
    // A Pi started a moment ago counts too.
    else { readAnew(); this.scan(); }
    const policy = this.opts.policy;
    if (!policy.pi) return "Pi sessions are disabled on this machine.";
    if (!allows(policy, action.kind, "pi")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      const worktrees = join(this.roots.get(action.placeId)!, ".pi", "worktrees");
      // Pi takes a name it doesn't know as a model of the provider's, and only fails once it calls it.
      if (action.model !== undefined && !this.models.some((m) => m.id === action.model)) return "Pi doesn't offer that model on this computer right now.";
      if (action.profile.workspace === "worktree" && existsSync(worktrees) && !visible(this.opts.policy, worktrees)) return "That project's worktree folder is outside 10 & 2's visible folders.";
      if (action.profile.interactionMode === "plan") return "Pi has no plan mode, so 10 & 2 can't start it with a plan first. Choose a profile without one.";
      return withinCeiling(policy, action.profile, "pi") ? null : ceilingRefusal(policy, action.profile, "pi", "Pi");
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That session isn't visible to 10 & 2.";
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return promptRefusal(action, row.item) ?? this.followUpRefusal(action.itemId, row) ?? this.waits.unproven(action, proof);
    if (action.kind === "stop") return this.stopRefusal(action.itemId, row);
    return null;
  }
  private stopRefusal(id: string, row: Row): string | null {
    if (row.live) {
      if (!row.live.socket) return UNREACHABLE;
      if (row.live.status === "idle") return "That session isn't running right now.";
      return null;
    }
    const run = this.store.run(id);
    if (row.item.status === "running" && run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") return null;
    return "That session isn't running right now.";
  }
  private followUpRefusal(id: string, row: Row, check?: ProjectCheck, strangers = () => this.strangers()): string | null {
    const policy = this.opts.policy;
    // An open session: the extension's question takes the answer; otherwise its socket takes the words. One open where
    // 10 & 2 can't reach it (an administrator's terminal on Windows) gets neither, and isn't run headless either.
    if (row.live) {
      if (!row.live.socket) return UNREACHABLE;
      if (row.live.questions.length) return answers(policy, "pi") ? null : NO_ANSWERING;
      if (row.live.status === "waiting") return OTHER_DIALOG;
      return steers(policy, "pi") ? null : NO_STEERING;
    }
    if (this.store.run(id)) return "10 & 2 is already running that session, or can't yet tell that its last run ended.";
    if (!row.session) return "That session has nothing in it yet.";
    if ((row.session.version ?? 0) > 3) return "This session uses a Pi session format 10 & 2 doesn't understand yet.";
    if (!isThere(row.cwd, check)) return "That session's folder isn't on this computer anymore.";
    // A second Pi on an open session would split it into branches.
    const { some, failed } = strangers();
    return some ? MAYBE_OPEN : failed ? this.listing()?.unsure ?? UNLISTED : null;
  }
  /** The most a run may do: what the user's settings allow, and for a session Driver started no more than it started with. */
  private runtimeOf(id: string): RuntimeMode {
    const ceiling = ceilingFor(this.opts.policy, "pi"), { runtime } = (this.store.db.prepare("SELECT runtime FROM pi_started WHERE sessionId=?").get(id) ?? {}) as { runtime?: RuntimeMode };
    return runtime && RUNTIME_MODES.indexOf(runtime) < RUNTIME_MODES.indexOf(ceiling) ? runtime : ceiling;
  }
  /** Follow-ups this machine would refuse right now, per session, from the last scan; checked again on execute. */
  refusals(check?: ProjectCheck): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "pi")) return {};
    const out: Record<string, { follow_up?: string }> = {}, found = this.strangers();
    // Where a command lists them that's done behind this; until one worked, only the send's own check says.
    if ("ready" in this.processes) void this.processes.ready(() => true);
    for (const [id, row] of this.rows) {
      const why = this.followUpRefusal(id, row, check, () => ({ some: found.some, failed: false }));
      if (why) out[id] = { follow_up: why };
    }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: "Pi adapter is closed." };
    const digest = hash(JSON.stringify(action));
    const prior = this.repeat(key, digest);
    if (prior) return prior;
    const { why, proof } = await this.waits.checked(action, this.waits.limits());
    if (why) return { ok: false, error: why };
    // Another call may have reserved this key while preflight yielded. Its outcome is never a second dispatch.
    const reserved = this.repeat(key, digest);
    if (reserved) return reserved;
    // Checked again, with what's on disk now: the session may have been opened or closed while that yielded. What
    // follows uses this same scan.
    const changed = this.preflight(action, proof);
    if (changed) return { ok: false, error: changed };
    if (isOverlay(action)) {
      const { receipt, version } = this.store.overlaid(this.records, key, digest, action, this.now());
      if (!receipt) return this.execute(action, key);
      this.records = version; this.written(action.itemId); return receipt;
    }
    if (action.kind === "stop") return this.tracked(this.stopSession(action.itemId, key, digest));
    if (action.kind === "follow_up") {
      const live = this.rows.get(action.itemId)?.live;
      // A tap answers the question it was for, as this scan sees it, or nothing: one Pi asks instead, or none, sends
      // nothing, never a steer or a turn in its place (Local looked before the adapter's own check yielded).
      if (action.questionId !== undefined && live?.questions[0]?.questionId !== action.questionId) return { ok: false, error: ANSWERED };
      if (live) {
        if (!live.socket) return { ok: false, error: UNREACHABLE };
        const q = live.questions[0];
        if (q) return answers(this.opts.policy, "pi") ? this.tracked(this.answer(action, key, digest, live.socket, q)) : { ok: false, error: NO_ANSWERING };
        if (live.status === "waiting") return { ok: false, error: OTHER_DIALOG };
        if (!steers(this.opts.policy, "pi")) return { ok: false, error: NO_STEERING };
        return this.tracked(this.steer(action, key, digest, live.socket));
      }
    }
    const id = action.kind === "start_work" ? sessionForKey(key) : action.itemId;
    if (this.store.run(id)) return { ok: false, error: "10 & 2 is already running that session." };
    const before = action.kind === "start_work" ? "" : this.rows.get(id)?.item.lastRunAt ?? "";
    if (!this.store.begin(key, digest, id, before)) return this.repeat(key, digest) ?? { ok: false, error: "10 & 2 is already running that session." };
    return this.tracked(this.launch(action, key, id));
  }
  /** The outcome of an operation key used before, or null for a new one. */
  private repeat(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : UNKNOWN;
  }
  private async tracked(pending: Promise<Receipt>): Promise<Receipt> {
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }

  /** Stops a running Pi session: over its extension socket when open, or by signalling Driver's own `pi-turn`. */
  private async stopSession(id: string, key: string, digest: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    const live = this.rows.get(id)?.live;
    if (live?.socket) {
      const r = await talk(live.socket, { id: randomUUID(), type: "abort" }, this.opts.acceptanceTimeoutMs ?? 5000);
      this.schedule();
      if (r === "unreachable") return this.store.finish(key, { ok: false, error: UNREACHABLE });
      if (r === "silent") return this.store.finish(key, { ok: false, unknown: true, error: "Pi didn't confirm stopping that session." });
      if (r.type === "ack") return this.store.finish(key, { ok: true });
      if (r.error === "idle") return this.store.finish(key, { ok: false, error: "That session isn't running right now." });
      // An older installed Pi extension doesn't know `abort` yet; fall through to signalling our own runner if we own it.
      if (!String(r.error ?? "").startsWith("unknown type")) return this.store.finish(key, { ok: false, error: "Pi couldn't stop that session." });
      const owned = this.store.run(id);
      if (!owned || owned.pid === null || pidState(owned.pid, owned.procStart) !== "verified") {
        return this.store.finish(key, { ok: false, error: "Update 10 & 2's Pi extension to stop open Pi sessions." });
      }
    }
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") {
      try { process.kill(run.pid, "SIGTERM"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return this.store.finish(key, { ok: false, error: "10 & 2 couldn't stop that Pi session." }); }
      this.store.ended(id, run.pid);
      this.schedule();
      return this.store.finish(key, { ok: true });
    }
    return this.store.finish(key, { ok: false, error: "That session isn't running right now." });
  }

  /** Words to a session open in Pi, as if typed there: a new turn when it's idle, a steer between its steps when busy. */
  private async steer(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string, socket: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    const r = await talk(socket, { id: randomUUID(), type: "user", text: action.message, deliverAs: "steer" }, this.opts.acceptanceTimeoutMs ?? 5000);
    this.schedule();
    // The extension's ack is Pi itself saying it took the words.
    if (r === "unreachable") return this.store.finish(key, { ok: false, error: UNREACHABLE });
    if (r === "silent") return this.store.finish(key, { ok: false, unknown: true, error: "That session didn't confirm the message. 10 & 2 won't send it again." });
    if (r.type === "ack") return this.store.finish(key, { ok: true });
    return this.store.finish(key, { ok: false, error: "That session didn't take the message." });
  }

  /** The answer to a question the extension asked: the option the user named, else their own words. */
  private async answer(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string, socket: string, q: Live["questions"][number]): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    this.answered.add(key);
    const value = answersFor([{ question: q.title, options: q.options, multiSelect: false }], action.message)[q.title]!;
    const r = await talk(socket, { id: randomUUID(), type: "answer", questionId: q.questionId, value }, this.opts.acceptanceTimeoutMs ?? 5000);
    this.schedule();
    if (r === "unreachable") return this.store.finish(key, { ok: false, error: UNREACHABLE });
    if (r === "silent") return this.store.finish(key, { ok: false, unknown: true, error: "Pi may have had its answer already. 10 & 2 won't send it again." });
    if (r.type === "ack") return this.store.finish(key, { ok: true });
    return this.store.finish(key, { ok: false, error: "That question was already answered in Pi." });
  }

  /**
   * A turn of a session nothing has open, or new work, in a detached `10and2 pi-turn` (turn.ts), which carries on if the
   * connector stops. It counts as sent once the session's file records the user's words after where it ended before.
   */
  private async launch(action: Extract<Action, { kind: "start_work" | "follow_up" }>, key: string, id: string): Promise<Receipt> {
    const starting = action.kind === "start_work";
    const row = starting ? null : this.rows.get(id);
    let cwd = starting ? this.roots.get(action.placeId) : row?.cwd;
    // A worktree profile's new work runs in a fresh worktree inside the project, from the policy's `worktreeBase`.
    if (starting && cwd && action.profile.workspace === "worktree") {
      try { cwd = await addWorktree(cwd, join(".pi", "worktrees"), hash(key).slice(0, 12), this.opts.policy.worktreeBase ?? "HEAD"); }
      catch (e) { this.store.ended(id); return this.store.finish(key, { ok: false, error: (e as Error).message }); }
    }
    const sessionPath = row?.session?.path ?? null;
    let baseline = 0;
    if (sessionPath) { try { baseline = statSync(sessionPath).size; } catch { /* gone: everything in it is new */ } }
    if (!cwd || (!starting && !sessionPath)) { this.store.ended(id); return this.store.finish(key, { ok: false, error: "That session isn't visible to 10 & 2." }); }
    const runtime = starting ? action.profile.runtimeMode : this.runtimeOf(id);
    if (starting) this.store.db.prepare("INSERT OR REPLACE INTO pi_started(sessionId, runtime) VALUES(?,?)").run(id, runtime);
    const turn: Turn = { pi: this.command(), cwd, message: action.message, ...(runtime === "full-access" ? {} : { limit: runtime }),
      ...(starting ? { sessionId: id, ...(action.title ? { name: action.title } : {}), ...(action.model !== undefined ? { model: action.model } : {}) } : { session: sessionPath! }) };
    const token = hash(key).slice(0, 24), stderrPath = join(this.opts.stateDir, `${token}.stderr.log`);
    const finish = (receipt: Receipt): Receipt => {
      const saved = this.store.finish(key, receipt);
      if (receipt.ok || !receipt.unknown) { try { unlinkSync(stderrPath); } catch { /* A later startup prunes it. */ } }
      this.scan();
      return saved;
    };
    let err: number;
    try { err = openSync(stderrPath, "wx", 0o600); }
    catch { this.store.ended(id); return finish({ ok: false, error: "10 & 2 couldn't create a private run log." }); }
    let child: ChildProcess;
    try {
      child = spawn(this.opts.nodeBin ?? process.execPath, [this.opts.entryScript ?? process.argv[1]!, "pi-turn"], { cwd, detached: true, windowsHide: true, env: this.childEnv(), stdio: ["pipe", "ignore", err] });
    } catch {
      closeSync(err); this.store.ended(id);
      return finish({ ok: false, error: "10 & 2 couldn't start Pi on this machine." });
    }
    closeSync(err);
    const pid = child.pid;
    if (pid) this.store.started(id, pid, procStart(pid)); else this.store.ended(id);
    let failed = false, code: number | null | undefined;
    const over = ended(child, true);
    child.on("error", () => { failed = true; if (!this.closed) this.store.ended(id); });
    child.on("exit", (c) => { code = c; if (!this.closed && pid) this.over(id, pid); });
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify(turn) + "\n");
    child.unref();
    const deadline = Date.now() + (this.opts.acceptanceTimeoutMs ?? 15_000);
    let lines: Lines | null = sessionPath ? new Lines(sessionPath, baseline) : null;
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      const last = over();
      if (!lines) { const path = this.findSession(id, cwd); if (path) lines = new Lines(path); }
      for (const r of lines?.read() ?? []) {
        if (r?.type === "message" && r.message?.role === "user" && textOf(r.message.content).trim() === action.message.trim()) {
          return finish(starting ? { ok: true, itemId: id } : { ok: true });
        }
      }
      if (failed || code === NOT_STARTED) return finish({ ok: false, error: "Pi couldn't be started. Check that it's installed on this machine." });
      if (code === NOT_LIMITED) return finish({ ok: false, error: "This Pi didn't take the limits this computer's settings put on it, so nothing was sent. Updating Pi may fix that." });
      // The file is the only evidence, and Pi writes it itself: once Pi and its runner have ended, nothing more comes.
      if (last) break;
      await new Promise((r) => setTimeout(r, code === undefined ? 25 : 40));
    }
    return finish(UNKNOWN);
  }
  /** New work's session file: under its folder's session folder, or anywhere in the sessions folder. */
  private findSession(id: string, cwd: string): string | null {
    const suffix = `_${id}.jsonl`;
    for (const dir of [join(this.sessionsDir, sessionFolder(cwd)), this.sessionsDir]) {
      try { const f = readdirSync(dir).find((n) => n.endsWith(suffix)); if (f) return join(dir, f); } catch { /* not there */ }
    }
    try {
      for (const d of readdirSync(this.sessionsDir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const f = readdirSync(join(this.sessionsDir, d.name)).find((n) => n.endsWith(suffix));
        if (f) return join(this.sessionsDir, d.name, f);
      }
    } catch { /* not yet */ }
    return null;
  }

  async close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.shutdown = (async () => {
      if (this.rescan) clearInterval(this.rescan);
      if (this.modelsTimer) clearTimeout(this.modelsTimer);
      this.modelsStop.abort();
      this.watchHeld();
      if (this.debounce) clearTimeout(this.debounce); this.soon.stop();
      for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear();
      // Finish acceptance bookkeeping; a headless turn itself stays detached and carries on.
      await Promise.allSettled([...this.writes]);
      if (this.loaded) for (const s of this.readers.values()) if (!this.other(s.id)) this.cache.save(s, () => this.hidden(s), true);
      this.cache.close();
      this.closed = true; this.loaded = false; this.listeners.clear();
      this.store.close();
    })();
    return this.shutdown;
  }
}

/** A bounded incremental line reader used only during acceptance; it keeps no records. */
class Lines {
  private readonly path: string;
  private offset: number;
  private tail = Buffer.alloc(0);
  constructor(path: string, offset = 0) { this.path = path; this.offset = offset; }
  read(): any[] {
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return []; }
    try {
      const buffer = Buffer.alloc(64 * 1024), out: any[] = [];
      let n: number;
      while ((n = readSync(fd, buffer, 0, buffer.length, this.offset)) > 0) {
        this.offset += n; const bytes = Buffer.concat([this.tail, buffer.subarray(0, n)]);
        let pos = 0, end: number;
        while ((end = bytes.indexOf(10, pos)) !== -1) {
          try { out.push(JSON.parse(bytes.subarray(pos, end).toString("utf8"))); } catch { /* partial or irrelevant */ }
          pos = end + 1;
        }
        this.tail = Buffer.from(bytes.subarray(pos));
        if (this.tail.length > 16 * 1024 * 1024) this.tail = Buffer.alloc(0);
      }
      return out;
    } finally { closeSync(fd); }
  }
}
