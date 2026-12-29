// VS Code's Copilot sessions while no window (or `code agent host`) has them: which there are from its agent host's own
// database (undocumented; the layout is the same from 1.148 to 1.152 Insiders, and another one lists nothing), and what
// was said from the Copilot runtime's transcripts, which it shares with Copilot CLI (copilot/session.ts). So Copilot CLI's
// ACP mode can go on with one (acp/adapter.ts), and VS Code reads the new turns when it opens (measured on 1.151.1 with
// CLI 1.0.129). Its own agent host can't, started by itself: only a window gives it the user's GitHub sign-in.
//
// The runtime locks a session it has loaded, and VS Code asks before it sends to one that something else has locked, so
// neither writes beside the other.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Found, Source, Which } from "../acp/adapter.ts";
import { JsonLines } from "../acp/session.ts";
import type { Settings } from "../acp/turn.ts";
import type { OwnChecks } from "../checks.ts";
import { which } from "../command.ts";
import type { Checks } from "../contract.ts";
import { CopilotSource } from "../copilot/source.ts";
import { databasePath } from "../paths.ts";
import type { RuntimeMode } from "../policy.ts";
import { digestOf, newest, type Write } from "../typed.ts";
import { stampOf, statOf, unchanged, type Stamp } from "../work.ts";
import { chatIdOf } from "./chat.ts";
import { checksOf, exited, type Ran } from "./checks.ts";
import { userDataDirs } from "./host.ts";

/** The databases of this user's VS Code, and of the server it runs here for a window on another computer (or `code agent host`). */
export const storePaths = (home = homedir()): string[] => [...userDataDirs(process.env, process.platform, home), ...[".vscode-server", ".vscode-server-insiders"].map((n) => join(home, n, "data"))]
  .map((dir) => join(dir, "User", "globalStorage", "agent-host.db"));

/** One chat VS Code keeps: `id` as the adapter has it while it's open, `sdk` the runtime's own. */
export type Kept = { id: string; sdk: string; title: string | null; project: string | null; createdAt: string | null; modifiedAt: number; model: string | null };

const QUERY = `SELECT s.session_uri AS session, s.start_time AS started, s.modified_time AS modified, s.payload, c.chat_uri AS chat, c.provider_data AS backing, c.origin, c.metadata, k.default_chat_uri AS main
  FROM sessions_v2 s JOIN session_chat_catalogs k ON k.session_uri = s.session_uri JOIN chats_v2 c ON c.owner_session_uri = s.session_uri
  WHERE s.provider = 'copilotcli' AND s.external = 0 AND s.is_chat_backing = 0 AND s.payload_version = 2 AND c.tombstoned = 0 AND c.archived = 0`;
const json = (v: unknown): any => { try { return JSON.parse(String(v)) ?? {}; } catch { return {}; } };
/**
 * Read only, and leaving nothing in VS Code's folder: SQLite makes its two side files even to read a database that has
 * none, as one VS Code closed has, unless it's told that nobody is writing it (`immutable`).
 */
function open(path: string): DatabaseSync {
  if (!existsSync(`${path}-wal`)) try {
    const url = pathToFileURL(path);
    url.search = "?immutable=1";
    return new DatabaseSync(url, { readOnly: true });
  } catch { /* a Node before 22.15 takes no address */ }
  return new DatabaseSync(databasePath(path), { readOnly: true });
}
export function readStore(path: string): Kept[] {
  const db = open(path);
  try {
    db.exec("PRAGMA busy_timeout=2000");
    return (db.prepare(QUERY).all() as any[]).flatMap((r): Kept[] => {
      const { data = {} } = json(r.payload), { data: chat = {} } = json(r.metadata), backing = json(r.backing), main = r.chat === r.main;
      const id = main ? /^copilotcli:\/([A-Za-z0-9._~-]{1,200})$/.exec(r.session)?.[1] : chatIdOf(r.chat);
      if (!id || data.isArchived !== false || typeof backing.sdkSessionId !== "string" || (chat.interactivity ?? "full") !== "full" || (chat.provider ?? "copilotcli") !== "copilotcli") return [];
      if (!main && !["user", "fork", "sideChat"].includes(json(r.origin).kind)) return [];
      let project: string | null = null;
      try { project = fileURLToPath(data.project?.uri); } catch { /* none, or not on this computer */ }
      const title = (main ? data.summary : null) ?? chat.summary;
      return [{ id, sdk: backing.sdkSessionId, title: typeof title === "string" && title.trim() ? title.trim() : null, project, createdAt: main ? new Date(r.started).toISOString() : null, modifiedAt: r.modified, model: typeof backing.model?.id === "string" ? backing.model.id : null }];
    });
  } finally { db.close(); }
}

