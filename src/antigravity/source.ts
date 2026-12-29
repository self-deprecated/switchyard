// Google's Antigravity CLI (`agy`) for the ACP adapter (acp/adapter.ts; measured on 1.6.3 and 1.6.4). It keeps its conversations
// under `~/.gemini/antigravity-cli`: `conversation_summaries.db` lists them (title, folder, state), each has a database in
// `conversations/<id>.db`, whose steps are Antigravity's own protobuf and aren't read, and a plain transcript
// (antigravity/session.ts). The Antigravity app and IDE keep theirs elsewhere, and `agy` can't continue those.
//
// Open: the `agy` that has a conversation open (a terminal, an editor's `agy acp`, its shared server) holds its lock,
// `presence/<id>.lock`. SQLite's `<id>.db-wal` says so too, but only while the database is in use: 1.6.4 closes one left
// alone for about a minute, with its terminal still open. `agy acp` loads an open conversation without complaint, which
// would split it, so one is only ever sent to through the server that has it open (server.ts). Reading a conversation's
// database while nothing has it open would leave that file behind, so it's only opened when the file is there.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeMode } from "../policy.ts";
import { promptText, type Found, type Reach, type Source, type Which } from "../acp/adapter.ts";
import type { Settings } from "../acp/turn.ts";
import { agentProcesses, readAnew, type Listed, type Proc, type ProcessList } from "../acp/processes.ts";
import { iso, JsonLines } from "../acp/session.ts";
import type { OwnChecks } from "../checks.ts";
import { digestOf, newest, type Write } from "../typed.ts";
import { statOf, stampOf, unchanged, type Stamp } from "../work.ts";
import { accessIn, accessOf, FULL, heldTo, joins, levelOf, recorded } from "./access.ts";
import { call, heldBy, holdersOf, lastAsk, loaded, lockedOf, servers, showing, type Answer, type Loaded, type Server } from "./server.ts";
import { AntigravitySession, PLAN, userWords } from "./session.ts";

