// OpenCode (1.19.5 and Driver-started turns on 2.6.4) as a work system: sessions come from its own database; what
// only a running process knows (busy, a question, a permission request) is asked of the processes Driver can reach
// (live.ts); a follow-up goes to the process that has the session open, or to Driver's own `opencode serve` (serve.ts)
// when nothing has. Same rules as the Claude Code adapter: a write counts as sent only on evidence that OpenCode took
// it, an operation key is used at most once, and anything refused is said in words.
import { watch, existsSync, mkdirSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { createHash } from "node:crypto";
import type { Action, ActionKind, Adapter, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingFor, ceilingRefusal, registeredPlaces, steers, viewCheck, visible, withinCeiling } from "../policy.ts";
import type { Policy, ProjectCheck, RuntimeMode } from "../policy.ts";
import { Store, type Overlay } from "../claude/store.ts";
import { Tested } from "../checks.ts";
import { t3Cwd } from "../claude/transcript.ts";
import type { ThreadDocContext } from "../documents.ts";
import { addWorktree, earlierThan, firstAsk, folderOf, gitRoot, group, isThere, lastActive } from "../work.ts";
import { ANSWERED, choicesOf, promptRefusal } from "../util.ts";
import { childAncestors, dbPathFor, iso, isRunSession, lastRows, messages, newUserMessages, nothingKept, projectRoots, questionsOf, runSteps, sessions, userMessageIds, view, withDb, writtenAfter } from "./db.ts";
import type { Asked, Kept, Last, SessionRow, View } from "./db.ts";
import { driverSessions, readTurnHistory, v2Only } from "./v2.ts";
import { activeSessions, alive, call, CallError, defaultLiveDir, endpointKey, events, healthy, pluginEndpoints, processes, timedOut } from "./live.ts";
import type { Endpoint, Proc } from "./live.ts";
import { atMost, isRules, reach, serveCeiling, sessionRules } from "./rules.ts";
import type { Rule } from "./rules.ts";
import { Serve } from "./serve.ts";
import { defaultConfigDir, openCodePluginStatus } from "./plugin.ts";
import type { Write } from "../typed.ts";

export type Options = {
  policy: Policy; db: string; stateDir: string; log: (m: string) => void;
  /** OpenCode's data folder (holding opencode.db); its default is $XDG_DATA_HOME/opencode, or $OPENCODE_DB's file. */
  dataDir?: string;
  /** OpenCode's config folder, where its plugins are (only to say when 10 & 2's isn't installed). */
  configDir?: string;
  /** How OpenCode is run: `opencode` on PATH, or a program and its first arguments (tests). */
  opencodeCommand?: string[];
  /** A one-shot call's session: no other's messages are read (adapters.ts `AdapterOptions`). */
  only?: string;
  now?: () => number;
  /** How long inactive sessions remain in the briefing. Ones a process is running are always included. */
  days?: number;
  /** How long OpenCode is given to say what an agent may do (10 s: its first look at a project took 3.7 s on an idle VM). Tests use less. */
  agentTimeoutMs?: number;
  /** The bounded wait for evidence a message arrived; never causes a resend. */
  acceptanceTimeoutMs?: number;
  /** Where the plugin announces processes (its own default). */
  liveDir?: string;
  /** How old a read may be reused (1 s). Tests use 0. */
  readCacheMs?: number;
  /** How long Driver's own server may sit idle before it's stopped (10 minutes). */
  idleMs?: number;
  /** Whether `ps` is asked for OpenCode processes the plugin doesn't announce (TUIs started with --port, or before it was installed). */
  scanProcesses?: boolean;
};

type Pending =
  | { kind: "question"; id: string; sessionId: string; ep: Endpoint; directory: string | null; questions: Asked[] }
  | { kind: "permission"; id: string; sessionId: string; ep: Endpoint; directory: string | null; permission: string; patterns: string[]; command: string | null };
type Live = {
  endpoints: Endpoint[];
  /** sessionId → the process running it. */
  busy: Map<string, Endpoint>;
  pending: Pending[];
  /** OpenCode terminal UIs Driver can't reach (no plugin, no --port), by folder. */
  unreachable: Proc[];
};
type Row = { s: SessionRow; v: View; item: WorkItem; holder: Endpoint | null; runner: Endpoint | null; pending: Pending | null; unreachable: boolean; subagents: string[] };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const UNKNOWN: Receipt = { ok: false, unknown: true, error: "I can't tell whether OpenCode received that. 10 & 2 won't send it again." };
const NO_STEERING = "It's open in OpenCode, and this computer doesn't let 10 & 2 send to open sessions.";
const UNREACHABLE = "It's open in an OpenCode that 10 & 2 can't reach. Installing 10 & 2's OpenCode plugin and restarting OpenCode fixes that.";
const CAPPED = "That session may do more than this computer lets 10 & 2 run, so 10 & 2 won't send to it.";
const NOT_REACHED = "10 & 2 couldn't reach OpenCode. Is it still open?";
const KEY_REUSED = "That operation key was already used for different words or settings.";
/** A question OpenCode is asking, said as it's asked. */
const ask = (qs: Asked[]) => qs.map((q) => `${q.question}${q.options.length ? ` Options: ${q.options.join(" / ")}.` : ""}`).join(" ");
function wants(p: Extract<Pending, { kind: "permission" }>): string {
  if (p.permission === "bash") return `run ${p.command ?? p.patterns.join(" && ")}`;
  if (p.permission === "edit") return `edit ${p.patterns.join(", ")}`;
  if (p.permission === "external_directory") return `use files outside the project${p.patterns[0] ? ` (${p.patterns[0]})` : ""}`;
  if (p.permission === "webfetch") return `fetch ${p.patterns.join(", ")}`;
  return `use ${p.permission}${p.patterns.length && p.patterns[0] !== "*" ? ` (${p.patterns.join(", ")})` : ""}`;
}
/** The answer to each question from the user's words: an option they named (each, when several may be chosen), else their words. */
export function answersFor(questions: Asked[], words: string): string[][] {
  const plain = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const said = plain(words);
  return questions.map((q) => {
    // An option's own label first (a tap sends one), so "C#" isn't taken for "C++".
    const exact = q.options.find((o) => o === words.trim()) ?? q.options.find((o) => plain(o) === said);
    if (exact) return [exact];
    const named = q.options.filter((o) => plain(o).trim() !== "" && said.includes(plain(o)));
    return q.multiple && named.length ? named : named.length === 1 ? [named[0]!] : [words];
  });
}
/** How long after a session's last change its rows stay in memory, so the next change needn't read them all. */
const KEEP_ROWS_MS = 10 * 60_000;
/**
 * How long what a session said is gone by because its rows' times say nothing changed. An OpenCode that rewrote a row and
 * left its time as it was would go unnoticed; so a session asked for after this long has all its rows read again (`fresh`).
 */
const TRUST_MS = 5 * 60_000;
/** How long reads share one listing of processes, as the other agents' do (acp/processes.ts). A send takes its own. */
const LISTING_MS = 10_000;
/** While OpenCode writes, every session is read this often, and only the ones with new rows in between (`look`). */
const WHOLE_MS = 3000;
const NO_OVERLAY: Overlay = { settledAt: null, snoozedAt: null, snoozedUntil: null, archived: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const untitled = (t: string) => !t.trim() || /^New session - \d{4}-\d\d-\d\dT/.test(t);
function subagentProgress(titles: string[]): string {
  const labels = titles.map((t) => untitled(t) ? "" : t.trim()).filter(Boolean);
  if (titles.length === 1) return labels[0] ? `Waiting on subagent: ${labels[0]}.` : "Waiting on a subagent.";
  return labels.length ? `Waiting on ${titles.length} subagents: ${labels.slice(0, 3).join("; ")}.` : `Waiting on ${titles.length} subagents.`;
}
/**
 * Whether two folders are one. On Windows case is ignored and either slash separates: OpenCode's database, the plugin
 * and the user may each spell a folder differently there (`C:/Users/Me/proj`, `c:\users\me\proj`).
 */
export function sameFolder(a: string | null, b: string | null, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false;
  return platform === "win32" ? win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase() : a === b;
}

/** agentRules: 10 & 2's own server is still starting up. */
const STARTING = Symbol("starting");

export class OpenCodeAdapter implements Adapter {
  readonly name = "opencode";
  /** It reads its threads' test runs (`Report.checks`, docs/launch/engine.md §11 stage 3.10). */
  readonly readsChecks = true;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly dbPath: string;
  readonly liveDir: string;
  private readonly opts: Options;
  private readonly store: Store;
  private readonly serve: Serve;
  private readonly now: () => number;
  private loaded = false;
  private closed = false;
  private closing = false;
  private shutdown: Promise<void> | null = null;
  private rows = new Map<string, Row>();
  private live: Live = { endpoints: [], busy: new Map(), pending: [], unreachable: [] };
  private roots = new Map<string, string>();
  private v2 = false;
  /** The last error reading OpenCode's database, until a read works again. */
  private dbError: string | null = null;
  private keys = new Map<string, string>();
  private questions = new Map<string, string | null>();
  /** Each session's view as last read (`at`), with its rows (`kept`) while it's being written; `wholeAt`: when all of them were last read. */
  private cache = new Map<string, { signature: string; v: View; at: number; wholeAt: number; kept?: Kept }>();
  private projectDirs: string[] = [];
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private watchers = new Map<string, FSWatcher>();
  private streams = new Map<string, { stop: () => void; endpoint: Endpoint }>();
  private streamTried = new Map<string, number>();
  /** The user's processes that let a scan's time run out (suspended, hung), each with the question still open to it (`hear`). */
  private silent = new Map<string, AbortController>();
  /** Which processes the actions being checked can't go on without, silent or not, until the scan they asked for is done. */
  private needed: ((ep: Endpoint) => boolean)[] = [];
  private healthyPorts = new Map<number, { ok: boolean; at: number }>();
  private rescan: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  /** Set while the rows go by an answer of the processes' that was used again: the look for when it's too old to. */
  private recheck: NodeJS.Timeout | null = null;
  private scanning: Promise<void> | null = null;
  private again = false;
  private forceLive = false;
  /** What the next scan is for: every session, or only these and (`written`) the ones with new rows. */
  private whole = false;
  private asked = new Set<string>();
  private written = false;
  /** The newest rows as the last whole scan began. Null for the next to be whole. */
  private seen: Last | null = null;
  /** When a narrow scan last read each session. */
  private readAt = new Map<string, number>();
  /** When a whole scan last began, the one due after narrow ones, and when something last changed. */
  private wholeAt = 0;
  private due: NodeJS.Timeout | null = null;
  private changedAt = 0;
  private listed: { at: number; procs: Proc[] } | null = null;
  private liveAt = 0;
  private scannedAt = 0;
  private writes = new Set<Promise<Receipt>>();
  /** Sends that answered a question, which is no message at all (`sendLeftOut`). */
  private answered = new Set<string>();
  /** Each session's test runs across its turns (`Tested`), in this adapter's store. */
  private readonly tested: Tested;

  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now;
    this.dbPath = dbPathFor(opts.dataDir);
    this.liveDir = opts.liveDir ?? defaultLiveDir();
    this.store = new Store(opts.db);
    this.tested = new Tested(this.store.db);
    this.serve = new Serve({ command: opts.opencodeCommand ?? ["opencode"], stateDir: opts.stateDir, log: opts.log, permission: serveCeiling(ceilingFor(opts.policy, "opencode")) });
  }

  async start(): Promise<void> {
    if (this.closed || this.closing) throw new Error("OpenCode adapter is closed");
    if (this.loaded) return;
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    // On macOS the watch on an open SQLite log takes effect on the next I/O turn.
    // Arm it before reading the plugin so a write just after start() can't slip past the first scan.
    if (process.platform === "darwin") this.watchPaths();
    const plugin = await openCodePluginStatus(this.opts.configDir ?? defaultConfigDir()).catch(() => null);
    await this.scan(true);
    if (this.v2) this.opts.log("opencode: on OpenCode 2, only sessions started by 10 & 2 are available");
    else if (plugin && !plugin.installed) this.opts.log("opencode: 10and2's plugin isn't installed, so sessions open in OpenCode can't be reached");
    if (this.closed || this.closing) throw new Error("OpenCode adapter is closed");
    this.loaded = true;
    // The initial scan may have announced its rows before the connector could list them.
    for (const l of this.listeners) l([], false);
    this.rescan = setInterval(() => { void this.safeScan().then(() => this.idleCheck()); }, 30_000); this.rescan.unref();
  }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && !this.closed && !this.closing && this.opts.policy.opencode && (existsSync(this.dbPath) || this.roots.size > 0); }

  private schedule = (whole = false) => {
    if (this.closed || this.closing || this.debounce) return;
    this.debounce = setTimeout(() => { this.debounce = null; void this.look(whole); }, 250); this.debounce.unref();
  };
  /**
   * Something changed, or a new watch may have missed that it did (`whole`). Every session is read, unless they were a
   * moment ago: a running turn writes many times a second. Then only those with new rows since are (a turn starts, goes on
   * and ends with new rows), and the rest is seen when a whole scan is next due: an old row edited or deleted, a rename.
   */
  private async look(whole = false): Promise<void> {
    const now = Date.now(), wait = this.wholeAt + WHOLE_MS - now;
    this.changedAt = now;
    if (whole || wait <= 0) {
      if (this.due) clearTimeout(this.due);
      this.due = null;
      return this.safeScan(this.v2);
    }
    // Not needed when a list, say, has read them all since the last change.
    this.due ??= setTimeout(() => { this.due = null; if (this.scannedAt <= this.changedAt) void this.safeScan(); }, wait); this.due.unref();
    this.written = true;
    await this.safeScan(this.v2, false);
  }
  /** Before a read: of every session, or only of `id`, whose rows are then all looked at. */
  private async fresh(id?: string) {
    const old = this.opts.readCacheMs ?? 1000, at = Math.max(this.scannedAt, (id !== undefined && this.readAt.get(id)) || 0);
    const cached = id === undefined ? undefined : this.cache.get(id);
    // Either way round: a clock set back doesn't put it off.
    if (cached && Math.abs(this.now() - cached.wholeAt) >= TRUST_MS) this.cache.delete(id!);
    else if (Date.now() - at < old) return;
    if (id !== undefined) this.asked.add(id);
    await this.scan(false, id === undefined);
  }
  private async safeScan(live = false, whole = true) { if (!this.closed) { try { await this.scan(live, whole); } catch { this.opts.log("opencode: local scan failed; will retry"); } } }
  /**
   * One scan at a time; a scan asked for meanwhile runs once more after it. The processes are asked again at most once
   * a second (a streaming reply writes the database many times a second), or always when `live` (before acting, or once
   * one said its state changed). A scan that goes by their last answer may be about news that answer is too old to have,
   * and nothing else need follow: so another look comes once that second is over, unless they're asked before.
   */
  private scan(live = false, whole = true): Promise<void> {
    this.forceLive ||= live; this.whole ||= whole || this.v2 || !!this.opts.only;
    if (this.scanning) { this.again = true; return this.scanning; }
    this.scanning = (async () => {
      try {
        do {
          this.again = false;
          const left = this.liveAt + (this.opts.readCacheMs ?? 1000) - Date.now(), probeNow = this.forceLive || left <= 0;
          const some = this.whole ? null : { ids: [...this.asked], written: this.written };
          if (this.whole) this.wholeAt = Date.now();
          this.forceLive = this.whole = this.written = false; this.asked.clear();
          if (this.recheck) clearTimeout(this.recheck);
          this.recheck = probeNow ? null : setTimeout(this.schedule, left); this.recheck?.unref();
          await this.scanOnce(probeNow, some);
        } while (this.again && !this.closed);
      } finally { this.scanning = null; this.needed = []; }
    })();
    return this.scanning;
  }

  /** Whether a scan goes on without this process: it didn't answer an earlier one, hasn't since, and no action needs it. */
  private skips(ep: Endpoint): boolean { return this.silent.has(endpointKey(ep)) && !this.needed.some((n) => n(ep)); }
  /**
   * Asks a process that let a scan's time run out again, one question at a time, until it answers or is gone; then
   * everything is read again. The question is left open, so a suspended process answers it as soon as it's resumed (and
   * is asked anew each minute, should it have been lost). It counts once it also answers in a scan's time: one that's
   * always slower would hold up the scans again.
   */
  private async hear(ep: Endpoint, path: string): Promise<void> {
    const key = endpointKey(ep), open = new AbortController();
    if (this.closing || this.silent.has(key)) return;
    this.silent.set(key, open);
    const late = (timeoutMs: number) => call(ep, "GET", path, { directory: ep.directory, timeoutMs, signal: open.signal }).then(() => false, timedOut);
    while (await late(60_000) || await late(1500)) { /* still silent */ }
    if (this.closing || this.silent.get(key) !== open) return;
    this.silent.delete(key);
    if (!this.healthyPorts.get(ep.pid)?.ok) this.healthyPorts.delete(ep.pid);
    void this.safeScan(true);
  }

  /** What the reachable processes are doing right now. */
  private async probe(): Promise<Live> {
    if (this.v2) {
      const ep = this.serve.endpoint();
      const busy = new Map<string, Endpoint>();
      if (ep) {
        const ids = await activeSessions(ep).catch(() => null);
        if (!ids) return this.live;
        for (const id of ids) busy.set(id, ep);
        if (busy.size) this.serve.lastActive = Date.now();
      }
      // The database watch covers v2. The plugin and /global/event belong to v1.
      return { busy, pending: [], endpoints: [], unreachable: [] };
    }
    // Driver's own server loads the plugin too. Its pid can be a launcher's (a Scoop shim's on Windows) rather than the
    // OpenCode announcing itself, so it's also known by the mark it was started with.
    const ours = this.serve.pid, mark = this.serve.mark;
    const plugin = pluginEndpoints(this.liveDir).filter((e) => e.pid !== ours && !(mark && e.driverServe === mark));
    // Only for terminals without the plugin. One opened since the listing shows at the next; one closed since is gone. What
    // a send, a stop or new work waits for (`needed`) is listed anew.
    if (this.opts.scanProcesses !== false && (this.needed.length || !this.listed || Date.now() - this.listed.at >= LISTING_MS)) {
      const at = Date.now(), listed = await processes();
      this.listed = listed && { at, procs: listed };
    }
    const procs = (this.listed?.procs ?? []).filter((p) => alive(p.pid));
    const endpoints: Endpoint[] = [...plugin];
    const unreachable: Proc[] = [];
    for (const p of procs) {
      if (p.pid === ours || p.kind !== "tui" || plugin.some((e) => e.pid === p.pid)) continue;
      if (p.port) {
        const ep: Endpoint = { via: "port", kind: "tui", pid: p.pid, url: `http://${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.port}`, directory: p.directory, sessions: {}, startedAt: 0 };
        // Asked once it answers; one that didn't (yet: it may be starting) is asked again now and then.
        let known = this.healthyPorts.get(p.pid);
        if (!this.skips(ep) && (!known || (!known.ok && Date.now() - known.at > 15_000))) { known = { ok: await healthy(ep, 1500, () => void this.hear(ep, "/global/health")), at: Date.now() }; this.healthyPorts.set(p.pid, known); }
        if (known?.ok) { endpoints.push(ep); continue; }
      }
      unreachable.push(p);
    }
    for (const pid of this.healthyPorts.keys()) if (!procs.some((p) => p.pid === pid)) this.healthyPorts.delete(pid);
    const serve = this.serve.endpoint();
    if (serve) endpoints.push(serve);
    const busy = new Map<string, Endpoint>(), pending: Pending[] = [], answering: Endpoint[] = [];
    await Promise.all(endpoints.map(async (ep) => {
      if (this.skips(ep)) return;
      const dirs = ep.via === "serve" ? this.serve.dirs : [ep.directory];
      let reached = false;
      for (const dir of dirs) {
        const get = (path: string) => call(ep, "GET", path, { directory: dir, timeoutMs: 1500 }).then((r) => r.status === 200 ? r.body : null, (e) => {
          if (path === "/session/status" && ep.via !== "serve" && timedOut(e)) void this.hear(ep, path);
          return null;
        });
        const [status, questions, permissions] = await Promise.all([get("/session/status"), get("/question"), get("/permission")]);
        if (status === null) continue;
        reached = true;
        for (const [id, s] of Object.entries(status ?? {})) if ((s as any)?.type === "busy" || (s as any)?.type === "retry") busy.set(id, ep);
        for (const q of Array.isArray(questions) ? questions : []) {
          if (typeof q?.id === "string" && typeof q.sessionID === "string") pending.push({ kind: "question", id: q.id, sessionId: q.sessionID, ep, directory: dir, questions: questionsOf(q) });
        }
        for (const p of Array.isArray(permissions) ? permissions : []) {
          if (typeof p?.id === "string" && typeof p.sessionID === "string") {
            pending.push({ kind: "permission", id: p.id, sessionId: p.sessionID, ep, directory: dir, permission: String(p.permission ?? "a tool"),
              patterns: Array.isArray(p.patterns) ? p.patterns.map(String) : [], command: typeof p.metadata?.command === "string" ? p.metadata.command : null });
          }
        }
      }
      if (reached) { const key = endpointKey(ep); this.silent.get(key)?.abort(); this.silent.delete(key); }
      // A socket nobody answers on is a crashed process's (or a reused pid's): left out, like a dead one.
      if (reached || ep.via === "serve") answering.push(ep);
    }));
    if ([...busy.values()].some((e) => e.via === "serve") || pending.some((p) => p.ep.via === "serve")) this.serve.lastActive = Date.now();
    return { endpoints: answering, busy, pending, unreachable };
  }

  /** What rows are made from in `live`, as text. When each process last ran a session only picks between two that did, which a send does anew. */
  private static told(live: Live): string {
    return JSON.stringify([live.endpoints.map((e) => [endpointKey(e), e.kind, e.startedAt, Object.keys(e.sessions).sort()]).sort(), [...live.busy].map(([id, e]) => [id, endpointKey(e)]).sort(),
      live.pending.map(({ ep, ...p }) => [endpointKey(ep), JSON.stringify(p)]).sort(), live.unreachable.map((p) => [p.pid, p.directory]).sort()]);
  }

  /** `some`: read only these sessions, and (`written`) those with new rows. It's a whole scan all the same when what runs or asks has changed. */
  private async scanOnce(ask: boolean, some: { ids: string[]; written: boolean } | null): Promise<void> {
    if (this.closed) return;
    const live = ask ? await this.probe() : this.live;
    if (live !== this.live && OpenCodeAdapter.told(live) !== OpenCodeAdapter.told(this.live)) some = null;
    if (ask) this.liveAt = Date.now();
    if (this.closed) return;
    const cutoff = this.now() - (this.opts.days ?? 14) * 86_400_000;
    let rows: SessionRow[];
    let ancestors = new Map<string, { rootId: string; title: string }>();
    const views = new Map<string, View>();
    /** The sessions read; null: all. */
    let read = null as Set<string> | null, projects = this.projectDirs, last = this.seen;
    try {
      rows = withDb(this.dbPath, (db) => {
        const liveIds = [...new Set([...live.busy.keys(), ...live.pending.map((p) => p.sessionId)])];
        const v2 = v2Only(db);
        if (!v2) ancestors = childAncestors(db, liveIds);
        const rootIds = [...new Set([...liveIds, ...[...ancestors.values()].map((a) => a.rootId)])];
        const written = some && this.seen && !v2 && !this.v2 ? some.written ? writtenAfter(db, this.seen) : [] : null;
        read = written && new Set([...some!.ids, ...written]);
        // Before any row is read: one put in meanwhile is then found again next time.
        if (!read) last = v2 ? null : lastRows(db);
        const only = read ? [...read] : this.opts.only ? [this.opts.only] : null;
        const found = v2 ? driverSessions(db, cutoff, liveIds, (id) => this.store.startedByDriver(id), this.opts.only) : sessions(db, cutoff, rootIds, only);
        for (const s of found) {
          const cached = this.cache.get(s.id);
          if (cached?.signature === s.signature) {
            if (this.now() - cached.at > KEEP_ROWS_MS) cached.kept = undefined;
            views.set(s.id, cached.v); continue;
          }
          // Its rows are kept from its first change on: most sessions never change again, and theirs would only fill memory.
          const kept = cached && !v2 ? cached.kept ?? nothingKept() : undefined;
          let v: View;
          if (v2) v = readTurnHistory(db, s.id);
          else {
            const { messages: msgs, parts } = messages(db, s.id, kept);
            v = view(msgs, parts, s.agent);
          }
          this.cache.set(s.id, { signature: s.signature, v, at: this.now(), wholeAt: cached?.kept ? cached.wholeAt : this.now(), kept }); views.set(s.id, v);
        }
        projects = projectRoots(db);
        if (v2 !== this.v2) { this.v2 = v2; this.again = this.forceLive = true; }
        return found;
      });
    } catch (e) {
      // Locked past the busy timeout, or not there yet: keep what was read last; the next event or rescan retries.
      const why = (e as Error).message;
      // Said once while it lasts: a database this version can't read stays so on every rescan.
      if (existsSync(this.dbPath)) { if (why !== this.dbError) this.opts.log(`opencode: couldn't read OpenCode's database (${why}); will retry`); }
      else { this.rows = new Map(); this.refreshPlaces(); }
      this.dbError = why; this.seen = null;
      this.live = live; this.scannedAt = Date.now(); this.watchPaths(); this.follow(live);
      return;
    }
    this.seen = last;
    if (!read) { this.scannedAt = Date.now(); this.readAt.clear(); }
    else for (const id of read) this.readAt.set(id, Date.now());
    this.dbError = null;
    this.live = live;
    const subBusyByRoot = new Map<string, { ep: Endpoint; titles: string[] }>();
    for (const [id, ep] of live.busy) {
      const anc = ancestors.get(id);
      if (!anc) continue;
      const entry = subBusyByRoot.get(anc.rootId) ?? { ep, titles: [] };
      entry.titles.push(anc.title);
      subBusyByRoot.set(anc.rootId, entry);
    }
    const subPendingByRoot = new Map<string, Pending>();
    for (const p of live.pending) {
      const anc = ancestors.get(p.sessionId);
      if (anc && !subPendingByRoot.has(anc.rootId)) subPendingByRoot.set(anc.rootId, p);
    }
    const next = new Map<string, Row>(), check = viewCheck(this.opts.policy);
    const linux = process.platform === "linux" && this.opts.scanProcesses !== false;
    const overlays = read ? null : this.store.overlays();
    for (const s of rows) {
      if (!this.opts.policy.opencode || !check(this.opts.policy, s.directory) || t3Cwd(s.directory)) continue;
      const named = group(s.directory, check);
      // `opencode run` is a script's run, not the user's own session, unless Driver made it.
      if (isRunSession(s) && !this.store.startedByDriver(s.id)) continue;
      const overlay = overlays ? overlays.get(s.id) ?? NO_OVERLAY : this.store.overlay(s.id);
      if (overlay.archived) continue;
      const v = views.get(s.id)!;
      const pending = live.pending.find((p) => p.sessionId === s.id) ?? subPendingByRoot.get(s.id) ?? null;
      const subBusy = subBusyByRoot.get(s.id) ?? null;
      const busyIn = live.busy.get(s.id) ?? null;
      const activeIn = busyIn ?? subBusy?.ep ?? null;
      const runner = activeIn?.kind === "run" ? activeIn : null;
      // The process that has it: one running it, else a terminal UI in its folder (one that ran it lately first).
      const tuis = live.endpoints.filter((e) => e.kind === "tui" && (sameFolder(e.directory, s.directory) || e.sessions[s.id]))
        .sort((a, b) => (b.sessions[s.id] ?? 0) - (a.sessions[s.id] ?? 0) || b.startedAt - a.startedAt);
      const holder = activeIn && !runner ? activeIn : pending?.ep ?? tuis[0] ?? null;
      const unreachable = !holder && !runner && live.unreachable.some((p) => sameFolder(p.directory, s.directory));
      // Unfinished in the database with nothing reachable running it: running in an OpenCode Driver can't reach, or its
      // process died mid-turn (the database then says so forever). Where folders can't be told, a recent write decides.
      const elsewhere = v.outcome === "incomplete" && !activeIn && (unreachable || (!linux && this.now() - s.updatedAt < 10 * 60_000));
      const waiting = !!pending || (elsewhere && !!v.asking);
      const status: WorkItem["status"] = waiting ? "waiting" : activeIn || elsewhere ? "running" : v.outcome === "incomplete" ? "idle" : v.outcome;
      const updatedAt = new Date(s.updatedAt).toISOString();
      const newer = (at: string | null) => !!at && !!v.lastRunAt && v.lastRunAt > at;
      const item: WorkItem = {
        id: s.id, title: untitled(s.title) ? `an OpenCode session in ${named}` : s.title, group: named, status, updatedAt,
        settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
        snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !waiting && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
        parentId: null, pendingQuestion: waiting, questionId: pending?.id ?? (waiting ? v.asking?.partId ?? null : null), lastRunAt: v.lastRunAt, wroteAt: v.wroteAt,
        createdAt: iso(s.createdAt),
        // A tool's permission is never given from 10 & 2: it waits for the user in OpenCode.
        ...(!waiting ? {} : { questionKind: pending?.kind === "permission" ? "approval" as const : "input" as const }),
      };
      next.set(s.id, { s, v, item, holder, runner, pending, unreachable, subagents: subBusy?.titles ?? [] });
    }
    const found = new Set(rows.map((s) => s.id));
    for (const id of read ?? this.cache.keys()) if (!found.has(id)) { this.cache.delete(id); this.tested.forget(id); }
    const moved = !read || String(projects) !== String(this.projectDirs) || [...read].some((id) => this.rows.get(id)?.s.directory !== next.get(id)?.s.directory);
    if (!read) this.rows = next;
    else for (const id of read) { const row = next.get(id); if (row) this.rows.set(id, row); else this.rows.delete(id); }
    this.projectDirs = projects;
    if (moved) this.refreshPlaces(check);
    const changed: string[] = []; let urgent = false;
    for (const [id, row] of next) {
      const w = row.item;
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.questionId, w.lastRunAt, row.v.reply?.messageId, row.v.reply?.text, !!row.holder, row.unreachable]);
      if (this.keys.get(id) !== key) { changed.push(id); urgent ||= w.pendingQuestion && this.questions.get(id) !== w.questionId; }
      this.keys.set(id, key); this.questions.set(id, w.questionId ?? null);
    }
    for (const id of read ?? this.keys.keys()) if (!next.has(id) && this.keys.has(id)) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    this.watchPaths(); this.follow(live);
    if (changed.length) for (const listener of this.listeners) listener(changed, urgent);
  }

  /** OpenCode's database folder (the database and its write-ahead log) and the plugin's folder, watched for any change. */
  private watchPaths() {
    if (this.closing || this.closed) return;
    const wanted = new Map<string, (name: string | null) => boolean>([
      // Not its -shm: reading the database changes that, and macOS reports it (Linux doesn't), so each read would start
      // the next, about four a second for good (measured on macOS). OpenCode's own writes change the -wal.
      [dirname(this.dbPath), (name) => !name || (name.startsWith(basename(this.dbPath)) && !name.endsWith("-shm"))],
      [this.liveDir, (name) => !name || name.endsWith(".json")],
    ]);
    // macOS can hold the folder's change event until the writer closes its log. Watch
    // the open log directly too. The folder still tells us when SQLite creates a new one.
    const wal = this.dbPath + "-wal";
    if (process.platform === "darwin") wanted.set(wal, () => true);
    let added = false;
    for (const [path, w] of this.watchers) if (!wanted.has(path)) { w.close(); this.watchers.delete(path); }
    for (const [path, relevant] of wanted) {
      if (this.watchers.has(path)) continue;
      try {
        const detach = () => {
          if (this.watchers.get(path) !== w) return;
          w.close(); this.watchers.delete(path); this.schedule();
        };
        const w = watch(path, { persistent: false }, (event, name) => {
          if (path === wal && event === "rename") detach(); // The watch follows the old inode.
          else if (relevant(name ? String(name) : null)) this.schedule();
        });
        w.on("error", detach);
        this.watchers.set(path, w); added = true;
      } catch { /* Not there yet: the periodic rescan finds it. */ }
    }
    if (!added) return;
    // On macOS a watch is live only a moment after it's made: a file's from the loop's next poll, a folder's once a thread
    // has begun one stream for them all again. What changed after this scan read the database but before that is told by
    // neither, so one more scan follows, no sooner than that takes, whatever was already due: this one has seen to it.
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null; this.schedule(true);
  }
  /** Each reachable process's event stream: a change there (busy, idle, a question), or its end, rescans at once. */
  private follow(live: Live) {
    if (this.closing || this.closed) return;
    const wanted = new Map(live.endpoints.map((e) => [endpointKey(e), e]));
    for (const [key, s] of this.streams) if (!wanted.has(key)) { s.stop(); this.streams.delete(key); }
    for (const [key, ep] of wanted) {
      if (this.streams.has(key) || Date.now() - (this.streamTried.get(key) ?? 0) < 5000) continue;
      this.streamTried.set(key, Date.now());
      // Only the process knows what it's doing or asks, so news of that has the next look ask it, however lately one did.
      const ask = () => { this.forceLive = true; this.schedule(); };
      const stop = events(ep, ep.via === "serve" ? "/global/event" : "/event", (type) => {
        if (/^(session\.(status|idle|error)|permission\.|question\.)/.test(type)) ask();
        else if (/^(session\.(created|updated|deleted)|message\.updated)/.test(type)) this.schedule();
      }, () => { if (this.streams.get(key)?.stop === stop) { this.streams.delete(key); ask(); } });
      this.streams.set(key, { stop, endpoint: ep });
    }
    for (const key of this.streamTried.keys()) if (!wanted.has(key)) this.streamTried.delete(key);
  }

  private refreshPlaces(check = viewCheck(this.opts.policy)) {
    this.roots.clear();
    for (const dir of new Set([...[...this.rows.values()].map((r) => r.s.directory), ...this.projectDirs])) {
      if (t3Cwd(dir) || !isThere(dir, check)) continue;
      const root = gitRoot(dir, check);
      if (root && check(this.opts.policy, root) && !t3Cwd(root)) this.roots.set(hash(root).slice(0, 12), root);
    }
    for (const root of registeredPlaces(this.opts.policy)) {
      if (t3Cwd(root)) continue;
      const id = hash(root).slice(0, 12);
      if (!this.roots.has(id)) this.roots.set(id, root);
    }
  }
  /** Where a process 10 & 2 starts for this would work: new work's project, or a session only 10 & 2's own OpenCode server has open, or none (local.ts). */
  workFolder(kind: ActionKind, id: string): string | null {
    if (kind === "start_work") return this.roots.get(id) ?? null;
    const row = kind === "follow_up" ? this.rows.get(id) : undefined;
    return row && !row.pending && (!row.holder || row.holder.via === "serve") ? row.s.directory : null;
  }
  places(check: ProjectCheck = visible): Place[] {
    if (!this.loaded || this.closed || !this.opts.policy.opencode || !allows(this.opts.policy, "start_work", "opencode")) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.s.directory, at: r.item.updatedAt })), undefined, check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(root) ?? null, models: [] }));
  }

  async list(): Promise<WorkItem[]> { await this.fresh(); return [...this.rows.values()].map((r) => ({ ...r.item })); }
  /** What a person typed in a session (db.ts `view`'s `writes`): `WorkItem.typed`. */
  personWrites(id: string): Write[] { return this.rows.get(id)?.v.writes ?? []; }
  /**
   * Whether send `key` answered OpenCode's question, which is no message at all (the Ledger then drops its row, so it
   * can't claim your same words later); asked once, after it went. A message or new work is written as the user's, which
   * the row takes.
   */
  sendLeftOut(_action: Action, key: string): boolean { return this.answered.delete(key); }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.s.directory)) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, row.s.directory)) return null;
    return { agent: "opencode", cwd: row.s.directory, projectRoot: gitRoot(row.s.directory, check) ?? row.s.directory };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      // Ask the read-only database for this id alone. No cached replies, process
      // discovery or test receipts, even if the session's signature hasn't changed.
      const folder = this.row(id).s.directory;
      return withDb(this.dbPath, (db) => {
        const v2 = v2Only(db), since = Number.MAX_SAFE_INTEGER;
        const rows = v2 ? driverSessions(db, since, [id], (key) => this.store.startedByDriver(key)) : sessions(db, since, [id]);
        const s = rows.find((row) => row.id === id);
        if (!s || s.directory !== folder || (isRunSession(s) && !this.store.startedByDriver(id))) throw new Error("That session isn't visible to 10 & 2.");
        if (v2) return { text: readTurnHistory(db, id).reply?.text ?? "", question: null };
        const { messages: msgs, parts } = messages(db, id);
        return { text: view(msgs, parts, s.agent).reply?.text ?? "", question: null };
      });
    }
    await this.fresh(id);
    const r = this.row(id), p = r.pending;
    const question = p?.kind === "question" ? ask(p.questions) : p?.kind === "permission" ? `OpenCode wants to ${wants(p)}.`
      : r.item.pendingQuestion && r.v.asking ? ask(r.v.asking.questions) : null;
    // Choices only for a question a reachable OpenCode holds (answered through it): one only read from the database
    // would take a tap as a message, and leave the question open.
    // Stage 3.10: the checks of the turn the reply ended, and of the turn still going so far (a locked database: none this
    // time, which the report says, `checksUnread`, never "no check ran").
    let checks, running, unread = false;
    try {
      if (this.v2) unread = !!r.v.reply?.runId;
      else [checks, running] = withDb(this.dbPath, (db) => [r.v.reply?.runId ? this.tested.receipts(id, r.v.reply.runId, runSteps(db, id, r.v.reply.runId, this.opts.policy.checks)) : undefined,
        r.item.status === "running" && r.v.going ? this.tested.receipts(id, r.v.going, runSteps(db, id, r.v.going, this.opts.policy.checks)) : undefined]);
    } catch { checks = running = undefined; unread = !!r.v.reply?.runId; }
    const progress = r.item.status === "running"
      ? r.v.progress ?? (r.subagents.length ? subagentProgress(r.subagents) : null)
      : null;
    return { text: r.v.reply?.text ?? "", progress, question, choices: p?.kind === "question" ? choicesOf(p.questions) : null,
      reply: r.v.reply ? { runId: r.v.reply.runId, messageId: r.v.reply.messageId, at: r.v.reply.at } : null, ...earlierThan(r.v.reply?.at, r.v.replies),
      ...(checks ? { checks } : unread ? { checksUnread: true as const } : {}), ...(running ? { running, ...(r.v.going ? { runningId: r.v.going } : {}), ...(r.v.wroteAt ? { runningSince: r.v.wroteAt } : {}) } : {}) };
  }
  async replies(id: string): Promise<PastReply[]> { await this.fresh(id); return this.row(id).v.replies.map((r) => ({ ...r })); }
  /** Every message is read, so it's complete. */
  async firstAsk(id: string): Promise<FirstAsk | null> { await this.fresh(id); const f = this.row(id).v.first; return f ? firstAsk(f.text, f.at, true) : null; }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void { this.listeners.add(onChange); return () => { this.listeners.delete(onChange); }; }

  async check(action: Action): Promise<string | null> {
    if (this.closed || this.closing || !this.loaded) return "OpenCode sessions aren't loaded right now.";
    // A send, a stop or new work waits for each process that has its session or folder, or might, silent or not: one just
    // resumed is found, and never sent past. Only the plugin says which sessions a process ran, so any on a port might.
    const id = action.kind === "start_work" ? null : action.itemId, row = id === null ? undefined : this.rows.get(id);
    const dir = action.kind === "start_work" ? this.roots.get(action.placeId) : row?.s.directory;
    if (!dir || action.kind === "start_work" || action.kind === "follow_up" || action.kind === "stop") {
      this.needed.push((ep) => !dir || sameFolder(ep.directory, dir) || (id !== null && (ep.via === "port" || !!ep.sessions[id])));
    }
    await this.scan(true);
    return this.preflight(action);
  }
  /** Checks against the last scan. */
  private preflight(action: Action): string | null {
    if (this.closed || this.closing || !this.loaded) return "OpenCode sessions aren't loaded right now.";
    if (!this.opts.policy.opencode) return "OpenCode sessions are disabled on this machine.";
    if (!allows(this.opts.policy, action.kind, "opencode")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      if (!withinCeiling(this.opts.policy, action.profile, "opencode")) return ceilingRefusal(this.opts.policy, action.profile, "opencode", "OpenCode");
      if (this.v2 && action.profile.runtimeMode !== "full-access") return "10 & 2 can't enforce that profile in OpenCode 2. Nothing was started.";
      // It lists no models to 10 & 2 yet (docs/launch/thread-model.md), so none can be chosen.
      if (action.model !== undefined) return "OpenCode can't start on a chosen model through 10 & 2 yet.";
      // OpenCode's own worktrees are experimental in 1.19.5 (and outside its session API), so Driver makes a plain one.
      const worktrees = join(this.roots.get(action.placeId)!, ".opencode", "worktrees");
      if (action.profile.workspace === "worktree" && existsSync(worktrees) && !visible(this.opts.policy, worktrees)) return "That project's worktree folder is outside 10 & 2's visible folders.";
      return null;
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That session isn't visible to 10 & 2.";
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return promptRefusal(action, row.item) ?? this.followUpRefusal(row);
    if (action.kind === "stop") return this.stopRefusal(row);
    return null;
  }
  private stopRefusal(row: Row): string | null {
    if (row.item.status !== "running" && row.item.status !== "waiting") return "That session isn't running right now.";
    if (row.runner) return "It's running in a one-off OpenCode run that 10 & 2 can't stop. Stop it in its terminal.";
    if (row.unreachable || !row.holder) return UNREACHABLE;
    return null;
  }
  private followUpRefusal(row: Row): string | null {
    if (this.v2 && ceilingFor(this.opts.policy, "opencode") !== "full-access") return CAPPED;
    const p = row.pending;
    // Driver never gives a tool permission: that's for the user, in OpenCode.
    if (p?.kind === "permission") return `It's waiting for your OK in OpenCode to ${wants(p)}. 10 & 2 doesn't give that; answer it in OpenCode.`;
    if (p?.kind === "question") return answers(this.opts.policy, "opencode") ? null : "It's asking you a question in OpenCode, and this computer doesn't let 10 & 2 answer questions.";
    if (row.runner) return "It's running in a one-off OpenCode run right now. Try again once that's done.";
    if (row.holder) return steers(this.opts.policy, "opencode") ? null : NO_STEERING;
    if (row.unreachable) return UNREACHABLE;
    if (row.item.pendingQuestion) return "It's asking you something in an OpenCode that 10 & 2 can't reach. Answer it there.";
    // Continued in Driver's own server, which runs under this machine's ceiling: a session whose own rules allow more is refused.
    if (!atMost(reach([{ permission: "*", pattern: "*", action: "allow" }, ...askAll(ceilingFor(this.opts.policy, "opencode")), ...(row.s.permission ?? [])]), ceilingFor(this.opts.policy, "opencode"))) return CAPPED;
    return null;
  }
  /** Follow-ups this machine would refuse right now, per session, from the last scan; checked again on execute. */
  refusals(): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "opencode")) return {};
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) { const why = this.followUpRefusal(row); if (why) out[id] = { follow_up: why }; }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: "OpenCode adapter is closed." };
    const digest = hash(JSON.stringify(action));
    const prior = this.repeat(key, digest);
    if (prior) return prior;
    const why = await this.check(action);
    if (why) return { ok: false, error: why };
    // A tap answers the question it was for, as the check's scan just now sees it, or nothing: one OpenCode asks instead,
    // or none, sends nothing, never a message in its place (Local looked before that scan).
    if (action.kind === "follow_up" && action.questionId !== undefined) {
      const p = this.rows.get(action.itemId)?.pending;
      if (p?.kind !== "question" || p.id !== action.questionId) return { ok: false, error: ANSWERED };
    }
    if (action.kind !== "follow_up" && action.kind !== "start_work" && action.kind !== "stop") {
      const receipt = this.store.completeOverlay(key, digest, action.itemId, action.kind, new Date(this.now()).toISOString(), action.kind === "snooze" ? action.until : undefined);
      if (!receipt) return this.repeat(key, digest) ?? UNKNOWN;
      void this.safeScan(); return receipt;
    }
    // Reserved before anything is sent: whatever happens next, this key never sends again.
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? UNKNOWN;
    if (action.kind === "start_work") return this.tracked(this.startWork(action, key));
    const row = this.rows.get(action.itemId)!;
    if (action.kind === "stop") return this.tracked(this.abortSession(key, row, row.holder!));
    if (row.pending?.kind === "question") return this.tracked(this.answer(action, key, row.pending));
    if (row.holder) return this.tracked(this.message(action, key, row, row.holder));
    return this.tracked(this.continueInServe(action, key, row));
  }
  /** An earlier outcome for this key: its receipt, unknown while it's unfinished, or a refusal for different words. */
  private repeat(key: string, digest: string): Receipt | null {
    const op = this.store.operation(key);
    if (!op) return null;
    return op.hash !== digest ? { ok: false, error: KEY_REUSED } : op.receipt ? JSON.parse(op.receipt) : UNKNOWN;
  }
  private async tracked(pending: Promise<Receipt>): Promise<Receipt> {
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }
  private finish(key: string, receipt: Receipt): Receipt { const r = this.store.finish(key, receipt); void this.safeScan(); return r; }
  /** A call's failure as a receipt: one that never reached OpenCode changed nothing; one lost on the way may have. */
  private failed(key: string, e: unknown, unreached = NOT_REACHED): Receipt {
    return this.finish(key, e instanceof CallError && !e.sent ? { ok: false, error: unreached } : UNKNOWN);
  }

  /** v1 aborts the session. v2 also says whether the interrupt reached a running turn. */
  private async abortSession(key: string, row: Row, ep: Endpoint): Promise<Receipt> {
    let r;
    try {
      if (this.v2) {
        r = await call(ep, "POST", `/api/session/${encodeURIComponent(row.s.id)}/interrupt`);
        if (r.status === 200 && r.body?.interrupted === false) return this.finish(key, { ok: false, error: "That session isn't running right now." });
        return this.finish(key, r.status === 200 && r.body?.interrupted === true ? { ok: true } : UNKNOWN);
      }
      r = await call(ep, "POST", `/session/${encodeURIComponent(row.s.id)}/abort`, { directory: row.s.directory });
    }
    catch (e) { return this.failed(key, e); }
    if (r.status >= 200 && r.status < 300) return this.finish(key, { ok: true });
    if (r.status >= 400 && r.status < 500) return this.finish(key, { ok: false, error: "OpenCode couldn't stop that session." });
    return this.finish(key, UNKNOWN);
  }

  /**
   * The words as a new user message in the session (`prompt_async`): a busy session queues them, and takes them at its
   * next step or turn. They count as sent once OpenCode records a user message with exactly these words that wasn't
   * there before.
   */
  private async message(action: Extract<Action, { kind: "follow_up" }>, key: string, row: Row, ep: Endpoint): Promise<Receipt> {
    const id = row.s.id, dir = row.s.directory;
    if (this.v2) return this.promptV2(ep, id, action.message, key, false);
    let known: Set<string>;
    try { known = withDb(this.dbPath, (db) => userMessageIds(db, id)); } catch { return this.finish(key, { ok: false, error: "10 & 2 couldn't read OpenCode's sessions just now. Nothing was sent." }); }
    let r;
    try { r = await call(ep, "POST", `/session/${encodeURIComponent(id)}/prompt_async`, { directory: dir, body: { parts: [{ type: "text", text: action.message }] } }); }
    catch (e) { return this.failed(key, e); }
    if (r.status >= 400 && r.status < 500) return this.finish(key, { ok: false, error: "OpenCode didn't take the message. 10 & 2 won't send it again." });
    if (r.status >= 300) return this.finish(key, UNKNOWN);
    if (ep.via === "serve") this.serve.use(dir);
    return this.finish(key, await this.arrived(ep, id, dir, action.message, known) ? { ok: true } : UNKNOWN);
  }
  private async arrived(ep: Endpoint, id: string, dir: string, words: string, known: Set<string>): Promise<boolean> {
    const deadline = Date.now() + (this.opts.acceptanceTimeoutMs ?? 15_000);
    let asked = 0;
    for (let looked = 0; looked < deadline && !this.closed;) {
      looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      try { if (withDb(this.dbPath, (db) => newUserMessages(db, id, known)).some((m) => m.text === words)) return true; } catch { /* locked: next time */ }
      // The process's own view too, once a second, should the database be slow to show it.
      if (Date.now() - asked > 1000) {
        asked = Date.now();
        try {
          const r = await call(ep, "GET", `/session/${encodeURIComponent(id)}/message`, { directory: dir, timeoutMs: 3000 });
          if (Array.isArray(r.body) && r.body.some((m: any) => m?.info?.role === "user" && !known.has(m.info.id)
            && (m.parts ?? []).filter((p: any) => p?.type === "text" && !p.synthetic).map((p: any) => p.text).join("\n") === words)) return true;
        } catch { /* the database may still show it */ }
      }
      await sleep(100);
    }
    return false;
  }

  /** The answer to OpenCode's question, to the process asking it; whichever answers first (there, or here) wins. */
  private async answer(action: Extract<Action, { kind: "follow_up" }>, key: string, p: Extract<Pending, { kind: "question" }>): Promise<Receipt> {
    this.answered.add(key);
    let r;
    try { r = await call(p.ep, "POST", `/question/${encodeURIComponent(p.id)}/reply`, { directory: p.directory, body: { answers: answersFor(p.questions, action.message) } }); }
    catch (e) { return this.failed(key, e); }
    if (r.status === 200 && r.body === true) return this.finish(key, { ok: true });
    if (r.status >= 400 && r.status < 500) return this.finish(key, { ok: false, error: "That question was already answered in OpenCode. 10 & 2 didn't send your answer." });
    return this.finish(key, { ok: false, unknown: true, error: "OpenCode may have had its answer already. 10 & 2 won't send it again." });
  }

  /**
   * The rules an agent runs with in this process, or null when it can't be told: STARTING when it's 10 & 2's own server,
   * not answering yet as it starts (its first look at a project can install what plugins need, as Serve says).
   */
  private async agentRules(ep: Endpoint, dir: string, agent: string): Promise<Rule[] | null | typeof STARTING> {
    try {
      const r = await call(ep, "GET", "/agent", { directory: dir, timeoutMs: this.opts.agentTimeoutMs ?? 10_000 });
      const found = Array.isArray(r.body) ? r.body.find((a: any) => a?.name === agent) : null;
      return found && isRules(found.permission) ? found.permission : null;
    } catch { return ep.via === "serve" && this.serve.warming ? STARTING : null; }
  }
  private async serveEndpoint(): Promise<Endpoint> {
    // One started under another ceiling (an earlier policy) is replaced while it has nothing running.
    const permission = serveCeiling(ceilingFor(this.opts.policy, "opencode"));
    if (!this.serve.matches(permission) && ![...this.live.busy.values(), ...this.live.pending.map((p) => p.ep)].some((e) => e.via === "serve")) await this.serve.stop();
    return this.serve.ensure();
  }

  /**
   * A session nothing has open, continued in Driver's own server, which runs every agent under this machine's ceiling.
   * The session's agent and its own rules there are checked against the ceiling first; one that may do more is refused.
   */
  private async continueInServe(action: Extract<Action, { kind: "follow_up" }>, key: string, row: Row): Promise<Receipt> {
    let ep: Endpoint;
    try { ep = await this.serveEndpoint(); }
    catch (e) { this.opts.log(`opencode: ${(e as Error).message}`); return this.finish(key, { ok: false, error: "10 & 2 couldn't start OpenCode on this computer." }); }
    this.serve.use(row.s.directory);
    if (this.v2) return this.message(action, key, row, ep);
    const agent = row.v.agent ?? row.s.agent ?? "build";
    const rules = await this.agentRules(ep, row.s.directory, agent);
    if (rules === STARTING) return this.finish(key, { ok: false, error: "OpenCode is still starting up on this computer, so nothing was sent. Try again in a minute." });
    if (!rules) return this.finish(key, { ok: false, error: "10 & 2 can't tell what that session may do, so it won't send to it." });
    if (!atMost(reach([...rules, ...(row.s.permission ?? [])]), ceilingFor(this.opts.policy, "opencode"))) return this.finish(key, { ok: false, error: CAPPED });
    return this.message(action, key, row, ep);
  }

  /**
   * New work: a session made in the project's folder, or a fresh worktree inside it (`.opencode/worktrees/10and2-<id>`,
   * from the policy's `worktreeBase`), with the profile's agent (`plan` for a plan) and rules for its
   * runtime mode, then the words as its first message. Made in an OpenCode terminal open in that folder, if there is
   * one (it shows in its session list there), else in Driver's own server.
   */
  private async startWork(action: Extract<Action, { kind: "start_work" }>, key: string): Promise<Receipt> {
    let root = this.roots.get(action.placeId)!;
    if (action.profile.workspace === "worktree") {
      try { root = await addWorktree(root, join(".opencode", "worktrees"), createHash("sha256").update(key).digest("hex").slice(0, 12), this.opts.policy.worktreeBase ?? "HEAD"); }
      catch (e) { return this.finish(key, { ok: false, error: (e as Error).message }); }
    }
    const tui = this.live.endpoints.filter((e) => e.kind === "tui" && sameFolder(e.directory, root)).sort((a, b) => b.startedAt - a.startedAt)[0];
    let ep: Endpoint;
    try { ep = tui ?? await this.serveEndpoint(); }
    catch (e) { this.opts.log(`opencode: ${(e as Error).message}`); return this.finish(key, { ok: false, error: "10 & 2 couldn't start OpenCode on this computer." }); }
    if (ep.via === "serve") this.serve.use(root);
    const plan = action.profile.interactionMode === "plan", agent = plan ? "plan" : "build";
    if (this.v2) {
      // Keep OpenCode's own agent permissions. The v1 OPENCODE_PERMISSION ceiling isn't a v2 contract.
      if (action.profile.runtimeMode !== "full-access" || ep.via !== "serve" || !withinCeiling(this.opts.policy, action.profile, "opencode")) return this.finish(key, { ok: false, error: CAPPED });
      let result;
      try {
        result = await call(ep, "POST", "/api/session", { body: { location: { directory: root }, agent, title: action.title } });
      } catch (e) { return this.failed(key, e); }
      const session = result.body?.data;
      if (result.status !== 200 || typeof session?.id !== "string" || !session.id.startsWith("ses") ||
          session.agent !== agent || !sameFolder(session.location?.directory, root)) return this.finish(key, UNKNOWN);
      this.store.markStarted(session.id);
      return this.promptV2(ep, session.id, action.message, key, true);
    }
    const agentRules = await this.agentRules(ep, root, agent);
    if (agentRules === STARTING) return this.finish(key, { ok: false, error: "OpenCode is still starting up on this computer, so nothing was started. Try again in a minute." });
    if (!agentRules) return this.finish(key, { ok: false, error: plan ? "OpenCode here has no plan agent, so 10 & 2 can't start a plan." : "10 & 2 can't tell what OpenCode here would allow, so it won't start work." });
    const rules = sessionRules(action.profile.runtimeMode, agentRules, plan);
    if (!atMost(reach([...agentRules, ...rules]), action.profile.runtimeMode)) return this.finish(key, { ok: false, error: "OpenCode's settings here allow more than that profile, so 10 & 2 won't start it." });
    let made;
    try { made = await call(ep, "POST", "/session", { directory: root, body: { ...(action.title ? { title: action.title } : {}), agent, ...(rules.length ? { permission: rules } : {}) } }); }
    catch (e) { return this.failed(key, e); }
    const id = made.body?.id;
    if (made.status >= 400 && made.status < 500) return this.finish(key, { ok: false, error: "OpenCode didn't start that session. Nothing was sent." });
    if (made.status !== 200 || typeof id !== "string" || !id.startsWith("ses")) return this.finish(key, UNKNOWN);
    this.store.markStarted(id);
    let r;
    try { r = await call(ep, "POST", `/session/${encodeURIComponent(id)}/prompt_async`, { directory: root, body: { agent, parts: [{ type: "text", text: action.message }] } }); }
    catch (e) {
      if (e instanceof CallError && !e.sent) void call(ep, "DELETE", `/session/${encodeURIComponent(id)}`, { directory: root }).catch(() => {});
      return this.failed(key, e);
    }
    if (r.status >= 400 && r.status < 500) {
      void call(ep, "DELETE", `/session/${encodeURIComponent(id)}`, { directory: root }).catch(() => {});
      return this.finish(key, { ok: false, error: "OpenCode didn't take the message. 10 & 2 won't send it again." });
    }
    if (r.status >= 300) return this.finish(key, UNKNOWN);
    return this.finish(key, await this.arrived(ep, id, root, action.message, new Set()) ? { ok: true, itemId: id } : UNKNOWN);
  }

  /** A v2 prompt returns the inbox item it queued. Check both the destination and the exact message. */
  private async promptV2(ep: Endpoint, id: string, text: string, key: string, start: boolean): Promise<Receipt> {
    if (ep.via !== "serve" || ceilingFor(this.opts.policy, "opencode") !== "full-access") return this.finish(key, { ok: false, error: CAPPED });
    let r;
    try { r = await call(ep, "POST", `/api/session/${encodeURIComponent(id)}/prompt`, { body: { text } }); }
    catch (e) { return this.failed(key, e); }
    const item = r.body?.data;
    if (r.status !== 200 || item?.sessionID !== id || item.type !== "user" || item.payload?.text !== text) return this.finish(key, UNKNOWN);
    return this.finish(key, start ? { ok: true, itemId: id } : { ok: true });
  }

  /** Stops Driver's own server once it has run nothing, and been asked nothing, for a while. */
  private idleCheck() {
    if (!this.serve.running || this.writes.size) return;
    if ([...this.live.busy.values()].some((e) => e.via === "serve") || this.live.pending.some((p) => p.ep.via === "serve")) return;
    if (Date.now() - this.serve.lastActive >= (this.opts.idleMs ?? 10 * 60_000)) void this.serve.stop();
  }

  async close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.shutdown = this.stop();
    return this.shutdown;
  }
  private async stop(): Promise<void> {
    if (this.rescan) clearInterval(this.rescan);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.recheck) clearTimeout(this.recheck);
    if (this.due) clearTimeout(this.due);
    for (const w of this.watchers.values()) w.close(); this.watchers.clear();
    for (const s of this.streams.values()) s.stop(); this.streams.clear();
    for (const open of this.silent.values()) open.abort();
    await Promise.allSettled([...this.writes]);
    await this.scanning?.catch(() => {});
    // Driver's own server stops with the connector unless it's still running a turn or waiting on the user: then it's
    // left to finish, and the next connector picks it up (its record is kept) and stops it once it's idle.
    if (this.serve.running) {
      const live = await this.probe().catch(() => null);
      const working = !live || [...live.busy.values()].some((e) => e.via === "serve") || live.pending.some((p) => p.ep.via === "serve");
      if (!working) await this.serve.stop(false);
      else this.opts.log("opencode: leaving the background OpenCode server to finish its turn");
    }
    this.closed = true; this.loaded = false; this.listeners.clear();
    this.store.close();
  }
}

/** Every permission a mode leaves to the user, as rules: what Driver's own server adds to each agent's. */
function askAll(ceiling: RuntimeMode): Rule[] {
  const env = serveCeiling(ceiling);
  return env ? Object.keys(JSON.parse(env)).map((permission): Rule => ({ permission, pattern: "*", action: "ask" })) : [];
}

/**
 * For setup: OpenCode's top-level sessions from the last two weeks, and how many OpenCode terminals Driver can reach
 * now (through the plugin). Read cheaply, starting nothing.
 */
export function openCodeCounts(dataDir?: string, liveDir = defaultLiveDir()): { sessions: number; open: number } {
  let count = 0;
  try {
    count = withDb(dbPathFor(dataDir), (db) => (db.prepare("SELECT count(*) AS n FROM session WHERE parent_id IS NULL AND time_archived IS NULL AND time_updated >= ?").get(Date.now() - 14 * 86_400_000) as { n: number }).n);
  } catch { /* none yet */ }
  const open = new Set(pluginEndpoints(liveDir).filter((e) => e.kind === "tui" && alive(e.pid)).map((e) => e.pid)).size;
  return { sessions: count, open };
}