/** What `CopilotSession` leaves out of a transcript: each turn's finished tool calls, and the messages the user wrote. */
class Turns {
  private readonly lines: JsonLines;
  private readonly started = new Map<string, { tool: string; command: unknown }>();
  turns: { id: string; calls: Ran[] }[] = [];
  writes: Write[] = [];
  constructor(dir: string) { this.lines = new JsonLines(join(dir, "events.jsonl")); }
  read(): this {
    const { records, reset } = this.lines.read();
    if (reset) { this.turns = []; this.writes = []; this.started.clear(); }
    for (const { type, id, timestamp, data: d = {} } of records) {
      if (type === "user.message") {
        if (d.isAutopilotContinuation || (typeof d.source === "string" && d.source !== "user") || typeof d.content !== "string" || !d.content.trim()) continue;
        this.writes = newest([...this.writes, { at: new Date(timestamp).toISOString(), digest: digestOf(d.content), desk: false, ...(this.turns.length ? {} : { first: true }) }]);
        this.turns.push({ id, calls: [] });
      } else if (type === "tool.execution_start") this.started.set(d.toolCallId, { tool: String(d.toolName), command: d.arguments?.command });
      else if (type === "tool.execution_complete") {
        const call = this.started.get(d.toolCallId), said = exited(typeof d.result?.content === "string" ? d.result.content : "");
        this.started.delete(d.toolCallId);
        // One that was refused or failed to run changed nothing, and has no exit code.
        if (call && d.success === true) this.turns.at(-1)?.calls.push({ ...call, output: said.output, exit: typeof d.shellExecution?.exitCode === "number" ? d.shellExecution.exitCode : said.exit });
      }
    }
    return this;
  }
}

export class ClosedSource implements Source {
  readonly agent = "vscode" as const;
  readonly name = "VS Code";
  readonly command: string[];
  readonly worktrees: string;
  private readonly cli: CopilotSource;
  private readonly stores: string[];
  private readonly elsewhere: () => Set<string>;
  private readonly log: (m: string) => void;
  private readonly read = new Map<string, { stamp: Stamp; kept: Kept[] }>();
  private all = new Map<string, Kept>();
  private readonly turns = new Map<string, Turns>();
  private installed: { at: number; is: boolean } | null = null;

