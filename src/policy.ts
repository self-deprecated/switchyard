// The connector's local policy: which folders Driver may see on this machine, which actions it may take, and the most
// a launch may run with. It lives here and is enforced here, so a brain that asks for more (or a compromised one)
// gets refused. Nothing in it ever leaves the machine.
import { readFileSync, readlinkSync, realpathSync, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep, dirname, basename } from "node:path";
import { windowsFolders } from "./windows-folders.ts";
import { REACH_MODES, type ReachAccess, type ActionKind, type AnyKind, type LaunchProfile } from "./contract.ts";
import { configDirectory } from "./paths.ts";
import type { CheckKind, OwnChecks } from "./checks.ts";

export type RuntimeMode = LaunchProfile["runtimeMode"];

/** The coding agents a connector can read, each with its own adapter. */
export const AGENTS = ["t3", "claude", "codex", "opencode", "pi", "gemini", "copilot", "cursor", "antigravity", "vscode", "lovable", "v0"] as const;
/** The app builders among them: hosted, reached through their own servers with the person's sign-in, not through folders here. */
export const BUILDERS = ["lovable", "v0"] as const;
export type BuilderAgent = (typeof BUILDERS)[number];
export const isBuilder = (a: string): a is BuilderAgent => (BUILDERS as readonly string[]).includes(a);
export type Agent = (typeof AGENTS)[number];
/**
 * Whether this connector may read prose documents an agent's reply links, or the user asks for by name in a thread's
 * workspace (opt-in, off by default):
 * - "off": never inspect or serve linked documents.
 * - "project": only prose documents inside visible project folders, a visible thread's worktree, and a visible repository its replies link into.
 * - "all": project folders plus the fixed allowlist of coding-agent plan/artifact folders outside projects.
 */
export const DOCUMENT_MODES = ["off", "project", "all"] as const;
export type DocumentAccess = (typeof DOCUMENT_MODES)[number];
/**
 * Local lower-only ceiling for agent CLI signals (`10and2 ask|tell|done`, docs/launch/agent-cli.md §1):
 * can only restrict what this machine sends; ring authority always lives in the brain.
 */
export { REACH_MODES, type ReachAccess };
/**
 * What one agent may do, narrower than the machine's own: an agent's entry in `agents` may switch off steering or
 * answering, keep fewer actions, or lower the ceiling. It never grants more than the top level.
 */
export type Limit = { steer?: boolean; answer?: boolean; actions?: ActionKind[]; maxRuntimeMode?: RuntimeMode };