export const antigravityDir = (home = homedir()) => join(home, ".gemini", "antigravity-cli");
/** A process that's Antigravity's CLI: `agy …`, however it was started. */
export const isAntigravity = (args: string[]) => /(?:^|[/\\])\.?agy(?:-wrapped|\.exe)?$/i.test(args[0] ?? "");

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A step waiting on the user, in `steps.status`. */
const WAITING = 9;
const RUNNING = "CASCADE_RUN_STATUS_RUNNING";
const IDLE = "CASCADE_RUN_STATUS_IDLE";
/** An `agy` started on another data folder, as T3 Code starts its own: it has none of these conversations. */
const elsewhere = (args: string[]) => args.some((a) => /^--?(?:gemini-dir|app[-_]data[-_]dir)(?:=|$)/.test(a));
const ACK = { type: "ack" }, EXCEEDS = { type: "error", error: "exceeds" };
const NONE: Write[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Row = { id: string; title: string; folders: string; changed: string; status: string; steps: number; parent: string; waits: number };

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
  readonly readsChecks = true;
  readonly marksTyped = true;
  checks: OwnChecks = {};

  constructor(opts: { dir?: string; command?: string[]; processes?: ProcessList | ((match: (args: string[]) => boolean) => Listed) } = {}) {
    this.dir = resolve(opts.dir ?? antigravityDir());
    this.command = opts.command ?? ["agy", "acp"];
    this.procs = opts.processes ?? agentProcesses([isAntigravity]);
    if ("begin" in this.procs) this.listing = this.procs as ProcessList;
  }
  env(): NodeJS.ProcessEnv { return { ...process.env }; }
  private logs(id: string) { return join(this.dir, "brain", id, ".system_generated", "logs"); }
  private wal(id: string) { return existsSync(join(this.dir, "conversations", `${id}.db-wal`)); }
  /** Those whose lock was held when last looked at, which is anew at each look at the sessions. */
  private locked = new Set<string>();
  private held(id: string) { return this.locked.has(id) || this.wal(id); }
  private lockedNow(ids: string[]): Set<string> {
    return ids.length ? lockedOf(this.dir, ids, process.platform === "linux" ? this.procs(isAntigravity).procs.map((p) => p.pid) : []) : new Set();
  }
  dirs(): string[] { return [this.dir, join(this.dir, "conversations"), join(this.dir, "daemon"), ...[...this.readers.keys()].map((id) => this.logs(id))]; }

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
      // Measured on 1.6.4; one without it says so only in the conversation's own database.
      const waits = db.prepare("SELECT 1 FROM pragma_table_info('conversation_summaries') WHERE name = 'has_waiting_steps'").get() ? "has_waiting_steps" : "0";
      const sql = `SELECT conversation_id id, title, workspace_uris folders, last_modified_time changed, status, step_count steps,
        parent_conversation_id parent, ${waits} waits FROM conversation_summaries`;
      return (id === undefined ? db.prepare(sql).all() : db.prepare(`${sql} WHERE conversation_id = ?`).all(id)) as Row[];
    } finally { db.close(); }
  }
  /** Whether the newest step waits on the user: by its own database while that's in use, which is ahead of the list. */
  private waiting({ id, waits }: Row): boolean {
    if (!this.wal(id)) return !!waits && this.locked.has(id);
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
    if (!s) { s = new AntigravitySession(join(this.logs(row.id), "transcript.jsonl"), this.checks, cwd); if (purpose !== "setup") this.readers.set(row.id, s); }
    s.read((last) => row.status !== RUNNING && row.steps > last + 1);
    const session = s, waiting = s.waiting(() => this.waiting(row));
    return { id: row.id, cwd, sessionDir: join(this.dir, "brain", row.id), title: row.title.trim() || null, createdAt: s.startedAt,
      mtimeMs: Math.max(time(row.changed), s.mtimeMs), projection: s.projection, started: s.userCount > 0,
      question: waiting?.text ?? null, waiting, writes: this.typed.get(row.id) ?? NONE, checksOf: (run) => session.checksOf(run), latest: s.latest, userCount: s.userCount, says: (w, after) => session.says(w, after) };
  }

  sessions(sinceMs: number, also: Set<string>, { look, only }: Which = {}): Found[] {
    const rows = this.rows(), out: Found[] = [];
    this.readTyped();
    // Off Linux each lock is tried by itself, so only those of conversations recent enough to be listed anyway.
    this.locked = this.lockedNow(rows.filter((r) => uuid.test(r.id) && (!only || r.id === only) && (process.platform === "linux" || also.has(r.id) || time(r.changed) >= sinceMs)).map((r) => r.id));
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
    if (!row) return null;
    this.readTyped();
    if (this.lockedNow([row.id]).size) this.locked.add(row.id); else this.locked.delete(row.id);
    return this.one(row, sinceMs, also, true, true);
  }
  /** A conversation, if it's to be listed. `keep`: what it gave is remembered, for a `look`. */
  private one(row: Row, sinceMs: number, also: Set<string>, look: boolean, keep: boolean): Found | null {
    const held = uuid.test(row.id) && this.held(row.id);
    if (time(row.changed) < sinceMs && !also.has(row.id) && !held) return null;
    const said = JSON.stringify(row), stamp = stampOf(statOf(join(this.logs(row.id), "transcript.jsonl"))), was = this.last.get(row.id);
    // While it's open, what it waits on is in its own database, which is asked each time; and once more when it closes.
    // What's typed is in a file of its own, whose lists are replaced as they grow.
    if (look && !held && was?.row === said && !was.found?.question && unchanged(was.stamp, stamp) && (!was.found || was.found.writes === (this.typed.get(row.id) ?? NONE))) return was.found;
    const found = this.read(row);
    if (keep) { if (this.readers.get(row.id)?.whole) this.last.set(row.id, { row: said, stamp, found }); else this.last.delete(row.id); }
    return found;
  }
  find(id: string, purpose?: "setup"): Found | null {
    const row = uuid.test(id) ? this.rows(purpose === "setup").find((r) => r.id === id) : undefined;
    return row ? this.read(row, purpose) : null;
  }
  asks(found: Found): boolean { return this.wal(found.id) && !this.locked.has(found.id); }
  open(found: Found[]): Set<string> {
    const held = found.filter((f) => this.held(f.id));
    // A crash can leave the database's file behind: it only counts while some `agy` runs.
    const { procs, failed } = held.length ? this.procs(isAntigravity) : { procs: [], failed: false }, ids = held.map((f) => f.id);
    this.unsure = new Set(failed && !procs.length ? ids.filter((id) => !this.locked.has(id)) : []);
    this.holders = new Set(process.platform === "linux" ? procs.map((p) => p.pid) : []);
    return new Set(procs.length ? ids : ids.filter((id) => this.locked.has(id)));
  }

  /** The conversations open in an `agy` whose server can be found: what each is doing, and the question it asks. */
  live(found: Found[]): Map<string, Reach> {
    const out = new Map<string, Reach>(), all = servers(this.dir);
    if (!all.length) return out;
    // Elsewhere than on Linux, which of them has it open is only looked up for a send (`owner`).
    const held = process.platform === "linux" ? all.map((s) => [s, heldBy(this.dir, s.pid)] as const) : null;
    const running = new Set(this.known.filter((r) => r.status === RUNNING).map((r) => r.id));
    for (const f of found) {
      if (!this.held(f.id)) continue;
      const server = held ? held.find(([, ids]) => ids.has(f.id))?.[0] : all[0];
      if (server) out.set(f.id, { pid: server.pid, status: f.waiting ? "waiting" : running.has(f.id) && f.projection.unanswered ? "busy" : "idle",
        questions: f.waiting?.ask ? [f.waiting.ask] : [], talk: (request, timeoutMs) => this.talk(f, request, timeoutMs) });
    }
    return out;
  }
  reachHint(): string | null {
    if (process.platform !== "linux") return "Updating Antigravity's CLI, then restarting it there, lets 10 & 2 reach it.";
    let set: unknown;
    try { set = JSON.parse(readFileSync(join(this.dir, "settings.json"), "utf8"))?.sharedServer; } catch { /* as if unset */ }
    return `${set === "auto-start" ? "Restarting" : "Setting Shared Server to auto-start in its /config, then restarting"} Antigravity there lets 10 & 2 reach it.`;
  }

  /**
   * The server of the one `agy` that has a conversation open, looked up anew, with what it says of it; null when that
   * can't be proven. Linux and macOS say which process has the conversation's lock open. Windows doesn't without a
   * program of its own, so there every `agy` that runs must be a server that answers, and only one may have it loaded.
   */
  private async owner(id: string, timeoutMs: number): Promise<{ server: Server; now: Loaded; procs: Proc[] } | null> {
    let found = servers(this.dir);
    if (this.listing) await this.listing.begin(); else readAnew();
    const { procs, failed } = this.procs(isAntigravity), others = procs.filter((p) => !elsewhere(p.args));
    if (failed) return null;
    if (process.platform === "darwin") {
      const pids = await holdersOf(this.dir, id);
      found = pids?.length === 1 ? found.filter((s) => s.pid === pids[0]) : [];
    } else if (process.platform === "linux") {
      const holders = [...new Set([...others, ...found].map((p) => p.pid))].filter((pid) => heldBy(this.dir, pid).has(id));
      found = holders.length === 1 ? found.filter((s) => s.pid === holders[0]) : [];
    } else if (others.some((p) => !found.some((s) => s.pid === p.pid))) return null;
    const all = await Promise.all(found.map(async (server) => ({ server, has: await loaded(server, timeoutMs) })));
    if (all.some((a) => !a.has)) return null;
    const having = all.flatMap(({ server, has }) => has!.has(id) ? [{ server, now: has!.get(id)! }] : []);
    return having.length === 1 ? { ...having[0]!, procs: others } : null;
  }

  /**
   * The access of the terminals that show this conversation, beside what's recorded: their settings file's, and what they
   * were started with. One that skips permissions approves whatever the conversation it shows asks for, whoever began it.
   * A terminal of its own is the process that has it open. Which on the shared server show it, their logs say on Linux;
   * elsewhere any in its folder may, and there one that skips permissions records that with whatever is typed in it, so
   * it only counts when it has started since the last words (`since`).
   */
  private terminal(f: Found, server: Server, procs: Proc[], since: number): number {
    let folder = f.cwd;
    try { folder = realpathSync(f.cwd); } catch { /* gone: as it was */ }
    const levels = procs.filter((p) => p.pid === server.pid || !/ (?:server|acp|remote-control)(?: |$)/.test(p.args.join(" "))).map((p) => {
      const most = accessOf(p.args, p.cwd);
      if (!most || p.pid === server.pid) return most;
      if (process.platform === "linux") return showing(this.dir, p.pid, f.id) ? most : 0;
      return (p.cwd === null || p.cwd === folder || p.cwd === f.cwd) && (most < FULL || p.startMs >= since) ? most : 0;
    });
    return Math.max(accessIn(join(this.dir, "settings.json")), ...levels);
  }

  /**
   * The user's words, their answer or a stop to an open conversation, as `talk` (pi/bridge.ts) answers for an extension.
   * A permission is never answered: words sent while one is asked wait behind it (measured), and an answer only goes to
   * the step that asked the question, which takes one once.
   */
  private async talk(f: Found, asked: { type: string; [k: string]: unknown }, timeoutMs: number): Promise<any | "unreachable" | "silent"> {
    const { id } = f, owner = await this.owner(id, timeoutMs), session = this.readers.get(id);
    if (!owner || !session) return "unreachable";
    const until = Date.now() + timeoutMs, left = () => until - Date.now();
    const { server, now, procs } = owner, taken = (a: Answer, error: string) => typeof a === "object" ? ACK : a === "refused" ? { type: "error", error } : a;
    session.read();
    if (asked.type === "abort") {
      if (now.status === IDLE) return { type: "error", error: "idle" };
      const r = taken(await call(server, "CancelCascadeInvocation", { cascadeId: id }, left()), "refused");
      if (r !== ACK) return r;
      // It's answered before the turn has ended, and the same when nothing was running.
      for (; left() > 0; await sleep(100)) if ((await loaded(server, left()))?.get(id)?.status === IDLE) return r;
      return "silent";
    }
    const waiting = session.waiting(() => !!now.waitingSteps.length), step = now.waitingSteps.find((w) => waiting && w.stepIndex > waiting.step && w.stepIndex <= waiting.step + waiting.calls && w.questions);
    const q = waiting?.ask && step?.questions?.length === 1 ? step.questions[0]! : null;
    if (asked.type === "answer" && (!q || waiting!.id !== asked.questionId || q.question !== waiting!.ask!.title)) return { type: "error", error: "answered" };
    if (asked.type !== "answer" && now.waitingSteps.length) return { type: "error", error: "waiting" };
    // `maxRuntimeMode`, as an index (acp/adapter.ts). What a conversation runs with is in the user's last message there.
    const most = typeof asked.most === "number" ? asked.most : 0, last = await lastAsk(server, id, now, left()), has = last && recorded(last.input);
    if (!last || !has) return EXCEEDS;
    const terminal = this.terminal(f, server, procs, last.at);
    if (asked.type === "answer") {
      // The turn that asked goes on with what it has.
      if (levelOf(has, terminal) > most) return EXCEEDS;
      const option = q!.options.find((o) => o.text === asked.value);
      return taken(await call(server, "HandleCascadeUserInteraction", { cascadeId: id, interaction: { trajectoryId: now.trajectoryId, stepIndex: step!.stepIndex,
        askQuestion: { responses: [{ ...q, ...(option ? { selectedOptionIds: [option.id] } : { writeInResponse: String(asked.value) }) }] } } }, left()), "answered");
    }
    const cascadeConfig = terminal >= FULL && most < FULL ? null : heldTo(has, most);
    if (!cascadeConfig) return EXCEEDS;
    // Plan mode is only in the words.
    const text = session.planning ? PLAN + String(asked.text) : promptText(String(asked.text)), before = session.userCount;
    const r = taken(await call(server, "SendUserCascadeMessage", { cascadeId: id, items: [{ text }], clientMessageId: randomUUID(), cascadeConfig, ...(last.input.userAgentSpec ? { customAgentSpec: last.input.userAgentSpec } : {}),
      ...(now.status !== IDLE && joins(has, most) ? {} : { deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE" }) }, left()), "refused");
    // A running turn takes them at its next step, or once it's over. An idle one starts at once and writes them down,
    // unless a hook of the user's turned them away.
    if (r !== ACK || now.status !== IDLE) return r;
    for (; left() > 0; await sleep(100)) { session.read(); if (session.says(String(asked.text), before)) return r; }
    return "silent";
  }

  /**
   * What was typed in Antigravity's terminal, by conversation: it keeps that apart, in `history.jsonl`, with none of what
   * came through its server, `agy -p` or `agy acp` (measured on 1.6.4).
   */
  private readonly typed = new Map<string, Write[]>();
  private history?: JsonLines;
  private readTyped(): void {
    const { records, reset } = (this.history ??= new JsonLines(join(this.dir, "history.jsonl"))).read();
    if (reset) this.typed.clear();
    for (const r of records) {
      const at = iso(r?.timestamp), words = typeof r?.display === "string" ? r.display : "";
      // Its other commands ("/config") are no message.
      if (!at || typeof r.conversationId !== "string" || (r.type !== undefined && !words.startsWith(PLAN))) continue;
      this.typed.set(r.conversationId, newest([...this.typed.get(r.conversationId) ?? NONE, { at, digest: digestOf(userWords(words)), desk: true }]));
    }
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