  /** `elsewhere`: the sessions a window has, which are read and sent to there. */
  constructor(opts: { stores: string[]; elsewhere: () => Set<string>; log: (m: string) => void; dir?: string; command?: string[] }) {
    this.stores = opts.stores; this.elsewhere = opts.elsewhere; this.log = opts.log;
    this.cli = new CopilotSource({ dir: opts.dir, command: opts.command });
    this.command = this.cli.command; this.worktrees = this.cli.worktrees;
  }
  private kept(): Map<string, Kept> {
    let changed = false;
    for (const path of this.stores) {
      const file = statOf(path);
      if (!file) continue;
      const stamp = stampOf(file, statOf(`${path}-wal`));
      let was = this.read.get(path);
      if (!was || !unchanged(was.stamp, stamp)) {
        try { was = { stamp, kept: readStore(path) }; }
        // Another layout, or it's being written: what was last read stands, or nothing does.
        catch (e) { if (!was) this.log(`vscode: couldn't read the sessions of a closed VS Code (${(e as Error).message})`); was = { stamp, kept: was?.kept ?? [] }; }
        this.read.set(path, was); changed = true;
      }
    }
    if (changed) {
      this.all = new Map();
      for (const { kept } of this.read.values()) for (const k of kept) if (!((this.all.get(k.id)?.modifiedAt ?? -1) >= k.modifiedAt)) this.all.set(k.id, k);
      for (const id of this.turns.keys()) if (!this.all.has(id)) this.turns.delete(id);
    }
    return this.all;
  }
  private dirOf(k: Kept) { return join(this.cli.dir, "session-state", k.sdk); }
  private found(k: Kept): Found | null {
    const f = this.cli.find(k.sdk);
    if (!f) return null;
    // Windows writes a drive's letter either way.
    const same = (p: string) => p.replace(/^[A-Z]:/, (d) => d.toLowerCase()), inTree = k.project !== null && same(f.cwd).startsWith(same(`${k.project}.worktrees${sep}`));
    // As VS Code itself has them once it reads the transcript: a turn is named by the message that started it.
    const replies = f.projection.replies.map((r) => ({ ...r, messageId: r.runId ? `${r.runId}:reply` : r.messageId }));
    // Its checks are told by `ranIn`, by the run ids VS Code has for them.
    return { ...f, checksOf: undefined, latest: null, id: k.id, loadAs: k.sdk, ...(inTree ? { root: k.project! } : {}), title: k.title, createdAt: k.createdAt ?? f.createdAt, projection: { ...f.projection, replies } };
  }
  sessions(sinceMs: number, also: Set<string>, { only }: Which = {}): Found[] {
    const live = this.elsewhere();
    return [...this.kept().values()].flatMap((k) => {
      if ((only && k.id !== only) || (live.has(k.id) && !also.has(k.id))) return [];
      if (!also.has(k.id) && !(Math.max(k.modifiedAt, statOf(join(this.dirOf(k), "events.jsonl"))?.mtimeMs ?? 0) >= sinceMs)) return [];
      return this.found(k) ?? [];
    });
  }
  // Whether a window has it now is for a look at them all.
  again(): null { return null; }
  find(id: string): Found | null { const k = this.kept().get(id); return k ? this.found(k) : null; }
  dirs(): string[] { return this.cli.dirs(); }
  open(found: Found[], own: Set<number>): Set<string> { return this.cli.open(found, own); }
  get holders(): Set<number> { return this.cli.holders; }
  launch(runtime: RuntimeMode, plan: boolean): Settings { return this.cli.launch(runtime, plan); }
  allowed(ceiling: RuntimeMode) { return this.cli.allowed(ceiling); }
  env(): NodeJS.ProcessEnv { return this.cli.env(); }
  exceeds(): string | null {
    const [command = ""] = this.command;
    if (!this.installed || Date.now() - this.installed.at > 5000) this.installed = { at: Date.now(), is: existsSync(command) || which(command) !== null };
    return this.installed.is ? null : "VS Code isn't open on that computer. Open it there, or install GitHub Copilot CLI and sign in to it, to go on with its sessions while it's closed.";
  }
  /** Why no other program can go on with a session: a model of the user's own is known only to a window. */
  refuses(id: string): string | null {
    return this.kept().get(id)?.model?.startsWith("modelsource~") ? "That session uses a model only VS Code has, and VS Code isn't open on that computer. Open it there first." : null;
  }
  private turnsOf(id: string): Turns | null {
    const k = this.kept().get(id);
    if (!k) return null;
    let t = this.turns.get(id);
    if (!t) this.turns.set(id, t = new Turns(this.dirOf(k)));
    return t.read();
  }
  writes(id: string): Write[] { return this.turnsOf(id)?.writes ?? []; }
  /** A turn's checks; with none named, the newest's. */
  ranIn(id: string, runId: string | null, own?: OwnChecks): Checks | undefined {
    const turns = this.turnsOf(id)?.turns ?? [], run = runId ?? turns.at(-1)?.id;
    return run ? checksOf(turns, run, own) : undefined;
  }
}