export type Policy = {
  /** The brain's connector endpoint: `wss://…/connector`. */
  brain: string;
  /** Seconds between local checks for changes no work system announced. */
  pollSeconds?: number;
  /** Days a settled thread stays listed after its last activity, or "all". An open thread is always listed. */
  settledDays?: SettledDays;
  /** Folders whose work Driver may see, or "*" for everything. A project or session is visible when its folder is one of these or inside one. */
  projects: string[] | "*";
  /**
   * Project folders explicitly registered with `10and2 project add` so brand-new or empty folders appear under New
   * thread on the phone before any agent session has run there. Still subject to `projects` visibility.
   */
  registeredProjects?: string[];
  /**
   * Folders listed in `projects` that couldn't be resolved (a dangling link, an unmounted drive, one it may not read):
   * left out, and said, rather than stopping the connector. Every listed one gone: it sees no projects.
   */
  unresolved?: string[];
  /** What Driver may do. Empty: read only. */
  actions: ActionKind[];
  /** A ceiling can withhold an implicit action (e.g. stop) while still allowing its parent (follow_up). */
  deniedImplied?: AnyKind[];
  /**
   * Whether a thread may be moved to another computer its work system is linked to, which sends its code and uncommitted
   * files there. Off until the file says `true`, whatever `actions` allows.
   */
  move?: boolean;
  /** The most any launch may run with, whatever profile the brain names. */
  maxRuntimeMode: RuntimeMode;
  /** Whether Claude Code sessions are read here. */
  claude: boolean;
  /** Whether this machine's T3 Code is read. On by default; off for a machine without it. */
  t3: boolean;
  /** Whether Codex CLI sessions are read here (outside T3 Code, which reads its own). */
  codex: boolean;
  /** Whether OpenCode sessions are read here. */
  opencode: boolean;
  /** Whether Pi sessions are read here. */
  pi: boolean;
  /** Whether Gemini CLI sessions are read here (absent: off). */
  gemini?: boolean;
  /** Whether GitHub Copilot CLI sessions are read here (absent: off). */
  copilot?: boolean;
  /** Whether Cursor's CLI agent (`cursor-agent`) chats are read here (absent: off). */
  cursor?: boolean;
  /** Whether Antigravity CLI (`agy`) conversations are read here (absent: off). */
  antigravity?: boolean;
  /** Whether GitHub Copilot's sessions in VS Code are read here (absent: off). */
  vscode?: boolean;
  /** Whether Lovable's projects are read here, through its server with this computer's sign-in (absent: off). */
  lovable?: boolean;
  /** Whether v0's chats are read here, through its server with this computer's sign-in (absent: off). */
  v0?: boolean;
  /** Whether a follow-up may reach a session that's open (in a terminal, a background session, still running). On by default. */
  steer: boolean;
  /** Whether Driver may answer an agent's questions and plans. On by default. */
  answer: boolean;
  /** Per agent, what's narrower than the above. */
  limits: Partial<Record<Agent, Limit>>;
  /**
   * Where a new T3 Code worktree starts: a branch, fetched from origin first so it's the latest there (the branch as it
   * is here when origin hasn't got it), or "HEAD", whatever the project's checkout is on now.
   */
  worktreeBase: string;
  /**
   * This machine's own checks (docs/launch/engine.md §11 stage 3.10), beyond the fixed table in checks.ts, by how the
   * command starts: `{ "just ci": "test", "./scripts/check": "test" }`. Its first two words are the label that leaves
   * the machine with a run's pass or fail; nothing else of it does. Absent when the file has none.
   */
  checks?: OwnChecks;
  /**
   * What a send or start set up for later may do when this machine runs it (docs/launch/engine.md §5, "Each computer's
   * say"): `send` messages (every install, new or existing, until its owner chooses), `start` threads too (only once
   * turned on here, `10and2 agents`), or `off`. Enforced when a schedule is handed over and again when it fires. Absent
   * from a file that doesn't choose: `send` (`rulesOf`).
   */
  rules?: Rules;
  /**
   * Commands that wait (docs/launch/engine.md §11 stage 4; Fable's 4-H1): the commands held until the user lets them run
   * from the phone when an agent runs one, as shell globs (`*` any text, `?` one character) over each command a Bash
   * call runs (guard.ts `guarded`). Claude Code's hook (claude/hooks.ts), so Claude Code's sessions and T3 Code's Claude
   * threads. The local list never leaves this computer. An organization can add holds, never remove them.
   * Empty (or absent, in a policy made by hand) when the file has none: nothing is held until its owner chooses.
   */
  guard?: string[];
  /** Whether linked prose documents may be served to the brain (opt-in; absent: "off"). */
  documents?: DocumentAccess;
  /** Lower-only local ceiling for agent CLI signals (absent: "call", brain still gates all rings). */
  reach?: ReachAccess;
};

export const reachOf = (policy: Pick<Policy, "reach">): ReachAccess => policy.reach ?? "call";

export const DEFAULT_POLL_SECONDS = 30;
// Node turns a delay above the signed 32-bit millisecond limit into a one-millisecond timer.
export const MAX_POLL_SECONDS = Math.floor(0x7fff_ffff / 1000);
export type SettledDays = number | "all";
export const DEFAULT_SETTLED_DAYS = 14;
export const MAX_SETTLED_DAYS = 3650;
/** At least a day, so a thread just settled can still be brought back from the phone. */
export const validSettledDays = (n: unknown): n is SettledDays =>
  n === "all" || (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_SETTLED_DAYS);
export const validPollSeconds = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_POLL_SECONDS;

/** What schedules set up for later may do here: nothing, send messages, or send messages and start threads. */
export const RULES = ["off", "send", "start"] as const;
export type Rules = (typeof RULES)[number];
export const rulesOf = (policy: Pick<Policy, "rules">): Rules => policy.rules ?? "send";

/** A branch name or "HEAD": no option, revset or range syntax, since T3 hands it to git and jj. */
export const validBase = (b: unknown): b is string =>
  typeof b === "string" && /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(b) && !b.includes("..") && !b.endsWith("/") && !b.endsWith(".lock");

const ACTIONS: readonly ActionKind[] = ["follow_up", "settle", "snooze", "archive", "start_work"];
/** Narrowest first. */
export const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "auto", "full-access"];

/** The most commands a computer's list holds (Fable's 4-H1). */
export const GUARD_MAX = 50;

/** A list of commands that wait as the settings have it, each pattern's spaces collapsed; none when absent, null when it isn't one. */
export function guardOf(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > GUARD_MAX || v.some((p) => typeof p !== "string" || !p.trim() || p.length > 200 || /[\r\n]/.test(p))) return null;
  return [...new Set((v as string[]).map((p) => p.trim().replace(/\s+/g, " ")))];
}

