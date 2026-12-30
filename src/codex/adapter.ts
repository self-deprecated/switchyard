// The Codex CLI as a work system, through its shared app-server daemon (measured on codex-cli 0.167.0 and 0.180.0):
// threads are items, read with `thread/list` and `thread/turns/list`; live state comes from the daemon's global
// notifications. Where no daemon runs, an app-server of our own reads the same files (`startOwn`), and a turn runs in a
// process of its own (`launch`). A session another Codex has open (a terminal without the daemon, an editor's or the
// desktop app's) is read from its file, and sent to through Codex's own queue (`queue`).
// Writes, after the user's spoken yes: a follow-up steers a running turn (`turn/steer`), starts a turn in a thread
// something has open, or loads one nothing has open and starts a turn there (`thread/resume` + `turn/start`); new work
// is `thread/start` + `turn/start`; a question Codex asks (`item/tool/requestUserInput`) is answered. Commands Codex
// wants to run are never approved. Settle, snooze and archive stay on this computer, as for Claude Code.
//
// Codex has no command ids that dedupe, so every write is at most once: the operation store reserves the key first,
// and an outcome Driver can't confirm stays unknown and is never sent again.
import { createHash } from "node:crypto";
import { accessSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import type { Action, ActionKind, Adapter, Checks, FirstAsk, ItemStatus, CodingModel, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { checksIn, receipts, stepsOf, Tested, type OwnChecks, type Step } from "../checks.ts";
import { allows, answers, ceilingFor, ceilingRefusal, registeredPlaces, steers, viewCheck, visible, withinCeiling } from "../policy.ts";
import type { Policy, ProjectCheck, RuntimeMode } from "../policy.ts";
import { NO_OVERLAY, Store } from "../claude/store.ts";
import { t3Cwd } from "../claude/transcript.ts";
import { titleFrom } from "../t3/adapter.ts";
import type { ThreadDocContext } from "../documents.ts";
import { addWorktree, EARLIER_MAX, earlierThan, firstAsk, folderOf, gitRoot, group, lastActive } from "../work.ts";
import { ANSWERED, choicesOf, goAhead, promptRefusal } from "../util.ts";
import { digestOf, newest, type Write } from "../typed.ts";
import { VERSION } from "../version.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { execFileCommand, spawnCommand } from "../command.ts";
import { CodexRpc, ConnectionError, RpcError } from "./rpc.ts";
import type { ConnectOptions, ServerRequest } from "./rpc.ts";
import { above, capFor, reachOf, recordedReach, recordedSettings, SETTINGS } from "./settings.ts";
import type { Said, Turn as OwnTurn } from "./turn.ts";
import { pidState, procStart } from "../claude/registry.ts";

export type Options = {
  client?: { name: string; title: string; version: string };
  policy: Policy;
  /** Codex's home ($CODEX_HOME, else ~/.codex). */
  codexHome?: string;
  /** A one-shot call's session: no other thread's turns or question are read (adapters.ts `AdapterOptions`). */
  only?: string;
  /** How Codex is run: `codex` on PATH, or a program and its first arguments (tests). */
  codexCommand?: string[];
  /**
   * How the daemon is reached: its socket (macOS, Linux), or Codex's own relay to it, `codex app-server proxy` (Windows,
   * where the socket is a kind Node can't open).
   */
  transport?: "socket" | "proxy";
  /** Driver's own records for Codex: settle, snooze, archive, and every write's outcome. */
  db: string;
  /** Not used yet: Codex keeps its own state. Accepted so every adapter is set up alike. */
  stateDir?: string;
  log: (m: string) => void;
  now?: () => number;
  /** How long threads nothing has loaded stay in the briefing. Loaded and running ones are always included. */
  days?: number;
  /** How long a write waits for Codex to take it; never causes a resend. */
  acceptanceTimeoutMs?: number;
  /** False: never start Codex's daemon when it isn't running (tests); it's also off when Codex's own config turns it off. */
  autoStart?: boolean;
  /** False: with no daemon, never run an app-server of our own to read and continue sessions with. As `autoStart` by default. */
  ownServer?: boolean;
  /** What runs a turn where there's no daemon: `<nodeBin> <entryScript> codex-turn` (this Node and the connector's own command by default). */
  nodeBin?: string;
  entryScript?: string;
  /** How often the thread list is read again besides the daemon's notifications (30 s). */
  refreshMs?: number;
  /** Through the proxy: how often the connection is checked for a daemon that went away (15 s). */
  heartbeatMs?: number;
  /** How long connecting to Codex may take before it's given up on (10 s). */
  connectTimeoutMs?: number;
  /** Whether the models new work can start on are read (Codex may fetch its catalog online first). On by default. */
  readModels?: boolean;
  /** How long starting Codex's daemon may take before it's ended (10 min): its first start for a Codex version installs it. */
  daemonStartMs?: number;
  /** The system, for what differs on Windows: its sandbox, and folders whatever their case (tests set it). */
  platform?: NodeJS.Platform;
};

/** A thread as `thread/list` and `thread/read` give it: only the fields used here. */
type Thread = {
  id: string; name: string | null; preview: string; cwd: string; createdAt?: number; updatedAt: number; ephemeral?: boolean;
  status: { type: "notLoaded" | "idle" | "systemError" | "active"; activeFlags?: string[] };
  originator?: string | null; path?: string | null; cliVersion?: string; source?: unknown; threadSource?: string | null; parentThreadId?: string | null;
};
type Item = { type: string; id: string; text?: string; phase?: string | null; clientId?: string | null; content?: { type: string; text?: string }[]; startedAtMs?: number | null;
  /** On an agent message: said while it carries on (`async`), and what it asks that way (`Asked`). */
  delivery?: string | null; questions?: { title: string; options?: string[] | null }[] | null };
type Turn = { id: string; status: "completed" | "interrupted" | "failed" | "inProgress"; items: Item[]; startedAt: number | null; completedAt: number | null };
/** A thread's newest turns, and whether it has older ones. */
type Recent = { turns: Turn[]; more: boolean };
/**
 * A message whose turn starts this soon after the turn before it ended was queued while that ran (Tab in Codex's
 * terminal), not typed after its reply: Codex dates the turn's end in whole seconds and the message as it's taken
 * (0.167.0: the busy turn's end 21:55:55.2, the queued message's 55.2), so a second for the rounding and two for the rest.
 */
const QUEUED_MS = 3000;

/**
 * Tests passed or failed (docs/launch/engine.md §11 stage 3.10): what a turn ran of its checks, from its items in full
 * (the summary view `readTurns` keeps has only its messages): each `commandExecution` that's a check (`checksIn`), with
 * its `exitCode` and the folder it ran in (`cwd`), and each `fileChange` applied (`turnSteps`). Only the kind, the
 * result and the table's label are kept; a report folds them through the thread's runs before it (`Tested`).
 */
export function turnChecks(items: any[], own: OwnChecks = {}): Checks | undefined {
  return receipts(turnSteps(items, own));
}
function turnSteps(items: any[], own: OwnChecks = {}): Step[] {
  const steps: Step[] = [];
  for (const i of items) {
    if (i?.type === "fileChange" && i.status === "completed") steps.push("edit");
    if (i?.type !== "commandExecution" || typeof i.command !== "string") continue;
    const ok = typeof i.exitCode === "number" && (i.status === "completed" || i.status === "failed") ? i.exitCode === 0 : null;
    steps.push(...stepsOf(checksIn(i.command, own), ok, typeof i.aggregatedOutput === "string" ? i.aggregatedOutput : "", typeof i.cwd === "string" ? i.cwd : null));
  }
  return steps;
}
/** A request Codex sent this connection about a thread: a question or an approval. Its id only means something here. */
type Held = { rpc: CodexRpc; id: number | string; method: string; params: any };
/**
 * What a running turn asked without stopping for the answer (`request_user_input_async`, from 0.153.0 and how the
 * gpt-6 models ask): an agent message with questions, not a request. Like Codex's terminal, it stands until the turn ends or
 * the user says something in it.
 */
type Asked = { id: string; turnId: string; questions: Question[] };
type Row = { thread: Thread; item: WorkItem; turns: Turn[]; subagents: Thread[]; asked: Asked | null };

/** The parent thread id of a Codex subagent thread, when Codex links it either directly or via `source.subAgent.thread_spawn`. */
export function parentOf(t: Pick<Thread, "parentThreadId" | "source">): string | null {
  if (typeof t.parentThreadId === "string" && t.parentThreadId) return t.parentThreadId;
  const src = t.source as Record<string, unknown> | null | undefined;
  const sub = src && typeof src === "object" ? (src.subAgent ?? src.subagent) as Record<string, unknown> | undefined : undefined;
  const spawn = sub && typeof sub === "object" ? (sub.thread_spawn ?? sub.threadSpawn) as Record<string, unknown> | undefined : undefined;
  const id = spawn?.parent_thread_id ?? spawn?.parentThreadId;
  return typeof id === "string" && id ? id : null;
}

function subagentProgress(subs: Thread[]): string {
  const labels = subs.map((s) => s.name?.trim() || (s.preview?.trim() ? titleFrom(s.preview) : "")).filter(Boolean);
  if (subs.length === 1) return labels[0] ? `Waiting on subagent: ${labels[0]}.` : "Waiting on a subagent.";
  return labels.length ? `Waiting on ${subs.length} subagents: ${labels.slice(0, 3).join("; ")}.` : `Waiting on ${subs.length} subagents.`;
}

const QUESTION = "item/tool/requestUserInput";
const APPROVALS = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
  "mcpServer/elicitation/request", "execCommandApproval", "applyPatchApproval"]);

const UNKNOWN: Receipt = { ok: false, unknown: true, error: "I can't tell whether Codex received that. 10 & 2 won't send it again." };
const NO_STEERING = "It's open in Codex, and this computer doesn't let 10 & 2 send to open sessions.";
const NO_ANSWERS = "Codex is asking a question, and this computer doesn't let 10 & 2 answer them. Answer it in Codex.";
const ELSEWHERE = "That session is open in a Codex window 10 & 2 can't reach.";
const NOT_CONNECTED = "Codex isn't connected right now.";
const NO_SUCH_MODEL = "Codex doesn't offer that model now.";
/**
 * The most threads' turns read at once. Codex's daemon answers calls side by side (measured on 0.180.0), but gains by it
 * only as the session's history is kept. New sessions (paginated): 4 at once take about half the time of one by one for
 * up to twice the daemon's CPU, and 8 are no quicker for three times it. Older ones (legacy): 4 take about a fifth of the
 * time and 8 less still, for no more CPU.
 */
