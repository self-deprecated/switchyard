// Gemini CLI for the ACP adapter (acp/adapter.ts; measured on 0.68.0 and 0.70.0). Its sessions are files under
// `<GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/` (gemini/session.ts), one folder per project: named by Gemini
// (`projects.json` maps each root to it, and `.project_root` in it says the root), or, before that, by the root's
// SHA-256. It keeps no record of which session is open, so one is open while a `gemini` running in its project started
// before the session was last written, or names it (`--resume <id>`). Its ACP modes: default (asks for every tool that
// changes anything, which Driver refuses), autoEdit, yolo, plan.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { RuntimeMode } from "../policy.ts";
import type { Found, Source, Which } from "../acp/adapter.ts";
import type { Settings } from "../acp/turn.ts";
import { agentProcesses, type Listed, type ProcessList } from "../acp/processes.ts";
import { changedAt, listedAt, statOf, stampOf, unchanged, type Stamp } from "../work.ts";
import { GeminiSession } from "./session.ts";

/** Gemini's own folder: `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. */
export const geminiDir = (env: NodeJS.ProcessEnv = process.env) => join(env.GEMINI_CLI_HOME || homedir(), ".gemini");

/**
 * A process that's Gemini CLI: `gemini …`, or Node running its bundle (`…/gemini-cli/bundle/gemini.js`, `.gemini-wrapped`),
 * its script the first argument after Node's own options (the worker Gemini starts with `--max-old-space-size`).
 */
export const isGemini = (args: string[]) => [...args.slice(0, 3), args.slice(1).find((a) => !a.startsWith("-"))]
  .some((a) => a !== undefined && (/(?:^|[/\\])(?:\.?gemini(?:-wrapped)?|gemini\.js)$/.test(a) || /gemini-cli[/\\].*gemini\.js$/.test(a)));

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const samePath = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

export class GeminiSource implements Source {
  readonly agent = "gemini" as const;
  readonly name = "Gemini CLI";
  readonly command: string[];
  readonly worktrees = join(".gemini", "worktrees");
  readonly openGuessed = true;
  readonly writesItself = true;
  readonly dir: string;
  private readonly readers = new Map<string, GeminiSession>();
  /** What each file gave when `sessions` last read it, and its size and time then. */
  private readonly last = new Map<string, { stamp: Stamp; root: string; found: Found | null }>();
  /** When the projects' folder and each one's sessions last had a file made, moved or deleted, as `sessions` last saw it; null when not every file could be read. */
  private folders: Map<string, number | undefined> | null = null;
  private readonly roots = new Map<string, string>();
  /** No file named for `only` held it: every file is read, as without it. */
  private wide = false;
  private readonly procs: (match: (args: string[]) => boolean) => Listed;
  readonly listing?: ProcessList;
  /** Left out of the last `open` only because processes couldn't be listed (`Source.unsure`). */
  unsure = new Set<string>();
  holders = new Set<number>();

  constructor(opts: { dir?: string; command?: string[]; processes?: ProcessList | ((match: (args: string[]) => boolean) => Listed) } = {}) {
    this.dir = resolve(opts.dir ?? geminiDir());
    this.command = opts.command ?? ["gemini", "--acp"];
    this.procs = opts.processes ?? agentProcesses([isGemini]);
    if ("begin" in this.procs) this.listing = this.procs as ProcessList;
  }

  env(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (this.dir !== resolve(geminiDir(process.env))) env.GEMINI_CLI_HOME = resolve(this.dir, "..");
    return env;
  }
  private get tmp() { return join(this.dir, "tmp"); }
  dirs(): string[] {
    const out = [this.dir, this.tmp];
    try { for (const d of readdirSync(this.tmp)) out.push(join(this.tmp, d), join(this.tmp, d, "chats")); } catch { /* none yet */ }
    return out;
  }

  /** Each project folder's root: from `.project_root`, else `projects.json`, else a known root whose hash names it. */
  private rootOf(folder: string): string | null {
    const own = (() => { try { return readFileSync(join(this.tmp, folder, ".project_root"), "utf8").trim(); } catch { return ""; } })();
    if (own) return own;
    if (this.roots.has(folder)) return this.roots.get(folder)!;
    const projects = readJson(join(this.dir, "projects.json"))?.projects ?? {};
    const trusted = readJson(join(this.dir, "trustedFolders.json")) ?? {};
    for (const root of [...Object.keys(projects), ...Object.keys(trusted)]) {
      if (projects[root] === folder || sha(root) === folder) { this.roots.set(folder, root); return root; }
    }
    return null;
  }

  private read(path: string, cwd: string, purpose?: "setup"): Found | null {
    let s = purpose === "setup" ? new GeminiSession(path) : this.readers.get(path);
    if (!s) { s = new GeminiSession(path); this.readers.set(path, s); }
    s.read();
    if (!s.id || s.kind !== "main") return null;
    const session = s;
    return { id: s.id, cwd, sessionDir: dirname(dirname(path)), title: s.summary, createdAt: s.startTime, mtimeMs: Date.parse(s.mtime) || 0, projection: s.projection,
      started: s.started, question: null, userCount: s.userCount, says: (w, after) => session.says(w, after) };
  }

