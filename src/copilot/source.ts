// GitHub Copilot CLI for the ACP adapter (acp/adapter.ts; measured on 1.0.112). Its sessions are folders under
// `<COPILOT_HOME or ~/.copilot>/session-state/` (copilot/session.ts); one a Copilot has open holds `inuse.<pid>.lock`.
// Its ACP session has a mode (agent, plan, autopilot: autopilot allows every tool by itself) and an `allow_all` option
// (off: it asks before any tool that changes something, which Driver refuses). Copilot has no mode that accepts edits
// without also running commands, so a launch below full access runs with `allow_all` off. A Copilot that runs 10 & 2's
// extension (copilot/extension.ts) can be sent to and have its question answered while it's open (copilot/bridge.ts), and
// so can one started with `--ui-server`, with no extension (copilot/server.ts).
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { RuntimeMode } from "../policy.ts";
import type { Found, Reach, Source, Which } from "../acp/adapter.ts";
import type { OwnChecks } from "../checks.ts";
import { readLive } from "./bridge.ts";
import { copilotExtensionStatus } from "./extension.ts";
import { portIn, talkToServer } from "./server.ts";
import type { Settings } from "../acp/turn.ts";
import { CopilotSession } from "./session.ts";
import { statOf, stampOf, unchanged, type Stamp } from "../work.ts";

export const copilotDir = (env: NodeJS.ProcessEnv = process.env) => env.COPILOT_HOME || join(homedir(), ".copilot");

