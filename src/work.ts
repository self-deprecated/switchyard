// Helpers every coding-agent adapter shares: where a folder's checkout is, what to call its project, and a place's
// `folder`.
import { appendFileSync, existsSync, readFileSync, statSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { FirstAsk, Report, WorkItem } from "./contract.ts";
import { pidState } from "./claude/registry.ts";
import { execFileCommand } from "./command.ts";
import { viewCheck, type Policy, type ProjectCheck } from "./policy.ts";

/** A worktree a coding agent keeps inside its project (`<project>/.claude/worktrees/<name>`, and `.codex`, `.opencode`, `.pi`, `.gemini`, `.copilot`, `.cursor`, `.antigravity`). */
const AGENT_WORKTREE = /^(.*?)[/\\]\.(?:claude|codex|opencode|pi|gemini|copilot|cursor|antigravity)[/\\]worktrees[/\\][^/\\]+(?:[/\\]|$)/;

/**
 * The nearest folder at or above `cwd` with a `.git` or `.jj` (a git checkout/worktree or Jujutsu repository), or null.
 * A coding agent's own worktree inside its project counts as that project, so it isn't offered as a project of its own.
 * `check`: the view this is for (policy.ts `viewCheck`), which looks at each folder on the way up once.
 */
export function gitRoot(cwd: string, check?: ProjectCheck): string | null {
  const known = check?.roots?.get(cwd);
  if (known !== undefined) return known;
  const p = resolve(cwd), inner = AGENT_WORKTREE.exec(p), up = dirname(p);
  const root = inner?.[1] ? gitRoot(inner[1], check)
    : existsSync(join(p, ".git")) || existsSync(join(p, ".jj")) ? p : up === p ? null : gitRoot(up, check);
  check?.roots?.set(cwd, root);
  return root;
}
/** Whether a session's folder is still there; `check` as for `gitRoot`. */
export function isThere(cwd: string, check?: ProjectCheck): boolean {
  let there = check?.there?.get(cwd);
  if (there === undefined) { there = existsSync(cwd); check?.there?.set(cwd, there); }
  return there;
}

/**
 * When each project was last worked in: the newest `at` of its rows, by `key` of its root (`gitRoot`, or the folder itself
 * outside a checkout). Each distinct folder is looked up once per call, and nothing is kept for the next: a `.git` can
 * come or go between two.
 */
export function lastActive(rows: Iterable<{ cwd: string; at: string }>, key = (root: string) => root, check?: ProjectCheck): Map<string, string> {
  const keys = new Map<string, string>(), latest = new Map<string, string>();
  for (const { cwd, at } of rows) {
    let k = keys.get(cwd);
    if (k === undefined) keys.set(cwd, k = key(gitRoot(cwd, check) ?? cwd));
    const newest = latest.get(k);
    if (newest === undefined || at > newest) latest.set(k, at);
  }
  return latest;
}

const MESSAGE_MAX = 8000;
const TRUNCATED = "\n[Content truncated]\n";
/**
 * A long message's start and end, at most 8000 characters: a pasted log followed by the question keeps the question.
 * brain/src/titles.ts `limited` is the same (test/protocol.test.ts holds them equal); the connector's own code can't
 * import the brain's, which isn't beside it in the package it's built and published from.
 */
export function limited(text: string): string {
  if (text.length <= MESSAGE_MAX) return text;
  const available = MESSAGE_MAX - TRUNCATED.length;
  const head = Math.ceil(available / 2);
  return `${text.slice(0, head)}${TRUNCATED}${text.slice(-(available - head))}`;
}

/**
 * The user's first message as `first_ask` sends it: their words, cut to their start and end (`limited`) to bound the
 * frame, the message's time, and whether the work system read the item from its start. Null for words that are only
 * whitespace.
 */
export function firstAsk(text: string, at: string, complete: boolean): FirstAsk | null {
  const words = text.trim();
  return words ? { text: limited(words), at, complete } : null;
}

/** How many earlier replies' times a report carries: enough to count what's unheard ("Seven replies you haven't heard"). */
export const EARLIER_MAX = 9;
/**
 * A report's `earlier`, from the same replies `Adapter.replies` gives, newest first. One that finished no earlier than the
 * latest (`at`), or doesn't say when, is left out. `more`: there may be older ones than these. The list is empty only when
 * there are none, and absent when that isn't known.
 */
export function earlierThan(at: string | undefined, replies: { at: string }[], more = false): Pick<Report, "earlier"> {
  const latest = Date.parse(at ?? ""), earlier = replies.filter((r) => Date.parse(r.at) < latest).slice(0, EARLIER_MAX).map((r) => r.at);
  return earlier.length || (!more && replies.length < 2) ? { earlier } : {};
}

/** The end of a checkout's path ("mono/nix"), as a place's `folder`, without a Windows drive ("D:"); t3/adapter.ts has the same. */
export const folderOf = (root: string) => root.replace(/[/\\]+$/, "").split(/[/\\]/).filter((s) => s && !/^[A-Za-z]:$/.test(s)).slice(-2).join("/");

/** What a session's work belongs to, as it's said: a workspace's project ("…/workspaces/driver/…"), else its checkout's name. */
export function group(cwd: string, check?: ProjectCheck): string {
  const workspace = cwd.match(/[/\\]workspaces[/\\]([^/\\]+)[/\\][^/\\]+(?:[/\\]|$)/);
  return workspace?.[1] ?? basename(gitRoot(cwd, check) ?? cwd);
}

/** Each folder looked at once, however many sessions are in it: its checkout and group, or null when it can't be seen. */
export function seenFolders(policy: Policy): (cwd: string) => { root: string | null; group: string } | null {
  const known = new Map<string, { root: string | null; group: string } | null>(), check = viewCheck(policy);
  return (cwd) => {
    let f = known.get(cwd);
    if (f === undefined) known.set(cwd, f = check(policy, cwd) ? { root: gitRoot(cwd, check), group: group(cwd, check) } : null);
    return f;
  };
}

/** A process, and when it started (`procStart`), or null where that isn't known. */
export type Held = [pid: number, start: string | null];
/** What each adapter has open, by its function that looks again. */
const held = new Map<() => void, Held[]>();
let heldTimer: NodeJS.Timeout | null = null;
/**
 * Has `look` called within a second of one of `procs` ending: an agent that's killed, or crashes, changes no file to say
 * so. It replaces what `look` had before; none stops it. One timer does for every adapter, and there's none while nothing
 * is open. It never starts a program (`tasklist`, `ps`): a signal 0 says whether a pid runs, and on Linux /proc whether
 * it's still the same process. Elsewhere a pid given out again within the second is left to the periodic scan.
 */
export function whenEnded(look: () => void, procs: Held[]): void {
  if (procs.length) held.set(look, procs); else held.delete(look);
  if (held.size) { heldTimer ??= setInterval(checkHeld, 1000).unref(); return; }
  if (heldTimer) clearInterval(heldTimer);
  heldTimer = null;
}
function checkHeld() {
  for (const [look, procs] of [...held]) {
    const left = procs.filter(([pid, start]) => pidState(pid, process.platform === "linux" ? start : null, "linux") !== "dead");
    // Each end is told once: what's open then is for the look to say.
    if (left.length < procs.length) { whenEnded(look, left); look(); }
  }
}

/** Whether a session's last turn is over, and nothing is running it or waiting in it. */
export const finished = (w: WorkItem) => w.status === "completed" || w.status === "failed" || w.status === "cancelled";

/**
 * How long after a session's agent has said how it stands it's looked at by itself: enough for the few events of one write
 * to arrive as one (they come within a millisecond or so of each other), and for what's written along with it.
 */
const SOON_MS = 20;
/** Sessions to be looked at by themselves in a moment, each once however often it's named meanwhile, with what's known of it. */
export class Soon {
  private named = new Map<string, string | undefined>();
  private timer: NodeJS.Timeout | null = null;
  private readonly look: (id: string, known?: string) => void;
  constructor(look: (id: string, known?: string) => void) { this.look = look; }
  add(id: string, known?: string) {
    this.named.set(id, known);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      const named = [...this.named]; this.stop();
      // One that fails is left to the look that's due.
      for (const [id, known] of named) try { this.look(id, known); } catch { /* as it says */ }
    }, SOON_MS);
    this.timer.unref();
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; this.named.clear(); }
}

