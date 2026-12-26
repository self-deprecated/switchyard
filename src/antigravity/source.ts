// Google's Antigravity CLI (`agy`) for the ACP adapter (acp/adapter.ts; measured on 1.6.3). It keeps its conversations
// under `~/.gemini/antigravity-cli`: `conversation_summaries.db` lists them (title, folder, state), each has a database in
// `conversations/<id>.db`, whose steps are Antigravity's own protobuf and aren't read, and a plain transcript
// (antigravity/session.ts). The Antigravity app and IDE keep theirs elsewhere, and `agy` can't continue those.
//
// Open: SQLite keeps `<id>.db-wal` while any `agy` has the conversation open (a terminal, an editor's `agy acp`, its shared
// server) and removes it on close. `agy acp` loads an open conversation without complaint, which would split it, so one is
// never sent to. Reading a conversation's database while nothing has it open would leave that file behind, so it's only
// opened when the file is there.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeMode } from "../policy.ts";
import type { Found, Source, Which } from "../acp/adapter.ts";
import type { Settings } from "../acp/turn.ts";
import { agentProcesses, type Listed, type ProcessList } from "../acp/processes.ts";
import { statOf, stampOf, unchanged, type Stamp } from "../work.ts";
import { AntigravitySession } from "./session.ts";

export const antigravityDir = (home = homedir()) => join(home, ".gemini", "antigravity-cli");
/** A process that's Antigravity's CLI: `agy …`, however it was started. */
export const isAntigravity = (args: string[]) => /(?:^|[/\\])\.?agy(?:-wrapped|\.exe)?$/i.test(args[0] ?? "");

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A step waiting on the user, in `steps.status`. */
const WAITING = 9;
const RUNNING = "CASCADE_RUN_STATUS_RUNNING";
type Row = { id: string; title: string; folders: string; changed: string; status: string; steps: number; parent: string };