  sessions(sinceMs: number, also: Set<string>, { look, only }: Which = {}): Found[] {
    const out = new Map<string, Found>(), seen = new Set<string>(), times = new Map<string, number | undefined>();
    let folders: string[] = [], whole = true;
    if (!only) this.folders = null;
    try { times.set(this.tmp, listedAt(this.tmp)); folders = readdirSync(this.tmp); } catch { return []; }
    for (const folder of folders) {
      const chats = join(this.tmp, folder, "chats");
      let files: string[];
      try { times.set(chats, listedAt(chats)); files = readdirSync(chats).filter((f) => /^session-.*\.jsonl?$/.test(f)); } catch { continue; }
      const root = this.rootOf(folder);
      if (!root) continue;
      for (const f of files) {
        // Added up by hand: with thousands of sessions, `join` takes as long as looking at them.
        const path = chats + sep + f;
        // `session-<time>-<first 8 of the id>.jsonl`: one Driver runs is read whatever its age.
        const prefix = () => /-([0-9a-f]{8})\.jsonl?$/.exec(f)?.[1];
        // Only part of the id: enough to say it's another session's, and one it fits is known by the id inside.
        if (only && !this.wide && !only.startsWith(prefix() ?? "")) continue;
        let stamp: Stamp;
        try {
          const st = statSync(path);
          if (st.mtimeMs < sinceMs && ![...also].some((id) => id.startsWith(prefix() ?? "-"))) continue;
          stamp = stampOf(st);
        } catch { continue; }
        seen.add(path);
        const was = this.last.get(path), same = look && was?.root === root && unchanged(was.stamp, stamp), found = same ? was!.found : this.read(path, root);
        if (!same && !only) { if (this.readers.get(path)!.whole) this.last.set(path, { stamp, root, found }); else { this.last.delete(path); whole = false; } }
        if (found && (!out.has(found.id) || out.get(found.id)!.mtimeMs < found.mtimeMs)) out.set(found.id, found);
      }
    }
    if (only && !this.wide && !out.has(only)) { this.wide = true; return this.sessions(sinceMs, also, { only }); }
    if (only) return [...out.values()];
    // Deleted, or too old to list by now: read again from the start if it's ever needed.
    for (const path of this.readers.keys()) if (!seen.has(path)) { this.readers.delete(path); this.last.delete(path); }
    if (whole) this.folders = times;
    return [...out.values()];
  }
  /**
   * From the files that were this session's, once no other was made, moved or deleted. One that was another's and has been
   * written over in place as this one's, which Gemini never does, waits for the next look at them all.
   */
  again(f: Found, sinceMs: number, also: Set<string>): Found | null {
    if (!this.folders) return null;
    for (const [folder, at] of this.folders) if (changedAt(folder) !== at) return null;
    let newest: Found | null = null;
    for (const [path, was] of this.last) {
      // By what it was last read as, listed or not.
      if (this.readers.get(path)?.id !== f.id) continue;
      const st = statOf(path), stamp = stampOf(st);
      if (!st || (st.mtimeMs < sinceMs && !also.has(f.id)) || this.rootOf(basename(dirname(dirname(path)))) !== was.root) return null;
      const found = unchanged(was.stamp, stamp) ? was.found : this.read(path, was.root);
      if (found?.id !== f.id || !this.readers.get(path)?.whole) return null;
      if (found !== was.found) this.last.set(path, { stamp, root: was.root, found });
      // Of two of the same time, the folders' order says which, as `sessions` reads them.
      if (newest?.mtimeMs === found.mtimeMs) return null;
      if (!newest || newest.mtimeMs < found.mtimeMs) newest = found;
    }
    return newest;
  }

  find(id: string, purpose?: "setup"): Found | null {
    try {
      for (const folder of readdirSync(this.tmp)) {
        const root = this.rootOf(folder);
        let files: string[];
        try { files = readdirSync(join(this.tmp, folder, "chats")); } catch { continue; }
        for (const f of files.filter((f) => f.endsWith(`-${id.slice(0, 8)}.jsonl`) || f.endsWith(`-${id.slice(0, 8)}.json`))) {
          const found = root ? this.read(join(this.tmp, folder, "chats", f), root, purpose) : null;
          if (found?.id === id) return found;
        }
      }
    } catch { /* none yet */ }
    return null;
  }

  asks(_found: Found): boolean { return true; }
  open(found: Found[], own: Set<number>): Set<string> {
    const out = new Set<string>();
    this.unsure = new Set(); this.holders = new Set();
    // No session to tell open: no need to list processes, which is the slow part of a scan.
    if (!found.length) return out;
    const { procs, failed } = this.procs(isGemini), running = procs.filter((p) => !own.has(p.pid));
    for (const f of found) {
      for (const p of running) {
        // Started before the session was last written, in its folder (or anywhere, where the folder can't be read).
        const here = p.cwd === null || samePath(p.cwd, f.cwd);
        const named = p.args.some((a) => a === f.id || (a.length >= 8 && f.id.startsWith(a) && /^[0-9a-f-]+$/.test(a)));
        if (named || (here && p.startMs <= f.mtimeMs + 2000)) { out.add(f.id); if (process.platform === "linux") this.holders.add(p.pid); break; }
      }
      if (failed && !out.has(f.id)) this.unsure.add(f.id);
    }
    return out;
  }

  launch(runtime: RuntimeMode, plan: boolean): Settings {
    if (plan) return { mode: "plan" };
    return { mode: runtime === "full-access" ? "yolo" : runtime === "approval-required" ? "default" : "autoEdit" };
  }
  allowed(ceiling: RuntimeMode): { modes: string[]; options: Record<string, string[]> } {
    const modes = ["default", "plan"];
    if (ceiling !== "approval-required") modes.push("autoEdit");
    if (ceiling === "full-access") modes.push("yolo");
    return { modes, options: {} };
  }
}