/**
 * The list alone, as the hook reads it on each Bash call (claude/hooks.ts), without the rest of the policy's checks:
 * none when there are no settings (`missing`: what no file is; the hook's gate, installed only with a list, takes it as
 * not known); null (not known) when they're there but can't be read, aren't JSON or the list isn't one, so the hook
 * fails closed (then the connector refuses to start too, and says why).
 */
export function readGuard(path = defaultPolicyPath(), missing: string[] | null = []): string[] | null {
  const local = guardFile(path, missing);
  const extra = guardFile(orgGuardPath(path), []);
  return local && extra ? [...new Set([...local, ...extra])] : null;
}

// Claude runs the hook in a separate process. Keep only the extra globs beside
// the local settings so an offline hook still holds the last required commands.
export const orgGuardPath = (path = defaultPolicyPath()) => path + ".org-guard";
function guardFile(path: string, missing: string[] | null): string[] | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? missing : null; }
  try {
    const raw = JSON.parse(text);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? guardOf(raw.guard) : null;
  } catch { return null; }
}

export function defaultPolicyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDirectory(env), "connector.json");
}

export const expandPath = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\")) ? `${homedir()}${sep}${p.slice(2)}` : p);
const expand = expandPath;

// Linux can resolve a whole path in libc. A .. always needs the system resolver because
// Node would collapse it before following links. Use the same rule for batched reads.
const needsNative = (path: string) => process.platform === "linux" || /(^|[\\/])\.\.([\\/]|$)/.test(path);

/**
 * Resolve missing tails through the nearest existing ancestor, without hiding symlinks or access errors. A `..` is left
 * for the system to follow, as it does after a link (`/proj/link/../x` is next to the link's target, not `/proj/x`), so
 * it's never collapsed first; one in a missing tail isn't followed at all.
 */
function real(p: string): string | null {
  const full = expand(p);
  let ancestor = isAbsolute(full) ? full : resolve(full);
  const tail: string[] = [];
  for (;;) {
    const realpath = needsNative(ancestor) ? realpathSync.native : realpathSync;
    try {
      if (tail.includes("..")) return null;
      const path = realpath(ancestor);
      if (!tail.length) return path;
      // Windows reports ENOENT even for a missing child of an ordinary file.
      return statSync(path).isDirectory() ? join(path, ...tail) : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = dirname(ancestor);
      if (parent === ancestor) return null;
      // A dangling symlink exists but cannot be resolved; walking past it would grant its lexical path.
      // On POSIX a trailing slash would make even lstat follow the link.
      const entry = process.platform === "win32" ? ancestor : ancestor.replace(/\/+$/, "");
      try { lstatSync(entry); return null; }
      catch (statError) { if ((statError as NodeJS.ErrnoException).code !== "ENOENT") return null; }
      tail.unshift(basename(ancestor)); ancestor = parent;
    }
  }
}