/** When a folder last had something in it made, moved or deleted; undefined when it isn't there. */
export const changedAt = (folder: string) => statSync(folder, { throwIfNoEntry: false })?.mtimeMs;
/**
 * A file's or folder's time, to compare with later. One changed just now can change again within the same tick of the
 * system's clock (16 ms on Windows; up to 2 s where only whole seconds are kept, as on FAT and some shares) and look the
 * same, so it counts as changed next time (NaN).
 */
const settledAt = (at: number) => Date.now() - at < (at % 1000 ? 100 : 2000) ? NaN : at;
/** `changedAt`, to compare with later: taken before the folder is listed, so what's made meanwhile shows as a change. */
export function listedAt(folder: string): number | undefined { const at = changedAt(folder); return at === undefined ? at : settledAt(at); }

/** What's there, or undefined when it can't be looked at. */
export function statOf(path: string): Stats | undefined { try { return statSync(path, { throwIfNoEntry: false }); } catch { return undefined; } }
export type Stamp = (number | undefined)[];
/** Files' sizes and times, taken before they're read, to tell later whether any has changed since (`unchanged`). */
export const stampOf = (...files: (Stats | undefined)[]): Stamp => files.flatMap((st) => st ? [st.size, settledAt(st.mtimeMs)] : [undefined, undefined]);
export const unchanged = (was: Stamp | undefined, now: Stamp) => !!was && was.every((v, n) => v === now[n]);

