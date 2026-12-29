import { watch, existsSync, readdirSync, readFileSync, statSync, mkdirSync, openSync, closeSync, readSync, chmodSync, unlinkSync, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createConnection, createServer } from "node:net";
import type { Server } from "node:net";
import type { Action, ActionKind, Adapter, FirstAsk, CodingModel, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingFor, ceilingRefusal, registeredPlaces, steers, viewCheck, visible, withinCeiling } from "../policy.ts";
import type { Policy, ProjectCheck, RuntimeMode } from "../policy.ts";
import { type DarwinProcOf, type ImageOf, iso, pidListing, pidsAsked, pidState, procStart, runsAsked, readRegistry, registrySnapshot, sessionId, versionAtLeast, windowsImageListing } from "./registry.ts";
import { MOVED, Waits, type Proof, type Rests } from "../listing.ts";
import { modelKey } from "../util.ts";
import type { Live } from "./registry.ts";
import { T3_ENTRYPOINT, Transcript, projectFolder, t3Cwd, typedUser } from "./transcript.ts";
import { isOverlay, Store } from "./store.ts";
import { Cache } from "./cache.ts";
import { parseAhead, WORTH } from "./ahead.ts";
import type { ThreadDocContext } from "../documents.ts";
import { finished, firstAsk, folderOf, gitRoot, group, lastActive, Soon, whenEnded, worktreeStart, type Held } from "../work.ts";
import { ANSWERED, choicesOf, goAhead, promptRefusal } from "../util.ts";
/** Kept here too, where the tests and Codex found it before it moved (util.ts). */
export { goAhead };
import type { Write } from "../typed.ts";
import type { How } from "../local.ts";
import { answerTo, attestedMode, envelope, heldFor, heldRecord, peerToken, post, SENDER } from "./inbox.ts";
import { ended, execFileCommand, spawnCommand, which } from "../command.ts";
import { proof, randomHex, replaceFile } from "../util.ts";
import { GATE_NOT_ALLOWED, GATE_NOT_SHOWN, GATE_ONE_AT_A_TIME, type GateClaim, gateOf, gateRefusal, gateReport, Gates, type HeldSummary, NOT_ANSWERING, stopGate } from "../gate.ts";
import { asked } from "./transcript.ts";
import type { Asked } from "./transcript.ts";
import type { Socket } from "node:net";

export type Options = {
  configDir?: string; policy: Policy; db: string; stateDir: string; log: (m: string) => void; now?: () => number;
  /** How to run Claude Code: `claude` on PATH, or a program and its first arguments (`[node, fake.mjs]` in tests). */
  claudeCommand?: string[];
  /** A one-shot call's session: no other transcript is opened (adapters.ts `AdapterOptions`). */
  only?: string;
  /** How long inactive sessions remain in the briefing. Live holders are always included. */
  days?: number;
  /** Tests and slow machines can adjust the bounded acceptance wait; never causes a resend. */
  acceptanceTimeoutMs?: number;
  /** How old a look at everything reads may reuse (1 s; `fresh`). Tests use 0. */
  readCacheMs?: number;
  /**
   * Local override for isolated installations/tests; defaults to the standard runtime socket, or on Windows a pipe with a
   * new random name at each start. On Windows the adapter writes the pipe's name to hooks.pipe in `stateDir`.
   */
  hookSocketPath?: string;
  /** Only the connector owns Claude Code’s hook socket. */
  listenHooks?: boolean;
  /** False keeps starts and follow-ups headless (`claude -p`) even where background sessions are available. */
  background?: boolean;
  /** Whether the models new work can start on are read (a `claude -p` that only initializes). On by default. */
  readModels?: boolean;
  /**
   * Whether `claude --version` and `--help` are asked for what this Claude Code can do. On by default; without it,
   * follow-ups go headless and worktrees are refused.
   */
  readVersion?: boolean;
  /** Commands that wait: where a held command of a session this adapter doesn't list may be held instead (a T3 Code thread's). */
  claimGate?: GateClaim;
  /** Commands that wait: a command on the list of a session nobody shows was stopped at once (status counts them). */
  onUnheld?: () => void;
  /** Commands that wait: what's held here changed (status.json). */
  onHolds?: (held: HeldSummary[]) => void;
  /** Tests: how long a hold waits before the agent is told no (gate.ts `GATE_MS`). */
  gateMs?: number;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function sessionForKey(key: string): string {
  const bytes = createHash("sha256").update("driver:claude:start_work:v1\0" + key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/**
 * A project's place id, from its checkout's folder. Windows folders ignore case, and a session started from another
 * shell can record `c:\` for `C:\`, so there it's the same place whatever the case.
 */
export const placeId = (root: string, platform: NodeJS.Platform = process.platform) => hash(platform === "win32" ? root.toLowerCase() : root).slice(0, 12);
export const permissionMode = (mode: RuntimeMode): string => ({ "approval-required": "default", "auto-accept-edits": "acceptEdits", auto: "auto", "full-access": "bypassPermissions" })[mode];
/** How much each Claude Code permission mode lets a run do unasked. `plan` changes nothing; `dontAsk` refuses what isn't pre-approved. */
const REACH: Record<string, number> = { plan: 0, default: 1, dontAsk: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 };
/**
 * What a follow-up resumes a session with: the mode it last ran with, never more than this machine's ceiling. Null when
 * the session doesn't say (or says something unknown), so Driver never guesses a mode for someone else's session.
 */
export function resumeMode(session: string | null, ceiling: RuntimeMode): string | null {
  if (session === null || !(session in REACH)) return null;
  const cap = permissionMode(ceiling);
  return REACH[session]! <= REACH[cap]! ? session : cap;
}

/** When a folder last had something in it made, moved or deleted; undefined when it isn't there. */
const changedAt = (folder: string) => statSync(folder, { throwIfNoEntry: false })?.mtimeMs;
/** How much of a new transcript is read before deciding whether it's one Driver lists at all. */
const HEAD_BYTES = 512 * 1024;
/** How much of it is read before that: its first records, which say whether it's T3's or an SDK app's. */
const FIRST_BYTES = 64 * 1024;
const UNKNOWN: Receipt = { ok: false, unknown: true, error: "I can't tell whether Claude received that. 10 & 2 won't send it again." };
/** A live session without an inbox: Claude Code before 2.1.224, or one started bare. */
const HELD = "It's open in a terminal in an older Claude Code, so 10 & 2 can't send to it. Updating Claude Code fixes that.";
/** A live session 10 & 2 can't reach (Windows: run as administrator, or another account's): never resumed beside it. */
const FOREIGN = "It's open where 10 & 2 can't reach it, such as an administrator terminal. Answer it there.";
/** Why a session that's open, but with no inbox 10 & 2 can use, takes no follow-up. */
const unreachable = (live: Live[]) => live.some((l) => l.foreign) ? FOREIGN : HELD;
/** A live session, on a machine whose policy doesn't let Driver steer open sessions. */
const NO_STEERING = "It's open in a terminal, and this computer doesn't let 10 & 2 send to open sessions.";
const NOT_DELIVERED = "That session didn't take the message. 10 & 2 won't send it again.";
/** A session on Windows whose inbox key 10 & 2 can't find: its inbox would drop the message unread. */
const NO_KEY = "That session wouldn't take a message from 10 & 2, so nothing was sent. Try reopening it in Claude Code.";
const NOT_INSTALLED = "Claude couldn't be started. Check that it's installed on this machine.";
const AWAITING_OK = "It's waiting for your OK in that session's terminal. 10 & 2 won't send it again.";
/** Claude Code's own questions to the user: its question tool, and its plan's "go ahead?" (hooks.ts holds both). */
const ASKING = ["AskUserQuestion", "ExitPlanMode"];
/**
 * How long words for a session whose transcript shows Claude asking wait for 10 & 2's hook to hold the question. The
 * hook is a process of its own, so it connects a moment after the transcript shows the question, longer on a slow
 * computer; sent in that moment, the words would go in as a message and leave the question open (the connector's
 * harness on a loaded machine, 3 December).
 */
const HOOK_WAIT_MS = 5000;
/** What `claude --bg` says once it has started a session: its short id. */
const STARTED = /backgrounded · ([0-9a-f]{8})/;
/**
 * The oldest Claude Code measured to close its question for a message sent with `priority: "now"` (inbox.ts), and the
 * first to write a question to its transcript as it asks it.
 */
const CLOSES_FOR_ANSWER = "2.1.332";
/** An answer to one question (a tap) that neither the hook nor the inbox can give: a message would leave it open. */
const NOT_HELD = "It's asking in its terminal now, where 10 & 2 can't answer it. Answer it there.";
/**
 * An open AskUserQuestion that 10 & 2's PermissionRequest hook is holding for Driver (hooks.ts): the terminal shows the
 * question meanwhile, and whichever answers first wins. The hook gets the answers as one JSON line, then exits.
 */
type Ask = { socket: Socket; heldAt: string } & ({ questions: Asked[]; plan?: undefined } | { plan: string; questions?: undefined });
/**
 * The answer to each question from the user's words: an option whose label they said (every one, for a multi-select),
 * or else their words themselves, which Claude Code takes as a typed-in answer.
 */
export function answersFor(questions: Asked[], words: string): Record<string, string> {
  // Words only, so "Milliseconds, please." names "Milliseconds" and "Tabs" isn't found in "establish".
  const plain = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const said = plain(words);
  const out: Record<string, string> = {};
  for (const q of questions) {
    const named = q.options.filter((o) => plain(o).trim() !== "" && said.includes(plain(o)));
    // An option's own label first (a tap sends one), so "C#" isn't taken for "C++", which reads the same once its
    // punctuation is dropped.
    const exact = q.options.find((o) => o === words.trim()) ?? q.options.find((o) => plain(o) === said);
    out[q.question] = exact ?? (q.multiSelect && named.length ? named.join(", ") : named.length === 1 ? named[0]! : words);
  }
  return out;
}
type Row = { transcript: Transcript; cwd: string; live: Live[]; item: WorkItem };

/** How often Claude Code's models are read again besides at start: they change with its releases. */
const MODELS_MS = 6 * 3600_000;
/** How soon after a read that failed, doubling while they fail, to `MODELS_MS`: until one works, none to choose. */
const MODELS_RETRY_MS = 5 * 60_000;
const NO_SUCH_MODEL = "Claude Code doesn't offer that model now.";

/**
 * The models a new session can start on, from Claude Code's `/model` list (`initialize`'s `models`): not "default"
 * (its own, which a start with no model gets), each named as it's said ("Claude Opus 5.5", from the model it resolves
 * to, a date never read as a version), else as Claude Code shows it; once per name, the plain value before one with a
 * suffix ("[1m]"). The id is what `--model` takes.
 */
export function claudeModels(list: unknown): CodingModel[] {
  const out: CodingModel[] = [];
  const suffixed = (id: string) => /\[[^\]]*\]$/.test(id);
  for (const m of Array.isArray(list) ? list : []) {
    const value = m?.value;
    if (typeof value !== "string" || !value || value === "default" || value.length > 200 || value.trim() !== value) continue;
    const v = typeof m.resolvedModel === "string" ? /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(m.resolvedModel) : null;
    const name = v ? `Claude ${v[1]![0]!.toUpperCase()}${v[1]!.slice(1)} ${v[2]}${v[3] ? `.${v[3]}` : ""}` : typeof m.displayName === "string" ? m.displayName.trim() : "";
    if (!name) continue;
    const same = out.findIndex((o) => modelKey(o.name) === modelKey(name));
    if (same === -1) out.push({ id: value, name });
    else if (suffixed(out[same]!.id) && !suffixed(value)) out[same] = { id: value, name };
  }
  return out;
}

/**
 * Asks a `claude -p` only to initialize, which lists its models without calling one (about 0.3 s), and stops it as soon
 * as it answers, or after `timeoutMs`. Its answer also carries the user's account: only `models` is read, and nothing of
 * it is logged. Null when it doesn't answer. Without the user's hooks and MCP servers: a session they never started
 * mustn't run their SessionStart and SessionEnd hooks, nor wait on them (initialize does), nor start their servers.
 */
export function listClaudeModels(command: string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal, timeoutMs = 10_000): Promise<CodingModel[] | null> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const id = randomUUID();
    let done = false, buffer = "";
    let child: ChildProcess | undefined;
    // The adapter's signal lives as long as it does: its listener goes with each read (spawn's own would stay on it
    // for a `claude` that isn't there, which never exits).
    const stop = () => finish(null);
    const finish = (models: CodingModel[] | null) => {
      if (done) return;
      done = true; clearTimeout(timer); signal.removeEventListener("abort", stop); child?.kill(); resolve(models);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const [bin = "claude", ...first] = command;
      child = spawnCommand(bin, [...first, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config",
        "--settings", JSON.stringify({ disableAllHooks: true })], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    } catch { finish(null); return; }
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin!.on("error", () => {});
    child.stdout!.on("data", (b: Buffer) => {
      buffer += b.toString();
      for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let r: any;
        try { r = JSON.parse(line); } catch { continue; }
        if (r?.type === "control_response" && r.response?.request_id === id) return finish(r.response.subtype === "success" ? claudeModels(r.response.response?.models) : null);
      }
      if (buffer.length > 4 << 20) finish(null);
    });
    child.stdin!.write(JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "initialize" } }) + "\n");
  });
}