/** Reads and checks the policy. Anything missing is the narrowest choice: no projects, read only, approval required. */
export function parsePolicy(text: string): Policy {
  const bad = (why: string) => new Error(`connector policy: ${why}`);
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw bad("isn't JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("must be an object");
  let endpoint: URL;
  try { endpoint = new URL(raw.brain); }
  catch { throw bad("brain must be a ws:// or wss:// URL"); }
  if (typeof raw.brain !== "string" || !["ws:", "wss:"].includes(endpoint.protocol)) throw bad("brain must be a ws:// or wss:// URL");
  if (endpoint.username || endpoint.password) throw bad("brain must not contain user-info");
  // Plain ws only to this machine: anything else would send the token and every thread in the clear.
  if (endpoint.protocol === "ws:" && !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) throw bad("brain must use wss:// unless it's on this machine");
  const { pollSeconds = DEFAULT_POLL_SECONDS } = raw;
  if (!validPollSeconds(pollSeconds)) throw bad(`pollSeconds must be a whole number of seconds from 1 to ${MAX_POLL_SECONDS}`);
  const { settledDays = DEFAULT_SETTLED_DAYS } = raw;
  if (!validSettledDays(settledDays)) throw bad(`settledDays must be a whole number of days from 1 to ${MAX_SETTLED_DAYS}, or "all"`);
  let projects: Policy["projects"] = [];
  const unresolved: string[] = [];
  if (raw.projects === "*") projects = "*";
  else if (raw.projects !== undefined) {
    if (!Array.isArray(raw.projects) || raw.projects.some((p: unknown) => typeof p !== "string" || !p.trim())) throw bad('projects must be "*" or a list of folders');
    projects = raw.projects.map((p: string) => {
      if (!isAbsolute(expand(p))) throw bad(`project folder "${p}" must be absolute (or start with ~${sep})`);
      // On Windows `\home\me\code` counts as absolute, but means that folder on whichever drive is current.
      if (process.platform === "win32" && !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(expand(p))) throw bad(`project folder "${p}" must start with a drive, such as C:\\`);
      const root = real(p);
      if (root === null) unresolved.push(p);
      return root;
    }).filter((root: string | null): root is string => root !== null);
  }
  let registeredProjects: string[] | undefined;
  if (raw.registeredProjects !== undefined) {
    if (!Array.isArray(raw.registeredProjects) || raw.registeredProjects.some((p: unknown) => typeof p !== "string" || !p.trim())) {
      throw bad("registeredProjects must be a list of folders");
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (const p of raw.registeredProjects as string[]) {
      if (!isAbsolute(expand(p))) throw bad(`registered project folder "${p}" must be absolute (or start with ~${sep})`);
      if (process.platform === "win32" && !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(expand(p))) throw bad(`registered project folder "${p}" must start with a drive, such as C:\\`);
      const root = real(p);
      if (root === null) continue;
      const key = process.platform === "win32" ? root.toLowerCase() : root;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(root);
    }
    if (list.length) registeredProjects = list;
  }
  if (raw.move !== undefined && typeof raw.move !== "boolean") throw bad("move must be true or false");
  const actions = raw.actions ?? [];
  if (!Array.isArray(actions) || actions.some((a: unknown) => !ACTIONS.includes(a as ActionKind))) throw bad(`actions must be a list of ${ACTIONS.join(", ")}`);
  const maxRuntimeMode = raw.maxRuntimeMode ?? "approval-required";
  if (!RUNTIME_MODES.includes(maxRuntimeMode)) throw bad(`maxRuntimeMode must be one of ${RUNTIME_MODES.join(", ")}`);
  if (raw.claude !== undefined && typeof raw.claude !== "boolean") throw bad("claude must be true or false");
  if (raw.t3 !== undefined && typeof raw.t3 !== "boolean") throw bad("t3 must be true or false");
  // Which agents are on: `agents` (true, false, or an object narrowing that agent), or the older top-level booleans.
  const on: Record<Agent, boolean> = { t3: true, claude: false, codex: false, opencode: false, pi: false, gemini: false, copilot: false, cursor: false, antigravity: false, vscode: false, lovable: false, v0: false };
  const limits: Partial<Record<Agent, Limit>> = {};
  if (raw.agents !== undefined) {
    if (typeof raw.agents !== "object" || raw.agents === null || Array.isArray(raw.agents)) throw bad("agents must be an object");
    for (const [k, v] of Object.entries(raw.agents) as [string, any][]) {
      if (!AGENTS.includes(k as Agent)) throw bad(`agents has no agent called "${k}" (${AGENTS.join(", ")})`);
      if (typeof v === "boolean") { on[k as Agent] = v; continue; }
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad(`agents.${k} must be true, false or an object`);
      const limit: Limit = {};
      for (const f of Object.keys(v)) if (!["on", "steer", "answer", "actions", "maxRuntimeMode"].includes(f)) throw bad(`agents.${k} has no setting "${f}"`);
      for (const f of ["on", "steer", "answer"] as const) if (v[f] !== undefined && typeof v[f] !== "boolean") throw bad(`agents.${k}.${f} must be true or false`);
      if (v.steer !== undefined) limit.steer = v.steer;
      if (v.answer !== undefined) limit.answer = v.answer;
      if (v.actions !== undefined) {
        if (!Array.isArray(v.actions) || v.actions.some((a: unknown) => !ACTIONS.includes(a as ActionKind))) throw bad(`agents.${k}.actions must be a list of ${ACTIONS.join(", ")}`);
        limit.actions = [...new Set(v.actions as ActionKind[])];
      }
      if (v.maxRuntimeMode !== undefined) {
        if (!RUNTIME_MODES.includes(v.maxRuntimeMode)) throw bad(`agents.${k}.maxRuntimeMode must be one of ${RUNTIME_MODES.join(", ")}`);
        limit.maxRuntimeMode = v.maxRuntimeMode;
      }
      on[k as Agent] = v.on !== false;
      limits[k as Agent] = limit;
    }
  } else {
    for (const k of AGENTS) if (raw[k] !== undefined && typeof raw[k] !== "boolean") throw bad(`${k} must be true or false`);
    on.t3 = raw.t3 ?? true;
    for (const k of AGENTS) if (k !== "t3") on[k] = raw[k] ?? false;
  }
  if (!AGENTS.some((k) => on[k])) throw bad("every coding agent is off, so there's nothing to connect");
  for (const k of ["steer", "answer"]) if (raw[k] !== undefined && typeof raw[k] !== "boolean") throw bad(`${k} must be true or false`);
  const worktreeBase = raw.worktreeBase ?? "HEAD";
  if (!validBase(worktreeBase)) throw bad('worktreeBase must be a branch name, such as "main", or "HEAD"');
  let checks: Record<string, CheckKind> | undefined;
  if (raw.checks !== undefined) {
    if (typeof raw.checks !== "object" || raw.checks === null || Array.isArray(raw.checks)) throw bad('checks must be an object, such as { "just ci": "test" }');
    checks = {};
    for (const [start, kind] of Object.entries(raw.checks)) {
      if (!start.trim() || start.length > 200) throw bad("each of checks must be how a command starts");
      if (!["test", "build", "lint"].includes(kind as string)) throw bad(`checks."${start}" must be "test", "build" or "lint"`);
      checks[start.trim()] = kind as CheckKind;
    }
  }
  const rules = raw.rules ?? "send";
  if (!RULES.includes(rules)) throw bad(`rules must be one of ${RULES.join(", ")}`);
  const guard = guardOf(raw.guard);
  if (!guard) throw bad(`guard must be a list of at most ${GUARD_MAX} commands, each one line, such as "terraform apply*"`);
  const rawDocs = raw.documents === undefined || raw.documents === false ? "off" : raw.documents;
  if (!DOCUMENT_MODES.includes(rawDocs)) throw bad(`documents must be one of ${DOCUMENT_MODES.join(", ")}`);
  const documents = rawDocs as DocumentAccess;
  const rawReach = raw.reach === undefined ? "call" : raw.reach;
  if (!REACH_MODES.includes(rawReach)) throw bad(`reach must be one of ${REACH_MODES.join(", ")}`);
  const reach = rawReach as ReachAccess;
  return { brain: raw.brain, pollSeconds, settledDays, projects, ...(raw.move === true ? { move: true } : {}), ...(registeredProjects ? { registeredProjects } : {}), actions: [...new Set(actions as ActionKind[])], maxRuntimeMode, ...on,
    steer: raw.steer ?? true, answer: raw.answer ?? true, limits, worktreeBase, ...(checks ? { checks } : {}), rules, guard, documents, reach, ...(unresolved.length ? { unresolved } : {}) };
}

export function loadPolicy(path = defaultPolicyPath()): Policy {
  return parsePolicy(readSettings(path));
}

/**
 * The text of a settings file the user may have edited, as UTF-8 or UTF-16 with a byte-order mark too: Windows
 * PowerShell 5.1 writes those (`Set-Content -Encoding UTF8`, `Out-File`), and the file looks fine in an editor.
 */
export function readSettings(path: string): string {
  const bytes = readFileSync(path);
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString("utf16le") : bytes.toString("utf8");
  return text.replace(/^﻿/, "");
}

/** A check may be shared by the synchronous parts of one view. Always start fresh on the next read. */
export type ProjectCheck = {
  (policy: Policy, root: string): boolean;
  /** A synchronous read of project visibility. May run again if a shared parent moved. */
  batch?: <T>(read: (check: ProjectCheck) => T) => T;
  /** The checkout above each folder and whether it's there (work.ts `gitRoot`, `isThere`), as this view found them. */
  roots?: Map<string, string | null>;
  there?: Map<string, boolean>;
};

/** With every project allowed we only need to know whether the path resolves. A deleted
 * checkout is still visible, but an unresolved link or a file in its ancestry isn't. */
function resolves(folder: string): boolean {
  if (isAbsolute(folder)) {
    try {
      const probe = { throwIfNoEntry: false } as const;
      if (statSync(folder, probe)) return true;
      // Leave .., trailing separators and other non-normal paths to the full resolver.
      if (resolve(folder) === folder) {
        while (!lstatSync(folder, probe)) {
          const parent = dirname(folder);
          if (parent === folder) return false;
          folder = parent;
          const st = statSync(folder, probe);
          if (st) return st.isDirectory();
        }
        return false; // lstat found an entry stat couldn't follow.
      }
    } catch { return false; }
  }
  return real(folder) !== null;
}

/**
 * Whether work in this folder may be seen (and so acted on). Resolution errors never grant visibility. Windows' folders
 * ignore case (`c:\users\me` is `C:\Users\Me`), and agents there record whichever the user typed, so it's ignored here too.
 */
export function visible(policy: Policy, folder: string | null | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return permittedFolder(policy.projects, folder, platform);
}

function permittedFolder(roots: Policy["projects"], folder: string | null | undefined, platform: NodeJS.Platform, parents?: Parents) {
  if (!folder) return false;
  if (roots === "*") return resolves(folder);
  const p = (parents && sibling(folder, parents)) ?? real(folder);
  if (p === null) return false;
  return roots.some((root) => inside(p, root, platform));
}

// Checkouts often live in separate team folders under one directory. Share the two
// nearest levels, or each ordinary prefix on local NTFS. A link in a parent always
// takes Node's full resolution. Recheck shared paths before returning any result.
class Parents {
  readonly windows = windowsFolders();
  private readonly paths = new Map<string, { path: string; shared: boolean }>();
  tryLink?: boolean;

  resolve(dir: string, sharePrefix = true): string {
    const known = this.paths.get(dir);
    if (known) { known.shared = true; return known.path; }
    let path: string | undefined;
    const prefix = dirname(dir);
    if (prefix !== dir && (sharePrefix || this.windows)) {
      const base = this.resolve(prefix, false);
      const child = base === prefix ? dir : join(base, basename(dir));
      if (this.windows) {
        if ((base === prefix || this.windows.supports(child)) && this.windows.inspect(child) === "") path = child;
      } else if (lstatSync(child).isDirectory()) path = child;
    }
    path ??= realpathSync(dir);
    this.paths.set(dir, { path, shared: false });
    return path;
  }

  unchanged(): boolean {
    const fresh = new Parents();
    try {
      for (const [dir, parent] of this.paths) {
        if (!parent.shared) continue;
        if (fresh.windows && !fresh.windows.supports(dir)) return false;
        if (fresh.resolve(dir) !== parent.path) return false;
      }
      return true;
    } catch { return false; }
  }
}

/**
 * Node walks every path component on Windows and macOS. For siblings, resolve the common
 * directory once and inspect each leaf there, just as realpath would. For an absolute link
 * check the target too. Unusual paths, chained links and errors use the full resolver.
 */
function sibling(folder: string, parents: Parents, follow = true): string | undefined {
  if (!isAbsolute(folder) || needsNative(folder) || folder !== resolve(folder) || (process.platform === "win32" && !/^[a-z]:\\/i.test(folder))) return;
  const { windows } = parents;
  if (windows && !windows.supports(folder)) return;
  const dir = dirname(folder);
  if (dir === folder) return;
  try {
    const parent = parents.resolve(dir);
    const path = dir === parent ? folder : join(parent, basename(folder));
    if (windows) {
      if (dir !== parent && !windows.supports(path)) return;
      const target = windows.inspect(path);
      if (target === "") return path;
      if (!follow) return; // A second link needs the full resolver.
      if (target) return sibling(target.endsWith(sep) ? target.slice(0, -1) : target, parents, false);
      // Only a genuinely absent checkout can be admitted on a miss. Node must
      // distinguish that case from a dangling link, a file or denied access.
      if (!lstatSync(path, { throwIfNoEntry: false }) && statSync(parent).isDirectory()) return path;
      return;
    }
    // A deleted checkout may be shown. A link target must be an existing, ordinary directory.
    if (!follow) return lstatSync(path).isDirectory() ? path : undefined;
    let target: string | undefined;
    // In a batch of linked checkouts try reading the next link directly. One miss
    // switches back to lstat for the rest of the batch. Never reuse a target.
    if (parents.tryLink) {
      try { target = readlinkSync(path); } catch { parents.tryLink = false; }
    }
    if (!target) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry?.isDirectory()) return path;
      if (!entry && statSync(parent).isDirectory()) return path;
      if (!entry?.isSymbolicLink()) return;
      target = readlinkSync(path);
      parents.tryLink ??= true;
    }
    // Reading a link doesn't mean the OS will follow it. Check traversal before trimming
    // a trailing separator Windows may return on a junction.
    if (!statSync(path).isDirectory()) return;
    return sibling(target.endsWith(sep) && dirname(target) !== target ? target.slice(0, -1) : target, parents, false);
  } catch { /* use real() */ }
}