const TURNS_AT_ONCE = 4;
/** An answer slower than this has the reads go one by one again: a daemon that's behind mustn't hold up a send too. */
const QUICK_MS = 250;
/** How long one read of a thread's turns may take on its own. */
const TURNS_MS = 20_000;
/** How often Codex's models are read again besides at each connect. */
const MODELS_MS = 3600_000;
const REUSED = "That operation key was already used for different words or settings.";
const REFUSED = "Codex didn't take that. Nothing was sent.";
/** Whether a thread no server here has loaded has a newest turn with no end, which Codex then calls interrupted (0.180.0). */
const unended = (t: Thread, turn: Turn | undefined) => t.status.type === "notLoaded" && !!turn && !turn.completedAt && ["interrupted", "inProgress"].includes(turn.status);
const NO_SANDBOX = "Codex can't edit on its own here until its Windows sandbox is set up. Set it up in Codex, then try again.";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** A held question's or approval's id, as its item's `questionId` says it. */
const heldId = (h: Held) => hash(`${h.method}:${h.params?.itemId ?? ""}:${h.params?.approvalId ?? ""}`).slice(0, 24);
/** A UUID made from the operation key, as the message's `clientUserMessageId`: how its turn is found again. */
export function messageIdFor(key: string): string {
  const b = createHash("sha256").update("driver:codex:message:v1\0" + key).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const iso = (unixSeconds: number | null | undefined) => typeof unixSeconds === "number" && unixSeconds > 0 ? new Date(unixSeconds * 1000).toISOString() : null;
const text = (t: string) => [{ type: "text", text: t, text_elements: [] }];

const plain = (s: string) => ` ${s.replace(/\([^)]*\)/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
type Question = { id: string; question: string; isOther?: boolean; options?: { label: string }[] | null };
/**
 * The answers to a request_user_input from the user's words: the option they named, or else their words, when the
 * question takes any answer. One that takes only its options and isn't given one is refused, in words.
 */
export function answersFor(questions: Question[], words: string): { answers: Record<string, { answers: string[] }> } | { error: string } {
  if (!questions.length) return { error: "10 & 2 can't see Codex's question, so nothing was sent." };
  const out: Record<string, { answers: string[] }> = {};
  const said = plain(words);
  for (const q of questions) {
    const options = q.options ?? [];
    // An option's own label first (a tap sends one), so "Deploy (later)" isn't taken for "Deploy".
    const exact = options.find((o) => o.label === words.trim()) ?? options.find((o) => plain(o.label) === said);
    const named = options.filter((o) => plain(o.label).trim() && said.includes(plain(o.label)));
    const pick = exact ?? (named.length === 1 ? named[0] : undefined);
    if (pick) out[q.id] = { answers: [pick.label] };
    else if (q.isOther !== false || !options.length) out[q.id] = { answers: [words] };
    else return { error: `That question takes one of its options: ${options.map((o) => o.label).join(" / ")}. Nothing was sent.` };
  }
  return { answers: out };
}
/** The answers to an `Asked`, as the message Codex's terminal and desktop app send for them (from 0.156.0; undocumented). */
export function asyncReply(questions: Question[], answers: Record<string, { answers: string[] }>): string {
  // Codex looks for mentions in a message's text: what the model wrote mustn't make one.
  const field = (v: string) => JSON.stringify(v).replaceAll("$", "\\u0024").replaceAll("@", "\\u0040");
  const entries = questions.map((q) => `{"answer":${JSON.stringify(answers[q.id]!.answers.join("\n"))},"question":${field(q.question.slice(0, 170))},"questionItemId":${field(q.id)}}`);
  return `<send_user_message_question_reply>\n[${entries.join(",")}]\n</send_user_message_question_reply>`;
}
/** A turn's unanswered question of that kind, if any. */
function askedIn(turn: Turn): Asked | null {
  const at = turn.items.findLastIndex((i) => i.type === "agentMessage" && !!i.questions?.length);
  if (at < 0 || turn.items.slice(at + 1).some((i) => i.type === "userMessage")) return null;
  const item = turn.items[at]!;
  return { id: hash(`async:${item.id}`).slice(0, 24), turnId: turn.id, questions: item.questions!.map((q, n) => ({
    id: JSON.stringify(["request_user_input_async", item.id, n]), question: q.title, isOther: true, options: (q.options ?? []).map((label) => ({ label })) })) };
}
/** What a held approval asks for, as a clause ("wants to run npm test"). */
function wants(h: Held): string {
  const p = h.params ?? {};
  if (h.method === "item/commandExecution/requestApproval" || h.method === "execCommandApproval") {
    const cmd = typeof p.command === "string" ? p.command : Array.isArray(p.command) ? p.command.join(" ") : null;
    return cmd ? `wants to run ${cmd.replace(/\s+/g, " ").slice(0, 300)}` : "wants to run a command";
  }
  if (h.method === "item/fileChange/requestApproval" || h.method === "applyPatchApproval") return "wants to change files";
  if (h.method === "item/permissions/requestApproval") return "wants more permissions";
  return "needs your input";
}

/** Folders Codex's config.toml marks trusted (`[projects."<path>"]` with `trust_level = "trusted"`), that exist. */
export function trustedProjects(configToml: string): string[] {
  const out: string[] = [];
  let current: string | null = null;
  for (const line of configToml.split("\n")) {
    const table = /^\s*\[\s*projects\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(line);
    if (table) { current = table[1] !== undefined ? table[1].replace(/\\(["\\])/g, "$1") : table[2]!; continue; }
    if (/^\s*\[/.test(line)) { current = null; continue; }
    if (current && /^\s*trust_level\s*=\s*["']trusted["']/.test(line) && isAbsolute(current) && existsSync(current)) out.push(current);
  }
  return out;
}
/** Whether Codex's own config turns off starting its daemon (`daemon_auto_start = false` under [features]). */
export function daemonDisabled(configToml: string): boolean {
  let features = false;
  for (const line of configToml.split("\n")) {
    if (/^\s*\[/.test(line)) { features = /^\s*\[\s*features\s*\]/.test(line); continue; }
    if (features && /^\s*daemon_auto_start\s*=\s*false\b/.test(line)) return true;
    if (!features && /^\s*features\s*\.\s*daemon_auto_start\s*=\s*false\b/.test(line)) return true;
  }
  return false;
}
/**
 * Whether Codex's config sets up its Windows sandbox: `sandbox = "elevated"` or `"unelevated"` under [windows] (a
 * profile's too), or one of its older switches under [features]. Without it, Codex on Windows runs workspace-write as
 * read-only, asking before every edit. Set anywhere counts: in a profile not in use, Codex only does what it did before.
 */
export function windowsSandbox(configToml: string): boolean {
  const mode = /(?:^|[\s.{,])sandbox\s*=\s*["'](?:elevated|unelevated)["']/;
  const legacy = /(?:^|[\s.{,])(?:experimental_windows_sandbox|elevated_windows_sandbox|enable_experimental_windows_sandbox)\s*=\s*true\b/;
  return configToml.split("\n").some((line) => !/^\s*#/.test(line) && (mode.test(line) || legacy.test(line)));
}

/** A daemon that's away for this many tries, a second apart (5 minutes), is then looked for every 10 s (as T3 Code is). */
const MISSING_TRIES = 300;

export class CodexAdapter implements Adapter {
  readonly name = "codex";
  /** It reads its threads' test runs (`Report.checks`, docs/launch/engine.md §11 stage 3.10). */
  readonly readsChecks = true;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly codexHome: string;
  readonly socketPath: string;
  private readonly opts: Options;
  private readonly store: Store;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private rpc: CodexRpc | null = null;
  private loaded = false;
  private closed = false;
  private retryMs = 1000;
  /** Tries in a row that found no daemon here. */
  private missing = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  /** When the last start of Codex's daemon ended: the next waits a minute from then. */
  private daemonEndedAt = 0;
  /** Whether the connection is to an app-server of our own, there being no daemon, and when one last couldn't be started. */
  private alone = false;
  private aloneFailedAt = 0;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private readonly threads = new Map<string, Thread>();
  /** The newest turns (up to three, newest first) of each thread, and the `updatedAt` and status they were read at. */
  private readonly turns = new Map<string, { at: number; status: string; turns: Turn[] }>();
  private readonly held = new Map<string, Held>();
  /** Threads this connection subscribed to (`thread/resume`), and why: a question to watch, or a write. */
  private readonly subscribed = new Map<string, Set<string>>();
  /** What the last rebuild made of the threads. Read through `rows` and `roots`, which first do one that's due. */
  private readonly built = { rows: new Map<string, Row>(), roots: new Map<string, string>() };
  private due: NodeJS.Immediate | null = null;
  /** Threads whose state a notification changed since the last rebuild: told even if it's back to what it was. */
  private readonly moved = new Set<string>();
  private get rows() { this.flush(); return this.built.rows; }
  private get roots() { this.flush(); return this.built.roots; }
  private readonly keys = new Map<string, string>();
  private readonly questions = new Map<string, string | null>();
  private readonly listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private readonly writes = new Set<Promise<unknown>>();
  /** The message ids of 10 & 2's own sends (`messageIdFor` each operation's key): never you writing (`writesOf`). */
  private readonly own = new Set<string>();
  private readonly stale = new Set<string>();
  private turnsTimer: NodeJS.Timeout | null = null;
  /**
   * Stage 3.10: a finished turn's checks once read in full, by turn id (a finished turn doesn't change), so a report
   * reads turns in full only for a turn still going or one not read yet (the review's finding on 3.10: every report read
   * the newest three in full, every command's output with them).
   */
  private readonly receipted = new Map<string, Checks | null>();
  /** What a new thread can start on (`model/list`, less hidden ones), as Codex last said. */
  private models: CodingModel[] = [];
  private modelsTimer: NodeJS.Timeout | null = null;
  /** Each thread's test runs across its turns (`Tested`), in this adapter's store. */
  private readonly tested: Tested;

  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now; this.platform = opts.platform ?? process.platform;
    this.codexHome = resolve(opts.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"));
    this.socketPath = join(this.codexHome, "app-server-control", "app-server-control.sock");
    this.store = new Store(opts.db);
    this.tested = new Tested(this.store.db);
    for (const key of this.store.operationKeys()) this.own.add(messageIdFor(key));
  }

  /** Connects (starting Codex's daemon if it isn't running and that's allowed) and reads the threads once; then keeps both current. */
  async start(): Promise<void> {
    if (this.closed) throw new Error("Codex adapter is closed");
    await this.connect();
    this.refreshTimer = setInterval(() => { void this.lookForDaemon(); void this.refresh(); }, this.opts.refreshMs ?? 30_000); this.refreshTimer.unref();
    this.modelsTimer = setInterval(() => void this.readModels(), MODELS_MS); this.modelsTimer.unref();
  }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && !this.closed && this.rpc !== null && !this.rpc.closed && this.opts.policy.codex; }

  // --- The connection ---------------------------------------------------------------------------------------------

  private connecting: Promise<void> | null = null;
  /** One attempt at a time: a write waiting to reconcile and the retry timer share it. */
  private connect(): Promise<void> {
    if (this.closed || (this.rpc && !this.rpc.closed)) return Promise.resolve();
    this.connecting ??= this.attempt().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  private async attempt(): Promise<void> {
    let rpc: CodexRpc;
    try {
      rpc = await this.open();
    } catch (e) {
      // Through the proxy, a socket file with no daemon behind it (on Windows it stays after a restart) ends the proxy as
      // either a refused connection or a hang-up, whichever Node sees first: either is a daemon to start, which Codex
      // answers cheaply ("alreadyRunning") if there is one after all.
      const missing = ["ENOENT", "ECONNREFUSED"].includes((e as NodeJS.ErrnoException)?.code ?? "")
        || (this.proxy && !(e instanceof RpcError) && !(e instanceof ConnectionError));
      if (missing && await this.startDaemon()) return this.attempt();
      const own = missing ? await this.startOwn() : null;
      if (own) return this.adopt(own, true);
      // Looking for the socket again is nearly free: every second, so it's fresh as soon as the daemon is back, and less often
      // once it's away for longer than a restart. Said once, not each time. Anything else keeps backing off, such as a
      // socket file nothing answers behind (Windows), where each try starts Codex's proxy.
      if (missing && (!this.proxy || (e as NodeJS.ErrnoException).code === "ENOENT")) {
        if (!this.missing) this.opts.log("codex: can't reach Codex (its daemon isn't running); retrying every second, then every 10");
        this.retryMs = ++this.missing < MISSING_TRIES ? 1000 : 10_000;
      } else {
        this.missing = 0;
        this.opts.log(`codex: can't reach Codex (${missing ? "its daemon isn't running" : (e as Error).message}); retrying in ${this.retryMs / 1000}s`);
      }
      this.retry();
      return;
    }
    return this.adopt(rpc, false);
  }
  private async adopt(rpc: CodexRpc, alone: boolean): Promise<void> {
    if (this.closed) { rpc.close(); return; }
    this.alone = alone;
    this.rpc = rpc; this.retryMs = 1000; this.missing = 0;
    this.held.clear(); this.subscribed.clear();
    this.opts.log(`codex: ${alone ? "no daemon runs, so reading with an app-server of our own" : "connected"} (${(rpc.init.userAgent ?? "unknown version").split(" ")[0]})`);
    rpc.onClose((err) => {
      if (this.rpc !== rpc) return;
      this.rpc = null;
      this.held.clear(); this.subscribed.clear();
      if (this.closed) return;
      this.opts.log(`codex: connection lost (${err.message}); reconnecting`);
      this.recompute(this.loaded);
      this.retry();
    });
    // Not waited for: Codex may fetch its catalog online first, and a write reconciling waits on this connect.
    void this.readModels();
    const reconnecting = this.loaded;
    await this.refresh();
    // The daemon can come back with exactly the same threads and models.
    if (reconnecting && this.rpc === rpc) for (const l of this.listeners) l([], false);
  }
  private get proxy() { return (this.opts.transport ?? (process.platform === "win32" ? "proxy" : "socket")) === "proxy"; }
  private open(): Promise<CodexRpc> {
    // The proxy would only say it can't connect: no socket is no daemon, which starts it (attempt). Not existsSync: on
    // Windows it stats the file, which Node can't do for a socket's (EACCES), so it's false while the daemon runs.
    try { if (this.proxy) accessSync(this.socketPath); } catch { return Promise.reject(Object.assign(new Error("its daemon isn't running"), { code: "ENOENT" })); }
    return CodexRpc.connect(this.proxy ? () => this.proxied() : this.socketPath, { ...this.connection, heartbeatMs: this.proxy ? this.opts.heartbeatMs ?? 15_000 : undefined });
  }
  private get client() { return { clientName: this.opts.client?.name ?? "switchyard", clientTitle: this.opts.client?.title ?? "Switchyard", version: this.opts.client?.version ?? VERSION }; }
  private get connection(): ConnectOptions {
    return {
      ...this.client, timeoutMs: this.opts.connectTimeoutMs,
      optOut: ["item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta",
        "item/fileChange/outputDelta", "item/plan/delta", "thread/tokenUsage/updated", "account/rateLimits/updated"],
      onNotification: (m, p) => this.onNotification(m, p),
      onRequest: (r) => this.onRequest(r),
    };
  }
  /**
   * With no daemon, and none to be started: an app-server of our own (`codex app-server`, over its stdin and stdout),
   * which reads every session from Codex's files as the daemon does. No session is ever loaded into it, since it would end
   * their turns as it stops: those run in a process of their own (`launch`). Null when Codex can't be run, asked again
   * a minute later.
   */
  private async startOwn(): Promise<CodexRpc | null> {
    if (!(this.opts.ownServer ?? this.opts.autoStart !== false) || this.closed || this.now() - this.aloneFailedAt < 60_000) return null;
    try {
      return await CodexRpc.over(spawnCommand(...this.codex(["app-server"]), { stdio: ["pipe", "pipe", "ignore"], env: this.env, cwd: this.codexHome }), this.connection);
    } catch (e) {
      this.aloneFailedAt = this.now();
      this.opts.log(`codex: couldn't run an app-server of our own (${(e as Error).message})`);
      return null;
    }
  }
  /** While reading with our own app-server: moves to the daemon once there is one, between writes. */
  private async lookForDaemon() {
    if (!this.alone || this.connecting || this.writes.size) return;
    const own = this.rpc, daemon = await this.open().catch(() => null);
    if (!daemon) return;
    if (this.rpc !== own || this.writes.size) { daemon.close(); return; }
    this.connecting = this.adopt(daemon, false).finally(() => { this.connecting = null; });
    own?.close();
    await this.connecting;
  }
  private get env() { return { ...process.env, CODEX_HOME: this.codexHome }; }
  private codex(args: string[]): [string, string[]] {
    const [bin, ...first] = this.opts.codexCommand ?? ["codex"];
    return [bin!, [...first, ...args]];
  }
  /** `codex app-server proxy`, which relays its stdin and stdout to the daemon's socket, as the connection's stream. */
  private proxied(): Duplex {
    const child = spawnCommand(...this.codex(["app-server", "proxy"]), { stdio: ["pipe", "pipe", "pipe"], env: this.env });
    let said = "";
    child.stderr!.on("data", (d) => { said = (said + d).slice(-1000); });
    // Node takes its own streams here too (its types name only web streams).
    const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! } as any) as Duplex;
    // What ws and http ask of a socket.
    Object.assign(stream, { setTimeout: () => stream, setNoDelay: () => stream, setKeepAlive: () => stream });
    const gone = (e: Error & { code?: string }) => { e.code ??= "ECONNREFUSED"; stream.destroy(e); };
    // A connection given up on (terminated mid-handshake) ends the stream with an error nobody else waits for.
    stream.on("error", () => {});
    child.on("error", gone);
    child.on("exit", (code) => gone(new Error(`Codex's proxy stopped (${code})${said.trim() ? `: ${said.trim().split("\n").at(-1)}` : ""}`)));
    // The proxy outlives both its input ending and the daemon going away: once this side is done with it, it's stopped.
    const stop = () => { child.stdin!.destroy(); if (child.exitCode === null) child.kill(); };
    stream.on("finish", stop);
    stream.on("close", stop);
    return stream;
  }
  private retry() {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.connect(); }, this.retryMs);
    this.retryTimer.unref();
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }
  /**
   * Starts Codex's shared daemon the way Codex itself does (`codex app-server daemon start`, idempotent), one at a time
   * (connect) and a minute after the last start ended, unless that's off here or in Codex's config. True when it says
   * it's running.
   */
  private async startDaemon(): Promise<boolean> {
    if (this.opts.autoStart === false || this.closed || this.now() - this.daemonEndedAt < 60_000) return false;
    let config = "";
    try { config = readFileSync(join(this.codexHome, "config.toml"), "utf8"); } catch { /* none: defaults */ }
    if (daemonDisabled(config)) return false;
    this.opts.log("codex: starting Codex's daemon (the first start after installing or updating Codex can take a few minutes)");
    // Its first start for a Codex version installs it (on Windows, about 450 MB copied), which a cut-off start leaves
    // behind, half done. So it's waited for, and one still going past the limit is ended with all it started.
    const { out, said } = await new Promise<{ out: string; said: string }>((done) => {
      let late = false, settled = false, grace: NodeJS.Timeout | undefined;
      const finish = (r: { out: string; said: string }) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); done(r); };
      const child = execFileCommand(...this.codex(["app-server", "daemon", "start"]), { maxBuffer: 1024 * 1024, env: this.env }, (err, stdout, stderr) =>
        finish({ out: err ? "" : stdout, said: late ? "it took too long" : err ? stderr || err.message : "" }));
      // On Windows the whole tree (npm's launcher, and the codex.exe it runs); elsewhere the launcher, which passes it on.
      // Over either way soon after, so a start nothing could end doesn't stop Codex being tried again.
      const timer = setTimeout(() => {
        late = true;
        if (process.platform === "win32" && child?.pid) execFileCommand("taskkill", ["/pid", String(child.pid), "/T", "/F"], { timeout: 10_000 }, (err) => { if (err) child.kill(); });
        else child?.kill();
        grace = setTimeout(() => finish({ out: "", said: "it took too long" }), 15_000);
      }, this.opts.daemonStartMs ?? 600_000);
    });
    this.daemonEndedAt = this.now();
    const status = out.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((o) => o && typeof o.status === "string")?.status;
    if (status === "started" || status === "alreadyRunning" || status === "running") { this.opts.log(`codex: started Codex's daemon (${status})`); return true; }
    // Codex says why, such as Windows' "start the Windows daemon from a non-elevated terminal".
    this.opts.log(`codex: couldn't start Codex's daemon${said.trim() ? ` (${said.trim().split("\n").at(-1)})` : ""}`);
    return false;
  }

  // --- Reading ----------------------------------------------------------------------------------------------------

  /**
   * The models a new thread can start on, from `model/list` (Codex's picker's: it may fetch its catalog online once),
   * a few pages at most, less hidden ones. A failure keeps the last list; the brain is told when it changes.
   */
  private async readModels() {
    const rpc = this.rpc;
    if (!rpc || !this.opts.policy.codex || this.opts.readModels === false) return;
    const models: CodingModel[] = [];
    try {
      let cursor: string | null = null;
      for (let page = 0; page < 5; page++) {
        const r: any = await rpc.request("model/list", { limit: 100, ...(cursor ? { cursor } : {}) });
        for (const m of r?.data ?? []) {
          if (m?.hidden || typeof m?.id !== "string" || !m.id || m.id.length > 200 || m.id.trim() !== m.id || models.some((o) => o.id === m.id)) continue;
          const name = typeof m.displayName === "string" && m.displayName.trim() ? m.displayName.trim() : m.id;
          models.push({ id: m.id, name });
        }
        cursor = typeof r?.nextCursor === "string" ? r.nextCursor : null;
        if (!cursor) break;
      }
    } catch (e) {
      if (!(e instanceof ConnectionError)) this.opts.log(`codex: couldn't read Codex's models (${(e as Error).message}); new work starts on its own`);
      return;
    }
    if (this.rpc !== rpc || this.closed || JSON.stringify(models) === JSON.stringify(this.models)) return;
    this.models = models;
    for (const l of this.listeners) l([], false);
  }

  /** Reads the thread list again (and the newest turns of whatever changed). One at a time; a call meanwhile runs once more after. */
  private refresh(): Promise<void> {
    if (this.refreshing) { this.again = true; return this.refreshing; }
    this.refreshing = (async () => {
      try {
        do { this.again = false; await this.readAll(); } while (this.again && !this.closed);
      } catch (e) {
        if (!(e instanceof ConnectionError)) this.opts.log(`codex: reading threads failed (${(e as Error).message})`);
      } finally { this.refreshing = null; }
    })();
    return this.refreshing;
  }
  private async readAll() {
    const rpc = this.rpc;
    if (!rpc || !this.opts.policy.codex) return;
    const cutoff = (this.now() - (this.opts.days ?? 14) * 86_400_000) / 1000;
    const seen = new Map<string, Thread>();
    const alone = this.opts.only ? await this.askAlone(rpc, this.opts.only, cutoff) : null;
    if (alone) seen.set(alone.id, alone);
    let cursor: string | null = null;
    for (let page = 0; page < 20 && !alone; page++) {
      // Every provider (the default is only the configured one's), interactive sources only (not `codex exec` runs).
      // The first read lets Codex check its index against its session files (slower); later ones read the index only.
      const r: any = await rpc.request("thread/list", { limit: 100, sortKey: "updated_at", sortDirection: "desc", modelProviders: [], archived: false, cursor, useStateDbOnly: this.loaded },
        this.loaded ? 20_000 : 60_000);
      for (const t of (r?.data ?? []) as Thread[]) seen.set(t.id, t);
      cursor = r?.nextCursor ?? null;
      const last = (r?.data ?? []).at(-1) as Thread | undefined;
      if (!cursor || !last || last.updatedAt < cutoff) break;
    }
    // Loaded threads count however old: something has them open. With one thread asked for alone, its subagents at work are
    // among them, as ever: the list has none (no interactive thread is a subagent, nor has a parent).
    const loaded: string[] = ((await rpc.request("thread/loaded/list", {}))?.data ?? []).filter((id: unknown) => typeof id === "string");
    for (const id of loaded) {
      if (seen.has(id)) continue;
      const known = this.threads.get(id);
      if (known && known.ephemeral && !parentOf(known)) continue;
      try { const r: any = await rpc.request("thread/read", { threadId: id }); if (r?.thread) seen.set(id, r.thread); }
      catch (e) { if (e instanceof ConnectionError) throw e; }
    }
    if (this.rpc !== rpc) return;
    for (const [id, t] of seen) this.threads.set(id, t);
    for (const id of [...this.threads.keys()]) if (!seen.has(id)) this.threads.delete(id);
    for (const id of [...this.turns.keys()]) if (!this.threads.has(id)) this.turns.delete(id);
    await this.readMany(this.unread());
    const first = !this.loaded;
    this.loaded = true;
    this.recompute(first);
    for (const row of this.rows.values()) if ((!this.opts.only || row.thread.id === this.opts.only) && this.waitingFlag(row.thread)) {
      const watching = this.watchQuestion(row.thread.id);
      // A one-shot call ends before Codex would have said what it asks, and which question that is: it waits for it here.
      if (first && this.opts.only && this.waitingFlag(row.thread) === "question") {
        await watching;
        for (const end = Date.now() + 2000; !this.held.has(row.thread.id) && !this.unreadable.has(row.thread.id) && this.rpc === rpc && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
        this.recompute();
      }
    }
  }
  /**
   * A one-shot call's thread without the list, which has Codex go through a hundred session files a page: its row in
   * Codex's index (from 0.180.0), if that lists it and its session file bears it out, since only the list has Codex put
   * right an index that's behind its files. Null for anything else, a Codex that doesn't know the filter too: the list then
   * says what it always did.
   */
  private async askAlone(rpc: CodexRpc, id: string, cutoff: number): Promise<Thread | null> {
    let t: Thread | undefined;
    try {
      const r: any = await rpc.request("thread/list", { limit: 1, sortKey: "updated_at", sortDirection: "desc", modelProviders: [], archived: false, includedThreadIds: [id], useStateDbOnly: true });
      t = r?.data?.[0];
    } catch (e) {
      if (rpc.closed) throw e;
      return null;
    }
    if (t?.id !== id || !this.listed(t) || !t.path) return null;
    const head = headOf(t.path, 256 * 1024), file = metaOf(head);
    // The list leaves out one with nothing said in it, though the index may still have it.
    if (!/"type":"(?:user_message|UserMessage)"/.test(head)) return null;
    if (file?.id !== id || file.cwd !== t.cwd || file.source !== t.source || (file.originator ?? null) !== (t.originator ?? null) || (file.thread_source ?? null) !== (t.threadSource ?? null)) return null;
    // An open one is listed however old, and Codex is writing it. Any other's file was last written when the index says, or
    // something has changed it since (Codex's own are within a second).
    if (t.status.type !== "notLoaded") return t;
    try { return t.updatedAt >= cutoff && Math.abs(statSync(t.path).mtimeMs / 1000 - t.updatedAt) < 5 ? t : null; } catch { return null; }
  }
  /**
   * Listed threads whose turns aren't read as they are now, or that no server here runs with a turn that hadn't ended:
   * nothing tells of its end, and Codex dates a thread in whole seconds, so that can leave the date as it was. One at
   * work here too, as nothing tells of a question it asks as it goes. Each is looked at only when it's next, as it may
   * change meanwhile.
   */
  private *unread(): Generator<string> {
    for (const t of this.threads.values()) {
      const cached = this.turns.get(t.id);
      if ((!this.opts.only || t.id === this.opts.only) && this.listed(t) && (!cached || cached.at !== t.updatedAt || cached.status !== t.status.type || t.status.type === "active" || unended(t, cached.turns[0]))) yield t.id;
    }
  }
  /** The reads of several threads' turns, one lot after another, so that `TURNS_AT_ONCE` is the most there are. */
  private reads: Promise<void> = Promise.resolve();
  private readMany(ids: Iterator<string>): Promise<void> {
    const run = this.reads.then(() => this.readSome(ids));
    this.reads = run.catch(() => {});
    return run;
  }
  /**
   * One at first, one more with each quick answer, and one again after a slow one. A read with others beside it may be
   * answered after all of them, so it has as long as they'd have one by one: a daemon that would answer each in time on
   * its own never runs out of it here. A lost connection ends the lot: nothing more is asked.
   */
  private async readSome(ids: Iterator<string>) {
    const reading = new Set<Promise<void>>();
    let width = 1;
    for (;;) {
      while (reading.size < width) {
        const { value: id, done } = ids.next();
        if (done) break;
        const from = performance.now();
        const one: Promise<void> = this.readTurns(id, width === 1 ? TURNS_MS : TURNS_MS * TURNS_AT_ONCE).then(() => {
          reading.delete(one);
          width = performance.now() - from < QUICK_MS ? Math.min(width + 1, TURNS_AT_ONCE) : 1;
        });
        reading.add(one);
      }
      if (!reading.size) return;
      await Promise.race(reading);
    }
  }
  private turnSummaries(rpc: CodexRpc, id: string, timeoutMs = TURNS_MS, limit = 3) {
    return rpc.request<any>("thread/turns/list", { threadId: id, limit, sortDirection: "desc", itemsView: "summary" }, timeoutMs);
  }
  /**
   * The newest turns of a thread, three of them kept for its status, reply and last run. A thread with no turns yet has
   * none. Gives all it read (`limit`), and whether there are `more`; nothing when Codex didn't say.
   */
  private async readTurns(id: string, timeoutMs?: number, limit?: number): Promise<Recent | undefined> {
    const rpc = this.rpc, t = this.threads.get(id);
    if (!rpc || !t) return;
    let turns: Turn[] = [], read: Recent | undefined;
    try {
      const r = await this.turnSummaries(rpc, id, timeoutMs, limit);
      turns = r?.data ?? [];
      read = { turns, more: !!r?.nextCursor };
      // The summary leaves out what was said since a question: by the user, which may have been its answer, or by Codex.
      if (turns[0]?.items.some((i) => i.questions?.length)) {
        const full: any = await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc", itemsView: "full" }, timeoutMs ?? TURNS_MS);
        if (full?.data?.[0]?.id === turns[0].id) turns[0] = { ...full.data[0], items: full.data[0].items.filter((i: Item) => i.type === "userMessage" || i.type === "agentMessage") };
      }
    } catch (e) {
      if (e instanceof ConnectionError) throw e;
      // "not materialized yet": nothing said in it so far.
    }
    this.turns.set(id, { at: t.updatedAt, status: t.status.type, turns: turns.slice(0, 3) });
    return read;
  }
  /** Turns read again soon for threads a notification touched; several notifications share one read. */
  private touch(id: string) {
    this.stale.add(id);
    if (this.turnsTimer || this.closed) return;
    this.turnsTimer = setTimeout(async () => {
      this.turnsTimer = null;
      const ids = [...this.stale]; this.stale.clear();
      try { await this.readMany(ids.values()); } catch { /* reconnect rereads */ }
      this.recompute();
    }, 150);
    this.turnsTimer.unref();
  }

  /** Whether a thread is the user's own Codex work that Driver lists: not T3 Code's, not an internal one, in a visible folder. */
  private listed(t: Thread, seen: ProjectCheck = visible): boolean {
    if (!this.opts.policy.codex || t.ephemeral || !t.cwd || typeof t.id !== "string") return false;
    if (t.threadSource === "thread_title" || t.parentThreadId) return false;
    if (typeof t.source === "object" && t.source !== null && ("subAgent" in t.source || "subagent" in t.source)) return false;
    // T3 Code runs its own app-server, so its threads carry its name as originator; its worktrees are under ~/.t3 or
    // a workspace's t3-* folders. T3's adapter lists those.
    if (/^t3\b/i.test(t.originator ?? "") || t3Cwd(t.cwd)) return false;
    return seen(this.opts.policy, t.cwd);
  }
  /** What a thread's own status says of its item: Codex loading or unloading it says nothing. */
  private stateOf(t: Thread): string {
    return this.waitingFlag(t) ?? (t.status.type === "active" || t.status.type === "systemError" ? t.status.type : "still");
  }
  /**
   * Whether a session no server here has loaded is at work in a Codex of its own: a terminal without the daemon, an
   * editor's or the desktop app's. From outside, Codex calls its turn interrupted, but with no end, which a turn that
   * really was has (0.180.0); and that Codex holds the session's lock. A killed one leaves the lock's file: Linux says
   * whether it's held, Windows won't have a held one read, and on macOS the file goes when a Codex next starts.
   */
  private elsewhere(t: Thread, turn: Turn | undefined): boolean {
    if (!unended(t, turn)) return false;
    const lock = join(this.codexHome, "thread-writer-locks", `${t.id}.lock`);
    try {
      const { ino } = statSync(lock);
      if (this.platform === "linux") return readFileSync("/proc/locks", "utf8").split("\n").some((l) => l.includes(`:${ino} `));
      if (this.platform === "win32") { readFileSync(lock); return false; }
      return true;
    } catch (e) { return (e as NodeJS.ErrnoException).code === "EBUSY"; }
  }
  private waitingFlag(t: Thread): string | null {
    const flags = t.status.type === "active" ? t.status.activeFlags ?? [] : [];
    return flags.includes("waitingOnUserInput") ? "question" : flags.includes("waitingOnApproval") ? "approval" : null;
  }

  /**
   * The rows made again once this turn of the event loop has taken in everything that arrived with it: each rebuild goes
   * through every thread, so a burst of notifications would otherwise hold the loop for one apiece. `moved`:
   * the threads whose state this changed, told then as a rebuild for each would have.
   */
  private soon(...moved: string[]) {
    if (this.closed) return;
    for (const id of moved) this.moved.add(id);
    this.due ??= setImmediate(() => this.flush());
  }
  /** The threads a subagent works for, nearest first. */
  private ancestors(t: Thread): string[] {
    const up: string[] = [];
    for (let cur = parentOf(t); cur && cur !== t.id && !up.includes(cur);) {
      up.push(cur);
      const p = this.threads.get(cur);
      cur = p ? parentOf(p) : null;
    }
    return up;
  }
  /** A rebuild that's due, done now. As in a notification's own handler (rpc.ts), its failure leaves the last rows. */
  private flush() {
    if (!this.due) return;
    try { this.recompute(); } catch (e) { this.opts.log(`codex: couldn't update the threads (${(e as Error).message})`); }
  }
  private recompute(connectionChanged = false) {
    if (this.due) { clearImmediate(this.due); this.due = null; }
    if (this.closed) return;
    const cutoff = (this.now() - (this.opts.days ?? 14) * 86_400_000) / 1000;
    // Active subagents keep their ancestor thread running even when the parent's own turn is idle.
    const activeSubagents = new Map<string, Thread[]>();
    for (const t of this.threads.values()) {
      if (t.status.type !== "active") continue;
      for (const up of this.ancestors(t)) {
        const list = activeSubagents.get(up) ?? [];
        list.push(t);
        activeSubagents.set(up, list);
      }
    }
    // Many threads share a folder: each is looked up once a rebuild, and nothing is kept for the next.
    const next = new Map<string, Row>(), seen = viewCheck(this.opts.policy), groups = new Map<string, string>(), overlays = this.store.overlays();
    for (const t of this.threads.values()) {
      if (!this.listed(t, seen)) continue;
      const subagents = activeSubagents.get(t.id) ?? [];
      if (t.status.type === "notLoaded" && !subagents.length && t.updatedAt < cutoff) continue;
      const overlay = overlays.get(t.id) ?? NO_OVERLAY;
      if (overlay.archived) continue;
      let project = groups.get(t.cwd);
      if (project === undefined) groups.set(t.cwd, project = group(t.cwd, seen));
      let turns = this.turns.get(t.id)?.turns ?? [];
      const elsewhere = this.elsewhere(t, turns[0]);
      if (elsewhere) turns = [{ ...turns[0]!, status: "inProgress" }, ...turns.slice(1)];
      const finished = turns.find((x) => x.status !== "inProgress");
      const lastRunAt = iso(finished?.completedAt ?? null);
      const flag = this.waitingFlag(t), held = this.held.get(t.id);
      const asked = !flag && !held && turns[0]?.status === "inProgress" && (elsewhere || t.status.type === "active") ? askedIn(turns[0]) : null;
      const pending = !!flag || !!held || !!asked;
      const status: ItemStatus = pending ? "waiting" : t.status.type === "active" || subagents.length > 0 || elsewhere ? "running" : t.status.type === "systemError" ? "failed"
        : turns[0]?.status === "completed" ? "completed" : turns[0]?.status === "failed" ? "failed" : turns[0]?.status === "interrupted" ? "cancelled" : "idle";
      const questionId = held ? heldId(held)
        : asked ? asked.id : flag ? hash(`${t.id}:${turns.find((x) => x.status === "inProgress")?.id ?? t.updatedAt}:${flag}`).slice(0, 24) : null;
      const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
      const wrote = turns.flatMap((x) => x.items.filter((i) => i.type === "userMessage").map((i) => i.startedAtMs ?? 0)).sort((a, b) => b - a)[0];
      const item: WorkItem = {
        id: t.id, title: t.name?.trim() || (t.preview?.trim() ? titleFrom(t.preview) : `a Codex session in ${project}`), group: project,
        status, updatedAt: iso(t.updatedAt) ?? new Date(this.now()).toISOString(),
        settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
        snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !pending && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
        parentId: null, pendingQuestion: pending, questionId, lastRunAt, wroteAt: wrote ? new Date(wrote).toISOString() : null, createdAt: iso(t.createdAt),
        // An approval is never given from 10 & 2 (`onRequest`): it waits for the user at Codex.
        ...(held ? { questionKind: held.method === QUESTION ? "input" as const : "approval" as const } : flag ? { questionKind: flag === "question" ? "input" as const : "approval" as const } : asked ? { questionKind: "input" as const } : {}),
      };
      next.set(t.id, { thread: t, item, turns, subagents, asked });
    }
    this.built.rows = next;
    this.refreshPlaces(seen);
    const changed: string[] = []; let urgent = false;
    for (const [id, row] of next) {
      const w = row.item, reply = this.lastReply(row.turns);
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.questionId, w.lastRunAt, reply?.item.id, reply?.item.text]);
      if (this.keys.get(id) !== key) {
        changed.push(id);
        urgent ||= w.pendingQuestion && this.questions.get(id) !== w.questionId;
      } else if (this.moved.has(id)) changed.push(id);
      this.keys.set(id, key); this.questions.set(id, w.questionId ?? null);
    }
    for (const id of [...this.keys.keys()]) if (!next.has(id)) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    this.moved.clear();
    if (connectionChanged || changed.length) for (const l of this.listeners) l(changed, urgent);
  }
  private lastReply(turns: Turn[]): { turn: Turn; item: Item } | null {
    for (const turn of turns) {
      if (turn.status === "inProgress") continue;
      const said = turn.items.filter((i) => i.type === "agentMessage" && i.text?.trim());
      // One said while it carried on, a question say, is marked final too.
      const closing = said.filter((i) => i.delivery !== "async");
      const item = closing.filter((i) => i.phase === "final_answer").at(-1) ?? closing.at(-1) ?? said.at(-1);
      if (item) return { turn, item };
    }
    return null;
  }

  private trusted: { mtimeMs: number; folders: string[] } | null = null;
  /** The folders Codex's config.toml trusts, read again only when it changes. */
  private trustedFolders(): string[] {
    const path = join(this.codexHome, "config.toml");
    try {
      const mtimeMs = statSync(path).mtimeMs;
      if (this.trusted?.mtimeMs !== mtimeMs) this.trusted = { mtimeMs, folders: trustedProjects(readFileSync(path, "utf8")) };
      return this.trusted.folders;
    } catch { return []; }
  }
  /**
   * On Windows, whether work that writes in its workspace would run read-only, asking before every edit with no one to
   * answer: Codex's config doesn't set up its Windows sandbox. Read at each ask, as the user may have just set it up.
   */
  private sandboxMissing(workspaceWrite: boolean): boolean {
    if (this.platform !== "win32" || !workspaceWrite) return false;
    let config = "";
    try { config = readFileSync(join(this.codexHome, "config.toml"), "utf8"); } catch { /* none: defaults */ }
    return !windowsSandbox(config);
  }
  /** A project folder as a place's key: on Windows a folder is the same whatever its case (Codex lower-cases those it trusts). */
  private placeKey(root: string) { return this.platform === "win32" ? root.toLowerCase() : root; }
  private refreshPlaces(seen: ProjectCheck) {
    const { rows, roots } = this.built;
    roots.clear();
    if (!allows(this.opts.policy, "start_work", "codex")) return;
    // Threads' folders first, so a place is named as the user spelled it rather than as Codex's trust list keeps it.
    for (const cwd of new Set([...[...rows.values()].map((r) => r.thread.cwd), ...this.trustedFolders()])) {
      const root = gitRoot(cwd, seen);
      if (!root || !seen(this.opts.policy, root) || t3Cwd(root)) continue;
      const id = hash(this.placeKey(root)).slice(0, 12);
      if (!roots.has(id)) roots.set(id, root);
    }
    for (const root of registeredPlaces(this.opts.policy)) {
      if (t3Cwd(root)) continue;
      const id = hash(this.placeKey(root)).slice(0, 12);
      if (!roots.has(id)) roots.set(id, root);
    }
  }
  /** Where a process 10 & 2 starts for this would work: new work's project, or any session's folder, since every turn runs in Codex's daemon, which this connector may have started (local.ts). */
  workFolder(kind: ActionKind, id: string): string | null {
    if (kind === "start_work") return this.roots.get(id) ?? null;
    return kind === "follow_up" ? this.rows.get(id)?.thread.cwd ?? null : null;
  }
  places(check: ProjectCheck = visible): Place[] {
    if (!this.loaded || this.closed || !this.opts.policy.codex || !allows(this.opts.policy, "start_work", "codex")) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.thread.cwd, at: r.item.updatedAt })), (root) => this.placeKey(root), check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(this.placeKey(root)) ?? null, models: this.models }));
  }

  async list(): Promise<WorkItem[]> { return [...this.rows.values()].map((r) => ({ ...r.item })); }
  /**
   * What a person typed in a thread (`WorkItem.typed`, typed.ts), from its newest turns: its user messages, at this
   * computer (Codex's terminal or app; a listed thread is an interactive one), but not 10 & 2's own (`own`). Each when
   * Codex says it started (`startedAtMs`); a Codex that doesn't say (0.157.0 doesn't) dates the message that started a
   * turn by the turn's start, and one sent into a running turn not at all. Nor one whose turn started within `QUEUED_MS`
   * of the turn before it ending: queued with Tab while that ran, and dated when Codex took it (0.167.0, measured), so
   * when it was typed isn't known (Fable on 3.9 and 3.10: a last instruction queued as you leave, taken 30 minutes in,
   * would end Away; in doubt, not yours).
   */
  personWrites(id: string): Write[] {
    const turns = this.rows.get(id)?.turns ?? [];
    const writes = turns.flatMap((t, k) => t.items.flatMap((i, n) => {
      if (i.type !== "userMessage" || (i.clientId && this.own.has(i.clientId))) return [];
      const at = i.startedAtMs ?? (n === 0 && t.startedAt ? t.startedAt * 1000 : null);
      // Newest first: the turn before this one is the next.
      const before = turns[k + 1]?.completedAt;
      if (n === 0 && at && before && at - before * 1000 < QUEUED_MS) return [];
      return at ? [{ at, digest: digestOf((i.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n")) }] : [];
    }));
    return newest(writes.sort((a, b) => a.at - b.at).map((w) => ({ at: new Date(w.at).toISOString(), digest: w.digest, desk: true })));
  }
  /**
   * Whether a send of 10 & 2's is never taken for a person's message here (the Ledger then drops its row, so it can't
   * claim your same words later): every follow-up and new work carries its own message id (`messageIdFor`), which
   * `personWrites` leaves out, and an answer to Codex's question is no message at all.
   */
  sendLeftOut(action: Action): boolean { return action.kind === "follow_up" || action.kind === "start_work"; }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.thread.cwd)) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, row.thread.cwd)) return null;
    return { agent: "codex", cwd: row.thread.cwd, projectRoot: gitRoot(row.thread.cwd, check) ?? row.thread.cwd };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    this.row(id);
    if (purpose === "setup") {
      // Only a new answer on this connection. No test receipts or command output.
      const rpc = this.rpc;
      if (!rpc) throw new Error(NOT_CONNECTED);
      const fresh = await this.turnSummaries(rpc, id);
      if (this.rpc !== rpc || !Array.isArray(fresh?.data)) throw new Error(NOT_CONNECTED);
      this.row(id);
      return { text: this.lastReply(fresh.data)?.item.text ?? "", question: null };
    }
    let recent: Recent | undefined;
    // Ten, for `earlier`: about as quick as three (measured on 0.180.0).
    try { recent = await this.readTurns(id, undefined, EARLIER_MAX + 1); this.recompute(); } catch { /* the last read stands */ }
    const row = this.row(id), last = this.lastReply(row.turns), held = this.held.get(id);
    const running = row.turns[0]?.status === "inProgress" ? row.turns[0] : null;
    const ownProgress = row.item.status === "running" || row.item.status === "waiting"
      ? running?.items.filter((i) => i.type === "agentMessage" && i.text?.trim()).at(-1)?.text ?? null : null;
    const progress = ownProgress ?? (row.item.status === "running" && row.subagents.length ? subagentProgress(row.subagents) : null);
    let question: string | null = null, choices: string[] | null = null;
    if (held?.method === QUESTION || (!held && row.asked)) {
      const questions = (held ? held.params?.questions ?? [] : row.asked!.questions) as any[];
      question = questions.map((q) => `${q.question}${q.options?.length ? ` Options: ${q.options.map((o: any) => o.label).join(" / ")}.` : ""}`).join(" ");
      // Only a question the connector holds: one Codex shows only in its terminal (the flag alone) isn't answered here.
      choices = choicesOf(questions.map((q) => ({ options: ((q.options ?? []) as any[]).map((o) => String(o.label)) })));
    } else if (held) question = `Codex ${wants(held)}.${held.params?.reason ? ` ${String(held.params.reason).slice(0, 300)}` : ""}`;
    else if (row.item.pendingQuestion) question = "Codex needs your input in its terminal.";
    // Stage 3.10: the reply's turn's checks (kept once read: a finished turn doesn't change), and the turn still going's so
    // far, from one read of the newest turns in full, made only when one of them needs it.
    const kept = last && this.receipted.has(last.turn.id);
    const read = running || (last && !kept) ? await this.fullTurns(id) : [];
    const full = read ?? [];
    const done = last && !kept ? full.find((x) => x.id === last.turn.id) : undefined;
    const checks = !last ? undefined : kept ? this.receipted.get(last.turn.id) ?? undefined : this.tested.receipts(id, last.turn.id, turnSteps(done?.items ?? [], this.opts.policy.checks));
    if (done && done.status !== "inProgress") {
      this.receipted.set(done.id, checks ?? null);
      if (this.receipted.size > 500) this.receipted.delete(this.receipted.keys().next().value!);
    }
    // The turn going, from the user's latest words in it (a follow-up steered into it starts there, as a typed message
    // does in Claude Code): what it has run since, and when that was (`runningSince`). What it ran before them is where
    // that starts (the review of 45ec9eccdf6f, F1): a failure in api before the steer stands after it, read again from the turn's
    // items at each report, so after a restart too.
    const going = running ? full.find((x) => x.id === running.id) : undefined;
    const said = going ? going.items.findLastIndex((i) => i.type === "userMessage") : -1;
    const soFar = going ? this.tested.receipts(id, going.id, turnSteps(going.items, this.opts.policy.checks), turnSteps(going.items.slice(0, said + 1), this.opts.policy.checks).length) : undefined;
    const wrote = said >= 0 && typeof going!.items[said].startedAtMs === "number" ? new Date(going!.items[said].startedAtMs!).toISOString() : iso(running?.startedAt);
    const reply = last ? { runId: last.turn.id, messageId: last.item.id, at: iso(last.turn.completedAt ?? last.turn.startedAt) ?? row.item.updatedAt } : null;
    return { text: last?.item.text ?? "", progress, question, choices, reply,
      ...(reply && recent ? earlierThan(reply.at, this.pastReplies(recent.turns), recent.more) : {}),
      ...(checks ? { checks } : last && !kept && !read ? { checksUnread: true as const } : {}), ...(soFar ? { running: soFar, runningId: going!.id, ...(wrote ? { runningSince: wrote } : {}) } : {}) };
  }
  /**
   * Stage 3.10: the newest turns read in full (the summary view has only their messages); null when they can't be read,
   * which the report says (`checksUnread`), never taken for "no check ran".
   */
  private async fullTurns(id: string): Promise<Turn[] | null> {
    const r: any = await this.rpc?.request("thread/turns/list", { threadId: id, limit: 3, sortDirection: "desc", itemsView: "full" }).catch(() => null);
    return Array.isArray(r?.data) ? r.data as Turn[] : null;
  }
  async replies(id: string): Promise<PastReply[]> {
    this.row(id);
    const rpc = this.rpc;
    if (!rpc) throw new Error(NOT_CONNECTED);
    const r: any = await rpc.request("thread/turns/list", { threadId: id, limit: 20, sortDirection: "desc", itemsView: "summary" }).catch((e) => {
      if (e instanceof ConnectionError) throw new Error(NOT_CONNECTED);
      return { data: [] };
    });
    return this.pastReplies(r?.data ?? []);
  }
  /** Each finished turn's reply, newest first. */
  private pastReplies(turns: Turn[]): PastReply[] {
    const out: PastReply[] = [];
    for (const turn of turns) {
      const one = this.lastReply([turn]);
      if (!one) continue;
      const prompt = turn.items.find((i) => i.type === "userMessage")?.content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n").trim() || null;
      out.push({ runId: turn.id, messageId: one.item.id, at: iso(turn.completedAt ?? turn.startedAt) ?? "", text: one.item.text ?? "", prompt });
    }
    return out;
  }
  /**
   * The user's first message, from the thread's oldest turns: read from its start, so complete. Its time is the message's,
   * else its turn's (older Codex keeps neither), else the thread's start; with none of those it's the latest the thread
   * was worked on, and not complete, so the brain says it started then or earlier.
   */
  async firstAsk(id: string): Promise<FirstAsk | null> {
    const row = this.row(id);
    const rpc = this.rpc;
    if (!rpc) throw new Error(NOT_CONNECTED);
    const r: any = await rpc.request("thread/turns/list", { threadId: id, limit: 10, sortDirection: "asc", itemsView: "summary" }).catch((e) => {
      if (e instanceof ConnectionError) throw new Error(NOT_CONNECTED);
      return { data: [] }; // "not materialized yet": nothing said in it so far
    });
    for (const turn of (r?.data ?? []) as Turn[]) {
      for (const i of turn.items.filter((i) => i.type === "userMessage")) {
        const words = i.content?.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n") ?? "";
        const at = (i.startedAtMs ? new Date(i.startedAtMs).toISOString() : null) ?? iso(turn.startedAt) ?? iso(row.thread.createdAt);
        const first = firstAsk(words, at ?? row.item.updatedAt, !!at);
        if (first) return first;
      }
    }
    return null;
  }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void { this.listeners.add(onChange); return () => { this.listeners.delete(onChange); }; }

  // --- Live state -------------------------------------------------------------------------------------------------

  private onNotification(method: string, p: any) {
    const id: string | undefined = p?.threadId ?? p?.thread?.id;
    switch (method) {
      case "thread/started":
        if (p?.thread?.id) {
          this.threads.set(p.thread.id, p.thread);
          if (!p.thread.ephemeral) this.touch(p.thread.id);
          if (parentOf(p.thread) && p.thread.status?.type === "active") this.soon(...this.ancestors(p.thread));
        }
        return;
      case "thread/status/changed": {
        const t = id ? this.threads.get(id) : undefined;
        if (!t || !p.status) { if (id && p.status?.type !== "notLoaded") void this.refresh(); return; }
        if (t.ephemeral) {
          this.threads.set(id!, { ...t, status: p.status });
          if (parentOf(t)) this.soon(...(this.stateOf(t) !== this.stateOf(this.threads.get(id!)!) ? this.ancestors(t) : []));
          return;
        }
        const next: Thread = { ...t, status: p.status, updatedAt: p.status.type === "active" ? Math.max(t.updatedAt, Math.floor(this.now() / 1000)) : t.updatedAt };
        const was = this.waitingFlag(t), now = this.waitingFlag(next);
        // A new wait is told against what came before it, so a second in one go is as urgent as the first.
        if (now && now !== was) this.flush();
        this.threads.set(id!, next);
        if (now !== was) this.unreadable.delete(id!);
        if (now && !was) void this.watchQuestion(id!);
        if (!now) {
          // Answered: by Driver (whose answer is then what cleared it) or in Codex.
          const h = this.held.get(id!);
          if (h) { this.held.delete(id!); this.resolved.get(id!)?.(); }
          if (was) void this.release(id!, "question");
        }
        this.touch(id!);
        // Waiting on the user is told at once; the rest with whatever else arrived.
        if (now && now !== was) this.recompute(); else this.soon(...(this.stateOf(t) !== this.stateOf(next) ? [id!, ...this.ancestors(t)] : []));
        return;
      }
      case "thread/name/updated":
        if (id && this.threads.has(id)) {
          const t = this.threads.get(id)!, name = p.threadName ?? null;
          this.threads.set(id, { ...t, name });
          this.soon(...(name !== t.name ? [id] : []));
        }
        return;
      case "thread/archived":
        if (id) { this.threads.delete(id); this.held.delete(id); this.tested.forget(id); this.soon(id); }
        return;
      case "thread/unarchived":
        void this.refresh();
        return;
      case "serverRequest/resolved": {
        const h = id ? this.held.get(id) : undefined;
        if (h && h.id === p.requestId && h.rpc === this.rpc) { this.held.delete(id!); this.resolved.get(id!)?.(); this.soon(id!); }
        return;
      }
      case "turn/completed": case "turn/started":
        if (id) this.touch(id);
        return;
    }
  }
  /**
   * An answer waiting for Codex to say its question is resolved, by thread. By thread, not by request: a thread this
   * connection subscribes to again has its question replayed under a new id, which replaces the one held when answered.
   */
  private readonly resolved = new Map<string, () => void>();
  private onRequest(r: ServerRequest) {
    const rpc = this.rpc;
    if (!rpc) return;
    // Codex asks every client what time it is; the answer is harmless and always right.
    if (r.method === "currentTime/read") { rpc.respond(r.id, { currentTimeAt: Math.floor(Date.now() / 1000) }); return; }
    // Questions and approvals are kept for reading out (and questions for answering). Approvals are never answered,
    // and nothing else is either: whoever started the thread (its terminal) answers those.
    const threadId = r.params?.threadId ?? r.params?.conversationId;
    if ((r.method === QUESTION || APPROVALS.has(r.method)) && typeof threadId === "string") {
      this.flush();
      this.held.set(threadId, { rpc, id: r.id, method: r.method, params: r.params });
      this.recompute();
    }
  }
  /** Subscribes to a thread that's waiting on the user, so Codex replays the question (or approval) it's waiting on. */
  private async watchQuestion(id: string) {
    const row = this.rows.get(id);
    if (!row || this.held.has(id) || this.subscribed.has(id) || this.unreadable.has(id)) return;
    await this.subscribe(id, "question").catch((e) => {
      // Said once per question: the item still shows as waiting, with Codex's terminal to answer it in.
      this.unreadable.add(id);
      this.opts.log(`codex: couldn't read the question in ${id} (${(e as Error).message})`);
    });
  }
  /** Threads whose question couldn't be read (another provider, say), until their status changes. */
  private readonly unreadable = new Set<string>();
  /**
   * `thread/resume`: subscribes this connection to a thread (loading it into the daemon if nothing has), and says what
   * it runs with. On a thread already subscribed it only rejoins.
   */
  private async subscribe(id: string, why: string): Promise<any> {
    const rpc = this.rpc;
    if (!rpc) throw new ConnectionError(NOT_CONNECTED);
    const reasons = this.subscribed.get(id) ?? new Set<string>();
    reasons.add(why); this.subscribed.set(id, reasons);
    try {
      return await rpc.request("thread/resume", { threadId: id, excludeTurns: true }, this.opts.acceptanceTimeoutMs ?? 20_000);
    } catch (e) {
      reasons.delete(why);
      if (!reasons.size && this.subscribed.get(id) === reasons) this.subscribed.delete(id);
      throw e;
    }
  }
  /** Lets go of a thread once nothing here needs it, so Codex can unload it when nothing else has it open. */
  private async release(id: string, why: string) {
    const reasons = this.subscribed.get(id);
    if (!reasons) return;
    reasons.delete(why);
    if (reasons.size) return;
    this.subscribed.delete(id);
    await this.rpc?.request("thread/unsubscribe", { threadId: id }).catch(() => {});
  }

  // --- Acting -----------------------------------------------------------------------------------------------------

  async check(action: Action): Promise<string | null> { return this.preflight(action); }
  private preflight(action: Action): string | null {
    if (this.closed) return "Codex isn't available right now.";
    if (!this.opts.policy.codex) return "Codex sessions are disabled on this machine.";
    if (!allows(this.opts.policy, action.kind, "codex")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.loaded) return NOT_CONNECTED;
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      if (!withinCeiling(this.opts.policy, action.profile, "codex")) return ceilingRefusal(this.opts.policy, action.profile, "codex", "Codex");
      // Codex takes any model on thread/start and fails only when the turn runs, after it counts as started.
      if (action.model !== undefined && !this.models.some((m) => m.id === action.model)) return NO_SUCH_MODEL;
      if (this.sandboxMissing(SETTINGS[action.profile.runtimeMode].sandbox === "workspace-write")) return NO_SANDBOX;
      const worktrees = join(this.roots.get(action.placeId)!, ".codex", "worktrees");
      if (action.profile.workspace === "worktree" && existsSync(worktrees) && !visible(this.opts.policy, worktrees)) return "That project's worktree folder is outside 10 & 2's visible folders.";
      return this.connected() ? null : NOT_CONNECTED;
    }
    const row = this.rows.get(action.itemId);
    if (!row || !visible(this.opts.policy, row.thread.cwd)) return "That session isn't visible to 10 & 2.";
    if (action.kind === "snooze" && Number.isNaN(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return this.connected() ? promptRefusal(action, row.item) ?? this.followUpRefusal(row) : NOT_CONNECTED;
    if (action.kind === "stop") {
      if (!this.connected()) return NOT_CONNECTED;
      if (row.thread.status.type === "active" || this.ownRun(action.itemId)) return null;
      return this.elsewhere(row.thread, row.turns[0]) ? `${ELSEWHERE} Stop it there.` : "That session isn't running right now.";
    }
    return null;
  }
  private followUpRefusal(row: Row): string | null {
    const t = row.thread, held = this.held.get(t.id), flag = this.waitingFlag(t);
    if (held && held.method !== QUESTION) return `Codex is waiting for your OK: it ${wants(held)}. 10 & 2 can't approve that, so answer it in Codex.`;
    if (flag === "approval") return "Codex is waiting for your OK in its terminal. 10 & 2 can't approve that, so answer it there.";
    if (held || flag === "question") return answers(this.opts.policy, "codex") ? null : NO_ANSWERS;
    if (row.asked) return t.status.type === "notLoaded" ? `${ELSEWHERE} It's asking a question, so answer it there.` : answers(this.opts.policy, "codex") ? null : NO_ANSWERS;
    if (t.status.type === "systemError") return "That session hit an error in Codex. Open it in Codex to carry on.";
    if (t.status.type !== "notLoaded" || this.elsewhere(t, row.turns[0])) return steers(this.opts.policy, "codex") ? null : NO_STEERING;
    return null;
  }
  /** Follow-ups this machine would refuse right now, per session; checked again on execute. */
  refusals(): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "codex")) return {};
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) {
      const why = this.connected() ? this.followUpRefusal(row) : NOT_CONNECTED;
      if (why) out[id] = { follow_up: why };
    }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed) return { ok: false, error: "Codex isn't available right now." };
    const digest = hash(JSON.stringify(action));
    const earlier = this.earlier(key, digest);
    if (earlier) return earlier;
    const why = this.preflight(action);
    if (why) return { ok: false, error: why };
    if (action.kind !== "follow_up" && action.kind !== "start_work" && action.kind !== "stop") {
      const receipt = this.store.completeOverlay(key, digest, action.itemId, action.kind, new Date(this.now()).toISOString(), action.kind === "snooze" ? action.until : undefined);
      if (!receipt) return this.earlier(key, digest) ?? UNKNOWN;
      this.recompute();
      return receipt;
    }
    // Refusals that need no reservation come first: nothing is sent for them.
    if (action.kind === "follow_up") {
      const held = this.held.get(action.itemId);
      if (held?.method === QUESTION) {
        const a = answersFor(held.params?.questions ?? [], action.message);
        if ("error" in a) return { ok: false, error: a.error };
      }
    }
    if (!this.store.begin(key, digest)) return this.earlier(key, digest) ?? UNKNOWN;
    if (action.kind !== "stop") this.own.add(messageIdFor(key));
    const run = (async (): Promise<Receipt> => {
      try {
        return this.store.finish(key, action.kind === "start_work" ? await this.startWork(action, key) : action.kind === "stop" ? await this.stopThread(action.itemId) : await this.followUp(action, key));
      } catch (e) {
        this.opts.log(`codex: ${action.kind} failed (${(e as Error).message})`);
        return this.store.finish(key, e instanceof ConnectionError ? UNKNOWN : { ok: false, error: REFUSED });
      }
    })();
    this.writes.add(run);
    try { return await run; } finally { this.writes.delete(run); this.recompute(); }
  }
  /** The outcome already recorded for this key, if any: the same receipt again, never a second send. */
  private earlier(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: REUSED } : prior.receipt ? JSON.parse(prior.receipt) : UNKNOWN;
  }

  /** The processes `launch` started that haven't ended. */
  private readonly launched = new Set<number>();
  /** The process of our own running a turn of this session (`launch`), while it does. */
  private ownRun(id: string): number | null {
    const run = this.store.run(id);
    if (!run?.pid) return null;
    // One this process started and hasn't seen end needs no looking up, which a busy Windows can't always do in time.
    if (this.launched.has(run.pid)) return run.pid;
    const state = pidState(run.pid, run.procStart);
    if (state === "dead") this.store.ended(id, run.pid);
    return state === "verified" ? run.pid : null;
  }
  private async stopThread(id: string): Promise<Receipt> {
    const rpc = this.rpc!, own = this.ownRun(id);
    if (own) {
      try { process.kill(own, "SIGTERM"); } catch { return { ok: false, error: "That session isn't running right now." }; }
      this.touch(id);
      return { ok: true };
    }
    const timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    const r: any = await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }, timeout);
    const turn = (r?.data ?? [])[0] as Turn | undefined;
    if (turn?.status !== "inProgress") return { ok: false, error: "That session isn't running right now." };
    await rpc.request("turn/interrupt", { threadId: id, turnId: turn.id }, timeout);
    this.touch(id);
    return { ok: true };
  }

  private async followUp(action: Extract<Action, { kind: "follow_up" }>, key: string): Promise<Receipt> {
    const id = action.itemId, rpc = this.rpc!;
    const t = this.rows.get(id)!.thread;
    if (this.rows.get(id)!.asked) {
      // As it stands now: it may have been answered in Codex, or its turn have ended, with nothing telling of it.
      await this.readTurns(id); this.recompute();
      const { asked } = this.row(id);
      if (asked && (action.questionId === undefined || action.questionId === asked.id)) return this.answerAsked(id, asked, action.message, messageIdFor(key));
      if (action.questionId !== undefined) return { ok: false, error: ANSWERED };
    }
    // Our own app-server is never asked to load a session, and holds no question.
    if (this.alone && action.questionId !== undefined) return { ok: false, error: ANSWERED };
    // A tap is only ever an answer, to the question it was for (`answer` looks last thing), never a message in its place.
    if (action.questionId !== undefined || this.held.get(id)?.method === QUESTION || this.waitingFlag(t) === "question") return this.answer(id, action.message, action.questionId);
    const timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    const clientUserMessageId = messageIdFor(key);
    if (t.status.type === "active") {
      // Running: the message joins the turn that's going, between its steps.
      const r: any = await rpc.request("thread/turns/list", { threadId: id, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }, timeout);
      const turn = (r?.data ?? [])[0] as Turn | undefined;
      if (turn?.status === "inProgress") {
        try {
          await rpc.request("turn/steer", { threadId: id, input: text(action.message), expectedTurnId: turn.id, clientUserMessageId }, timeout);
          this.touch(id);
          return { ok: true };
        } catch (e) {
          if (e instanceof ConnectionError) return this.reconcile(id, clientUserMessageId);
          // The turn ended just now (Codex said so, and took nothing): it's an open, idle thread now.
          if (!/active turn|expected/i.test((e as Error).message)) throw e;
        }
      }
    }
    if (!this.alone) return this.turn(id, action.message, clientUserMessageId, t.status.type !== "notLoaded");
    const settings = t.path ? recordedSettings(t.path) : null, reach = settings ? recordedReach(settings) : "full-access", ceiling = ceilingFor(this.opts.policy, "codex");
    if (this.sandboxMissing(SETTINGS[above(reach, ceiling) ? ceiling : reach].sandbox === "workspace-write")) return { ok: false, error: NO_SANDBOX };
    return this.launch({ open: { method: "thread/resume", params: { threadId: id, excludeTurns: true } }, turn: { input: text(action.message), clientUserMessageId },
      ceiling, goAhead: goAhead(action.message) }, () => this.queue(id, action.message, clientUserMessageId));
  }
  /**
   * A new turn in a thread: loaded first (`thread/resume`, which also says what it runs with), so a thread nothing has
   * open is taken into Codex's daemon, where `codex resume` and `codex agents` show it. It never runs with more than
   * this machine's ceiling allows. Sent once Codex accepts the turn.
   */
  private async turn(id: string, message: string, clientUserMessageId: string, open: boolean): Promise<Receipt> {
    const rpc = this.rpc!, timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    let resumed: any;
    try {
      resumed = await this.subscribe(id, "write");
    } catch (e) {
      if (e instanceof ConnectionError) return UNKNOWN; // a resume sends nothing, but whether it loaded is unknown
      const m = (e as Error).message;
      return /active writer/i.test(m) ? this.queue(id, message, clientUserMessageId) : this.loadRefusal(m);
    }
    try {
      const status = resumed?.thread?.status?.type;
      if ((open || status === "active") && !steers(this.opts.policy, "codex")) return { ok: false, error: NO_STEERING };
      const ceiling = ceilingFor(this.opts.policy, "codex");
      const over = above(reachOf(resumed?.approvalPolicy, resumed?.sandbox, resumed?.approvalsReviewer), ceiling);
      const capped = capFor(resumed, ceiling);
      // It runs with the ceiling's settings when capped, else the thread's own; nothing was sent yet.
      if (this.sandboxMissing(over ? SETTINGS[ceiling].sandbox === "workspace-write" : resumed?.sandbox?.type === "workspaceWrite")) return { ok: false, error: NO_SANDBOX };
      // A thread in plan mode stays in it, unless the words just say to go ahead with the plan.
      const plan = resumed?.collaborationMode?.mode === "plan" && goAhead(message) && typeof resumed?.model === "string"
        ? { collaborationMode: { mode: "default", settings: { model: resumed.model, reasoning_effort: null, developer_instructions: null } } } : {};
      try {
        await rpc.request("turn/start", { threadId: id, input: text(message), clientUserMessageId, ...capped, ...plan }, timeout);
      } catch (e) {
        if (e instanceof ConnectionError) return this.reconcile(id, clientUserMessageId);
        throw e;
      }
      this.touch(id);
      return { ok: true };
    } finally { void this.release(id, "write"); }
  }
  /** Why a session couldn't be loaded, in words. */
  private loadRefusal(m: string): Receipt {
    this.opts.log(`codex: couldn't load a session (${m})`);
    if (/provider/i.test(m)) return { ok: false, error: "That session uses a different AI provider than Codex does now, so 10 & 2 can't continue it." };
    if (/not found|no rollout|materialized/i.test(m)) return { ok: false, error: "Codex can't find that session any more." };
    return { ok: false, error: REFUSED };
  }
  /**
   * A message for a session another Codex has open: a terminal without the daemon, an editor's or the desktop app's. It
   * goes in Codex's own queue (`thread/queue/add`, as `codex queue` does), which every Codex looks at each 10 s for the
   * sessions it has open and takes from once they're idle. So it never writes the session beside that Codex, and never
   * answers what it's asking. Marked experimental by Codex; it reached open terminals of 0.149.0, 0.156.0 and 0.180.0.
   *
   * Sent once the session has the message, by its id. While it's at work, that it's queued is enough, as for T3 Code. An
   * idle one that doesn't take it (its last turn was stopped there, which pauses its queue) has it taken back, so it
   * can't turn up later.
   */
  private async queue(id: string, message: string, clientUserMessageId: string): Promise<Receipt> {
    const rpc = this.rpc, t = this.threads.get(id);
    if (!rpc || !t) return { ok: false, error: NOT_CONNECTED };
    if (!steers(this.opts.policy, "codex")) return { ok: false, error: NO_STEERING };
    // It runs with what its own Codex has it at, which can't be lowered from here.
    const settings = t.path ? recordedSettings(t.path) : null;
    if (!settings || above(recordedReach(settings), ceilingFor(this.opts.policy, "codex"))) return { ok: false, error: `${ELSEWHERE} It may do more there than this computer lets 10 & 2 ask for, so send it from there.` };
    const timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    const newest = async () => ((await this.turnSummaries(rpc, id, 5000))?.data ?? []) as Turn[];
    const has = (turns: Turn[]) => turns.some((x) => x.items.some((i) => i.type === "userMessage" && i.clientId === clientUserMessageId));
    const before = (await newest())[0];
    let queued: string;
    try {
      const r: any = await rpc.request("thread/queue/add", { threadId: id, input: text(message), clientUserMessageId }, timeout);
      queued = r.queuedSubmission.id;
    } catch (e) {
      if (e instanceof ConnectionError) return this.reconcile(id, clientUserMessageId);
      this.opts.log(`codex: couldn't queue for a session open elsewhere (${(e as Error).message})`);
      return { ok: false, error: `${ELSEWHERE} Send it from there.` };
    }
    try {
      const arrives = async (ms: number) => {
        for (const end = Date.now() + ms; ;) {
          if (has(await newest())) { this.touch(id); return true; }
          if (Date.now() >= end) return false;
          await new Promise((r) => setTimeout(r, 250));
        }
      };
      // Codex holds a session's lock from 0.146.0, but takes what others queue only from 0.149.0.
      if (this.elsewhere(t, (await newest())[0]) && !/^0\.14[0-8]\./.test(t.cliVersion ?? "")) { this.touch(id); return { ok: true }; }
      if (await arrives(timeout)) return { ok: true };
      const back: any = await rpc.request("thread/queue/delete", { threadId: id, queuedSubmissionId: queued }, timeout);
      // Codex starts a turn, then takes its message off the queue: one taken back between the two went all the same.
      if (await arrives(back?.deleted ? 1000 : 3000)) return { ok: true };
      if (!back?.deleted || (await newest())[0]?.id !== before?.id) return UNKNOWN;
      return { ok: false, error: `${ELSEWHERE} It didn't take the message, so nothing was sent. Send it from there.` };
    } catch (e) {
      // It's in the queue as far as is known here, so nothing says it won't be taken.
      this.opts.log(`codex: lost track of a queued message (${(e as Error).message})`);
      return UNKNOWN;
    }
  }
  /**
   * With no daemon: a turn of a session nothing has open, or of new work, in a detached process of our own (turn.ts),
   * which carries on if this one stops. `taken`: what to do when another Codex has the session open after all.
   */
  private async launch(turn: Omit<OwnTurn, "codex" | "client" | "timeoutMs">, taken?: () => Promise<Receipt>): Promise<Receipt> {
    const timeoutMs = this.opts.acceptanceTimeoutMs ?? 20_000;
    let child: ChildProcess;
    try {
      child = spawn(this.opts.nodeBin ?? process.execPath, [this.opts.entryScript ?? process.argv[1]!, "codex-turn"],
        { cwd: this.codexHome, detached: true, windowsHide: true, env: this.env, stdio: ["pipe", "pipe", "ignore"] });
    } catch { return { ok: false, error: "10 & 2 couldn't start Codex on this machine." }; }
    const said: Said = {};
    let buf = "", over = false;
    const { pid } = child;
    if (pid) { this.launched.add(pid); child.on("exit", () => { this.launched.delete(pid); }); }
    child.on("error", () => { over = true; });
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify({ ...turn, codex: this.opts.codexCommand ?? ["codex"], client: this.client, timeoutMs } satisfies OwnTurn) + "\n");
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const lines = buf.split("\n"); buf = lines.pop()!;
      for (const l of lines) { try { Object.assign(said, JSON.parse(l)); } catch { /* not its own line */ } }
      if (said.threadId && child.pid && !this.closed && !over) {
        this.store.db.prepare("INSERT OR REPLACE INTO claude_runs(sessionId,pid,procStart) VALUES(?,?,?)").run(said.threadId, child.pid, procStart(child.pid));
      }
    });
    // "close": all it said has been read too.
    child.on("close", () => { over = true; if (said.threadId && !this.closed) { this.store.ended(said.threadId, child.pid); void this.refresh(); } });
    child.unref(); (child.stdout as any).unref?.();
    for (const end = Date.now() + timeoutMs; !said.sent && !said.error && !over && Date.now() < end;) await new Promise((r) => setTimeout(r, 25));
    const { threadId } = said;
    if (said.sent) { void this.refresh(); return turn.open.method === "thread/start" ? { ok: true, itemId: threadId! } : { ok: true }; }
    if (said.error) return !said.sending && taken && /active writer/i.test(said.error) ? taken() : said.sending ? { ok: false, error: REFUSED } : this.loadRefusal(said.error);
    if (over && !said.sending) return { ok: false, error: "10 & 2 couldn't start Codex on this machine." };
    if (!threadId) return UNKNOWN;
    const r = await this.reconcile(threadId, turn.turn.clientUserMessageId);
    return r.ok && turn.open.method === "thread/start" ? { ok: true, itemId: threadId } : r;
  }
  /**
   * After a write whose answer was lost: sent if the thread has a message with this message's id, else unknown (never
   * "not sent": Codex may still take it).
   */
  private async reconcile(id: string, clientUserMessageId: string): Promise<Receipt> {
    const deadline = Date.now() + Math.min(this.opts.acceptanceTimeoutMs ?? 20_000, 5000);
    while (Date.now() < deadline && !this.closed) {
      // Not past the deadline: connecting may be waiting on Codex's daemon starting, which can take minutes.
      if (!this.rpc) await Promise.race([this.connect().catch(() => {}), new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
      const rpc = this.rpc;
      if (rpc) {
        try {
          const r: any = await rpc.request("thread/turns/list", { threadId: id, limit: 3, sortDirection: "desc", itemsView: "full" }, 5000);
          const found = ((r?.data ?? []) as Turn[]).some((turn) => turn.items.some((i) => i.type === "userMessage" && i.clientId === clientUserMessageId));
          return found ? { ok: true } : UNKNOWN;
        } catch { /* try again until the deadline */ }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return UNKNOWN;
  }
  /** The answer to a question a running turn asked without stopping: a message to that turn, and to no other. */
  private async answerAsked(id: string, asked: Asked, words: string, clientUserMessageId: string): Promise<Receipt> {
    const a = answersFor(asked.questions, words);
    if ("error" in a) return { ok: false, error: a.error };
    try {
      await this.rpc!.request("turn/steer", { threadId: id, input: text(asyncReply(asked.questions, a.answers)), expectedTurnId: asked.turnId, clientUserMessageId }, this.opts.acceptanceTimeoutMs ?? 20_000);
    } catch (e) {
      if (e instanceof ConnectionError) return this.reconcile(id, clientUserMessageId);
      if (/active turn|expected/i.test((e as Error).message)) return { ok: false, error: "Codex finished without waiting for that answer, so nothing was sent." };
      throw e;
    }
    this.touch(id);
    return { ok: true };
  }
  /**
   * The answer to the question a thread is waiting on, through this connection (Codex replays it to whoever
   * subscribes). Sent once Codex says the question is resolved after this answer. With `questionId` (a tap), only to
   * that question: another asked since, or none, sends nothing.
   */
  private async answer(id: string, words: string, questionId?: string): Promise<Receipt> {
    const timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    if (!this.held.has(id)) {
      await this.subscribe(id, "question");
      const end = Date.now() + Math.min(timeout, 3000);
      while (!this.held.has(id) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    }
    const held = this.held.get(id);
    if (questionId !== undefined && (!held || heldId(held) !== questionId)) return { ok: false, error: ANSWERED };
    if (!held || held.method !== QUESTION) return { ok: false, error: held ? `Codex is waiting for your OK: it ${wants(held)}. 10 & 2 can't approve that, so answer it in Codex.` : "Codex's question was already answered. Nothing was sent." };
    if (held.rpc !== this.rpc) return { ok: false, error: "Codex's question was already answered. Nothing was sent." };
    const a = answersFor(held.params?.questions ?? [], words);
    if ("error" in a) return { ok: false, error: a.error };
    const done = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => { this.resolved.delete(id); resolve(false); }, timeout);
      this.resolved.set(id, () => { clearTimeout(timer); this.resolved.delete(id); resolve(true); });
      held.rpc.onClose(() => { clearTimeout(timer); this.resolved.delete(id); resolve(false); });
    });
    if (!held.rpc.respond(held.id, { answers: a.answers })) return { ok: false, error: NOT_CONNECTED };
    if (!await done) return { ok: false, unknown: true, error: "Codex may have had its answer already. 10 & 2 won't send it again." };
    this.touch(id);
    return { ok: true };
  }

  /**
   * New work: `thread/start` with the profile's settings, in the project's checkout or a fresh worktree inside it
   * (`.codex/worktrees/10and2-<id>`, as Claude Code keeps its own, starting where the policy's `worktreeBase` says), then
   * its first turn on the same connection (a thread with no turn is dropped when its client leaves). Plan profiles start
   * in Codex's plan mode.
   */
  private async startWork(action: Extract<Action, { kind: "start_work" }>, key: string): Promise<Receipt> {
    const timeout = this.opts.acceptanceTimeoutMs ?? 20_000;
    const s = SETTINGS[action.profile.runtimeMode];
    const root = this.roots.get(action.placeId)!;
    let cwd = root;
    if (action.profile.workspace === "worktree") {
      try { cwd = await addWorktree(root, join(".codex", "worktrees"), createHash("sha256").update(key).digest("hex").slice(0, 12), this.opts.policy.worktreeBase ?? "HEAD"); }
      catch (e) { return { ok: false, error: (e as Error).message }; }
    }
    const rpc = this.rpc;
    if (!rpc) return { ok: false, error: NOT_CONNECTED };
    const params = { cwd, approvalPolicy: s.approvalPolicy, sandbox: s.sandbox, approvalsReviewer: s.approvalsReviewer, threadSource: "10and2", ...(action.model ? { model: action.model } : {}) };
    if (this.alone) {
      return this.launch({ open: { method: "thread/start", params }, turn: { input: text(action.message), clientUserMessageId: messageIdFor(key) },
        plan: action.profile.interactionMode === "plan", ...(action.title ? { name: action.title } : {}) });
    }
    let started: any;
    try {
      // A plan follows the model the thread started on (`started.model`, below).
      started = await rpc.request("thread/start", params, timeout);
    } catch (e) {
      if (e instanceof ConnectionError) return UNKNOWN;
      this.opts.log(`codex: thread/start refused (${(e as Error).message})`);
      return { ok: false, error: REFUSED };
    }
    const threadId: string = started?.thread?.id;
    if (typeof threadId !== "string") return UNKNOWN;
    const reasons = this.subscribed.get(threadId) ?? new Set<string>(); reasons.add("write"); this.subscribed.set(threadId, reasons);
    if (started.thread) this.threads.set(threadId, started.thread);
    const clientUserMessageId = messageIdFor(key);
    const plan = action.profile.interactionMode === "plan" && typeof started.model === "string"
      ? { collaborationMode: { mode: "plan", settings: { model: started.model, reasoning_effort: null, developer_instructions: null } } } : {};
    try {
      await rpc.request("turn/start", { threadId, input: text(action.message), clientUserMessageId, ...plan }, timeout);
    } catch (e) {
      void this.release(threadId, "write");
      if (e instanceof ConnectionError) { const r = await this.reconcile(threadId, clientUserMessageId); return r.ok ? { ok: true, itemId: threadId } : r; }
      this.opts.log(`codex: turn/start refused (${(e as Error).message})`);
      return { ok: false, error: REFUSED };
    }
    // Named once Codex has written the thread down (it can't name an empty one); a name that doesn't take is no failure.
    const naming = (async () => {
      if (action.title) {
        for (let i = 0; i < 20 && this.rpc === rpc; i++) {
          await new Promise((r) => setTimeout(r, 150));
          try { await rpc.request("thread/name/set", { threadId, name: action.title }, 5000); break; } catch { /* not written yet */ }
        }
      }
      await this.release(threadId, "write");
    })();
    this.writes.add(naming);
    void naming.finally(() => this.writes.delete(naming));
    this.touch(threadId);
    return { ok: true, itemId: threadId };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await Promise.allSettled([...this.writes]);
    this.flush();
    this.closed = true; this.loaded = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.modelsTimer) clearInterval(this.modelsTimer);
    if (this.turnsTimer) clearTimeout(this.turnsTimer);
    this.listeners.clear();
    const rpc = this.rpc; this.rpc = null;
    rpc?.close();
    this.store.close();
  }
}

