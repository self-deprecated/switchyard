// One adapter for the coding agents 10 & 2 reaches through their ACP mode (the Agent Client Protocol): Gemini CLI,
// GitHub Copilot CLI and Antigravity CLI. What differs between them is a `Source` (gemini/source.ts, copilot/source.ts, antigravity/source.ts): where their
// sessions are and how to read them, which are open in a terminal or an editor, and which of their modes a launch
// profile is. The rest is here: the list and reports, settle/snooze/archive (kept by the connector, as neither has its
// own), and turns, a follow-up to a session nothing has open or new work, run by a detached `10and2 acp-turn`
// (turn.ts) so a turn carries on if the connector stops. A session open elsewhere is never sent to: neither CLI takes
// words from outside while it's open, and a second agent on one session would split it.
import { watch, existsSync, mkdirSync, openSync, closeSync, statSync, readdirSync, unlinkSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type { Action, Adapter, Checks, CodingModel, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingFor, ceilingRefusal, registeredPlaces, steers, visible, withinCeiling, RUNTIME_MODES, type Policy, type ProjectCheck, type RuntimeMode } from "../policy.ts";
import { talk, type Question } from "../pi/bridge.ts";
import { answersFor } from "../claude/adapter.ts";
import type { ThreadDocContext } from "../documents.ts";
import { addWorktree, earlierThan, finished, firstAsk, folderOf, gitRoot, isThere, lastActive, seenFolders, Soon, whenEnded, type Held } from "../work.ts";
import { isOverlay, Store } from "../claude/store.ts";
import { pidListing, pidState, procStart, runsAsked } from "../claude/registry.ts";
import { Waits, type Lister, type Proof, type Rests } from "../listing.ts";
import { ended } from "../command.ts";
import { choicesOf, describe, promptRefusal } from "../util.ts";
import { readAnew, type ProcessList } from "./processes.ts";
import type { Projection } from "./session.ts";
import type { OwnChecks } from "../checks.ts";
import type { Write } from "../typed.ts";
import { AcpClient } from "./rpc.ts";
import type { Settings, Turn } from "./turn.ts";
import { NOT_STARTED } from "./turn.ts";

/** One session as a source read it. */
export type Found = {
  id: string; cwd: string;
  /** The project it's shown (or hidden) and grouped by, where that isn't its folder: a worktree kept outside it (VS Code's). */
  root?: string;
  /** The agent's own id for it, where `id` is another program's (VS Code's). */
  loadAs?: string;
  title: string | null; createdAt: string | null; mtimeMs: number;
  /** The agent's own session folder (Copilot session-state/<id>, Gemini tmp/<project>), if any. */
  sessionDir?: string;
  projection: Projection;
  /** The user has said something in it (agents leave files for sessions never started). */
  started: boolean;
  /** The question it's waiting on the user for, in the agent itself. */
  question: string | null;
  /** What `question` is, where the agent's file says: which one, and whether it's a permission or a plan to approve. */
  waiting?: { id: string; kind: "input" | "approval"; ask: Question | null } | null;
  /** The messages the user typed in the agent itself (`Source.marksTyped`), newest last. */
  writes?: Write[];
  /** What the run a message started ran of its checks (`Source.readsChecks`), and the run going or last. */
  checksOf?(run: string | null): Checks | undefined;
  latest?: { id: string; at: string | null } | null;
  userCount: number;
  says(words: string, after: number): boolean;
};

/**
 * What `Source.sessions` may save itself; one or the other, never both. `look`: it finds every session the same way, but
 * one whose files are as they were when last read isn't read again: it's the same `Found` as then. `only`: sessions but
 * this one may be left out, and nothing is remembered of any, so what's left out isn't taken for gone or unchanged later.
 */
export type Which = { look?: boolean; only?: undefined } | { only: string; look?: undefined };

export interface Source {
  readonly agent: "gemini" | "copilot" | "antigravity" | "vscode";
  /** As the user says it: "Gemini CLI". */
  readonly name: string;
  /** The agent's ACP mode, as its program and arguments. */
  readonly command: string[];
  /** Where a worktree profile's new work goes, inside the project: `.gemini/worktrees`. */
  readonly worktrees: string;
  /** Folders whose changes mean the sessions should be read again. */
  dirs(): string[];
  /** Sessions changed since `sinceMs`, and those in `also` whenever they changed: every one read again, but for `which`. */
  sessions(sinceMs: number, also: Set<string>, which?: Which): Found[];
  /**
   * One session `sessions` gave before, as it would give it now, without a look at the others: the same `Found` when its files
   * are as they were. Null when it wouldn't be given, or only a look at them all can tell.
   */
  again(f: Found, sinceMs: number, also: Set<string>): Found | null;
  /** One session, wherever it is (new work's, once the agent has named it). */
  find(id: string, purpose?: "setup"): Found | null;
  /** Which of these are open in the agent itself now (a terminal, an editor), apart from Driver's own runs (`own` pids). */
  open(found: Found[], own: Set<number>): Set<string>;
  /** The processes the last `open` found them open in, where it would tell that one has ended without starting a program. */
  readonly holders?: Set<number>;
  /** What `open` goes by where a command lists processes: asked to be `ready` first, so `open` itself never waits. */
  readonly listing?: ProcessList;
  /** Whether `open` needs to know what runs to tell whether this one is. */
  asks?(found: Found): boolean;
  /** Those the last `open` left out only because processes couldn't be listed: any of them could be open. */
  readonly unsure?: Set<string>;
  /** `open` is a guess from when sessions were last written (Gemini's), so what Driver's own last run wrote can look open. */
  readonly openGuessed?: boolean;
  /**
   * It writes the user's words itself, in the processes a run starts, so once those have ended nothing more is written.
   * Not said for an agent that may leave that to a server of its own (Antigravity's), or where it isn't known (Copilot).
   */
  readonly writesItself?: boolean;
  /** What a launch with this mode sets: the agent's mode and options (approvals). Plan: its plan mode. */
  launch(runtime: RuntimeMode, plan: boolean): Settings;
  /** What a loaded session may keep at this ceiling; anything else is lowered to `launch(ceiling, false)`. */
  allowed(ceiling: RuntimeMode): { modes: string[]; options: Record<string, string[]> };
  /** Why a run allowed only this much can't be kept to it here, by the user's own settings for the agent. */
  exceeds?(runtime: RuntimeMode): string | null;
  /** Why this session alone can't be gone on with here. */
  refuses?(id: string): string | null;
  /** The agent's environment for Driver's runs. */
  env(): NodeJS.ProcessEnv;
  /**
   * Of these, those open where 10 & 2 can reach them (Copilot's: its extension, or Copilot's own local server), by id:
   * what it's doing, the questions it can take an answer to, and where it listens. No other open one can be reached.
   */
  live?(found: Found[]): Map<string, Reach>;
  /** What to say about an open session the agent's extension isn't reaching, when there's something to do about it. */
  reachHint?(): string | null;
  /** It reads its sessions' test runs (`Found.checksOf`), with the policy's own `checks`, which the adapter gives it. */
  readonly readsChecks?: boolean;
  checks?: OwnChecks;
  /** The agent marks what's typed in it (`Found.writes`), and never what 10 & 2 sends. */
  readonly marksTyped?: boolean;
}

/**
 * An open session 10 & 2 reaches; `pid`: what it reaches, the extension (a process of its own beside the agent's) or the
 * agent. `status`: unset where only the session's file says. `talk`: how, where it isn't the extension's `socket`.
 */
export type Reach = { pid: number; status?: "idle" | "busy" | "waiting"; questions: Question[] } & ({ socket: string; talk?: undefined } | { talk: (request: { id: string; type: string; [k: string]: unknown }, timeoutMs: number) => ReturnType<typeof talk> });
const tell = (live: Reach, request: { id: string; type: string; [k: string]: unknown }, timeoutMs: number) => live.talk ? live.talk(request, timeoutMs) : talk(live.socket, request, timeoutMs);

export type Options = {
  policy: Policy; source: Source; db: string; stateDir: string; log: (m: string) => void; now?: () => number;
  /** A one-shot call's session: `Source.sessions` is asked for no other (adapters.ts `AdapterOptions`). */
  only?: string;
  /** How long inactive sessions remain in the briefing. Open ones are always included. */
  days?: number;
  acceptanceTimeoutMs?: number;
  readCacheMs?: number;
  /** The detached runner: `<nodeBin> <entryScript> acp-turn` (this Node and the connector's own command by default). */
  nodeBin?: string;
  entryScript?: string;
  /** How often the models are read again (6 hours), and after a read that failed (5 minutes). */
  modelsEveryMs?: number;
  /** Whether the models are read, which starts the agent and leaves an unused session in it. On by default. */
  readModels?: boolean;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** A title from the first words, when the agent gives none: its first line, cut at a word to about 60 characters. */
export function shortTitle(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, " ") ?? "";
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30))}…`;
}
/** The words as the agent's prompt gets them: one starting with "/" would be taken as a command, so a space keeps it words. */
export const promptText = (message: string) => message.startsWith("/") ? ` ${message}` : message;

/** A question as Driver reads it out: "Which one? Options: Alpha / Beta." */
const questionText = (q: Question) => `${q.title}${q.options.length ? ` Options: ${q.options.join(" / ")}.` : ""}`;

/** The narrower of two runtime modes. */
const lower = (a: RuntimeMode, b: RuntimeMode): RuntimeMode => RUNTIME_MODES.indexOf(a) <= RUNTIME_MODES.indexOf(b) ? a : b;

const rootOf = (f: Found) => f.root ?? f.cwd;
type Row = { found: Found; open: boolean; unsure: boolean; live: Reach | null; item: WorkItem };

export class AcpAdapter implements Adapter {
  readonly name: string;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  private readonly opts: Options;
  private readonly source: Source;
  private readonly store: Store;
  private readonly now: () => number;
  private loaded = false;
  private closed = false;
  private closing = false;
  private shutdown: Promise<void> | null = null;
  private rows = new Map<string, Row>();
  private roots = new Map<string, string>();
  private keys = new Map<string, string>();
  private questions = new Map<string, string | null>();
  private watchers = new Map<string, FSWatcher>();
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private rescan: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private modelsTimer: NodeJS.Timeout | null = null;
  /** The agent last asked for its models: stopped at close, as it runs in the adapter's own folder. */
  private modelsClient: AcpClient | null = null;
  private writes = new Set<Promise<Receipt>>();
  private scannedAt = 0;
  /** Driver's own records as the rows were last made from them (`Store.version`). */
  private records = "";
  private models: CodingModel[] = [];
  readonly readsChecks: boolean;
  /** Only where the agent marks them: without it, nothing in its sessions is taken for the user's typing. */
  readonly personWrites?: (id: string) => Write[];
  readonly sendLeftOut?: () => boolean;

  constructor(opts: Options) {
    this.opts = opts; this.source = opts.source; this.name = opts.source.agent; this.now = opts.now ?? Date.now;
    this.readsChecks = !!opts.source.readsChecks;
    if (this.readsChecks) opts.source.checks = opts.policy.checks;
    if (opts.source.marksTyped) { this.personWrites = (id) => this.rows.get(id)?.found.writes ?? []; this.sendLeftOut = () => true; }
    this.store = new Store(opts.db);
    // What Driver started a session with (its runtime mode, so a follow-up runs the same way) and the title it gave it.
    // When Driver's last run of it ended, so what it wrote then isn't taken for a terminal's.
    this.store.db.exec("CREATE TABLE IF NOT EXISTS acp_sessions (sessionId TEXT PRIMARY KEY, runtime TEXT, title TEXT, ranAt INTEGER)");
  }
  private remembered(id: string): { runtime: RuntimeMode | null; title: string | null; ranAt: number | null } {
    const r = this.store.db.prepare("SELECT runtime, title, ranAt FROM acp_sessions WHERE sessionId=?").get(id) as { runtime: string | null; title: string | null; ranAt: number | null } | undefined;
    return { runtime: RUNTIME_MODES.includes(r?.runtime as RuntimeMode) ? r!.runtime as RuntimeMode : null, title: r?.title ?? null, ranAt: r?.ranAt ?? null };
  }
  private remember(id: string, runtime: RuntimeMode, title: string | null) {
    this.store.db.prepare("INSERT INTO acp_sessions(sessionId, runtime, title) VALUES(?,?,?) ON CONFLICT(sessionId) DO UPDATE SET runtime=excluded.runtime, title=excluded.title").run(id, runtime, title);
  }
  private ran(id: string, at: number) {
    this.store.db.prepare("INSERT INTO acp_sessions(sessionId, ranAt) VALUES(?,?) ON CONFLICT(sessionId) DO UPDATE SET ranAt=excluded.ranAt").run(id, at);
  }

  async start(): Promise<void> {
    if (this.closed || this.closing) throw new Error(`${this.source.name} adapter is closed`);
    if (this.loaded) return;
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    // A crash between reservation and spawn leaves no runner to wait for; its operation stays unknown, never resent.
    for (const run of this.store.runs()) if (run.pid === null) this.store.ended(run.sessionId);
    for (const name of readdirSync(this.opts.stateDir)) {
      if (!/^[a-f0-9]{24}\.stderr\.log$/.test(name)) continue;
      const path = join(this.opts.stateDir, name);
      try { if (statSync(path).mtimeMs < this.now() - 7 * 86_400_000) unlinkSync(path); } catch { /* pruned next time */ }
    }
    const wait = this.ready();
    if (wait) { await wait; if (this.closed || this.closing) throw new Error(`${this.source.name} adapter is closed`); }
    this.scan(); this.loaded = true;
    this.rescan = setInterval(() => this.waits.soon(() => this.safeScan()), 30_000); this.rescan.unref();
    void this.readModels();
  }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && !this.closed && !this.closing && this.opts.policy[this.source.agent] === true; }
  private schedule = () => {
    if (this.closed || this.closing || this.debounce) return;
    const timer = this.debounce = setTimeout(() => this.waits.soon(() => { if (this.debounce === timer) this.debounce = null; this.safeScan(true); }), 250); timer.unref();
  };
  private readonly waits = new Waits<Action>({ ready: () => this.ready(), rests: (a) => this.rests(a), preflight: (a, proof) => this.preflight(a, proof), up: () => this.loaded && !this.closing, policy: () => this.opts.policy });
  private async fresh(): Promise<void> {
    const due = () => Date.now() - this.scannedAt >= (this.opts.readCacheMs ?? 1000), wait = due() ? this.ready() : undefined;
    if (wait) await wait;
    if (due()) this.scan(true);
  }
  /**
   * Before a read or an event's look, where a command lists processes: that's done in the background, so the scan that
   * follows finds it made and stays in one piece. Undefined when nothing needs listing, and always on Linux.
   */
  private ready(): Promise<unknown> | undefined {
    if (this.closed) return undefined;
    const { listing } = this.source, pids = pidListing();
    if (!listing && !pids) return undefined;
    const runs = this.store.runs(), asked = pids ? runsAsked(runs) : [], seen = seenFolders(this.opts.policy);
    const waits = [asked.length ? pids!.ready(asked) : undefined,
      listing?.ready(() => this.sessions(this.cutoff(), new Set(runs.filter((r) => r.pid).map((r) => r.sessionId)), true).some((f) => f.started && seen(rootOf(f)) && this.source.asks!(f)))].filter((w) => !!w);
    return waits.length ? Promise.all(waits) : undefined;
  }
  /**
   * What a send to a session, or a stop, rests on besides what's read as it's decided. `needs`: the listings that say
   * whether it's open, or still running. `mark`: what someone else going on with it changes. Nothing where /proc or a lock
   * says it, or 10 & 2's extension reaches the session itself.
   */
  private rests(action: Action): Rests {
    const pids = pidListing(), { listing } = this.source, needs: Lister[] = [];
    if ((!listing && !pids) || (action.kind !== "follow_up" && action.kind !== "stop")) return { needs, mark: "" };
    const read = action.kind === "follow_up" || this.source.live ? this.source.find(action.itemId) : null;
    if (read && this.source.live?.([read]).has(action.itemId)) return { needs, mark: "" };
    const run = this.store.run(action.itemId), found = action.kind === "follow_up" ? read : null;
    if (pids && run && runsAsked([run]).length) needs.push(pids);
    if (listing && found && this.source.asks!(found)) needs.push(listing);
    return { needs, mark: JSON.stringify([found && [found.mtimeMs, found.userCount], run?.pid ?? null]) };
  }
  private safeScan(look = false) { if (!this.closed) { try { this.scan(look); } catch (e) { this.opts.log(`${this.name}: local scan failed (${describe(e)}); will retry`); } } }

  /**
   * What a new session can start on, as the agent's ACP mode lists it for a new session, asked in a private folder of
   * the connector's (the agent keeps an unused session there, never one of the user's projects). The one it would use
   * by itself first.
   */
  private async readModels(): Promise<void> {
    if (this.closed || this.closing || this.opts.readModels === false) return;
    const dir = join(this.opts.stateDir, "models");
    let failed = false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const client = this.modelsClient = new AcpClient(this.source.command, dir, this.source.env());
      const timer = setTimeout(() => client.child.kill(), 60_000);
      try {
        await client.initialize();
        const s = await client.session(dir);
        const list = s.models.length ? s.models : (s.configOptions.find((o) => o?.id === "model")?.options ?? []).map((o: any) => ({ modelId: String(o.value), name: String(o.name ?? o.value) }));
        const current = s.currentModelId ?? s.configOptions.find((o) => o?.id === "model")?.currentValue ?? null;
        const seen = new Set<string>();
        const models = [...list].sort((a, b) => Number(b.modelId === current) - Number(a.modelId === current))
          .filter((m) => !seen.has(m.modelId) && seen.add(m.modelId)).map((m) => ({ id: m.modelId, name: m.name }));
        if (!this.closed && !this.closing && JSON.stringify(models) !== JSON.stringify(this.models)) { this.models = models; for (const l of this.listeners) l([], false); }
        if (client.agentCapabilities?.sessionCapabilities?.close) await client.request("session/close", { sessionId: s.sessionId }).catch(() => {});
      } finally { clearTimeout(timer); void client.stop(); }
    } catch (e) {
      failed = true;
      if (!this.closing) this.opts.log(`${this.name}: couldn't read ${this.source.name}'s models (${describe(e)}); new work starts on its own`);
    }
    if (this.closed || this.closing) return;
    this.modelsTimer = setTimeout(() => void this.readModels(), failed ? 5 * 60_000 : this.opts.modelsEveryMs ?? 6 * 3_600_000);
    this.modelsTimer.unref();
    this.schedule();
  }

  /**
   * `look`, for reads and file events: the same scan, but a session whose files haven't changed isn't read again, nor its
   * row made again while all else it's made from is as it was. A computer can keep thousands, and a running one writes
   * many times a second. What sends, stops or starts anything, and the rescan every 30 s, read everything.
   */
  private scan(look = false): void {
    if (this.closed) return;
    this.scannedAt = Date.now();
    const running = this.running(), cutoff = this.cutoff(), seen = seenFolders(this.opts.policy);
    const records = this.store.version(), prior = this.rows;
    const next = this.rowsOf(this.sessions(cutoff, new Set(running.keys()), look), running, cutoff, seen, look && records === this.records);
    this.rows = next; this.records = records; this.holders = new Set(this.source.holders);
    this.refreshPlaces(seen);
    if (!this.closing) this.watchPaths(new Set(this.source.dirs()));
    this.announce([...next].filter(([id, row]) => prior.get(id) !== row), [...this.keys.keys()].filter((id) => !next.has(id)));
  }
  private cutoff() { return this.now() - (this.opts.days ?? 14) * 86_400_000; }
  private sessions(cutoff: number, running: Set<string>, look: boolean): Found[] {
    const { only } = this.opts; return this.source.sessions(cutoff, running, only ? { only } : { look });
  }
  /** Driver's runs still going, by session, once those that have ended are dropped. */
  private running(): Map<string, number> {
    // A run that ended while the connector wasn't watching (it restarted meanwhile) ended by now, near enough.
    for (const run of this.store.runs()) if (run.pid && pidState(run.pid, run.procStart) === "dead") { this.ran(run.sessionId, this.now()); this.store.ended(run.sessionId, run.pid); }
    return new Map(this.store.runs().filter((r) => r.pid).map((r) => [r.sessionId, r.pid!]));
  }
  /**
   * Before an action that sends nothing (`isOverlay`): what a full scan would say of its session, from a look at that one,
   * or at everything when it isn't listed or that can't tell. The others are looked at once after, however many actions
   * come in a row.
   */
  private lookAt(id: string) {
    let told = false;
    try { told = this.one(id); } catch { /* The look at everything says what still fails. */ }
    if (!told) this.scan(true);
    this.schedule();
  }
  /**
   * A session whose run of Driver's own has just ended is looked at by itself, and its turn's end told well before the next
   * look at everything. Nothing else is: what an agent open in a terminal has written could be half of it (Gemini writes a
   * reply, then again with the tools it calls), which that look, still due, tells of whole.
   */
  private soon = new Soon((id, records) => this.waits.soon(() => { try { if (!this.closed && !this.closing) this.one(id, records ?? this.records); } catch { /* The look that's due says what still fails. */ } }));
  /** Driver's run of a session has ended, as `write` records. */
  private over(id: string, write: () => void) {
    this.soon.add(id, this.store.after(this.records, write));
    this.schedule();
  }
  /**
   * Looks at one listed session alone, and makes its row again if anything it's made from has changed; false when it can't.
   * `early`: and nothing is changed or told but that its turn is over; the records it may be made from, if all that was
   * written to them since is that its run ended.
   */
  private one(id: string, early?: string): boolean {
    const was = this.rows.get(id), running = this.running(), records = this.store.version();
    if (!was || (records !== this.records && records !== early)) return false;
    const cutoff = this.cutoff(), f = this.source.again(was.found, cutoff, new Set(running.keys()));
    const row = f && this.rowsOf([f], running, cutoff, seenFolders(this.opts.policy), early === undefined).get(id);
    if (!row || (early !== undefined && (row.open || !finished(row.item)))) return false;
    this.rows.set(id, row); this.records = records; this.heldToo(); this.announce([[id, row]]);
    return true;
  }
  /** Just after such an action was written: its session's row and notice, as a full scan would have them. */
  private written(id: string) {
    const seen = seenFolders(this.opts.policy), row = this.rowsOf([this.rows.get(id)!.found], this.running(), this.cutoff(), seen, false).get(id);
    if (row) this.rows.set(id, row); else { this.rows.delete(id); this.refreshPlaces(seen); }
    this.heldToo();
    this.announce(row ? [[id, row]] : [], row ? [] : [id]);
  }
  /** The rows of these sessions, of those that are listed. `keep`: one is kept while all it's made from is as it was. */
  private rowsOf(sessions: Found[], running: Map<string, number>, cutoff: number, seen: ReturnType<typeof seenFolders>, keep: boolean): Map<string, Row> {
    const policy = this.opts.policy, agent = this.source.agent, found = sessions.filter((f) => f.started && seen(rootOf(f)));
    const open = this.source.open(found, new Set(running.values()));
    const lives = this.source.live?.(found) ?? new Map<string, Reach>();
    const next = new Map<string, Row>();
    for (const f of found) {
      if (!policy[agent]) continue;
      // Open where the agent says so, but not for what Driver's own last run wrote, where the source can only guess from
      // when a session was written and would take that for a terminal's. A lock (Copilot's) is exact.
      const ranAt = this.source.openGuessed && (open.has(f.id) || this.source.unsure?.has(f.id)) ? this.remembered(f.id).ranAt : null;
      const live = running.has(f.id) ? null : lives.get(f.id) ?? null;
      const elsewhere = !running.has(f.id) && !(ranAt !== null && f.mtimeMs <= ranAt + 3000);
      const p = f.projection, isOpen = !!live || (open.has(f.id) && elsewhere), unsure = !isOpen && elsewhere && !!this.source.unsure?.has(f.id);
      const was = keep ? this.rows.get(f.id) : undefined;
      if (was?.found === f && !was.live && !live && was.open === isOpen && was.unsure === unsure && was.item.group === seen(rootOf(f))!.group
        && !(was.item.snoozedUntil && Date.parse(was.item.snoozedUntil) <= this.now()) && Date.parse(was.item.updatedAt) >= cutoff) { next.set(f.id, was); continue; }
      const overlay = this.store.overlay(f.id);
      if (overlay.archived) continue;
      const question = live?.questions[0] ? questionText(live.questions[0]) : f.question ?? (live?.status === "waiting" ? `It's waiting for you in ${this.source.name}.` : null);
      const pending = isOpen && !!question;
      const questionKind = live?.questions[0] ? "input" as const : f.question ? f.waiting?.kind : undefined;
      // The extension can ask the same words twice. Include its own ID when it has one.
      const questionKey = live?.questions[0] ? JSON.stringify([f.id, live.questions[0].questionId, question]) : f.waiting ? JSON.stringify([f.id, f.waiting.id, question]) : f.id + question;
      const busy = running.has(f.id) || (live?.status ? live.status === "busy" : isOpen && p.unanswered);
      const updatedAt = [p.updatedAt, new Date(f.mtimeMs).toISOString()].filter((x): x is string => !!x).sort().at(-1)!;
      if (!isOpen && !running.has(f.id) && Date.parse(updatedAt) < cutoff) continue;
      const lastRunAt = p.lastRunAt;
      const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
      const title = f.title ?? this.remembered(f.id).title ?? (p.first ? shortTitle(p.first.text) : null) ?? `a ${this.source.name} session in ${seen(rootOf(f))!.group}`;
      const item: WorkItem = {
        id: f.id, title, group: seen(rootOf(f))!.group,
        status: pending ? "waiting" : busy ? "running" : p.status,
        updatedAt, settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
        snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !pending && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
        parentId: null, pendingQuestion: pending, questionId: pending ? hash(questionKey).slice(0, 16) : null, ...(pending && questionKind ? { questionKind } : {}),
        lastRunAt, wroteAt: p.wroteAt, createdAt: f.createdAt,
      };
      next.set(f.id, { found: f, open: isOpen, unsure, live, item });
    }
    return next;
  }
  private refreshPlaces(seen: ReturnType<typeof seenFolders>) {
    const roots = new Set([...this.rows.values()].flatMap((row) => seen(rootOf(row.found))?.root ?? []));
    this.roots.clear();
    // A visible subfolder must not grant a launch into its hidden repository parent.
    for (const root of roots) if (seen(root)) this.roots.set(hash(root).slice(0, 12), root);
    for (const root of registeredPlaces(this.opts.policy)) {
      const id = hash(root).slice(0, 12);
      if (!this.roots.has(id)) this.roots.set(id, root);
    }
  }
  /** Tells the listeners which of these rows changed in a way they show, and which sessions are `gone`. */
  private announce(rows: [string, Row][], gone: string[] = []) {
    const changed: string[] = []; let urgent = false;
    for (const [id, row] of rows) {
      const w = row.item, reply = row.found.projection.replies[0];
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.questionId, w.lastRunAt, row.open, row.unsure, reply?.messageId, reply?.text]);
      if (this.keys.get(id) !== key) { changed.push(id); urgent ||= w.pendingQuestion && this.questions.get(id) !== w.questionId; }
      this.keys.set(id, key); this.questions.set(id, w.questionId ?? null);
    }
    for (const id of gone) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    this.watchHeld();
    if (changed.length) for (const listener of this.listeners) listener(changed, urgent);
  }
  private watchPaths(wanted: Set<string>) {
    let added = false;
    for (const [path, watcher] of this.watchers) if (!wanted.has(path)) { watcher.close(); this.watchers.delete(path); }
    for (const path of wanted) {
      if (this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, this.schedule);
        watcher.on("error", () => { watcher.close(); this.watchers.delete(path); this.schedule(); });
        this.watchers.set(path, watcher); added = true;
      } catch { /* missing folders and exhausted watch limits: the periodic scan covers them */ }
    }
    // A one-shot call is over before it matters.
    if (!added || this.opts.only) return;
    // On macOS a new watch is live only a moment after it's made (pi/adapter.ts): one more look sees what changed meanwhile,
    // no sooner than that takes, whatever was already due. That one watches nothing new, so it's the last.
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null; this.schedule();
  }

  places(check: ProjectCheck = visible): Place[] {
    const agent = this.source.agent;
    if (!this.loaded || this.closed || !this.opts.policy[agent] || !allows(this.opts.policy, "start_work", agent)) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: rootOf(r.found), at: r.item.updatedAt })), undefined, check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(root) ?? null,
      models: this.models.map((m) => ({ ...m })) }));
  }
  async list(): Promise<WorkItem[]> { await this.fresh(); return [...this.rows.values()].map((r) => ({ ...r.item })); }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, rootOf(row.found))) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, rootOf(row.found))) return null;
    return { agent: this.source.agent, cwd: row.found.cwd, projectRoot: gitRoot(row.found.cwd, check) ?? row.found.cwd, sessionDir: row.found.sessionDir ?? null };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      // Check just the chosen session, without a projection retained across read errors.
      const { cwd } = this.row(id).found;
      const fresh = this.source.find(id, purpose);
      if (!fresh?.started || fresh.cwd !== cwd) throw new Error("That session couldn't be read.");
      return { text: fresh.projection.replies[0]?.text ?? "", question: null };
    }
    await this.fresh();
    const r = this.row(id), p = r.found.projection, last = p.replies[0] ?? null, { latest } = r.found;
    const checks = r.found.checksOf?.(last?.runId ?? null), running = r.item.status === "running" && latest ? r.found.checksOf?.(latest.id) : undefined;
    // Only a question 10 & 2 can answer has choices.
    const live = r.item.pendingQuestion ? r.live?.questions ?? [] : [];
    return { text: last?.text ?? "", progress: r.item.status === "running" ? p.progress : null, question: r.item.pendingQuestion ? this.asked(r) : null, choices: live.length ? choicesOf(live) : null,
      ...(checks ? { checks } : {}), ...(running && latest ? { running, runningId: latest.id, ...(latest.at ? { runningSince: latest.at } : {}) } : {}),
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...earlierThan(last?.at, p.replies) };
  }
  private asked(r: Row): string { return r.live?.questions[0] ? questionText(r.live.questions[0]) : r.found.question ?? `It's waiting for you in ${this.source.name}.`; }
  async replies(id: string): Promise<PastReply[]> { await this.fresh(); return this.row(id).found.projection.replies.map((r) => ({ ...r })); }
  async firstAsk(id: string): Promise<FirstAsk | null> { await this.fresh(); const f = this.row(id).found.projection.first; return f ? firstAsk(f.text, f.at, true) : null; }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    this.listeners.add(onChange); this.watchHeld();
    return () => { this.listeners.delete(onChange); this.watchHeld(); };
  }
  /** What has a session open (`Source.holders`), as the last look at everything found it and any at one session since. */
  private holders = new Set<number>();
  /** After a look at one session, whose holders are all that `open` just found. */
  private heldToo() { for (const pid of this.source.holders ?? []) this.holders.add(pid); }
  /** The same as Claude's, for what has a session open and for Driver's own runs. */
  private watchHeld() {
    whenEnded(this.schedule, this.closing || !this.listeners.size ? [] : [...[...this.holders].map((pid): Held => [pid, null]),
      ...[...this.rows.values()].flatMap((r): Held[] => r.live ? [[r.live.pid, null]] : []),
      ...this.store.runs().flatMap((r): Held[] => r.pid ? [[r.pid, r.procStart]] : [])]);
  }

  async check(action: Action): Promise<string | null> { return (await this.waits.checked(action)).why; }
  private preflight(action: Action, proof: Proof | null = null): string | null {
    const name = this.source.name, agent = this.source.agent;
    if (this.closed || this.closing || !this.loaded) return `${name} sessions aren't loaded right now.`;
    if (isOverlay(action)) this.lookAt(action.itemId);
    else {
      // A terminal opened a moment ago counts: words sent to its session would split it. /proc takes milliseconds to read.
      if (process.platform === "linux") readAnew();
      this.scan();
    }
    const policy = this.opts.policy;
    if (!policy[agent]) return `${name} sessions are disabled on this machine.`;
    if (!allows(policy, action.kind, agent)) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      if (!withinCeiling(policy, action.profile, agent)) return ceilingRefusal(policy, action.profile, agent, name);
      const worktrees = join(this.roots.get(action.placeId)!, this.source.worktrees);
      if (action.profile.workspace === "worktree" && existsSync(worktrees) && !visible(policy, worktrees)) return "That project's worktree folder is outside 10 & 2's visible folders.";
      return this.source.exceeds?.(action.profile.interactionMode === "plan" ? "approval-required" : action.profile.runtimeMode) ?? null;
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That session isn't visible to 10 & 2.";
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return promptRefusal(action, row.item)
      // An answer is never a message in its place: a question the extension hasn't told of can't be answered yet.
      ?? (action.questionId !== undefined && !row.live?.questions.length ? `10 & 2 can't answer that question in ${name}. Answer it there.` : null)
      ?? this.followUpRefusal(action.itemId, row) ?? this.waits.unproven(action, proof);
    if (action.kind === "stop") return this.stopRefusal(action.itemId, row) ?? this.waits.unproven(action, proof);
    return null;
  }
  private stopRefusal(id: string, row: Row): string | null {
    const name = this.source.name;
    if (row.live) {
      const going = row.live.status ? row.live.status !== "idle" : row.item.status === "running" || row.item.status === "waiting";
      return going ? null : "That session isn't running right now.";
    }
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") return null;
    if (row.item.status !== "running" && row.item.status !== "waiting") return "That session isn't running right now.";
    if (row.open) return `It's open in ${name}, where 10 & 2 can't stop it. Stop it there.`;
    return `10 & 2 can't stop that ${name} session.`;
  }
  private followUpRefusal(id: string, row: Row, check?: ProjectCheck): string | null {
    const name = this.source.name, policy = this.opts.policy, agent = this.source.agent;
    // A permission or a plan: 10 & 2 never gives one, and words sent meanwhile could be taken for it.
    if (row.item.questionKind === "approval") return `It's waiting for your approval in ${name}. Answer it there: 10 & 2 never approves anything.`;
    // Open where 10 & 2 reaches it: its question takes the answer; otherwise the words go in as typed.
    if (row.live) {
      if (row.live.questions.length) return answers(policy, agent) ? null : `It's waiting for an answer in ${name}, and this computer doesn't let 10 & 2 answer.`;
      if (row.item.pendingQuestion) return `It's waiting for your answer in ${name}. Answer it there: it isn't one that 10 & 2 can answer.`;
      return steers(policy, agent) ? null : `It's open in ${name}, and this computer doesn't let 10 & 2 send to open sessions.`;
    }
    const hint = this.source.reachHint?.();
    if (row.open) return row.found.question
      ? `It's waiting for your answer in ${name}. Answer it there${hint ? `. ${hint}` : ": 10 & 2 can't reach it."}`
      : `It's open in ${name}, where 10 & 2 can't reach it. Say it there, or close it${hint ? `. ${hint}` : "."}`;
    if (this.store.run(id)) return "10 & 2 is already running that session, or can't yet tell that its last run ended.";
    if (row.unsure) return this.source.listing?.unsure ?? "10 & 2 can't verify whether a terminal holds that session right now.";
    if (!isThere(row.found.cwd, check)) return "That session's folder isn't on this computer anymore.";
    return this.source.refuses?.(id) ?? this.source.exceeds?.(this.runtimeOf(id)) ?? null;
  }
  /** The most a follow-up to a session may run with: what Driver started it with, within the ceiling. */
  private runtimeOf(id: string): RuntimeMode {
    const ceiling = ceilingFor(this.opts.policy, this.source.agent), runtime = this.remembered(id).runtime;
    return runtime ? lower(runtime, ceiling) : ceiling;
  }
  refusals(check?: ProjectCheck): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", this.source.agent)) return {};
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) { const why = this.followUpRefusal(id, row, check); if (why) out[id] = { follow_up: why }; }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: `${this.source.name} adapter is closed.` };
    const digest = hash(JSON.stringify(action));
    const prior = this.repeat(key, digest);
    if (prior) return prior;
    // What the organization allows, which `Local` looked at just before this, may not change during a wait.
    const { why, proof } = await this.waits.checked(action, this.waits.limits());
    if (why) return { ok: false, error: why };
    const reserved = this.repeat(key, digest);
    if (reserved) return reserved;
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
      if (live) return this.tracked(this.reach(action, key, digest, live));
    }
    // New work's session has no id until the agent makes one: its run is kept under one made from the key meanwhile.
    const id = action.kind === "start_work" ? `new-${hash(key).slice(0, 24)}` : action.itemId;
    if (this.store.run(id)) return { ok: false, error: "10 & 2 is already running that session." };
    if (!this.store.begin(key, digest, id)) return this.repeat(key, digest) ?? { ok: false, error: "10 & 2 is already running that session." };
    return this.tracked(this.launch(action, key, id));
  }
  private tooOld() { return `That ${this.source.name} is too old for 10 & 2 to do that while it's open. Update it, then restart it there.`; }
  private unknown(): Receipt { return { ok: false, unknown: true, error: `I can't tell whether ${this.source.name} received that. 10 & 2 won't send it again.` }; }
  private repeat(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : this.unknown();
  }
  private async tracked(pending: Promise<Receipt>): Promise<Receipt> {
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }

  /** Stops a running ACP session: via the live extension when open, or by signalling Driver's own `acp-turn`. */
  private async stopSession(id: string, key: string, digest: string): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? this.unknown();
    const name = this.source.name;
    const live = this.rows.get(id)?.live;
    if (live) {
      const r = await tell(live, { id: randomUUID(), type: "abort" }, this.opts.acceptanceTimeoutMs ? Math.min(this.opts.acceptanceTimeoutMs, 10_000) : 10_000);
      this.schedule();
      if (r === "unreachable") return this.store.finish(key, { ok: false, error: `10 & 2 couldn't reach that session in ${name}. Is it still open?` });
      if (r === "silent") return this.store.finish(key, { ok: false, unknown: true, error: `${name} didn't confirm stopping that session.` });
      if (r?.type === "ack") return this.store.finish(key, { ok: true });
      if (r?.error === "idle") return this.store.finish(key, { ok: false, error: "That session isn't running right now." });
      return this.store.finish(key, { ok: false, error: r?.error === "unsupported" ? this.tooOld() : `${name} couldn't stop that session. Stop it there.` });
    }
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart) === "verified") {
      try { process.kill(run.pid, "SIGTERM"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return this.store.finish(key, { ok: false, error: `10 & 2 couldn't stop that ${name} session.` }); }
      this.store.ended(id, run.pid);
      this.schedule();
      return this.store.finish(key, { ok: true });
    }
    return this.store.finish(key, { ok: false, error: "That session isn't running right now." });
  }

  /**
   * Words to a session open where 10 & 2 reaches it (`Reach`): the answer to its question (the option the user named,
   * else their words), or the words as if typed there (a busy one takes them into the turn running now). It counts as
   * sent when the extension says the agent took them.
   */
  private async reach(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string, live: Reach): Promise<Receipt> {
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? this.unknown();
    const name = this.source.name, q = live.questions[0];
    const request = q
      ? { id: randomUUID(), type: "answer", questionId: q.questionId, value: answersFor([{ question: q.title, options: q.options, multiSelect: false }], action.message)[q.title]! }
      : { id: randomUUID(), type: "user", text: action.message };
    // What's open may run with more access than a turn may here: the agent says so itself, as it goes.
    const r = await tell(live, { ...request, most: RUNTIME_MODES.indexOf(ceilingFor(this.opts.policy, this.source.agent)) }, this.opts.acceptanceTimeoutMs ? Math.min(this.opts.acceptanceTimeoutMs, 10_000) : 10_000);
    this.schedule();
    if (r === "unreachable") return this.store.finish(key, { ok: false, error: `10 & 2 couldn't reach that session in ${name}. Is it still open?` });
    if (r === "silent") return this.store.finish(key, { ok: false, unknown: true, error: `${name} didn't confirm that. 10 & 2 won't send it again.` });
    if (r?.type === "ack") return this.store.finish(key, { ok: true });
    return this.store.finish(key, { ok: false, error: r?.error === "unsupported" ? this.tooOld() : r?.error === "exceeds" ? `That session runs with more access in ${name} than this computer's \`maxRuntimeMode\` allows, so nothing was sent.` : r?.error === "waiting" ? `It's waiting for you in ${name}, so nothing was sent.` : q && r?.error === "answered" ? `That question was already answered in ${name}.` : `${name} didn't take that.` });
  }

  /** What a turn runs with: a new session's profile; a follow-up, what Driver started it with, else what it has, lowered to the ceiling. */
  private settingsFor(action: Extract<Action, { kind: "start_work" | "follow_up" }>): Pick<Turn, "settings" | "exact" | "allowed"> {
    const ceiling = ceilingFor(this.opts.policy, this.source.agent);
    if (action.kind === "start_work") return { settings: this.source.launch(action.profile.runtimeMode, action.profile.interactionMode === "plan"), exact: true };
    const started = this.remembered(action.itemId).runtime !== null;
    // A session Driver started runs as it was started (out of plan mode: a follow-up to a plan is the go-ahead or a change).
    if (started) return { settings: this.source.launch(this.runtimeOf(action.itemId), false), exact: true };
    return { settings: this.source.launch(ceiling, false), exact: false, allowed: this.source.allowed(ceiling) };
  }

  /**
   * A turn in a detached `10and2 acp-turn` (turn.ts), which carries on if the connector stops. It counts as sent once
   * the session's own file records the user's words after those it held before.
   */
  private async launch(action: Extract<Action, { kind: "start_work" | "follow_up" }>, key: string, runId: string): Promise<Receipt> {
    const starting = action.kind === "start_work", name = this.source.name;
    const row = starting ? null : this.rows.get(runId);
    let cwd = starting ? this.roots.get(action.placeId) : row?.found.cwd;
    if (starting && cwd && action.profile.workspace === "worktree") {
      try { cwd = await addWorktree(cwd, this.source.worktrees, hash(key).slice(0, 12), this.opts.policy.worktreeBase ?? "HEAD"); }
      catch (e) { this.store.ended(runId); return this.store.finish(key, { ok: false, error: (e as Error).message }); }
    }
    if (!cwd || (!starting && !row)) { this.store.ended(runId); return this.store.finish(key, { ok: false, error: "That session isn't visible to 10 & 2." }); }
    const model = starting ? (action as Extract<Action, { kind: "start_work" }>).model : undefined;
    const run = this.settingsFor(action);
    const turn: Turn = { command: [...this.source.command, ...(run.exact ? run.settings?.args ?? [] : [])], cwd, message: promptText(action.message), ...(starting ? {} : { load: row!.found.loadAs ?? runId }),
      ...run, ...(model ? { model } : {}) };
    const before = row?.found.userCount ?? 0;
    const token = hash(key).slice(0, 24), stderrPath = join(this.opts.stateDir, `${token}.stderr.log`);
    let sessionId: string | null = starting ? null : runId;
    const finish = (receipt: Receipt): Receipt => {
      const saved = this.store.finish(key, receipt);
      if (receipt.ok || !receipt.unknown) { try { unlinkSync(stderrPath); } catch { /* pruned at a later start */ } }
      this.scan();
      return saved;
    };
    let err: number;
    try { err = openSync(stderrPath, "wx", 0o600); }
    catch { this.store.ended(runId); return finish({ ok: false, error: "10 & 2 couldn't create a private run log." }); }
    let child: ChildProcess;
    try {
      child = spawn(this.opts.nodeBin ?? process.execPath, [this.opts.entryScript ?? process.argv[1]!, "acp-turn"],
        { cwd, detached: true, windowsHide: true, env: this.source.env(), stdio: ["pipe", "pipe", err] });
    } catch {
      closeSync(err); this.store.ended(runId);
      return finish({ ok: false, error: `10 & 2 couldn't start ${name} on this machine.` });
    }
    closeSync(err);
    const pid = child.pid;
    if (pid) this.store.started(runId, pid, procStart(pid)); else this.store.ended(runId);
    let failed = false, code: number | null | undefined, sending = false, heard = false, said: string | null = null;
    const over = ended(child, true);
    child.on("error", () => { failed = true; if (!this.closed) this.store.ended(runId); });
    child.on("exit", (c) => { code = c; if (!this.closed && pid) this.over(sessionId ?? runId, () => { if (sessionId) this.ran(sessionId, this.now()); this.store.ended(sessionId ?? runId, pid); }); });
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify(turn) + "\n");
    // The runner's lines: the session's id as soon as it has one, then that the words are going.
    let buf = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (typeof m?.sessionId === "string" && starting && !sessionId) {
          sessionId = m.sessionId;
          // The run is the session's now, so it's listed as running and nothing else is sent to it meanwhile.
          this.store.db.prepare("UPDATE claude_runs SET sessionId=? WHERE sessionId=?").run(sessionId, runId);
          const start = action as Extract<Action, { kind: "start_work" }>;
          this.remember(sessionId!, start.profile.runtimeMode, start.title ?? null);
        }
        if (m?.sending) sending = true;
        if (typeof m?.error === "string") said = m.error;
      }
    });
    // Its exit can be seen before its last lines are. An output that failed never ends, so it never counts as read.
    child.stdout!.on("end", () => { heard = true; });
    child.stdout!.on("error", () => {});
    child.unref(); (child.stdout as any)?.unref?.();
    const deadline = Date.now() + (this.opts.acceptanceTimeoutMs ?? 30_000);
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      const last = !!this.source.writesItself && over();
      const f = sessionId ? this.source.find(sessionId) : null;
      if (f?.says(promptText(action.message), starting ? 0 : before)) return finish(starting ? { ok: true, itemId: sessionId! } : { ok: true });
      if (failed || code === NOT_STARTED) return finish({ ok: false, error: `${name} couldn't be started. Check that it's installed on this machine.` });
      // It stopped before the words went (a session it couldn't load, a mode it refused), and all it said has been read:
      // nothing was sent.
      if (code !== undefined && heard && !sending) return finish({ ok: false, error: said ? `${name} said: ${said}` : `${name} didn't take that.` });
      if (last) break;
      await new Promise((r) => setTimeout(r, code === undefined ? 50 : 100));
    }
    return finish(this.unknown());
  }

  async close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.shutdown = (async () => {
      if (this.rescan) clearInterval(this.rescan);
      this.watchHeld();
      if (this.debounce) clearTimeout(this.debounce); this.soon.stop();
      if (this.modelsTimer) clearTimeout(this.modelsTimer);
      for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear();
      await this.modelsClient?.kill();
      await Promise.allSettled([...this.writes]);
      this.closed = true; this.loaded = false; this.listeners.clear();
      this.store.close();
    })();
    return this.shutdown;
  }
}