/**
 * Fresh for each synchronous view. Only results for the same policy may be shared. It looks at a folder once, however many
 * rows are in it: on a network or sleeping disk each look takes milliseconds, and nothing else runs meanwhile. A check
 * before a send, stop, answer or start is never given a view's: it uses `visible`, which looks each time.
 */
export function viewCheck(owner: Policy, platform: NodeJS.Platform = process.platform): ProjectCheck {
  const roots = owner.projects;
  const checked = new Map<string, boolean>();
  const lookup = (parents?: Parents): ProjectCheck => (policy, root) => {
    if (policy !== owner) return visible(policy, root, platform);
    let ok = checked.get(root);
    if (ok === undefined) {
      ok = permittedFolder(roots, root, platform, parents);
      checked.set(root, ok);
    }
    return ok;
  };
  const check = lookup();
  check.roots = new Map(); check.there = new Map();
  // Bun's native resolver can change the spelling of a leaf, including its case on macOS.
  // Under Node's permission model let realpath enforce its own check on the entire input.
  if (roots !== "*" && !process.versions.bun && !process.permission && (process.platform === "darwin" || process.platform === "win32")) {
    check.batch = (read) => {
      const parents = new Parents();
      try {
        const result = read(lookup(parents));
        if (parents.unchanged()) return result;
      } catch (error) {
        checked.clear();
        throw error;
      }
      // A shared parent moved. Discard provisional answers and retry independently.
      checked.clear();
      return read(lookup());
    };
  }
  return check;
}