/** A session file's first `most` bytes; empty when it can't be read. */
function headOf(path: string, most: number): string {
  try {
    const fd = openSync(path, "r");
    try { const b = Buffer.alloc(most); return b.subarray(0, readSync(fd, b, 0, b.length, 0)).toString("utf8"); }
    finally { closeSync(fd); }
  } catch { return ""; }
}
/** What a session file's first line says of it; null when that isn't whole in its head. */
function metaOf(head: string): any {
  try { return JSON.parse(head.split("\n", 1)[0]!)?.payload ?? null; } catch { return null; }
}
/** Codex's home: $CODEX_HOME, else ~/.codex. */
export const defaultCodexHome = (env: NodeJS.ProcessEnv = process.env): string => resolve(env.CODEX_HOME || join(homedir(), ".codex"));
/**
 * For setup: how many Codex sessions of the user's own the last `days` days have, from the rollout files alone (no
 * daemon needed). T3 Code's and `codex exec` runs aren't counted. Null when there's no Codex home here.
 */
export function countSessions(home = defaultCodexHome(), days = 14, now = Date.now()): number | null {
  const root = join(home, "sessions");
  if (!existsSync(root)) return null;
  let n = 0;
  for (let d = 0; d <= days; d++) {
    const day = new Date(now - d * 86_400_000);
    const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    let files: string[];
    try { files = readdirSync(dir).filter((f) => f.startsWith("rollout-") && f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      // Unreadable, or a long first line: counted.
      const meta = metaOf(headOf(join(dir, f), 64 * 1024));
      if (/^t3\b/i.test(meta?.originator ?? "") || meta?.source === "exec" || (typeof meta?.cwd === "string" && t3Cwd(meta.cwd))) continue;
      n++;
    }
  }
  return n;
}