export class ClaudeAdapter implements Adapter {
  readonly name = "claude";
  /** It reads its threads' test runs (`Report.checks`, docs/launch/engine.md §11 stage 3.10). */
  readonly readsChecks = true;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly configDir: string;
  readonly socketPath: string;
  /**
   * What the hook socket proves itself with, to a hook that sends a nonce first (hooks.ts reach): new at each start, and
   * written beside the pipe's name in hooks.pipe on Windows, where a pipe's name alone proves nothing.
   */
  readonly hookSecret = randomHex();
  private readonly opts: Options;
  private readonly store: Store;
  /** What the listed transcripts were parsed to, for the next process (cache.ts). */
  private readonly cache: Cache;
  private readonly now: () => number;
  private loaded = false;
  private closed = false;
  private closing = false;
  private shutdown: Promise<void> | null = null;
  private readers = new Map<string, Transcript>();
  /** The same readers by session id, as the last scan met them: a session can have a transcript in more than one folder. */
  private copies = new Map<string, Transcript[]>();
  private rows = new Map<string, Row>();
  private roots = new Map<string, string>();
  private keys = new Map<string, string>();
  private questions = new Map<string, string | null>();
  private watchers = new Map<string, FSWatcher>();
  private listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private rescan: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private socket: Server | null = null;
  private ownsSocket = false;
  /** Whether a hook can reach this adapter: false once started without its socket (not asked to, or another connector's). */
  private hookable = true;
  private writes = new Set<Promise<Receipt>>();
  private collisions = new Set<string>();
  private worktrees = false;
  /** This Claude Code starts background sessions (`claude --bg`), which Driver uses to start and continue work. */
  private background = false;
  /** Open AskUserQuestions held by the hook, by session. */
  private asks = new Map<string, Ask>();
  /** Commands on this computer's list held by the PreToolUse hook (gate.ts), by session: one at a time each. */
  private readonly gates: Gates;
  /** Transcripts left out on their first records, by path, with the inode they had (a new file is read again). */
  private skipped = new Map<string, number | bigint>();
  /** Local replaces the project roots when the organization updates its policy. */
  private scannedProjects?: Policy["projects"];
  /** What a new session can start on (`claudeModels`), as Claude Code last said. */
  private models: CodingModel[] = [];
  private modelsTimer: NodeJS.Timeout | null = null;
  /** How long until the next read after one that failed (`MODELS_RETRY_MS`, doubling); the log says so the first time. */
  private modelsRetry = 0;
  /** Stops a models read under way when the adapter closes. */
  private readonly stopping = new AbortController();
  /**
   * Sends that went a way Claude Code never records as a person's prompt (`sendLeftOut`): its inbox (another session's
   * message), the hook's answer (a tool's result), a headless run (`promptSource` "sdk"). A background session's prompt
   * (`claude --bg`) is recorded as typed, so it isn't one: the Ledger's row is what leaves it out.
   */
  private unwritten = new Set<string>();