/** Actions allowed wherever another policy action is: a policy file names only the five top-level actions. */
const IMPLIED: Partial<Record<AnyKind, ActionKind>> = {
  unsnooze: "snooze", unsettle: "settle", unarchive: "archive", stop: "follow_up",
  queue_resume: "follow_up", queue_cancel: "follow_up", queue_edit: "follow_up", queue_send_now: "follow_up", set_model: "follow_up",
  rename: "settle", pin: "settle", unpin: "settle", set_group: "settle", fork: "start_work", set_task: "start_work",
};

export const IMPLIED_ACTIONS = Object.keys(IMPLIED) as readonly AnyKind[];

/** Whether an action is allowed: on this machine, and for `agent` when given (whose own list can only narrow it). */
export function allows(policy: Policy, kind: AnyKind, agent?: Agent): boolean {
  if (kind === "move") return policy.move === true;
  const k = IMPLIED[kind] ?? kind as ActionKind;
  const own = agent ? policy.limits?.[agent]?.actions : undefined;
  return !policy.deniedImplied?.includes(kind) && policy.actions.includes(k) && (!own || own.includes(k));
}

/** Whether a follow-up may reach an open session of `agent` (a terminal, a background session, one still running). */
export const steers = (policy: Policy, agent: Agent): boolean =>
  policy.steer !== false && policy.limits?.[agent]?.steer !== false && allows(policy, "follow_up", agent);