const MODE = "https://agentclientprotocol.com/protocol/session-modes#";
export const AGENT = `${MODE}agent`, PLAN = `${MODE}plan`, AUTOPILOT = `${MODE}autopilot`;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const ours = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CopilotSource implements Source {
  readonly agent = "copilot" as const;
  readonly name = "Copilot CLI";
  readonly command: string[];
  readonly worktrees = join(".copilot", "worktrees");
  readonly dir: string;
  private readonly readers = new Map<string, CopilotSession>();
  /** What each session gave when `sessions` last read it, and the sizes and times of its folder and files then. */
  private readonly last = new Map<string, { stamp: Stamp; found: Found | null }>();
  /** Those written too long ago to list, by what their folder was when it held no lock. */
  private readonly unlocked = new Map<string, Stamp>();

  /** The port of each open Copilot's own server; null where it's known to have none. */
  private readonly ports = new Map<number, number | null>();

  holders = new Set<number>();
  readonly readsChecks = true;
  readonly marksTyped = true;
  checks: OwnChecks = {};
  private readonly vscode: boolean;

  /** `vscode`: list the sessions VS Code runs too, which are in the same folder; off where VS Code's own adapter does. */
  constructor(opts: { dir?: string; command?: string[]; vscode?: boolean } = {}) {
    this.vscode = opts.vscode ?? true;
    this.dir = resolve(opts.dir ?? copilotDir());
    this.command = opts.command ?? ["copilot", "--acp"];
  }
  env(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (this.dir !== resolve(copilotDir(process.env))) env.COPILOT_HOME = this.dir;
    return env;
  }
  private get state() { return join(this.dir, "session-state"); }
  dirs(): string[] { return [this.dir, this.state, ...[...this.readers.values()].map((r) => r.dir)]; }

  private read(id: string, purpose?: "setup"): (Found & { holders: number[] }) | null {
    const dir = join(this.state, id);
    let s = purpose === "setup" ? new CopilotSession(dir, this.checks) : this.readers.get(id);
    if (!s) { s = new CopilotSession(dir, this.checks); this.readers.set(id, s); }
    s.read();
    if (s.id !== id || !s.cwd || (!this.vscode && s.client === "vscode-agent-host")) return null;
    const session = s;
    return { id, cwd: s.cwd, sessionDir: s.dir, title: s.name, createdAt: s.createdAt, mtimeMs: s.mtimeMs, projection: s.projection, started: s.started,
      question: s.waiting?.text ?? null, waiting: s.waiting, writes: s.writes, checksOf: (run) => session.checksOf(run), latest: s.latest, userCount: s.userCount, says: (w, after) => session.says(w, after), holders: s.holders() };
  }

  sessions(sinceMs: number, also: Set<string>, { look, only }: Which = {}): Found[] {
    let ids: string[];
    try { ids = readdirSync(this.state).filter((d) => uuid.test(d) && (!only || d === only)); } catch { return []; }
    const out: Found[] = [];
    // Added up by hand: with thousands of sessions, `join` takes as long as looking at them.
    const state = this.state + sep;
    for (const id of ids) { const found = this.one(id, state + id, sinceMs, also, !!look, !only); if (found) out.push(found); }
    if (only) return out;
    const there = new Set(ids);
    for (const kept of [this.readers, this.last, this.unlocked]) for (const id of kept.keys()) if (!there.has(id)) kept.delete(id);
    return out;
  }
  // Each session has a folder of its own, whatever the others do.
  again(f: Found, sinceMs: number, also: Set<string>): Found | null { return this.one(f.id, join(this.state, f.id), sinceMs, also, true, true); }
  /** The session in `dir`, if it's to be listed. `keep`: what it gave is remembered, for a `look`. */
  private one(id: string, dir: string, sinceMs: number, also: Set<string>, look: boolean, keep: boolean): Found | null {
    const folder = statOf(dir), events = statOf(`${dir}${sep}events.jsonl`);
    if (!folder) return null;
    // Open now, or written lately (its events, or its lock).
    let recent = also.has(id) || (!!events && Math.max(folder.mtimeMs, events.mtimeMs) >= sinceMs);
    // A lock made or removed changes its folder. One held for longer than that still lists it, read before or not.
    if (!recent) {
      const stamp = stampOf(folder);
      if (look && unchanged(this.unlocked.get(id), stamp)) return null;
      try { recent = readdirSync(dir).some((f) => /^inuse\.\d+\.lock$/.test(f)); } catch { return null; }
      if (!recent && keep) this.unlocked.set(id, stamp);
    }
    if (!recent) return null;
    const stamp = stampOf(folder, events, statOf(`${dir}${sep}workspace.yaml`)), was = this.last.get(id);
    if (look && unchanged(was?.stamp, stamp)) return was!.found;
    const found = this.read(id);
    if (keep) { if (this.readers.get(id)!.whole) this.last.set(id, { stamp, found }); else this.last.delete(id); }
    return found;
  }
  find(id: string, purpose?: "setup"): Found | null { return uuid.test(id) ? this.read(id, purpose) : null; }

  open(found: Found[], own: Set<number>): Set<string> {
    const out = new Set<string>();
    this.holders = new Set();
    for (const f of found) for (const pid of (f as Found & { holders?: number[] }).holders ?? []) {
      if (!own.has(pid) && alive(pid)) { out.add(f.id); this.holders.add(pid); }
    }
    return out;
  }

  live(found: Found[]): Map<string, Reach> {
    const out = new Map<string, Reach>([...readLive(this.dir)].map(([id, l]) => [id, { pid: l.pid, status: l.status, questions: l.questions, socket: l.socket }]));
    const held = new Set<number>();
    for (const f of found) for (const pid of (f as Found & { holders?: number[] }).holders ?? []) {
      if (!ours(pid)) continue;
      held.add(pid);
      const port = out.has(f.id) ? null : this.port(pid);
      // What it's doing and asking is in its file.
      if (port) out.set(f.id, { pid, questions: f.waiting?.ask ? [f.waiting.ask] : [], talk: (request, timeoutMs) => talkToServer(port, f.id, request, timeoutMs) });
    }
    if (found.length > 1) for (const pid of this.ports.keys()) if (!held.has(pid)) this.ports.delete(pid);
    return out;
  }
  private port(pid: number): number | null {
    const kept = this.ports.get(pid);
    if (kept !== undefined) return kept;
    const { port, late } = portIn(this.dir, pid);
    if (port || late) this.ports.set(pid, port);
    return port;
  }
  reachHint(): string | null {
    let state;
    try { state = copilotExtensionStatus(this.dir).state; } catch { return null; }
    if (state === "installed" || state === "outdated") return "Restarting Copilot there, and saying yes if it asks to launch 10 & 2's extension, lets 10 & 2 reach it.";
    if (state === "foreign") return null;
    return "Installing 10 & 2's Copilot extension on this computer, then restarting Copilot, lets 10 & 2 reach it.";
  }

  launch(runtime: RuntimeMode, plan: boolean): Settings {
    return { mode: plan ? PLAN : AGENT, options: { allow_all: runtime === "full-access" ? "on" : "off" } };
  }
  allowed(ceiling: RuntimeMode): { modes: string[]; options: Record<string, string[]> } {
    return ceiling === "full-access" ? { modes: [AGENT, PLAN, AUTOPILOT], options: { allow_all: ["on", "off"] } } : { modes: [AGENT, PLAN], options: { allow_all: ["off"] } };
  }
}