  /** Its own Windows listing of process images (registry.ts `windowsImageListing`). */
  private readonly images = windowsImageListing();
  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now;
    this.configDir = resolve(opts.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"));
    this.socketPath = opts.hookSocketPath ?? (process.platform === "win32" ? `\\\\.\\pipe\\10and2-hooks-${randomBytes(16).toString("hex")}`
      : join(process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "10and2") : opts.stateDir, "hooks.sock"));
    this.store = new Store(opts.db); this.cache = new Cache(join(opts.stateDir, "transcripts.db"), HEAD_BYTES);
    this.gates = new Gates({ log: (m) => opts.log(`claude: ${m}`), now: this.now, timeoutMs: opts.gateMs,
      // Scanned at once (not on the debounce), so the view says it's held, or no longer, the moment it changes.
      changed: () => { this.opts.onHolds?.(this.gates.summary()); if (!this.closing && this.loaded) this.safeScan(); } });
  }

  async start(): Promise<void> {
    if (this.closed || this.closing) throw new Error("Claude adapter is closed");
    if (this.loaded) return;
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    // A crash between reservation and spawn leaves no pid to track. A child that did start is still
    // protected by its registry holder, and its original operation remains unknown rather than resent.
    for (const run of this.store.runs()) if (run.pid === null) this.store.ended(run.sessionId);
    for (const name of readdirSync(this.opts.stateDir)) {
      if (!/^[a-f0-9]{24}\.(?:stdout\.jsonl|stderr\.log)$/.test(name)) continue;
      const path = join(this.opts.stateDir, name);
      try { if (statSync(path).mtimeMs < this.now() - 7 * 86_400_000) unlinkSync(path); }
      catch { /* A missing or inaccessible old log must not prevent startup. */ }
    }
    // Its models are read beside its version, so the first view has them.
    await Promise.all([this.probeWorktrees(), this.probeModels()]);
    await this.readAll();
    await this.ready();
    if (this.closed || this.closing) throw new Error("Claude adapter is closed");
    this.scan(); this.loaded = true;
    this.rescan = setInterval(() => this.waits.soon(() => this.safeScan()), 30_000); this.rescan.unref();
    if (this.opts.listenHooks !== false) await this.listenHooks();
    this.hookable = this.socket?.listening === true;
  }
  /**
   * Reads Claude Code's models, keeping the last list when it doesn't answer; the brain is told when they change. Read
   * again in 6 hours, or 5 minutes after a read that failed (a slow start at boot), then 10, 20…, up to 6 hours.
   */
  private async probeModels() {
    if (this.closed || this.closing || this.opts.readModels === false) return;
    const models = await listClaudeModels(this.opts.claudeCommand ?? ["claude"], this.childEnv(), this.opts.stateDir, this.stopping.signal);
    if (this.closed || this.closing) return;
    if (!models && !this.modelsRetry) this.opts.log("claude: couldn't read Claude Code's models; new work starts on its own");
    this.modelsRetry = models ? 0 : Math.min(this.modelsRetry ? this.modelsRetry * 2 : MODELS_RETRY_MS, MODELS_MS);
    this.modelsTimer = setTimeout(() => void this.probeModels(), this.modelsRetry || MODELS_MS); this.modelsTimer.unref();
    if (!models) return;
    if (JSON.stringify(models) === JSON.stringify(this.models)) return;
    this.models = models;
    for (const listener of this.listeners) listener([], false);
  }
  private async probeWorktrees() {
    if (this.opts.readVersion === false) return;
    // Claude Code on Windows is a 370 MB program its antivirus scans as it starts: 3 s wasn't always enough there.
    const timeout = process.platform === "win32" ? 10_000 : 3000;
    const output = (flag: string) => new Promise<string>((resolve) => {
      let command: [string, string[]];
      try { command = this.claude([flag]); } catch { resolve(""); return; }
      execFileCommand(...command, { timeout, maxBuffer: 1024 * 1024, env: this.childEnv() }, (err, stdout) => {
        // Said, since it turns worktrees and background sessions off until the connector starts again.
        if (err) this.opts.log(`claude: \`claude ${flag}\` failed (${(err as NodeJS.ErrnoException).code ?? ((err as { killed?: boolean }).killed ? "timed out" : err.message.split("\n")[0])})`);
        resolve(err ? "" : stdout);
      });
    });
    const [version, help] = await Promise.all([output("--version"), output("--help")]);
    // Headless worktrees were measured starting at 2.1.310; require the flag as well.
    this.worktrees = versionAtLeast(version.trim().split(/\s+/)[0], "2.1.310") && /--worktree\b/.test(help);
    // Background starts were measured on 2.1.321 (docs/launch/release.md); require the flag as well.
    this.background = this.opts.background !== false && versionAtLeast(version.trim().split(/\s+/)[0], "2.1.321") && /--bg\b/.test(help);
  }
  /**
   * The environment of the `claude` Driver runs: its own, with CLAUDE_CONFIG_DIR only for a folder other than the
   * default. Set even to the default, it moves Claude Code's global settings (trusted folders, MCP servers) from
   * ~/.claude.json to ~/.claude/.claude.json, so a run would lose them, and a background start in a trusted folder be
   * refused as untrusted. Never how Claude Code was started around Driver (an agent of T3 Code's runs it): the run would
   * say it's that program's.
   */
  private childEnv(): NodeJS.ProcessEnv {
    const { CLAUDE_CODE_ENTRYPOINT: _, ...env } = process.env;
    if (env.CLAUDE_CONFIG_DIR || this.configDir !== resolve(join(homedir(), ".claude"))) env.CLAUDE_CONFIG_DIR = this.configDir;
    return env;
  }
  /**
   * The `claude` command with these arguments, found on PATH now. On Windows a bare name is looked for in the child's
   * folder (a project, which could hold a claude.exe of its own) before PATH, so one that isn't on PATH isn't run at all:
   * it throws ENOENT, as starting it would elsewhere.
   */
  private claude(args: string[]): [string, string[]] {
    const [bin = "claude", ...first] = this.opts.claudeCommand ?? ["claude"];
    const found = process.platform === "win32" ? which(bin, this.childEnv()) : bin;
    if (!found) throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "ENOENT" });
    return [found, [...first, ...args]];
  }
  private spawnClaude(args: string[], options: SpawnOptions): ChildProcess { return spawnCommand(...this.claude(args), options); }
  get isLoaded(): boolean { return this.loaded; }
  connected(): boolean { return this.loaded && !this.closed && !this.closing && this.opts.policy.claude && (existsSync(join(this.configDir, "projects")) || this.roots.size > 0); }
  private schedule = () => {
    if (this.closed || this.closing || this.debounce) return;
    // A running session appends to its transcript many times a second; one look covers a burst.
    const timer = this.debounce = setTimeout(() => this.waits.soon(() => { if (this.debounce === timer) this.debounce = null; this.update(); }), 250); timer.unref();
  };
  private readonly waits = new Waits<Action>({ ready: () => this.ready(), rests: (a) => this.rests(a), preflight: (a, proof) => this.preflight(a, proof), up: () => this.loaded && !this.closing, policy: () => this.opts.policy });
  /**
   * Before a read or an event's look, where a command lists processes (macOS, Windows): that's done in the background, so
   * the look that follows finds it made and stays in one piece. Undefined when no pid needs it, and always on Linux.
   */
  private ready(): Promise<void> | undefined {
    const pids = pidListing(this.images);
    if (!pids || this.closed) return undefined;
    const asked = [...pidsAsked((images, procs) => { registrySnapshot(this.configDir, this.opts.log, process.platform, images, procs); }), ...runsAsked(this.store.runs())];
    return asked.length ? pids.ready(asked) : undefined;
  }
  /**
   * What a send to a session rests on besides what's read as it's decided. `needs`: the listing, where one says whether the
   * processes that have the session open, or may, are still those. `mark`: who they are, and for a session nobody has open
   * its transcript, which only someone opening it would write. Nothing for words a hook is waiting for, nor on Linux.
   */
  private rests(action: Action): Rests {
    const pids = pidListing(this.images);
    if (!pids || (action.kind !== "follow_up" && action.kind !== "stop") || this.asks.has(action.itemId) || this.gates.has(action.itemId)) return { needs: [], mark: "" };
    const id = action.itemId, unknown = () => undefined, run = this.store.run(id);
    const { live, uncertain } = registrySnapshot(this.configDir, this.opts.log, process.platform, unknown, unknown);
    const holders = live.filter((l) => l.sessionId === id).map((l) => [l.pid, l.procStart]);
    const ours = !!run && runsAsked([run]).length > 0;
    const path = this.rows.get(id)?.transcript.path; let written: unknown = null;
    if (!holders.length && !ours && path) { try { const st = statSync(path); written = [st.size, st.mtimeMs]; } catch { /* gone: the scan says so */ } }
    // Only a run of Driver's own is stopped by its pid.
    return { needs: ours || (action.kind === "follow_up" && (holders.length || uncertain)) ? [pids] : [], mark: JSON.stringify([holders, uncertain, run?.pid ?? null, written]) };
  }
  /**
   * Something changed: whatever has, wherever the event came from. An event only says to look, never what changed, since
   * systems word them differently, leave names out, and lose some.
   */
  private update() {
    if (!this.look()) this.safeScan();
  }
  /**
   * News that lasts is told well before the next look at everything: of a session Claude Code itself has just said how it
   * stands, or whose run of Driver's own has just ended (`over`). Never anything else, which that look, still due, tells: what's
   * told sooner could be half of what's being written.
   */
  private soon = new Soon((name, records) => this.waits.soon(() => {
    if (this.closed || this.closing) return;
    try {
      // Claude Code's own word is in a file named by its process.
      const id = sessionId(name) ? name : readRegistry(this.configDir, this.opts.log, this.images).find((l) => String(l.pid) === name)?.sessionId;
      if (id && this.rows.has(id)) this.refresh(id, records ?? this.records);
    } catch { /* The look that's due says what still fails. */ }
  }));
  /** The turn is over and nothing it was asked meanwhile waits, or a question waits that a hook holds till it's answered. */
  private lasts(id: string, row: Row) { return row.item.pendingQuestion ? this.asks.has(id) : finished(row.item) && !row.transcript.queued; }
  /** Driver's run of a session has ended. */
  private over(id: string, pid: number) {
    this.soon.add(id, this.store.after(this.records, () => this.store.ended(id, pid)));
    this.schedule();
  }
  /** `refresh`, where one that fails leaves it to a full scan, which reads it all again and says what still fails. */
  private look(only?: string): boolean { try { return this.refresh(only); } catch { return false; } }
  /** When the last full scan began. */
  private scannedAt = 0;
  /** When everything was last looked at, by a full scan or a short look that found the same as one would (`refresh`). */
  private lookedAt = 0;
  private stale(at: number) { return this.scannedProjects !== this.opts.policy.projects || Date.now() - at >= (this.opts.readCacheMs ?? 1000); }
  /**
   * Before a read: everything is looked at again once the last look is a second old, as file events can be lost. `id`: one
   * listed session's read needs only that one looked at, and the others are right after, for whoever watches them.
   */
  private async fresh(id?: string): Promise<void> {
    const wait = this.stale(this.lookedAt) ? this.ready() : undefined;
    if (wait) await wait;
    if (!this.stale(this.lookedAt)) return;
    const only = id !== undefined && this.rows.has(id) ? id : undefined;
    // One that found more to do may have read some of it already, which only a full scan makes every row of.
    if (!this.look(only)) this.scan(); else if (only !== undefined) this.schedule();
  }
  /**
   * Before an action that sends nothing (`isOverlay`): what a full scan would say of its session, from a look at that one,
   * or at everything when it isn't listed or more than it has changed. The others are looked at once after, however many
   * actions come in a row.
   */
  private lookAt(id: string) {
    if (!(this.rows.has(id) && this.look(id)) && !this.look()) this.scan();
    this.schedule();
  }
  /** Just after such an action was written: its session's row and notice, as a full scan would have them. */
  private written(id: string) {
    const check = viewCheck(this.opts.policy), readers = this.copies.get(id)!, row = this.rowOf(id, readers, this.rows.get(id)!.live, this.cutoff(), check);
    if (row) this.rows.set(id, row);
    else {
      this.rows.delete(id); this.refreshPlaces(check);
      // Archived: never listed again, so not read or kept again either (`scan`, `open`).
      if (this.store.overlay(id).archived) {
        for (const { path } of readers) this.readers.delete(path);
        this.cache.sweep((path) => basename(path, ".jsonl") !== id, false, true);
      }
    }
    this.releaseAnswered();
    this.announce(row ? new Map([[id, row]]) : new Map(), row ? [] : [id]);
  }
  private safeScan() { if (!this.closed) { try { this.scan(); } catch { this.opts.log("claude: local scan failed; will retry"); } } }

  /** What rows are made from besides transcripts and their folders, as the last full scan had it (`holders`); null for the next to be full. */
  private held: string | null = null;
  /** Driver's records (runs, starts, settled, snoozed and archived) as the rows were last made from them (`Store.version`). */
  private records = "";
  /** What hooks held as the rows were last made (`hooks`). */
  private hooked = new Map<string, string>();
  /** `now` at the last full scan: a clock set back since can have a snooze begin again. */
  private heldAt = 0;
  /** When each folder of transcripts, and the folder of those, last had a file made, moved or deleted, as the last full scan saw it. */
  private folders = new Map<string, number | undefined>();
  /** Transcripts the last full scan left out as too old. */
  private old: string[] = [];
  /** What the last full scan wanted watched. */
  private wanted = new Set<string>();
  /**
   * Who has which session open, dropping Driver's runs that have ended. `held`: that (what they're doing is looked at each
   * time: `refresh` makes an open session's row again) and everything else rows are made from
   * but transcripts and their folders, as text, to tell when any of it changes, with `records`: what a row (`rowOf`) or its notice
   * (`announce`) is newly made from must be in here, or looked at in `refresh`.
   */
  private holders(): { live: Live[]; held: string; records: string } {
    const live = readRegistry(this.configDir, this.opts.log, this.images);
    for (const run of this.store.runs()) {
      if (run.pid && pidState(run.pid, run.procStart, process.platform, undefined, this.images) === "dead") this.store.ended(run.sessionId, run.pid);
      const holders = live.filter((l) => l.sessionId === run.sessionId && l.pid !== run.pid);
      if (holders.length && !this.collisions.has(run.sessionId)) {
        this.collisions.add(run.sessionId);
        this.opts.log(`claude: session ${run.sessionId} has another live holder; concurrent transcript writes are possible`);
      }
    }
    return { live, records: this.store.version(), held: JSON.stringify([this.opts.policy.claude, live.map((l) => [l.sessionId, l.pid, l.entrypoint])]) };
  }
  /** The questions and commands hooks hold, by session, which only its own row is made from: a hook that's taken, or lets go, changes no file. */
  private hooks(): Map<string, string> {
    return new Map([...new Set([...this.asks.keys(), ...this.gates.ids()])].map((id) => [id, `${this.asks.get(id)?.heldAt} ${this.gates.get(id)?.id}`]));
  }
  private cutoff() { return this.now() - (this.opts.days ?? 14) * 86_400_000; }
  /** Whether a transcript last written then is left out: nobody has its session open, and Driver isn't running it. */
  private tooOld(live: Live[], cutoff: number) {
    const held = new Set([...live, ...this.store.runs()].map((h) => h.sessionId));
    return (mtimeMs: number, path: string) => mtimeMs < cutoff && !held.has(basename(path, ".jsonl"));
  }
  /**
   * Reads every transcript before the first scan, which then finds them read. A first start can have GBs to parse, so other
   * work runs between files. Nothing is listed until that scan, which sees everything as it is then.
   */
  private async readAll(): Promise<void> {
    this.rejudge();
    let since = performance.now();
    const goOn = async () => {
      if (performance.now() - since > 20) { await new Promise((next) => setImmediate(next)); since = performance.now(); }
      return !this.closed && !this.closing;
    };
    const { paths, bytes } = this.transcripts([]), begun = new Map<string, Transcript>();
    if (bytes >= WORTH) {
      // Their starts first, which say here what's left out, then what's long on other threads. Each is still opened below or
      // as it's done, which reads on from wherever that got to: its end, or its start when no thread read it.
      for (const path of paths) {
        if (!await goOn()) return;
        const t = this.begin(path, basename(path, ".jsonl"));
        if (t) begun.set(path, t); else paths.delete(path);
      }
      await parseAhead([...begun.values()], this.opts.policy.checks ?? {}, this.stopping.signal, this.opts.log, (t) => this.open(t.path, basename(t.path, ".jsonl"), t));
    }
    for (const path of paths) {
      if (!await goOn()) return;
      if (!this.readers.has(path)) this.open(path, basename(path, ".jsonl"), begun.get(path));
    }
  }
  /** Synchronous projection updates keep filesystem events and concurrent action checks on one consistent snapshot. */
  private scan(): void {
    if (this.closed) return;
    this.held = null;
    this.rejudge();
    this.scannedAt = this.lookedAt = Date.now();
    const { live, held, records } = this.holders(), hooks = this.hooks();
    const { paths, wanted, folders, old, cutoff, complete } = this.transcripts(live);
    for (const path of this.readers.keys()) if (!paths.has(path)) this.readers.delete(path);
    const copies = new Map<string, Transcript[]>();
    for (const path of this.skipped.keys()) if (!existsSync(path)) this.skipped.delete(path);
    for (const path of paths) {
      const id = basename(path, ".jsonl");
      let reader = this.readers.get(path) ?? null;
      if (reader) this.readOn(reader, id);
      else if (!(reader = this.open(path, id))) { paths.delete(path); wanted.delete(path); continue; }
      const others = copies.get(id);
      if (others) others.push(reader); else copies.set(id, [reader]);
    }
    for (const holder of live) if (!copies.has(holder.sessionId)) copies.set(holder.sessionId, [new Transcript("")]);
    const next = new Map<string, Row>(), check = viewCheck(this.opts.policy);
    for (const [id, readers] of copies) { const row = this.rowOf(id, readers, live, cutoff, check); if (row) next.set(id, row); }
    // A folder that couldn't be listed leaves nothing to compare the next look with.
    this.rows = next; this.copies = copies; this.folders = folders; this.old = old; this.wanted = wanted; this.held = complete ? held : null; this.records = records; this.hooked = hooks; this.heldAt = this.now();
    this.refreshPlaces(check); this.releaseAnswered();
    for (const [path, reader] of this.readers) {
      const id = basename(path, ".jsonl");
      // Archived since the last scan: it's never listed again, so it isn't read or kept again either (`open`).
      if (!next.has(id) && this.keys.has(id) && this.store.overlay(id).archived) this.readers.delete(path);
      else this.cache.save(reader, () => this.ruledOut(reader, id));
    }
    // A one-shot read (`only`) looked at no other session, so it says nothing of theirs.
    this.cache.sweep((path) => this.readers.has(path) || this.skipped.has(path) || (!!this.opts.only && basename(path, ".jsonl") !== this.opts.only),
      !this.loaded, complete);
    const gone = [...this.keys.keys()].filter((id) => !next.has(id));
    if (!this.closing) this.watchPaths();
    this.announce(next, gone);
  }
  /**
   * What a full scan would give, reading only the transcripts that changed: a computer can keep thousands, and a running
   * session writes many times a second. It looks at everything a full scan goes by, against what the last one saw or was
   * read since: each transcript's size and time, the old ones' too, each folder of them, who has what open, and for every
   * row its folder, snooze and age. False when more than what's in some listed sessions has changed: a full scan does it
   * all then. `only`: of transcripts and rows, just that listed session's, which is right as far as it goes.
   * `early`: and nothing is changed or told unless it's news that lasts (`lasts`); the records it may be made from, if all
   * that was written to them since is that its run ended.
   */
  private refresh(only?: string, early?: string): boolean {
    const began = Date.now();
    if (this.closed || !this.held || this.scannedProjects !== this.opts.policy.projects) return false;
    const { live, held, records } = this.holders(), hooks = this.hooks();
    // A hook of the session looked at early is what it's looked at for.
    for (const id of new Set([...hooks.keys(), ...this.hooked.keys()])) if (hooks.get(id) !== this.hooked.get(id) && !(early !== undefined && id === only)) return false;
    if (held !== this.held || (records !== this.records && records !== early) || this.now() < this.heldAt) return false;
    const open = new Set(live.map((l) => l.sessionId));
    // What an early look reads and doesn't tell, the next makes the row from: of a session that's open, or whose run has ended.
    if (early !== undefined && !open.has(only!) && records === this.records) return false;
    // A file made, moved, deleted or replaced changes its folder.
    for (const [folder, at] of this.folders) if (changedAt(folder) !== at) return false;
    const cutoff = this.cutoff(), oldest = new Date(cutoff).toISOString(), written = new Set<string>();
    const tooOld = this.tooOld(live, cutoff);
    for (const path of this.old) if ((only === undefined || path.endsWith(`${only}.jsonl`)) && !tooOld(statSync(path).mtimeMs, path)) return false;
    // A session that's open and has no transcript yet has one with no path.
    for (const reader of only === undefined ? this.readers.values() : this.copies.get(only)!.filter((t) => t.path)) {
      const { path } = reader, st = statSync(path);
      if (tooOld(st.mtimeMs, path)) return false;
      if (st.size !== reader.offset || st.mtime.toISOString() !== reader.mtime) {
        // What's read here isn't new to the next look: unless this one makes the rows from it, that one is a full scan.
        const id = basename(path, ".jsonl"); this.held = null; this.readOn(reader, id); written.add(id);
      }
    }
    // Each folder is looked at once: its group, or null when it can't be seen.
    const next = new Map<string, Row>(), check = viewCheck(this.opts.policy);
    const groupOf = (cwd: string) => check(this.opts.policy, cwd) ? group(cwd, check) : null;
    for (const [id, readers] of only === undefined ? this.copies : [[only, this.copies.get(only)!] as const]) {
      const row = this.rows.get(id);
      // One not listed can be now: its folder is back, or can be seen.
      if (!row) { if (this.rowOf(id, readers, live, cutoff, check)) return false; continue; }
      if (groupOf(row.cwd) !== row.item.group || row.live.some((l) => groupOf(l.cwd) === null)) return false;
      if (row.item.snoozedUntil && Date.parse(row.item.snoozedUntil) <= this.now()) return false;
      if (!row.live.length && row.item.updatedAt < oldest) return false;
      if (!written.has(id) && !open.has(id) && early === undefined) continue;
      const now = this.rowOf(id, readers, live, cutoff, check);
      // One the cache has only as ruled out (`stub`) must be read whole first.
      if (!now || now.transcript.stub) return false;
      // The next look makes this row again, as ever.
      if (early !== undefined && !this.lasts(id, now)) { this.held = held; return false; }
      next.set(id, now);
    }
    // The cache is left to the next full scan, or `close`: a session that streams would have it written at every look.
    for (const [id, row] of next) this.rows.set(id, row);
    this.held = held; this.records = records; this.hooked = hooks;
    if (only === undefined) {
      this.lookedAt = began; this.refreshPlaces(check);
      if (!this.closing) this.watchPaths();
    }
    this.releaseAnswered();
    this.announce(next);
    return true;
  }
  /** A session's row, from the newest of its transcripts and who has it open; null for one 10 & 2 doesn't list. */
  private rowOf(id: string, readers: Transcript[], live: Live[], cutoff: number, check: ProjectCheck): Row | null {
    const t = readers.reduce((newest, r) => r.mtime > newest.mtime ? r : newest);
    const holders = live.filter((l) => l.sessionId === id);
    const cwd = t.cwd ?? holders[0]?.cwd;
    if (!this.opts.policy.claude || !cwd || !check(this.opts.policy, cwd) || holders.some((l) => !check(this.opts.policy, l.cwd))) return null;
    // One T3 has open isn't listed by an older transcript of the user's own either: what's sent to it would reach T3's.
    if (t.t3 || t.sidechain || t3Cwd(cwd) || holders.some((l) => l.entrypoint === T3_ENTRYPOINT || t3Cwd(l.cwd))) return null;
    // Only the user's own sessions (a terminal, an IDE, the desktop app) and the ones Driver started. Headless `-p`
    // runs and apps on the Agent SDK (T3 among them) are other programs' work: on one computer they were 96 of 105.
    const entrypoint = t.entrypoint ?? holders.find((l) => l.entrypoint)?.entrypoint ?? null;
    if (entrypoint?.startsWith("sdk-") && !this.store.startedByDriver(id)) return null;
    const overlay = this.store.overlay(id);
    if (overlay.archived) return null;
    const gate = this.gates.get(id);
    const pending = !!gate || (!t.unknown && holders.some((l) => l.status === "waiting"));
    const busy = !t.unknown && (holders.some((l) => l.status === "busy") || (!holders.length && !!this.store.run(id)?.pid));
    const liveAt = holders.map((l) => l.statusUpdatedAt).filter((x): x is string => x !== null).sort().at(-1);
    const updatedAt = [t.updatedAt, liveAt].filter((x): x is string => !!x).sort().at(-1) ?? t.mtime;
    if (!holders.length && !this.store.run(id) && Date.parse(updatedAt) < cutoff) return null;
    const questionId = gate ? gate.id : pending ? t.tool?.id ?? hash(id + (liveAt ?? "waiting")) : null;
    const newer = (at: string | null) => !!at && !!t.lastRunAt && t.lastRunAt > at;
    const item: WorkItem = {
      id, title: t.title ?? holders.find((l) => l.name)?.name ?? `a Claude session in ${group(cwd, check)}`, group: group(cwd, check),
      status: pending ? "waiting" : busy ? "running" : t.unknown || holders.some((l) => l.status === null) ? "idle" : t.outcome,
      updatedAt, settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !pending && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: pending, questionId, lastRunAt: t.lastRunAt, wroteAt: t.wroteAt, createdAt: t.createdAt,
      // Asking the user (a question, a plan to go ahead with), or waiting for a tool's permission; unknown otherwise,
      // as when the last tool has its result (Claude Code writes a question's call only once it's answered).
      ...(gate ? { gate: gateOf(gate) } : !pending ? {} : this.asks.has(id) || t.asking || (t.tool && !t.tool.done && ASKING.includes(t.tool.name)) ? { questionKind: "input" as const }
        : t.tool && !t.tool.done ? { questionKind: "approval" as const } : {}),
    };
    return { transcript: t, cwd, live: holders, item };
  }
  /** Tells the listeners which of these rows changed in a way they show, and which sessions are `gone`. */
  private announce(rows: Map<string, Row>, gone: string[] = []) {
    const changed: string[] = []; let urgent = false;
    for (const [id, row] of rows) {
      const w = row.item, reply = row.transcript.reply;
      // Whether the hook holds its question too: that's when its report has choices.
      const key = JSON.stringify([w.status, w.title, w.settled, w.snoozedUntil, w.questionId, w.questionKind, this.asks.has(id) || !!this.askingIn(id, row), w.lastRunAt, reply?.messageId, reply?.text]);
      if (this.keys.get(id) !== key) {
        changed.push(id);
        urgent ||= w.pendingQuestion && this.questions.get(id) !== w.questionId;
      }
      this.keys.set(id, key); this.questions.set(id, w.questionId ?? null);
    }
    for (const id of gone) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    this.watchHeld();
    if (changed.length) for (const listener of this.listeners) listener(changed, urgent);
  }
  /** Another set of projects since the last scan: what was left out may not be now, and the other way round. */
  private rejudge() {
    if (this.scannedProjects === this.opts.policy.projects) return;
    // The inode of a session in a newly allowed folder hasn't changed. Reconsider its first
    // records, and discard readers for folders that are no longer in scope.
    this.skipped.clear();
    const check = viewCheck(this.opts.policy);
    for (const [path, reader] of this.readers) if (this.leftOut(reader, basename(path, ".jsonl"), check)) this.readers.delete(path);
    this.scannedProjects = this.opts.policy.projects;
  }
  /**
   * The transcripts to read: written to since `cutoff`, or of a session that's open (`live`) or Driver runs, and not left
   * out before. `bytes`: how long they are together. `wanted`: them and the folders they're in, to watch. `folders`, `old`:
   * what else to look at for changes (`refresh`). `complete`: every folder could be read.
   */
  private transcripts(live: Live[]) {
    const projectDir = join(this.configDir, "projects"), wanted = new Set<string>([this.configDir, join(this.configDir, "sessions"), projectDir]);
    const paths = new Set<string>(), cutoff = this.cutoff(), tooOld = this.tooOld(live, cutoff);
    const folders = new Map<string, number | undefined>(), old: string[] = [];
    // Before it's listed, so a file made meanwhile shows as a later change. One changed just now can change again within
    // the same tick of the system's clock (16 ms on Windows; up to 2 s where only whole seconds are kept, as on FAT and
    // some shares) and look the same, so it counts as changed next time (NaN).
    const listing = (folder: string) => {
      const at = changedAt(folder);
      folders.set(folder, at !== undefined && Date.now() - at < (at % 1000 ? 100 : 2000) ? NaN : at);
      return readdirSync(folder, { withFileTypes: true });
    };
    let complete = false, bytes = 0;
    try {
      for (const dir of listing(projectDir)) {
        if (!dir.isDirectory()) continue;
        const folder = join(projectDir, dir.name); wanted.add(folder);
        for (const file of listing(folder)) {
          if (!file.isFile() || !file.name.endsWith(".jsonl") || !sessionId(file.name.slice(0, -6))) continue;
          const path = join(folder, file.name), id = file.name.slice(0, -6);
          // A session is known by its file's name, whatever its records say.
          if (this.opts.only && id !== this.opts.only) continue;
          try {
            const st = statSync(path);
            if (tooOld(st.mtimeMs, path)) { old.push(path); continue; }
            // Left out on its first records (below): never read further, and not watched, while it's the same file.
            if (this.skipped.get(path) === st.ino && !this.store.startedByDriver(id)) continue;
            bytes += st.size;
          } catch { continue; }
          paths.add(path); wanted.add(path);
        }
      }
      complete = true;
    } catch { /* A first launch may not have created projects yet. The periodic scan discovers it. */ }
    return { paths, bytes, wanted, folders, old, cutoff, complete: complete || !existsSync(projectDir) };
  }
  /**
   * Whether a transcript's first records already rule it out, as the listing below would: T3's own, a headless run or
   * an SDK app's that Driver didn't start, or in a folder Driver may not see. Unknown so far means read on.
   */
  private leftOut(t: NonNullable<Transcript["head"]>, id: string, check: ProjectCheck = visible): boolean {
    if (this.store.startedByDriver(id)) return false;
    if (t.t3 || t.entrypoint?.startsWith("sdk-")) return true;
    return t.cwd !== null && (t3Cwd(t.cwd) || !check(this.opts.policy, t.cwd));
  }
  /** Whether what a transcript says so far keeps it off the list, whoever has it open: all the cache keeps of it then. */
  private ruledOut(t: Transcript, id: string): boolean { return t.t3 || t.sidechain || this.leftOut(t, id); }
  /** Reads what's new in a transcript. One restored only as ruled out (`stub`) that no longer is, is read whole. */
  private readOn(t: Transcript, id: string) {
    t.read();
    if (t.stub && !this.ruledOut(t, id)) t.whole();
  }
  /**
   * A transcript this process hasn't read, from where the cache has it, or else its first records; null for one those leave
   * out.
   */
  private begin(path: string, id: string): Transcript | null {
    // Never listed again, and never kept (`scan`), so it isn't read.
    if (this.store.overlay(id).archived) return null;
    const { log, policy: { checks } } = this.opts, settled = (t: Transcript) => t.t3 || !!t.entrypoint?.startsWith("sdk-");
    let t = this.cache.load(path, log, checks);
    if (t && !t.head && t.more) this.readOn(t, id);
    // It was left out, and isn't now: another policy, or Driver started it since.
    if (t?.stub && !this.leftOut(t.head ?? t, id) && !this.ruledOut(t, id)) t = null;
    if (!t) {
      // Most transcripts are other programs' (T3's, headless runs, SDK apps), and some are hundreds of MB. Their first
      // records say so, so a new one is read that far first, and no further if it's left out. T3's mark or an SDK's
      // settles it at once; its folder only there, since it can still change.
      t = new Transcript(path, log, checks);
      t.read(FIRST_BYTES);
      if (t.more && !settled(t)) t.read(HEAD_BYTES);
      if (t.offset >= HEAD_BYTES || settled(t)) t.head = { cwd: t.cwd, t3: t.t3, entrypoint: t.entrypoint };
    }
    if (this.leftOut(t.head ?? t, id)) {
      try { this.skipped.set(path, statSync(path).ino); } catch { /* gone: the next scan drops it */ }
      this.cache.save(t, () => true, true);
      return null;
    }
    return t;
  }
  /** Reads a transcript this process hasn't, whole, on from its first records (`begin`); null for one left out on those. */
  private open(path: string, id: string, t = this.begin(path, id)): Transcript | null {
    if (!t) return null;
    if (t.more) this.readOn(t, id);
    this.readers.set(path, t);
    // Kept as each is parsed, so a first start that's cut short has less to parse next time.
    this.cache.save(t, () => this.ruledOut(t, id));
    return t;
  }
  private watchPaths() {
    let added = false;
    for (const [path, watcher] of this.watchers) if (!this.wanted.has(path)) { watcher.close(); this.watchers.delete(path); }
    for (const path of this.wanted) {
      if (this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, (event, name) => {
          // Replaced, moved or deleted: this still watches the old one, so what's there now is watched instead.
          if (path === join(this.configDir, "sessions") && name?.endsWith(".json")) this.soon.add(name.slice(0, -5));
          if (event !== "change" && name === basename(path) && this.watchers.get(path) === watcher) { watcher.close(); this.watchers.delete(path); }
          this.schedule();
        });
        watcher.on("error", () => { watcher.close(); this.watchers.delete(path); this.schedule(); });
        this.watchers.set(path, watcher); added = true;
      } catch { /* Missing paths and exhausted watch limits are covered by the periodic scan. */ }
    }
    if (!added) return;
    // On macOS a watch is live only a moment after it's made: a file's from the loop's next poll, a folder's once a thread
    // has begun one stream for them all again, from then on. What changed since this look read it is told by neither, so
    // one more look follows, no sooner than that takes, whatever was already due: this look has just seen to it.
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null; this.schedule();
  }
  private refreshPlaces(check: ProjectCheck) {
    this.roots.clear();
    // Folders with a recent session, and every folder the user has trusted in Claude Code, as T3 Code lists every
    // project: new work can start in a project untouched for weeks.
    const known = new Map<string, [id: string, root: string] | null>();
    for (const cwd of [...[...this.rows.values()].map((r) => r.cwd), ...this.trustedFolders()]) {
      let place = known.get(cwd);
      if (place === undefined) {
        const root = gitRoot(cwd, check);
        // A visible subfolder must not grant a launch into its hidden repository parent.
        known.set(cwd, place = root && check(this.opts.policy, root) ? [placeId(root), root] : null);
      }
      if (place) this.roots.set(...place);
    }
    for (const root of registeredPlaces(this.opts.policy)) {
      const id = placeId(root);
      if (!this.roots.has(id)) this.roots.set(id, root);
    }
  }
  private trusted: { mtimeMs: number; folders: string[] } | null = null;
  /**
   * The folders Claude Code's global settings (~/.claude.json, or .claude.json in CLAUDE_CONFIG_DIR) record as trusted,
   * that still exist. Read again only when the file changes; anything unreadable is none.
   */
  private trustedFolders(): string[] {
    const path = process.env.CLAUDE_CONFIG_DIR || this.configDir !== resolve(join(homedir(), ".claude")) ? join(this.configDir, ".claude.json") : join(homedir(), ".claude.json");
    try {
      const st = statSync(path);
      if (this.trusted?.mtimeMs === st.mtimeMs) return this.trusted.folders;
      const projects = st.size > 64 * 1024 * 1024 ? {} : JSON.parse(readFileSync(path, "utf8"))?.projects ?? {};
      const folders = Object.entries(projects).filter(([dir, v]: [string, any]) => isAbsolute(dir) && v?.hasTrustDialogAccepted === true && existsSync(dir)).map(([dir]) => dir);
      this.trusted = { mtimeMs: st.mtimeMs, folders };
      return folders;
    } catch { return []; }
  }
  /** Where a process 10 & 2 starts for this would work: new work's project, or a session nothing has open (local.ts). */
  workFolder(kind: ActionKind, id: string): string | null {
    if (kind === "start_work") return this.roots.get(id) ?? null;
    const row = kind === "follow_up" ? this.rows.get(id) : undefined;
    return row && !row.live.length && !this.asks.has(id) ? row.cwd : null;
  }
  places(check: ProjectCheck = visible): Place[] {
    if (!this.loaded || this.closed || !this.opts.policy.claude || !allows(this.opts.policy, "start_work", "claude")) return [];
    const roots = [...this.roots].filter(([, root]) => check(this.opts.policy, root));
    if (!roots.length) return [];
    const latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.cwd, at: r.item.updatedAt })), placeId, check);
    const counts = new Map<string, number>();
    for (const [, root] of roots) counts.set(basename(root), (counts.get(basename(root)) ?? 0) + 1);
    return roots.map(([id, root]) => ({ id, name: basename(root) + ((counts.get(basename(root)) ?? 0) > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(id) ?? null, models: this.models }));
  }
  async list(): Promise<WorkItem[]> { await this.fresh(); return [...this.rows.values()].map((r) => ({ ...r.item })); }
  /** What a person typed in a session, as its transcript says (transcript.ts `personWrote`): `WorkItem.typed`. */
  personWrites(id: string): Write[] { return this.rows.get(id)?.transcript.writes ?? []; }
  /** Whether send `key` went a way never recorded as a person's prompt (`unwritten`); asked once, after it went. */
  sendLeftOut(_action: Action, key: string): boolean { return this.unwritten.delete(key); }
  private row(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.cwd)) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    const row = this.rows.get(id);
    if (!row || !check(this.opts.policy, row.cwd)) return null;
    return { agent: "claude", cwd: row.cwd, projectRoot: gitRoot(row.cwd, check) ?? row.cwd, extraPaths: row.transcript.writtenDocs };
  }
  async report(id: string, purpose?: "setup"): Promise<Report> {
    if (purpose === "setup") {
      // Check just the chosen transcript, without reusing a projection across a rewrite
      // or scanning other sessions (which can also release a held hook).
      const { transcript, cwd } = this.row(id);
      if (!transcript.path) return { text: "", question: null };
      const fresh = new Transcript(transcript.path);
      fresh.read(HEAD_BYTES);
      if (!fresh.offset || this.leftOut(fresh, id)) throw new Error("That session isn't visible to 10 & 2.");
      fresh.read();
      if (fresh.cwd !== cwd || fresh.t3 || fresh.sidechain || this.leftOut(fresh, id)) throw new Error("That session isn't visible to 10 & 2.");
      return { text: fresh.reply?.text ?? "", question: null };
    }
    await this.fresh(id); const r = this.row(id), t = r.transcript, last = t.reply, held = this.asks.get(id);
    // A held command: what it would run and since when (Commands that wait). 10 & 2 never allows it itself.
    const gate = this.gates.get(id);
    if (gate) return gateReport(gate, { text: last?.text ?? "", progress: null, reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...t.earlier });
    return { text: last?.text ?? "", progress: r.item.status === "running" ? t.progress : null,
      question: held?.plan ? `Claude has a plan ready and asks whether to go ahead with it: ${held.plan.slice(0, 3000)}`
        : r.item.pendingQuestion || held ? (held?.questions ?? t.asking) ? (held?.questions ?? t.asking)!.map((q) => `${q.question}${q.options.length ? ` Options: ${q.options.join(" / ")}.` : ""}`).join(" ")
        : t.tool ? `wants to run ${t.tool.name}` : "Claude needs your input in its terminal." : null,
      // Only a question that can be answered from here: one the hook holds, or one its inbox closes for the answer.
      choices: held?.questions ? choicesOf(held.questions) : !held && this.askingIn(id, r) ? choicesOf(t.asking!) : null,
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...t.earlier,
      // What the reply's run ran of its checks, from its commands' exit codes, and the run still going's so far (stage 3.10).
      ...(last && t.checksOf(last) ? { checks: t.checksOf(last) } : {}),
      ...(r.item.status === "running" && t.soFar ? { running: t.soFar, ...(t.runId ? { runningId: t.runId } : {}), ...(t.wroteAt ? { runningSince: t.wroteAt } : {}) } : {}) };
  }
  async replies(id: string): Promise<PastReply[]> {
    await this.fresh(id);
    const { transcript } = this.row(id);
    // The older ones may still be only in the transcript. If it isn't as it was, the session is judged again too.
    if (!transcript.recall()) this.scan();
    return this.row(id).transcript.replies().map((r) => ({ ...r }));
  }
  /** Read from the transcript's start, so it's complete. */
  async firstAsk(id: string): Promise<FirstAsk | null> { await this.fresh(id); const f = this.row(id).transcript.first; return f ? firstAsk(f.text, f.at, true) : null; }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    this.listeners.add(onChange); this.watchHeld();
    return () => { this.listeners.delete(onChange); this.watchHeld(); };
  }
  /**
   * Has it looked at soon when a process that has a session open, or a run of Driver's, ends (`whenEnded`). Only for a
   * listener: reads look for themselves, and one-off calls have none.
   */
  private watchHeld() {
    whenEnded(this.schedule, this.closing || !this.listeners.size ? [] : [...[...this.rows.values()].flatMap((r) => r.live.map((l): Held => [l.pid, l.procStart])),
      ...this.store.runs().flatMap((r): Held[] => r.pid ? [[r.pid, r.procStart]] : [])]);
  }

  async check(action: Action): Promise<string | null> {
    return (await this.waits.checked(action)).why;
  }
  private preflight(action: Action, proof: Proof | null = null): string | null {
    if (this.closed || this.closing || !this.loaded) return "Claude sessions aren't loaded right now.";
    if (isOverlay(action)) this.lookAt(action.itemId); else this.scan();
    if (!this.opts.policy.claude) return "Claude sessions are disabled on this machine.";
    if (!allows(this.opts.policy, action.kind, "claude")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (action.title?.trimStart().startsWith("-")) return "A session title must not start with a dash.";
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      if (!withinCeiling(this.opts.policy, action.profile, "claude")) return ceilingRefusal(this.opts.policy, action.profile, "claude", "Claude Code");
      // Claude Code takes any `--model` and fails only once the session calls it, after it counts as started.
      if (action.model !== undefined && !this.models.some((m) => m.id === action.model)) return NO_SUCH_MODEL;
      if (action.profile.workspace === "worktree" && !this.worktrees) return "10 & 2 hasn't verified headless Claude worktrees with this Claude version. Choose the project checkout profile.";
      if (action.profile.workspace === "worktree") {
        const root = this.roots.get(action.placeId)!;
        if ([join(root, ".claude"), join(root, ".claude", "worktrees")].some((p) => existsSync(p) && !visible(this.opts.policy, p))) return "That project's worktree folder is outside 10 & 2's visible folders.";
      }
      return null;
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That session isn't visible to 10 & 2.";
    if (action.kind === "follow_up") {
      const moved = promptRefusal(action, row.item);
      if (moved) return moved;
    }
    if (action.kind === "snooze" && !iso(action.until)) return "That snooze time isn't valid.";
    // A tap answers the question it was for, as this scan sees it, through the hook holding it or else its inbox. Execute's
    // last preflight is this, just before the route is chosen.
    // A held command: words that would let it run are refused (only the release path can), as is a tap on an earlier
    // one; any other words stop it (`execute`).
    const gate = action.kind === "follow_up" ? this.gates.get(action.itemId) : undefined;
    if (gate && action.kind === "follow_up") return gateRefusal(gate, action);
    if (action.kind === "follow_up" && action.questionId !== undefined) {
      if (row.item.questionId !== action.questionId) return ANSWERED;
      if (!this.asks.has(action.itemId) && !this.askingIn(action.itemId, row)) return NOT_HELD;
    }
    if (action.kind === "follow_up") {
      const why = this.followUpRefusal(action.itemId, row, registrySnapshot(this.configDir, this.opts.log, process.platform, this.images).uncertain);
      if (why) return why;
      const unproven = this.waits.unproven(action, proof);
      // Words to an open session's inbox need no listing: only that Claude Code listens there, and takes them with its own
      // key. So where none can be made they still go, or can't be delivered. Never resumed here: its process is running.
      return unproven !== MOVED && row.live.some((l) => l.socket) ? null : unproven;
    }
    if (action.kind === "stop") return this.stopRefusal(action.itemId, row) ?? this.waits.unproven(action, proof);
    return null;
  }
  /** The short id of an active Claude Code `--bg` job for session `id`, if one is working or blocked. */
  private bgJob(id: string): string | null {
    const jobsDir = join(this.configDir, "jobs");
    const check = (short: string): string | null => {
      try {
        const s = JSON.parse(readFileSync(join(jobsDir, short, "state.json"), "utf8"));
        if (s?.sessionId === id && (s.state === "working" || s.state === "blocked")) return short;
      } catch { /* not a job */ }
      return null;
    };
    const direct = check(id.slice(0, 8));
    if (direct) return direct;
    try {
      for (const dir of readdirSync(jobsDir)) { const hit = check(dir); if (hit) return hit; }
    } catch { /* no jobs directory */ }
    return null;
  }
  private stopRefusal(id: string, row: Row): string | null {
    if (this.gates.has(id)) return null;
    if (row.item.status !== "running" && row.item.status !== "waiting") return "That session isn't running right now.";
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart, process.platform, undefined, this.images) === "verified") return null;
    if (this.bgJob(id)) return null;
    if (row.live.length) return "It's open in a Claude Code terminal, where 10 & 2 can't stop it. Press Escape there to stop it.";
    return "10 & 2 can't stop that Claude Code session.";
  }
  /**
   * The open session whose question (AskUserQuestion) its inbox can answer when no hook holds it, so with no hook and no
   * running host: null unless its transcript shows the question, it's what the session waits on, and Claude Code would
   * take the message there and then. The hook goes first: through it the answer is Claude's question answered, not closed.
   * Never for a plan or a permission, which a message can't approve.
   */
  private askingIn(id: string, row: Row, live = row.live): Live | null {
    const { policy } = this.opts, mode = row.transcript.permissionMode;
    if (!row.transcript.asking || !answers(policy, "claude") || !steers(policy, "claude") || heldFor(mode, attestedMode(mode, ceilingFor(policy, "claude")))) return null;
    const [one, ...more] = live.filter((l) => l.sessionId === id && l.status === "waiting");
    return one && !more.length && one.waitingFor === "input needed" && one.socket && versionAtLeast(one.version, CLOSES_FOR_ANSWER) ? one : null;
  }
  private followUpRefusal(id: string, row: Row, holdersUncertain: boolean): string | null {
    // A question Claude asked that the hook holds takes the answer; a live session (a terminal, a background session,
    // Driver's own run) takes the message in its inbox, between steps or as its next turn. A held command takes its words.
    if (this.asks.has(id) || this.gates.has(id)) return null;
    if (row.live.length) return !steers(this.opts.policy, "claude") ? NO_STEERING : row.live.some((l) => l.socket) ? null : unreachable(row.live);
    if (this.store.run(id)) return "10 & 2 is already running that session, or can't yet verify that its previous run ended.";
    if (holdersUncertain) return "10 & 2 can't verify whether a terminal holds that session right now.";
    if (row.transcript.unknown) return "This session uses a Claude transcript version 10 & 2 doesn't understand yet.";
    if (resumeMode(row.transcript.permissionMode, ceilingFor(this.opts.policy, "claude")) === null) return "10 & 2 can't tell what permissions that session runs with, so it won't send to it.";
    return null;
  }
  /** Follow-ups this machine would refuse right now, per session, from the last scan; checked again on execute. */
  refusals(): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "claude")) return {};
    // As last listed: a view asks this of every agent at once, and mustn't stop for a new listing.
    const peek = pidListing(this.images)?.peek as (ImageOf & DarwinProcOf) | undefined, uncertain = registrySnapshot(this.configDir, this.opts.log, process.platform, peek, peek).uncertain;
    const out: Record<string, { follow_up?: string }> = {};
    for (const [id, row] of this.rows) {
      const why = this.followUpRefusal(id, row, uncertain);
      if (why) out[id] = { follow_up: why };
    }
    return out;
  }

  async execute(action: Action, key: string, how?: How): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: "Claude adapter is closed." };
    const limits = this.waits.limits(), digest = hash(JSON.stringify(action));
    const prior = this.store.operation(key);
    if (prior) return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : UNKNOWN;
    // Before the checks, so they see the question held, or not.
    if (action.kind === "follow_up") await this.heldSoon(action.itemId);
    // What the organization allows, which `Local` looked at just before this, may not change during a wait.
    const { why, proof } = await this.waits.checked(action, limits);
    if (why) return { ok: false, error: why };
    // Another call may have reserved this key while preflight yielded. Its outcome is never a second dispatch.
    const reserved = this.store.operation(key);
    if (reserved) return reserved.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : reserved.receipt ? JSON.parse(reserved.receipt) : UNKNOWN;
    const changedPolicy = this.preflight(action, proof);
    if (changedPolicy) return { ok: false, error: changedPolicy };
    if (isOverlay(action)) {
      const { receipt, version } = this.store.overlaid(this.records, key, digest, action, this.now());
      if (!receipt) return this.execute(action, key, how);
      this.records = version; this.written(action.itemId); return receipt;
    }
    if (action.kind === "stop") return this.tracked(this.stopSession(action.itemId, key, digest));
    const id = action.kind === "start_work" ? sessionForKey(key) : action.itemId;
    // Re-read after the asynchronous preflight. Claude itself does not lock out terminal holders.
    const holders = registrySnapshot(this.configDir, this.opts.log, process.platform, this.images);
    if (action.kind === "follow_up") {
      if (this.gates.has(id)) return this.tracked(this.stopHeld(action, key, digest));
      const ask = this.asks.get(id);
      if (ask) return this.tracked(this.answer(action, key, digest, ask));
      const live = holders.live.filter((l) => l.sessionId === id), row = this.rows.get(id);
      const asking = row && this.askingIn(id, row, live);
      if (asking) return this.tracked(this.message(action, key, digest, asking, how, row.transcript.asking!));
      // Never a message in a tap's place.
      if (action.questionId !== undefined) return { ok: false, error: NOT_HELD };
      // The most recently active holder with an inbox: usually the terminal the user has open.
      const target = live.filter((l) => l.socket).sort((a, b) => (b.statusUpdatedAt ?? "").localeCompare(a.statusUpdatedAt ?? ""))[0];
      if (live.length && !steers(this.opts.policy, "claude")) return { ok: false, error: NO_STEERING };
      if (target) return this.tracked(this.message(action, key, digest, target, how));
      if (live.length) return { ok: false, error: unreachable(live) };
    }
    const held = holders.live.filter((l) => l.sessionId === id);
    if (held.length) return { ok: false, error: unreachable(held) };
    if (action.kind === "follow_up" && holders.uncertain) return { ok: false, error: "10 & 2 can't verify whether a terminal holds that session right now." };
    if (this.store.run(id)) return { ok: false, error: "10 & 2 is already running that session." };
    if (!this.store.begin(key, digest, id)) {
      const existing = this.store.operation(key);
      return existing ? existing.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : existing.receipt ? JSON.parse(existing.receipt) : UNKNOWN : { ok: false, error: "10 & 2 is already running that session." };
    }
    return this.tracked(this.background ? this.launchBackground(action, key, id) : this.launch(action, key, id));
  }

  /**
   * Until the hook holds the question the session's transcript shows Claude asking, for up to HOOK_WAIT_MS. Not where no
   * hook can come: none reaches this adapter, or nobody has the session open, which shows its question for good once it's
   * closed while Claude asks. Looked at twice, as Claude Code registers a session up to 90 ms after it starts (2.1.357).
   */
  private async heldSoon(id: string): Promise<void> {
    if (!this.hookable || !answers(this.opts.policy, "claude")) return;
    let closed = false;
    for (const end = Date.now() + HOOK_WAIT_MS; !this.asks.has(id) && !this.gates.has(id) && !this.closing && Date.now() < end; ) {
      // For `nobodyHas` too, which then finds the listing made.
      await this.ready();
      if (this.stale(this.scannedAt)) this.scan();
      const t = this.rows.get(id)?.transcript;
      if (!t?.asking && !(t?.tool && !t.tool.done && ASKING.includes(t.tool.name))) return;
      const nobody = this.nobodyHas(id);
      if (nobody && closed) return;
      closed = nobody;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * Whether nobody has a session open now, looked up rather than from the last scan: a Claude Code registers its session
   * before it can ask anything in it. False whenever that can't be told (an entry half written, a process that can't be
   * checked), and for Driver's own run of it or a background job.
   */
  private nobodyHas(id: string): boolean {
    const { live, uncertain } = registrySnapshot(this.configDir, this.opts.log, process.platform, this.images);
    return !uncertain && !live.some((l) => l.sessionId === id) && !this.store.run(id) && !this.bgJob(id);
  }

  private async tracked(pending: Promise<Receipt>): Promise<Receipt> {
    this.writes.add(pending);
    try { return await pending; } finally { this.writes.delete(pending); }
  }
  /** Reserves an operation key for a write without a run of Driver's own: null, or the earlier outcome to repeat. */
  private reserve(key: string, digest: string): Receipt | null {
    if (this.store.begin(key, digest)) return null;
    const existing = this.store.operation(key);
    return !existing ? UNKNOWN : existing.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : existing.receipt ? JSON.parse(existing.receipt) : UNKNOWN;
  }

  /**
   * A follow-up to a session something has open (a terminal, a background session, a run of Driver's own): posted to its
   * inbox. It counts as sent once Claude Code queues it (its transcript's `enqueue` with these exact words) or records
   * it as a turn (a user record with this message's id). One it holds for the user's approval says so. With `asked`, the
   * question it's waiting on, it answers that (`askingIn`), and counts only once Claude has it: queued, the question could
   * still be open.
   */
  private async message(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string, target: Live, how?: How, asked?: Asked[]): Promise<Receipt> {
    const earlier = this.reserve(key, digest);
    if (earlier) return earlier;
    this.unwritten.add(key);
    const id = action.itemId, row = this.rows.get(id);
    const sessionMode = row?.transcript.permissionMode ?? null;
    const mode = attestedMode(sessionMode, ceilingFor(this.opts.policy, "claude"));
    const content = envelope(asked ? answerTo(asked, action.message) : action.message, mode, how?.scheduled, how?.source), uuid = randomUUID();
    let path = row?.transcript.path || this.transcriptOf(id, target.cwd);
    let baseline = 0;
    try { if (path) baseline = statSync(path).size; } catch { /* No transcript yet: everything in it is new. */ }
    const token = peerToken(this.configDir, target.pid, target.socket!, target.procStart);
    // Claude Code on Windows reads nothing on its inbox before the token, and would drop the message unread.
    if (!token && process.platform === "win32") return this.store.finish(key, { ok: false, error: NO_KEY });
    if (!(await post(target.socket!, token, id, uuid, content, !!asked))) {
      return this.store.finish(key, { ok: false, error: "10 & 2 couldn't reach that session. Is it still open?" });
    }
    let lines = path ? new TranscriptLines(path, baseline) : null;
    // One Claude Code will hold for the user's approval needs no long wait (unless its settings accept every message).
    const held = heldFor(sessionMode, mode);
    const deadline = Date.now() + Math.min(this.opts.acceptanceTimeoutMs ?? 15_000, held ? 3000 : Infinity);
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      // A transcript that wasn't there before the message is new: all of it counts.
      if (!lines && (path = this.findTranscript(id))) lines = new TranscriptLines(path);
      for (const r of lines?.read() ?? []) {
        // Whatever the mode says: a plan session that may bypass prompts holds it too, as does a `crossSessionInbound` of "hold".
        if (heldRecord(r, how?.source ?? SENDER)) return this.store.finish(key, { ok: false, unknown: true, error: AWAITING_OK });
        const queued = asked ? r.type === "user" && typeof r.message?.content === "string" && r.message.content.includes(content)
          : r.type === "queue-operation" && r.operation === "enqueue" && r.content === content;
        if (queued || (r.type === "user" && r.uuid === uuid)) { this.schedule(); return this.store.finish(key, { ok: true }); }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.store.finish(key, { ok: false, unknown: true, error: held ? AWAITING_OK : NOT_DELIVERED });
  }

  /**
   * Stops a running Claude Code session: unblocks any held command first, signals a Driver-owned headless `-p` process
   * (SIGINT on POSIX, SIGTERM on Windows), or runs `claude stop <short>` for a background `--bg` job.
   */
  private async stopSession(id: string, key: string, digest: string): Promise<Receipt> {
    const earlier = this.reserve(key, digest);
    if (earlier) return earlier;
    let stoppedGate = false;
    if (this.gates.has(id)) stoppedGate = await this.gates.stopWith(id, "Stopped from 10 & 2.");
    const run = this.store.run(id);
    if (run && run.pid !== null && pidState(run.pid, run.procStart, process.platform, undefined, this.images) === "verified") {
      try { process.kill(run.pid, process.platform === "win32" ? "SIGTERM" : "SIGINT"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return this.store.finish(key, { ok: false, error: "10 & 2 couldn't stop that Claude Code session." }); }
      this.store.ended(id, run.pid);
      this.schedule();
      return this.store.finish(key, { ok: true });
    }
    const short = this.bgJob(id);
    if (short) {
      const ok = await new Promise<boolean>((resolve) => {
        try {
          const child = this.spawnClaude(["stop", short], { env: this.childEnv(), stdio: ["ignore", "ignore", "ignore"] });
          const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(false); }, 15_000);
          child.on("error", () => { clearTimeout(timer); resolve(false); });
          child.on("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
        } catch { resolve(false); }
      });
      this.schedule();
      return this.store.finish(key, ok ? { ok: true } : { ok: false, error: "Claude Code couldn't stop that background session." });
    }
    if (stoppedGate) { this.schedule(); return this.store.finish(key, { ok: true }); }
    return this.store.finish(key, { ok: false, error: "That session isn't running right now." });
  }

  /**
   * Words for a held command's thread (`preflight` refused any that would let it run): it's stopped, and the agent is
   * told them as the reason (gate.ts `gateSaid`). Never a message in the inbox.
   */
  private async stopHeld(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string): Promise<Receipt> {
    const earlier = this.reserve(key, digest);
    if (earlier) return earlier;
    this.unwritten.add(key);
    const passed = await this.gates.stopWith(action.itemId, action.message);
    return this.store.finish(key, passed ? { ok: true } : { ok: false, unknown: true, error: "That command may have been answered in its terminal already. 10 & 2 won't send it again." });
  }

  /** Answers a held command from the release path (`answer_hold`): only that hold, while it's held. */
  async answerHold(id: string, questionId: string, run: boolean): Promise<Receipt> {
    if (this.closed || this.closing) return { ok: false, error: "Claude adapter is closed." };
    if (run && !answers(this.opts.policy, "claude")) return { ok: false, error: NOT_ANSWERING };
    return this.gates.answer(id, questionId, run);
  }

  /** The answer to a question Claude asked, through the hook holding it; the hook passes it on and exits. */
  private async answer(action: Extract<Action, { kind: "follow_up" }>, key: string, digest: string, ask: Ask): Promise<Receipt> {
    const earlier = this.reserve(key, digest);
    if (earlier) return earlier;
    this.unwritten.add(key);
    this.asks.delete(action.itemId);
    // A plan goes ahead on a plain yes; any other words go back to Claude as what to change.
    const reply = ask.plan ? goAhead(action.message) ? { approve: true } : { revise: action.message } : { answers: answersFor(ask.questions!, action.message) };
    const passed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      ask.socket.once("close", () => { clearTimeout(timer); resolve(true); });
      ask.socket.once("error", () => { clearTimeout(timer); resolve(false); });
      if (ask.socket.destroyed || !ask.socket.writable) { clearTimeout(timer); resolve(false); return; }
      ask.socket.end(JSON.stringify(reply) + "\n");
    });
    this.schedule();
    return this.store.finish(key, passed ? { ok: true } : { ok: false, unknown: true, error: "Claude may have had its answer already. 10 & 2 won't send it again." });
  }

  /**
   * New work, or a follow-up to a session nothing has open, as a background session (`claude --bg`): it shows in
   * `claude agents`, `claude attach` opens it in a terminal, and while it runs Driver can message it like any live
   * session. Claude Code's supervisor stops it about an hour after it goes idle; the conversation stays. It counts as sent
   * once its transcript records the message as the user's prompt. When `claude --bg` fails before starting anything
   * (an untrusted folder, a bypass mode never accepted, no supervisor), it runs headless instead.
   */
  private async launchBackground(action: Extract<Action, { kind: "start_work" | "follow_up" }>, key: string, id: string): Promise<Receipt> {
    const starting = action.kind === "start_work";
    const cwd = starting ? this.roots.get(action.placeId)! : this.row(id).cwd;
    const mode = starting ? action.profile.interactionMode === "plan" ? "plan" : permissionMode(action.profile.runtimeMode) : resumeMode(this.row(id).transcript.permissionMode, ceilingFor(this.opts.policy, "claude"))!;
    // A name the user gave the session stays; otherwise Claude Code keeps titling it itself. One from the transcript
    // that starts with a dash would be read as another option, and isn't passed (preflight refuses such a new title).
    const given = starting ? action.title : this.rows.get(id)?.transcript.named ? this.rows.get(id)?.transcript.title ?? undefined : undefined;
    const name = given?.trimStart().startsWith("-") ? undefined : given;
    const worktree = starting && action.profile.workspace === "worktree" && (await worktreeStart(cwd, "HEAD")) !== null ? `10and2-${id.slice(0, 13)}` : null;
    // Without a worktree profile (or in an empty repo with no commits yet), it stays where it is: Claude Code would
    // otherwise move a background session into a worktree before its first edit, or fail on an unborn HEAD.
    const args = ["--bg", "--permission-mode", mode, ...(name ? ["--name", name] : []),
      ...(worktree ? ["--worktree", worktree] : ["--settings", JSON.stringify({ worktree: { bgIsolation: "none" } })]),
      ...(starting && action.model ? ["--model", action.model] : []), ...(starting ? [] : ["--resume", id]), "--", action.message];
    this.store.markStarted(id);
    const previous = starting ? undefined : this.rows.get(id)?.transcript;
    const baseline = previous?.offset ?? 0;
    const ran = await new Promise<{ code: number | null; out: string }>((resolve) => {
      let out = "";
      try {
        const child = this.spawnClaude(args, { cwd, detached: true, env: this.childEnv(), stdio: ["ignore", "pipe", "pipe"] });
        const timer = setTimeout(() => resolve({ code: null, out }), 30_000);
        child.stdout!.on("data", (b) => { out += b.toString(); });
        child.stderr!.on("data", (b) => { out += b.toString(); });
        child.on("error", () => { clearTimeout(timer); resolve({ code: -1, out }); });
        // Its exit can be seen before the line that says it started, and a start taken for refused is run again below. So
        // it's all read first; only a start that said so isn't waited for further, as what it started may hold the pipe.
        let code: number | null | undefined;
        const named = () => { if (code !== undefined && STARTED.test(out)) { clearTimeout(timer); resolve({ code, out }); } };
        child.stdout!.on("data", named);
        child.on("exit", (c) => { code = c; named(); });
        child.on("close", (c) => { clearTimeout(timer); resolve({ code: c, out }); });
      } catch { resolve({ code: -1, out }); }
    });
    const short = STARTED.exec(ran.out)?.[1];
    const copy = /started a copy (?:of that conversation )?as ([0-9a-f]{8})/.exec(ran.out)?.[1];
    if (!short && ran.code !== null && ran.code !== 0) {
      this.opts.log(`claude: background start refused (${ran.out.trim().split("\n").at(-1)?.slice(0, 200) ?? `exit ${ran.code}`}); running it headless`);
      return this.launch(action, key, id);
    }
    if (!short) { this.store.ended(id); return this.store.finish(key, UNKNOWN); }
    const finish = (receipt: Receipt) => { this.store.ended(id); this.scan(); return this.store.finish(key, receipt); };
    if (copy || (!starting && short !== id.slice(0, 8))) {
      return finish({ ok: false, unknown: true, error: "It was open somewhere else, so Claude started a copy with your message. 10 & 2 won't send it again." });
    }
    // The session's transcript: the one Driver read, or a new one under its working folder (or worktree).
    // The supervisor starts the session's own process before its first record, so this waits twice as long.
    const deadline = Date.now() + 2 * (this.opts.acceptanceTimeoutMs ?? 15_000);
    let lines: TranscriptLines | null = previous?.path ? new TranscriptLines(previous.path, baseline) : null, path = previous?.path ?? null;
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      if (!lines) {
        path = this.findTranscript(short);
        if (path) lines = new TranscriptLines(path);
      }
      for (const r of lines?.read() ?? []) {
        if (typedUser(r) === action.message && typeof r.sessionId === "string" && r.sessionId.startsWith(short)) {
          this.store.markStarted(r.sessionId);
          return finish(starting ? { ok: true, itemId: r.sessionId } : { ok: true });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return finish(UNKNOWN);
  }
  /** Where a session's transcript is (or will be): in its folder's, or past Claude Code's name length, wherever it is. */
  private transcriptOf(id: string, cwd: string): string | null {
    const folder = projectFolder(cwd);
    return folder ? join(this.configDir, "projects", folder, `${id}.jsonl`) : this.findTranscript(id);
  }
  /** The transcript of a session whose id starts with `short`, in any project folder. */
  private findTranscript(short: string): string | null {
    const projects = join(this.configDir, "projects");
    try {
      for (const dir of readdirSync(projects)) {
        const file = readdirSync(join(projects, dir)).find((f) => f.startsWith(short) && f.endsWith(".jsonl") && sessionId(f.slice(0, -6)));
        if (file) return join(projects, dir, file);
      }
    } catch { /* Not there yet. */ }
    return null;
  }

  private async launch(action: Extract<Action, { kind: "start_work" | "follow_up" }>, key: string, id: string): Promise<Receipt> {
    const cwd = action.kind === "start_work" ? this.roots.get(action.placeId)! : this.row(id).cwd;
    const mode = action.kind === "start_work" ? action.profile.interactionMode === "plan" ? "plan" : permissionMode(action.profile.runtimeMode) : resumeMode(this.row(id).transcript.permissionMode, ceilingFor(this.opts.policy, "claude"))!;
    const args = ["-p", action.kind === "start_work" ? "--session-id" : "--resume", id, "--permission-mode", mode,
      "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"];
    // With no title, Claude Code names the session itself.
    if (action.kind === "start_work" && action.title) args.push(`--name=${action.title}`);
    const worktreeName = action.kind === "start_work" && action.profile.workspace === "worktree" && (await worktreeStart(cwd, "HEAD")) !== null ? `10and2-${id.slice(0, 13)}` : null;
    if (worktreeName) args.push("--worktree", worktreeName);
    // A refused background start comes here too, so the model it asked for goes with it.
    if (action.kind === "start_work" && action.model) args.push("--model", action.model);
    // Driver's own headless records follow in this transcript; the session stays listed as Driver's whatever they say.
    this.store.markStarted(id);
    this.unwritten.add(key);
    const messageId = randomUUID();
    const token = hash(key).slice(0, 24), stdoutPath = join(this.opts.stateDir, `${token}.stdout.jsonl`), stderrPath = join(this.opts.stateDir, `${token}.stderr.log`);
    const finish = (receipt: Receipt): Receipt => {
      const saved = this.store.finish(key, receipt);
      if (receipt.ok || !receipt.unknown) {
        for (const path of [stdoutPath, stderrPath]) {
          try { unlinkSync(path); } catch { /* A later startup prunes any log we couldn't remove. */ }
        }
      }
      return saved;
    };
    let out: number, err: number;
    try { out = openSync(stdoutPath, "wx", 0o600); try { err = openSync(stderrPath, "wx", 0o600); } catch (e) { closeSync(out); throw e; } }
    catch { this.store.ended(id); return finish({ ok: false, error: "10 & 2 couldn't create a private run log." }); }
    const previous = this.rows.get(id)?.transcript;
    const baseline = previous?.offset ?? 0;
    const runCwd = worktreeName ? join(cwd, ".claude", "worktrees", worktreeName) : cwd;
    let transcriptPath = previous?.path || this.transcriptOf(id, runCwd);
    let child;
    try {
      child = this.spawnClaude(args, { cwd, detached: true, env: this.childEnv(), stdio: ["pipe", out, err] });
    } catch (e) {
      closeSync(out); closeSync(err); this.store.ended(id);
      return finish({ ok: false, error: (e as NodeJS.ErrnoException).code === "ENOENT" ? NOT_INSTALLED : "10 & 2 couldn't start Claude on this machine." });
    }
    closeSync(out); closeSync(err);
    const pid = child.pid;
    if (pid) this.store.started(id, pid, procStart(pid, process.platform, this.images));
    else this.store.ended(id);
    let failed = false, exited = false;
    const over = ended(child);
    child.on("error", () => { failed = true; exited = true; if (!this.closed) this.store.ended(id); });
    child.on("exit", () => { exited = true; if (!this.closed && pid) { this.over(id, pid); } });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ type: "user", uuid: messageId, session_id: id, message: { role: "user", content: action.message } }) + "\n");
    child.unref();
    // Observe files instead of piping output, so detached Claude can continue if the connector exits.
    const output = new TranscriptLines(stdoutPath);
    let transcript = transcriptPath ? new TranscriptLines(transcriptPath, baseline) : null, searched = 0;
    let init = false, replay = false, recorded = false;
    const deadline = Date.now() + (this.opts.acceptanceTimeoutMs ?? 15_000);
    for (let looked = 0; looked < deadline;) { looked = Date.now(); // One look after the deadline: this process may have been frozen past it.
      const last = over();
      for (const r of output.read()) {
        if (r.type === "system" && r.subtype === "init" && r.session_id === id) init = true;
        if (r.type === "user" && r.session_id === id && r.uuid === messageId && typedUser(r) === action.message) replay = true;
      }
      // Claude Code names the folder from the cwd as it sees it, which can differ from the one given (a Windows drive's
      // case, a resolved link): until the transcript is where expected, it's looked for by id every half second.
      if ((!transcriptPath || (!previous?.path && !existsSync(transcriptPath))) && (last || Date.now() - searched >= 500)) {
        searched = Date.now();
        const found = this.findTranscript(id);
        if (found && found !== transcriptPath) { transcriptPath = found; transcript = new TranscriptLines(found); }
      }
      for (const r of transcript?.read() ?? []) if (r.sessionId === id && r.uuid === messageId && typedUser(r) === action.message) recorded = true;
      if ((init && replay) || recorded) {
        const receipt: Receipt = action.kind === "start_work" ? { ok: true, itemId: id } : { ok: true };
        finish(receipt); this.scan(); return receipt;
      }
      if (failed) return finish({ ok: false, error: NOT_INSTALLED });
      // Claude Code writes its transcript itself, so once it has ended there's no more evidence to wait for.
      if (last) break;
      await new Promise((resolve) => setTimeout(resolve, exited ? 40 : 25));
    }
    return finish(UNKNOWN);
  }

  /** Where `10and2 hook` finds this adapter's pipe on Windows (paths.ts hookSocket). */
  private get pipeFile() { return join(this.opts.stateDir, "hooks.pipe"); }
  private async listenHooks() {
    // On Windows it's a named pipe, not a file: there's no folder to make, nothing a crash leaves to remove, and no mode.
    const pipe = process.platform === "win32";
    if (!pipe) {
      try { mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 }); }
      catch { this.opts.log("claude: hook socket unavailable; using filesystem watches"); return; }
    }
    // Never unlink a socket another connector may own; one nobody answers on was left by a crash and is replaced.
    // Polling remains available if this one cannot bind.
    if (!pipe && existsSync(this.socketPath)) {
      const answered = await new Promise<boolean>((resolve) => {
        const probe = createConnection(this.socketPath);
        probe.once("connect", () => { probe.destroy(); resolve(true); });
        probe.once("error", () => resolve(false));
      });
      if (answered) { this.opts.log("claude: another connector owns the hook socket; using filesystem watches"); return; }
      try { unlinkSync(this.socketPath); } catch { /* bind below reports it */ }
    }
    const server = createServer((socket) => {
      let text = "", proved = false;
      // Unless something is waiting to be read: timers run first, had this process been frozen (a big scan, a slow disk).
      socket.setTimeout(500);
      socket.on("timeout", () => { const read = socket.bytesRead; setImmediate(() => { if (socket.bytesRead === read) socket.destroy(); }); });
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        if (text.includes("\n")) return;
        text += chunk.toString();
        if (text.length > 64 * 1024) { socket.destroy(); return; }
        if (!text.includes("\n")) return;
        try {
          const event = JSON.parse(text.slice(0, text.indexOf("\n")));
          // A hook that has the secret (Windows) asks this to prove it first, once, and sends its event after.
          if (!proved && typeof event?.nonce === "string") {
            proved = true; text = "";
            socket.write(proof(this.hookSecret, event.nonce) + "\n"); return;
          }
          if (event.hook_event_name === "PermissionRequest" && sessionId(event.session_id) && this.hold(event.session_id, socket, event)) return;
          if (event.hook_event_name === "PreToolUse" && typeof event.command === "string") { void this.holdGate(event.session_id, socket, event.command, typeof event.matched === "string" ? event.matched : event.command); return; }
          // Payloads never set status or supply reply text. Only a fresh filesystem read may do that.
          if (sessionId(event.session_id) && ["SessionStart", "SessionEnd", "Stop", "Notification"].includes(event.hook_event_name)) this.schedule();
        } catch { /* Untrusted or incomplete local notification. */ }
        socket.end();
      });
    });
    this.socket = server;
    await new Promise<void>((resolve) => {
      server.on("error", () => { this.opts.log("claude: hook socket unavailable; using filesystem watches"); resolve(); });
      server.listen(this.socketPath, () => {
        this.ownsSocket = true;
        if (pipe) {
          // Its name, and the secret it proves itself with: hooks.pipe is in the user's own profile, where only they can
          // read it, but other accounts can list pipes' names and take this one once it's gone.
          try {
            const tmp = `${this.pipeFile}.${randomUUID()}`;
            writeFileSync(tmp, `${this.socketPath}\n${this.hookSecret}\n`, { mode: 0o600 }); replaceFile(tmp, this.pipeFile); server.unref();
          } catch { server.close(); this.opts.log("claude: couldn't name the hook pipe; using filesystem watches"); }
          resolve(); return;
        }
        try { chmodSync(this.socketPath, 0o600); server.unref(); }
        catch { server.close(); this.opts.log("claude: couldn't make hook socket private; using filesystem watches"); }
        resolve();
      });
    });
  }
  /**
   * Keeps a PermissionRequest hook's connection while its session waits on an AskUserQuestion Driver may answer. The
   * questions come from the hook, since Claude Code 2.1.321 writes the call to its transcript only once it's answered
   * (2.1.332 and later as it asks); only their text and option labels are kept. False (the hook exits at once, leaving the
   * question to the terminal) for a session Driver doesn't list, or no questions.
   */
  private hold(id: string, socket: Socket, event: any): boolean {
    this.scan();
    const row = this.rows.get(id), heldAt = new Date(this.now()).toISOString();
    const questions = event.tool === "ExitPlanMode" ? null : asked({ name: "AskUserQuestion", input: { questions: event.questions } });
    const plan = event.tool === "ExitPlanMode" && typeof event.plan === "string" && event.plan.trim() ? event.plan.slice(0, 20_000) : null;
    if (!row || (!questions && !plan) || this.closing || !answers(this.opts.policy, "claude")) return false;
    this.asks.get(id)?.socket.end();
    socket.setTimeout(0);
    const ask: Ask = questions ? { socket, questions, heldAt } : { socket, plan: plan!, heldAt };
    this.asks.set(id, ask);
    socket.once("close", () => { if (this.asks.get(id) === ask) { this.asks.delete(id); this.schedule(); } });
    this.soon.add(id); this.schedule();
    return true;
  }
  /**
   * Holds a command on this computer's list for a session 10 & 2 shows, while the phone shows it; the hook waits on
   * `socket`. A T3 Code thread run by Claude is T3's to show (`claimGate`), asked first, even where its transcript doesn't
   * say so yet. Where it can't be shown or answered it's stopped at once, with why: a session nobody shows (another
   * program's, a folder 10 & 2 doesn't see), a computer that doesn't let 10 & 2 answer, a second one in the same session.
   */
  private async holdGate(id: unknown, socket: Socket, command: string, matched: string) {
    socket.setTimeout(0);
    if (!sessionId(id) || this.closing) return stopGate(socket, GATE_NOT_SHOWN);
    if (this.opts.claimGate && await this.opts.claimGate(id, socket, command, matched).catch(() => false)) return;
    this.scan();
    const row = this.rows.get(id);
    if (!row) {
      this.opts.log(`claude: a command on the list of a session 10 & 2 doesn't show (${id}) was stopped`);
      this.opts.onUnheld?.();
      return stopGate(socket, GATE_NOT_SHOWN);
    }
    if (!answers(this.opts.policy, "claude")) return stopGate(socket, GATE_NOT_ALLOWED);
    if (!this.gates.hold(id, socket, command, matched, row.item.title)) return stopGate(socket, GATE_ONE_AT_A_TIME);
    this.scan();
  }
  /** A question answered in the terminal (or a session that ended) lets its hook go, with no answer. */
  private releaseAnswered() {
    // A held command of a session no longer shown (archived, its folder hidden) is stopped: nobody can answer it.
    for (const id of this.gates.ids()) if (!this.rows.has(id)) this.gates.drop(id, GATE_NOT_SHOWN);
    for (const [id, ask] of this.asks) {
      const row = this.rows.get(id), answered = row?.transcript.answeredAt;
      if (!row || !row.live.length || (answered && answered >= ask.heldAt)) { this.asks.delete(id); ask.socket.end(); }
    }
  }
  async close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.shutdown = this.stop();
    return this.shutdown;
  }
  private async stop(): Promise<void> {
    if (this.rescan) clearInterval(this.rescan);
    this.watchHeld();
    if (this.modelsTimer) clearTimeout(this.modelsTimer);
    this.stopping.abort();
    if (this.debounce) clearTimeout(this.debounce); this.soon.stop();
    for (const watcher of this.watchers.values()) watcher.close(); this.watchers.clear();
    // Finish acceptance bookkeeping; the child itself stays detached and keeps its log descriptors.
    await Promise.allSettled([...this.writes]);
    if (this.loaded) for (const [path, reader] of this.readers) this.cache.save(reader, () => this.ruledOut(reader, basename(path, ".jsonl")), true);
    this.cache.close();
    this.closed = true; this.loaded = false; this.listeners.clear();
    for (const ask of this.asks.values()) ask.socket.end(); this.asks.clear();
    this.gates.close();
    this.socket?.close();
    if (this.ownsSocket && process.platform === "win32") {
      // The pipe goes with its server; its name goes too, unless a newer connector has written its own.
      try { if (readFileSync(this.pipeFile, "utf8").split(/\r?\n/)[0] === this.socketPath) unlinkSync(this.pipeFile); } catch { /* already gone */ }
    } else if (this.ownsSocket) { try { unlinkSync(this.socketPath); } catch { /* Server may already have removed it. */ } }
    this.store.close();
  }
}

/** A bounded incremental line reader used only during acceptance; it does not retain any transcript records. */
class TranscriptLines {
  private offset: number;
  private tail = Buffer.alloc(0);
  constructor(privatePath: string, offset = 0) { this.path = privatePath; this.offset = offset; }
  private readonly path: string;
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
          try { out.push(JSON.parse(bytes.subarray(pos, end).toString("utf8"))); } catch { /* Partial or irrelevant line. */ }
          pos = end + 1;
        }
        this.tail = Buffer.from(bytes.subarray(pos));
        if (this.tail.length > 1024 * 1024) this.tail = Buffer.alloc(0);
      }
      return out;
    } finally { closeSync(fd); }
  }
}