/** Whether Driver may answer `agent`'s questions and plans. */
export const answers = (policy: Policy, agent: Agent): boolean =>
  policy.answer !== false && policy.limits?.[agent]?.answer !== false && allows(policy, "follow_up", agent);

/** The most `agent`'s work may run with: the machine's ceiling, or that agent's lower one. */
export function ceilingFor(policy: Policy, agent?: Agent): RuntimeMode {
  const own = agent ? policy.limits?.[agent]?.maxRuntimeMode : undefined;
  return own && RUNTIME_MODES.indexOf(own) < RUNTIME_MODES.indexOf(policy.maxRuntimeMode) ? own : policy.maxRuntimeMode;
}

/** Explicitly registered project folders that currently exist as directories and are visible under `policy`. */
export function registeredPlaces(policy: Policy): string[] {
  return (policy.registeredProjects ?? []).filter((root) => {
    try { return statSync(root).isDirectory() && visible(policy, root); } catch { return false; }
  });
}

/** Whether a launch profile stays within the ceiling (for `agent`, when given). */
export function withinCeiling(policy: Policy, profile: Pick<LaunchProfile, "runtimeMode">, agent?: Agent): boolean {
  const requested = RUNTIME_MODES.indexOf(profile.runtimeMode);
  return requested >= 0 && requested <= RUNTIME_MODES.indexOf(ceilingFor(policy, agent));
}

/**
 * Actionable refusal when a launch profile asks for more access than `policy` allows (overall, or for `agent`).
 * Explains what was asked, what the ceiling is, and how to raise it on this computer.
 */
export function ceilingRefusal(policy: Policy, profile: Pick<LaunchProfile, "name" | "runtimeMode">, agent?: Agent, agentName?: string): string {
  const own = agent ? policy.limits?.[agent]?.maxRuntimeMode : undefined;
  const narrowed = !!own && RUNTIME_MODES.indexOf(own) < RUNTIME_MODES.indexOf(policy.maxRuntimeMode);
  const ceiling = narrowed ? own : policy.maxRuntimeMode;
  const who = narrowed && (agentName || agent) ? ` for ${agentName ?? agent}` : "";
  const setting = narrowed && agent ? `agents.${agent}.maxRuntimeMode` : "maxRuntimeMode";
  return `The ${profile.name} profile (${profile.runtimeMode}) asks for more access than this machine allows${who} (permission ceiling: ${ceiling}). Raise \`${setting}\` in this computer's policy file to allow it.`;
}