/**
 * Where a new worktree of the project in `root` starts, given the policy's `worktreeBase`: null when the folder isn't in
 * a git repository or has no commits yet (an unborn `HEAD`, e.g. a fresh `git init` or `jj git init`), which has nothing
 * to branch, so the work runs in the folder itself; "HEAD" when the repository has no branch of that name here or from
 * origin (a project whose main branch is named otherwise); else `base`.
 */
export async function worktreeStart(root: string, base: string): Promise<string | null> {
  // "error": git didn't run (not on this PATH), which says nothing about the folder; the agent's own git decides then.
  const run = (...args: string[]) => new Promise<"yes" | "no" | "error">((done) =>
    execFileCommand("git", ["-C", root, ...args], { timeout: 10_000 }, (e) => done(!e ? "yes" : typeof (e as { code?: unknown }).code === "number" ? "no" : "error")));
  const ok = async (...args: string[]) => await run(...args) === "yes";
  const inside = await run("rev-parse", "--is-inside-work-tree");
  if (inside === "no") return null;
  if (inside === "error") return base;
  const has = (ref: string) => ok("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  if (base !== "HEAD" && (await has(`refs/remotes/origin/${base}`) || await has(`refs/heads/${base}`))) return base;
  return await has("HEAD") ? "HEAD" : null;
}

const git = (root: string, ...args: string[]) => new Promise<string | null>((done) =>
  execFileCommand("git", ["-C", root, ...args], { timeout: 60_000 }, (e, out) => done(e ? null : out.trim())));

/**
 * A fresh worktree for new work Driver starts, at `<root>/<dir>/10and2-<id>` on the branch `10and2/<id>`, kept out of
 * the project's own git status. It starts from `base` (the policy's `worktreeBase`): a branch, fetched from origin first,
 * or "HEAD". A folder that isn't in a git repository has nothing to branch, so the work runs in the folder itself.
 */
export async function addWorktree(root: string, dir: string, id: string, base = "HEAD"): Promise<string> {
  const start = await worktreeStart(root, base);
  if (start === null) return root;
  const path = join(root, dir, `10and2-${id}`);
  if (existsSync(path)) return path;
  let ref = "HEAD";
  if (start !== "HEAD") {
    await git(root, "fetch", "--quiet", "origin", start);
    ref = await git(root, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${start}^{commit}`) ? `origin/${start}` : start;
  }
  // A worktree's paths are longer by its folder: Git for Windows refuses paths past 260 characters unless told.
  const long = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  if (await git(root, ...long, "worktree", "add", "-B", `10and2/${id}`, path, ref) === null) throw new Error("10 & 2 couldn't make a worktree in that project.");
  const common = await git(root, "rev-parse", "--git-common-dir");
  if (common) {
    // Git's patterns take "/" only: in `/.codex\worktrees/` (a Windows join) the backslash escapes, and nothing matches.
    const exclude = join(isAbsolute(common) ? common : join(root, common), "info", "exclude"), line = `/${dir.split(/[\\/]+/).join("/")}/`;
    try { if (!(existsSync(exclude) ? readFileSync(exclude, "utf8") : "").split(/\r?\n/).includes(line)) appendFileSync(exclude, `\n${line}\n`); }
    catch { /* only git status is untidier */ }
  }
  return path;
}