/** The first folder of a conversation's workspace, as a path. */
export function folderOfUris(json: string): string | null {
  try { const [uri] = JSON.parse(json); return typeof uri === "string" && uri.startsWith("file:") ? fileURLToPath(uri) : null; } catch { return null; }
}
/** Go's time as SQLite keeps it: `2026-12-25 10:46:32.524666373+00:00`. */
const time = (s: string) => Date.parse(s.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1")) || 0;

export class AntigravitySource implements Source {
  readonly agent = "antigravity" as const;
  readonly name = "Antigravity";
  readonly command: string[];
  readonly worktrees = join(".antigravity", "worktrees");
  readonly dir: string;
  private readonly readers = new Map<string, AntigravitySession>();
  /** What each conversation gave when `sessions` last read it, and its row and its transcript's size and time then. */
  private readonly last = new Map<string, { row: string; stamp: Stamp; found: Found | null }>();
  private readonly procs: (match: (args: string[]) => boolean) => Listed;
  readonly listing?: ProcessList;
  /** Left out of the last `open` only because processes couldn't be listed (`Source.unsure`). */
  unsure = new Set<string>();
  holders = new Set<number>();

  constructor(opts: { dir?: string; command?: string[]; processes?: ProcessList | ((match: (args: string[]) => boolean) => Listed) } = {}) {
    this.dir = resolve(opts.dir ?? antigravityDir());
    this.command = opts.command ?? ["agy", "acp"];
    this.procs = opts.processes ?? agentProcesses([isAntigravity]);
    if ("begin" in this.procs) this.listing = this.procs as ProcessList;
  }
  env(): NodeJS.ProcessEnv { return { ...process.env }; }
  private logs(id: string) { return join(this.dir, "brain", id, ".system_generated", "logs"); }
  private wal(id: string) { return existsSync(join(this.dir, "conversations", `${id}.db-wal`)); }
  dirs(): string[] { return [this.dir, join(this.dir, "conversations"), ...[...this.readers.keys()].map((id) => this.logs(id))]; }

  private known: Row[] = [];
  /** Every conversation. `agy` can hold the list locked for a moment as it starts or ends: then it's as last read. */
  private rows(fresh = false): Row[] {
    const path = join(this.dir, "conversation_summaries.db");
    if (!existsSync(path)) return this.known = [];
    try { return this.known = this.query(path); } catch (e) { if (fresh) throw e; return this.known; }
  }
  private query(path: string, id?: string): Row[] {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 200");
      const sql = `SELECT conversation_id id, title, workspace_uris folders, last_modified_time changed, status, step_count steps,
        parent_conversation_id parent FROM conversation_summaries`;
      return (id === undefined ? db.prepare(sql).all() : db.prepare(`${sql} WHERE conversation_id = ?`).all(id)) as Row[];
    } finally { db.close(); }
  }
  /** Whether the newest step waits on the user; asked only while something has the conversation open. */
  private waiting(id: string): boolean {
    if (!this.wal(id)) return false;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(this.dir, "conversations", `${id}.db`), { readOnly: true });
      return (db.prepare("SELECT status FROM steps ORDER BY idx DESC LIMIT 1").get() as { status?: number } | undefined)?.status === WAITING;
    } catch { return false; } finally { db?.close(); }
  }
  private read(row: Row, purpose?: "setup"): Found | null {
    // Its own subagents' conversations aren't the user's.
    if (!uuid.test(row.id) || row.parent) return null;
    const cwd = folderOfUris(row.folders);
    if (!cwd) return null;
    let s = purpose === "setup" ? undefined : this.readers.get(row.id);
    if (!s) { s = new AntigravitySession(join(this.logs(row.id), "transcript.jsonl")); if (purpose !== "setup") this.readers.set(row.id, s); }
    s.read((last) => row.status !== RUNNING && row.steps > last + 1);
    const session = s;
    return { id: row.id, cwd, sessionDir: join(this.dir, "brain", row.id), title: row.title.trim() || null, createdAt: s.startedAt,
      mtimeMs: Math.max(time(row.changed), s.mtimeMs), projection: s.projection, started: s.userCount > 0,
      question: s.pending(() => this.waiting(row.id)), userCount: s.userCount, says: (w, after) => session.says(w, after) };
  }

  sessions(sinceMs: number, also: Set<string>, { look, only }: Which = {}): Found[] {
    const rows = this.rows(), out: Found[] = [];
    for (const row of rows) {
      if (only && row.id !== only) continue;
      const found = this.one(row, sinceMs, also, !!look, !only);
      if (found) out.push(found);
    }
    const known = new Set(rows.map((r) => r.id));
    for (const kept of [this.readers, this.last]) for (const id of kept.keys()) if (!known.has(id)) kept.delete(id);
    return out;
  }
  // Each conversation has a row and a transcript of its own, whatever the others do.
  again(f: Found, sinceMs: number, also: Set<string>): Found | null {
    const path = join(this.dir, "conversation_summaries.db");
    if (!existsSync(path)) return null;
    let row: Row | undefined;
    try { [row] = this.query(path, f.id); } catch { row = this.known.find((r) => r.id === f.id); }
    return row ? this.one(row, sinceMs, also, true, true) : null;
  }
  /** A conversation, if it's to be listed. `keep`: what it gave is remembered, for a `look`. */
  private one(row: Row, sinceMs: number, also: Set<string>, look: boolean, keep: boolean): Found | null {
    const held = uuid.test(row.id) && this.wal(row.id);
    if (time(row.changed) < sinceMs && !also.has(row.id) && !held) return null;
    const said = JSON.stringify(row), stamp = stampOf(statOf(join(this.logs(row.id), "transcript.jsonl"))), was = this.last.get(row.id);
    // While it's open, what it waits on is in its own database, which is asked each time; and once more when it closes.
    if (look && !held && was?.row === said && !was.found?.question && unchanged(was.stamp, stamp)) return was.found;
    const found = this.read(row);
    if (keep) { if (this.readers.get(row.id)?.whole) this.last.set(row.id, { row: said, stamp, found }); else this.last.delete(row.id); }
    return found;
  }
  find(id: string, purpose?: "setup"): Found | null {
    const row = uuid.test(id) ? this.rows(purpose === "setup").find((r) => r.id === id) : undefined;
    return row ? this.read(row, purpose) : null;
  }
  asks(found: Found): boolean { return this.wal(found.id); }
  open(found: Found[]): Set<string> {
    const held = found.filter((f) => this.wal(f.id));
    // A crash can leave the file behind: it only counts while some `agy` runs.
    const { procs, failed } = held.length ? this.procs(isAntigravity) : { procs: [], failed: false }, ids = held.map((f) => f.id);
    this.unsure = new Set(failed && !procs.length ? ids : []);
    this.holders = new Set(process.platform === "linux" ? procs.map((p) => p.pid) : []);
    return new Set(procs.length ? ids : []);
  }

  /**
   * Antigravity's own setting can let every command run unasked, in any mode, and nothing `agy acp` takes narrows it
   * (measured): a run allowed less than that isn't started.
   */
  exceeds(runtime: RuntimeMode): string | null {
    if (runtime === "full-access") return null;
    let set: unknown;
    try { set = JSON.parse(readFileSync(join(this.dir, "settings.json"), "utf8"))?.toolPermission; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; return "Antigravity's settings couldn't be read, so 10 & 2 can't tell what it would run without asking."; }
    if (set === undefined || set === "request-review" || set === "strict" || (set === "proceed-in-sandbox" && runtime === "auto")) return null;
    return "Antigravity is set to run commands without asking, which is more than this work is allowed. Change its tool permission setting on that computer first.";
  }
  launch(runtime: RuntimeMode, plan: boolean): Settings {
    if (plan) return { mode: "plan" };
    // Its "auto" mode is offered only where its sandbox works, so `auto` runs as accept-edits, which always is.
    if (runtime === "full-access") return { mode: "default", args: ["--dangerously-skip-permissions"] };
    return { mode: runtime === "approval-required" ? "default" : "accept-edits" };
  }
  allowed(ceiling: RuntimeMode): { modes: string[]; options: Record<string, string[]> } {
    const modes = ["default", "plan"];
    if (ceiling !== "approval-required") modes.push("accept-edits");
    if (ceiling === "auto" || ceiling === "full-access") modes.push("auto");
    return { modes, options: {} };
  }
}