/** Unlike a settings file, a missing field here leaves the local choice alone. */
export type PolicyCeiling = Omit<Limit, "actions"> & {
  actions?: AnyKind[];
  agents?: Agent[];
  documents?: DocumentAccess;
  rules?: Rules;
  reach?: ReachAccess;
  projects?: string[];
  guard?: string[];
};

export const ORG_REFUSAL = "Disabled by your organization's policy.";

/** Compare canonical roots without following a previously resolved root a second time. */
function inside(folder: string, root: string, platform = process.platform) {
  const key = (s: string) => platform === "win32" ? s.toLowerCase() : s;
  return key(folder) === key(root) || key(folder).startsWith(key(root.endsWith(sep) ? root : root + sep));
}

function intersection(local: Policy["projects"], folders: string[]): string[] {
  const roots = new Set<string>();
  for (const folder of folders) {
    // An org may list roots for several operating systems. Ignore ones that cannot apply here.
    if (!isAbsolute(expand(folder)) || (process.platform === "win32" && !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(expand(folder)))) continue;
    const root = real(folder);
    if (!root) continue;
    if (local === "*") roots.add(root);
    else for (const allowed of local) {
      if (inside(root, allowed)) roots.add(root);
      else if (inside(allowed, root)) roots.add(allowed);
    }
  }
  return [...roots];
}

export function applyCeiling(local: Policy, ceiling: PolicyCeiling | null) {
  const policy = { ...local };
  const blockedByOrg = new Set<keyof Policy>();
  if (ceiling === null) return { policy, blockedByOrg };
  const invalid = () => new Error("Invalid organization policy ceiling.");
  if (!ceiling || typeof ceiling !== "object" || Array.isArray(ceiling)) throw invalid();
  const { agents, actions, projects, guard } = ceiling;
  if (agents !== undefined) {
    if (!Array.isArray(agents) || agents.some((a) => !AGENTS.includes(a))) throw invalid();
    for (const agent of AGENTS) if (local[agent] && !agents.includes(agent)) {
      policy[agent] = false;
      blockedByOrg.add(agent);
    }
  }
  if (actions !== undefined) {
    if (!Array.isArray(actions) || actions.some((a) => !ACTIONS.includes(a as ActionKind) && !Object.hasOwn(IMPLIED, a) && a !== "move")) throw invalid();
    policy.actions = local.actions.filter((a) => actions.includes(a));
    // Named by an organization to be allowed, like the rest: its list from before moves allows none.
    if (local.move && !actions.includes("move")) { policy.move = false; blockedByOrg.add("move"); }
    const denied = IMPLIED_ACTIONS.filter((a) => allows(policy, a) && !actions.includes(a));
    if (denied.length) policy.deniedImplied = [...(local.deniedImplied ?? []), ...denied];
    if (denied.length || policy.actions.length !== local.actions.length) blockedByOrg.add("actions");
  }
  for (const key of ["steer", "answer"] as const) {
    if (ceiling[key] !== undefined && typeof ceiling[key] !== "boolean") throw invalid();
    if (ceiling[key] === false && local[key]) {
      policy[key] = false;
      blockedByOrg.add(key);
    }
  }
  const lower = <K extends "maxRuntimeMode" | "documents" | "rules" | "reach">(key: K, levels: readonly string[], current: string) => {
    const cap = ceiling[key];
    if (cap === undefined) return;
    if (!levels.includes(cap)) throw invalid();
    if (levels.indexOf(cap) < levels.indexOf(current)) {
      Object.assign(policy, { [key]: cap });
      blockedByOrg.add(key);
    }
  };
  lower("maxRuntimeMode", RUNTIME_MODES, local.maxRuntimeMode);
  lower("documents", DOCUMENT_MODES, local.documents ?? "off");
  lower("rules", RULES, rulesOf(local));
  lower("reach", REACH_MODES, reachOf(local));
  if (projects !== undefined) {
    if (!Array.isArray(projects) || projects.some((p) => typeof p !== "string" || !p.trim())) throw invalid();
    policy.projects = intersection(local.projects, projects);
    if (local.projects === "*" || local.projects.some((p) => !policy.projects.includes(p))) blockedByOrg.add("projects");
  }
  if (guard !== undefined) {
    const extra = guardOf(guard);
    if (!extra) throw invalid();
    policy.guard = [...new Set([...(local.guard ?? []), ...extra])];
    if (policy.guard.length > (local.guard?.length ?? 0)) blockedByOrg.add("guard");
  }
  return { policy, blockedByOrg };
}
