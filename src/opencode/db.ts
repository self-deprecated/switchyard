// Reading OpenCode's own SQLite database (opencode.db), read-only, while OpenCode writes it: sessions, their messages and
// the parts that carry text, and what a session's latest turn says about itself. What both major versions share is here,
// by the names each gives its tables (`Layout`), with 1.19.5's messages; 2.x's are in v2.ts.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PastReply, ReplyRef } from "../contract.ts";
import { checksIn, stepsOf, type OwnChecks, type Step } from "../checks.ts";
import { databasePath } from "../paths.ts";
import { isRules } from "./rules.ts";
import type { Rule } from "./rules.ts";
import { digestOf, newest as newestWrites, type Write } from "../typed.ts";

export const defaultDataDir = (env: NodeJS.ProcessEnv = process.env) => join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");
export const dbPathFor = (dataDir?: string, env: NodeJS.ProcessEnv = process.env) => dataDir ? join(dataDir, "opencode.db") : env.OPENCODE_DB || join(defaultDataDir(env), "opencode.db");

export type SessionRow = {
  id: string; projectId: string; directory: string; title: string; agent: string | null; permission: Rule[] | null;
  createdAt: number; updatedAt: number; version: string;
  /** Changes whenever anything in the session does: its newest message or part. */
  signature: string;
  /** 2.x: a turn some OpenCode process started and hasn't ended (v2.ts). */
  claimed?: boolean;
};
export type Msg = {
  id: string; role: "user" | "assistant"; parentId: string | null; created: number; completed: number | null;
  finish: string | null; error: string | null; agent: string | null; summary: boolean;
};
export type Part = { id: string; messageId: string; type: string; text: string | null; synthetic: boolean; tool: string | null; status: string | null; input: string | null };
export type Asked = { question: string; options: string[]; multiple: boolean };

/** What a session's messages say: how its latest turn ended, its replies, and an open question if one is running. */
export type View = {
  /** incomplete: the newest step hasn't finished (running, or its process died); idle: a prompt nothing answered. */
  outcome: "completed" | "failed" | "cancelled" | "idle" | "incomplete";
  reply: (ReplyRef & { text: string }) | null;
  replies: PastReply[];
  progress: string | null;
  lastRunAt: string | null;
  wroteAt: string | null;
  /** The question tool waiting on the user in the newest step, as the database shows it. */
  asking: { partId: string; questions: Asked[] } | null;
  /** The agent the session last ran with. */
  agent: string | null;
  /** The user's first message with words of their own, and when they sent it. */
  first: { text: string; at: string } | null;
  /**
   * What a person typed (`WorkItem.typed`, typed.ts): the session's user messages after its first, which OpenCode
   * doesn't say a person typed (a session a program started through OpenCode's server looks the same), so it's never
   * counted. Not known to be at this computer (`desk` false): a plugin's prompt (a todo-continuation's "continue") and
   * `opencode run -s` continuing the session write the same user message, so none of them ends Away (the Skeptic on
   * 3.9 and 3.10: in doubt, not yours).
   */
  writes: Write[];
  /** While a turn is unfinished, the user's message that started it: its checks so far (stage 3.10). */
  going?: string | null;
};

/** `opencode run` gives its sessions exactly these rules: a script's run, not the user's own session. */
const RUN_RULES = JSON.stringify([{ permission: "question", pattern: "*", action: "deny" }, { permission: "plan_enter", pattern: "*", action: "deny" }, { permission: "plan_exit", pattern: "*", action: "deny" }]);
export const isRunSession = (s: Pick<SessionRow, "permission">) => JSON.stringify(s.permission) === RUN_RULES;

/**
 * A folder as OpenCode stores it, as OpenCode reads it back (its toPlatform, core/src/database/path.ts): on Windows it
 * stores `C:/Users/me/proj` and works with `C:\Users\me\proj`, which the plugin and the policy see.
 */
export const fromStorage = (p: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" && /^([A-Za-z]:\/|\/\/)/.test(p) ? p.replaceAll("/", "\\") : p;

/** The tables sessions are in. 2.x keeps 1.x's beside its own, no longer written, once it has copied them (v2.ts `usesV2`). */
export type Layout = { session: "session" | "session_v2"; message: "message" | "session_message"; part: "part" | "session_part"; /** A part's id. */ partId: string };
export const V1: Layout = { session: "session", message: "message", part: "part", partId: "id" };
export const V2: Layout = { session: "session_v2", message: "session_message", part: "session_part", partId: "message_id || ':' || ordinal" };

export const iso = (ms: number | null | undefined) => typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
export const json = (s: unknown) => { try { return typeof s === "string" ? JSON.parse(s) : null; } catch { return null; } };

/** Opens the database for one read and closes it again; a locked or missing database is an error the caller keeps its last read through. */
export function withDb<T>(path: string, read: (db: DatabaseSync) => T): T {
  if (!existsSync(path)) throw new Error("OpenCode has no database here yet");
  const db = new DatabaseSync(databasePath(path), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=2000"); return read(db); } finally { db.close(); }
}

/** Top-level, unarchived sessions changed since `since`, plus any in `also` (ones a process says it's running). With `only`, those at most: each one's newest message and part take reading every row it has. */
export function sessions(db: DatabaseSync, since: number, also: string[] = [], only: string[] | null = null): SessionRow[] {
  const rows = db.prepare(`SELECT s.id, s.project_id, s.directory, s.title, s.agent, s.permission, s.time_created, s.time_updated, s.version,
      (SELECT max(time_updated) FROM message m WHERE m.session_id = s.id) AS m, (SELECT max(time_updated) FROM part p WHERE p.session_id = s.id) AS p
    FROM session s WHERE s.parent_id IS NULL AND s.time_archived IS NULL AND (s.time_updated >= ? OR s.id IN (SELECT value FROM json_each(?)))
      AND (? OR s.id IN (SELECT value FROM json_each(?))) ORDER BY s.time_updated DESC`).all(since, JSON.stringify(also), only ? 0 : 1, JSON.stringify(only ?? [])) as any[];
  return rows.map((r) => {
    const permission = json(r.permission);
    return { id: r.id, projectId: r.project_id, directory: fromStorage(r.directory), title: r.title ?? "", agent: r.agent ?? null,
      permission: isRules(permission) ? permission : null, createdAt: r.time_created, updatedAt: r.time_updated, version: r.version ?? "",
      signature: `${r.time_updated}:${r.m ?? 0}:${r.p ?? 0}` };
  });
}

/** The newest row put in each table, to tell the ones put in after it. Null when its rows have no numbers. */
export type Last = Record<"message" | "part", { row: number; id: string } | null>;
export function lastRows(db: DatabaseSync, l: Layout = V1): Last | null {
  const last = (table: string, id: string) => (db.prepare(`SELECT rowid AS row, ${id} AS id FROM ${table} ORDER BY rowid DESC LIMIT 1`).get() as { row: number; id: string } | undefined) ?? null;
  try { return { message: last(l.message, "id"), part: last(l.part, l.partId) }; } catch { return null; }
}
/** The sessions given messages or parts after `last`; null when that can't be told (it's gone, or another database is there now). */
export function writtenAfter(db: DatabaseSync, last: Last, l: Layout = V1): string[] | null {
  const ids = new Set<string>();
  for (const [table, id, row] of [[l.message, "id", last.message], [l.part, l.partId, last.part]] as const) {
    if (!row || (db.prepare(`SELECT ${id} AS id FROM ${table} WHERE rowid = ?`).get(row.row) as { id: string } | undefined)?.id !== row.id) return null;
    for (const r of db.prepare(`SELECT session_id AS id FROM ${table} WHERE rowid > ?`).all(row.row) as { id: string }[]) ids.add(r.id);
  }
  return [...ids];
}

/**
 * For each child session id in `ids` (one with a `parent_id`), its top-level ancestor session id and its own title.
 * Walks `parent_id` upward so nested subagents map back to the root session the user sees.
 */
export function childAncestors(db: DatabaseSync, ids: string[], { session }: Layout = V1): Map<string, { rootId: string; title: string }> {
  const out = new Map<string, { rootId: string; title: string }>();
  if (!ids.length) return out;
  const rows = db.prepare(`WITH RECURSIVE walk(origin, title, cur, parent, depth) AS (
      SELECT id, title, id, parent_id, 0 FROM ${session} WHERE id IN (SELECT value FROM json_each(?)) AND parent_id IS NOT NULL
      UNION ALL
      SELECT w.origin, w.title, s.id, s.parent_id, w.depth + 1 FROM walk w JOIN ${session} s ON s.id = w.parent WHERE w.depth < 32
    ) SELECT origin, title, cur AS root_id FROM walk WHERE parent IS NULL`).all(JSON.stringify(ids)) as any[];
  for (const r of rows) {
    if (typeof r.origin === "string" && typeof r.root_id === "string") {
      out.set(r.origin, { rootId: r.root_id, title: typeof r.title === "string" ? r.title : "" });
    }
  }
  return out;
}

/** A session's rows as last read (at `readAt`), by id: when each was written, and what it said (null: a row the view doesn't use). */
export type Kept = { readAt: number; messages: Map<string, { at: number; row: Msg | null }>; parts: Map<string, { at: number; row: Part | null }> };
export const nothingKept = (): Kept => ({ readAt: 0, messages: new Map(), parts: new Map() });

function msgOf(r: any): Msg | null {
  const d = json(r.data);
  if (d?.role !== "user" && d?.role !== "assistant") return null;
  return { id: r.id, role: d.role, parentId: typeof d.parentID === "string" ? d.parentID : null, created: d.time?.created ?? r.time_created,
    completed: typeof d.time?.completed === "number" ? d.time.completed : null, finish: typeof d.finish === "string" ? d.finish : null,
    error: d.error ? String(d.error.name ?? "Error") : null, agent: typeof d.agent === "string" ? d.agent : null, summary: d.summary === true };
}
const partOf = (r: any): Part | null => r.type !== "text" && r.type !== "tool" ? null
  : { id: r.id, messageId: r.message_id, type: r.type, text: typeof r.text === "string" ? r.text : null, synthetic: !!r.synthetic,
    tool: r.tool ?? null, status: r.status ?? null, input: typeof r.input === "string" ? r.input : null };

// Only what's needed of each part: a tool's output can be megabytes.
const ROWS = {
  message: "SELECT id, time_updated, time_created, data FROM message",
  part: `SELECT id, time_updated, message_id, json_extract(data,'$.type') AS type, json_extract(data,'$.text') AS text,
      json_extract(data,'$.synthetic') AS synthetic, json_extract(data,'$.tool') AS tool, json_extract(data,'$.state.status') AS status,
      CASE WHEN json_extract(data,'$.tool') = 'question' THEN json_extract(data,'$.state.input') END AS input
    FROM part`,
};
/** Keeps a sum of times under 2^53, which node:sqlite can't read past. */
const FOLD = 1_000_000_007;

/**
 * Brings `kept` up to date with one table's rows for a session, reading only what was written since. OpenCode sets
 * time_updated on every write, inside the transaction that writes it, so a later write has the newest row's millisecond
 * or a later one; or, once the clock has been set back past that row, the last read's or a later one. What that misses
 * (a row deleted, the clock just set back, another database put in its place) leaves the number of rows or the sum of
 * their times different from what's kept, and then every row is read again.
 */
function refresh<T>(db: DatabaseSync, table: keyof typeof ROWS, sessionId: string, readAt: number, kept: Map<string, { at: number; row: T | null }>, rowOf: (r: any) => T | null): T[] {
  const read = (since: number) => {
    for (const r of db.prepare(`${ROWS[table]} WHERE session_id = ? AND time_updated >= ?`).all(sessionId, since) as any[]) kept.set(r.id, { at: r.time_updated, row: rowOf(r) });
  };
  let newest = 0;
  for (const k of kept.values()) if (k.at > newest) newest = k.at;
  read(Math.min(newest, readAt));
  if (newest) {
    const now = db.prepare(`SELECT count(*) AS n, sum(time_updated % ${FOLD}) AS times FROM ${table} WHERE session_id = ?`).get(sessionId) as { n: number; times: number | null };
    let times = 0;
    for (const k of kept.values()) times += k.at % FOLD;
    if (now.n !== kept.size || (now.times ?? 0) !== times) { kept.clear(); read(0); }
  }
  return [...kept].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).flatMap(([, k]) => k.row ?? []);
}

/** A session's messages and parts in order; given what an earlier read kept, only the rows written since are read. */
export function messages(db: DatabaseSync, sessionId: string, kept = nothingKept(), now = Date.now()): { messages: Msg[]; parts: Part[] } {
  const read = { messages: refresh(db, "message", sessionId, kept.readAt, kept.messages, msgOf), parts: refresh(db, "part", sessionId, kept.readAt, kept.parts, partOf) };
  kept.readAt = now;
  return read;
}

/** OpenCode's tools that change files: a check run before one of them is stale (stage 3.10). */
const EDITS = ["edit", "write", "patch", "multiedit", "apply_patch"];

/**
 * Tests passed or failed (docs/launch/engine.md §11 stage 3.10): what the turn the user's message `runId` started ran of
 * its checks, from its tool parts in order (`runSteps`): each `bash` that's a check (`checksIn`), with its exit
 * (`state.metadata.exit`, as OpenCode's bash tool records it; one with none, cut off or refused, says nothing), its
 * output (`verdictOf`, read whole and dropped; no other command's is) and the folder it ran in (its `workdir`, from the session's folder), and
 * each edit that completed. Only the kind, the result and the label are kept.
 */
export function runSteps(db: DatabaseSync, sessionId: string, runId: string, own: OwnChecks = {}): Step[] {
  // From the turn's messages to their parts (CROSS JOIN keeps that order): from the session's parts, every tool output
  // in it was loaded to look for its type.
  const rows = db.prepare(`SELECT p.id, json_extract(p.data,'$.tool') AS tool, json_extract(p.data,'$.state.status') AS status,
      CASE WHEN json_extract(p.data,'$.tool') = 'bash' THEN json_extract(p.data,'$.state.input.command') END AS command,
      CASE WHEN json_extract(p.data,'$.tool') = 'bash' THEN json_extract(p.data,'$.state.metadata.exit') END AS exit,
      CASE WHEN json_extract(p.data,'$.tool') = 'bash' THEN json_extract(p.data,'$.state.input.workdir') END AS workdir
    FROM message m CROSS JOIN part p ON p.message_id = m.id
    WHERE m.session_id = ? AND json_extract(m.data,'$.parentID') = ? AND json_extract(p.data,'$.type') = 'tool'
    ORDER BY p.id`).all(sessionId, runId) as any[];
  const home = (db.prepare("SELECT directory FROM session WHERE id = ?").get(sessionId) as { directory?: unknown } | undefined)?.directory;
  const outputOf = db.prepare("SELECT json_extract(data,'$.state.output') AS output FROM part WHERE id = ?");
  return toolSteps(rows, "bash", home, own, (id) => outputOf.get(id) as { output: unknown } | undefined);
}
/** A turn's tool parts, in order, as `Step`s: `shell` is what the version calls the tool that runs commands. */
export function toolSteps(rows: any[], shell: "bash" | "shell", home: unknown, own: OwnChecks, outputOf: (id: string) => { output: unknown } | undefined): Step[] {
  const base = typeof home === "string" && home ? home : null;
  const steps: Step[] = [];
  for (const r of rows) {
    if (EDITS.includes(r.tool) && r.status === "completed") steps.push("edit");
    if (r.tool !== shell || typeof r.command !== "string") continue;
    const ran = checksIn(r.command, own);
    if (!ran || r.status !== "completed" || typeof r.exit !== "number") continue;
    const part = outputOf(r.id);
    if (!part) continue; // Deleted since the rows were read.
    const cwd = typeof r.workdir === "string" && r.workdir ? (base ? resolve(base, r.workdir) : r.workdir) : base;
    steps.push(...stepsOf(ran, r.exit === 0, typeof part.output === "string" ? part.output : "", cwd));
  }
  return steps;
}

/** The user's own words in each message: its text parts, leaving out what OpenCode added itself. */
function textsOf(parts: Part[]): (messageId: string) => string {
  const texts = new Map<string, string>();
  for (const p of parts) {
    if (p.type !== "text" || p.synthetic || !p.text) continue;
    const before = texts.get(p.messageId);
    texts.set(p.messageId, before === undefined ? p.text : `${before}\n${p.text}`);
  }
  return (messageId) => texts.get(messageId) ?? "";
}

/** The user messages in a session that aren't in `known`, with their words: the evidence a message arrived. */
export function newUserMessages(db: DatabaseSync, sessionId: string, known: Set<string>): { id: string; text: string }[] {
  const ofMessage = db.prepare(`${ROWS.part} WHERE message_id = ? ORDER BY id`);
  return [...userMessageIds(db, sessionId)].filter((id) => !known.has(id))
    .map((id) => ({ id, text: textsOf((ofMessage.all(id) as any[]).flatMap((r) => partOf(r) ?? []))(id) }));
}
export function userMessageIds(db: DatabaseSync, sessionId: string): Set<string> {
  return new Set((db.prepare("SELECT id FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'user'").all(sessionId) as any[]).map((r) => r.id));
}

/** Projects OpenCode knows in a git checkout: where new work can start. */
export function projectRoots(db: DatabaseSync): string[] {
  return (db.prepare("SELECT worktree FROM project WHERE vcs = 'git' AND id != 'global'").all() as any[]).map((r) => r.worktree).filter((w) => typeof w === "string" && w !== "/").map((w) => fromStorage(w));
}

export function questionsOf(input: unknown): Asked[] {
  const qs = (typeof input === "string" ? json(input) : input as any)?.questions;
  if (!Array.isArray(qs)) return [];
  return qs.filter((q: any) => typeof q?.question === "string").map((q: any) => ({
    question: q.question.slice(0, 2000),
    options: Array.isArray(q.options) ? q.options.map((o: any) => typeof o === "string" ? o : o?.label).filter((l: unknown) => typeof l === "string") : [],
    multiple: q.multiple === true,
  }));
}

/**
 * A turn is a user message and the assistant messages answering it (one per step, each parented to it). A reply is a
 * turn's last step, finished without error and not handing over to a tool, with text.
 */
export function view(msgs: Msg[], parts: Part[], sessionAgent: string | null = null): View {
  const userText = textsOf(parts), assistantText = (messageId: string) => userText(messageId).trim();
  const assistants = msgs.filter((m) => m.role === "assistant" && !m.summary);
  const lastOfTurn = new Map<string, Msg>();
  for (const m of assistants) if (m.parentId) lastOfTurn.set(m.parentId, m);
  const last = assistants.at(-1) ?? null;
  const newest = msgs.at(-1) ?? null;
  const users = msgs.filter((m) => m.role === "user" && userText(m.id).trim());
  const finals = assistants.filter((m) => m.parentId && lastOfTurn.get(m.parentId) === m && m.completed !== null && !m.error && m.finish !== "tool-calls" && assistantText(m.id));
  const replies: PastReply[] = finals.map((m) => ({ runId: m.parentId, messageId: m.id, at: iso(m.completed)!, text: assistantText(m.id),
    prompt: m.parentId ? userText(m.parentId) || null : null })).reverse();
  let outcome: View["outcome"];
  if (!last || newest?.role === "user") outcome = "idle";
  else if (last.error) outcome = last.error === "MessageAbortedError" ? "cancelled" : "failed";
  else if (last.completed === null) outcome = "incomplete";
  else outcome = "completed";
  const turn = last?.parentId ? assistants.filter((m) => m.parentId === last.parentId) : [];
  const progress = outcome === "incomplete" ? turn.map((m) => assistantText(m.id)).filter(Boolean).at(-1) ?? null : null;
  const question = outcome === "incomplete" && last ? parts.find((p) => p.messageId === last.id && p.tool === "question" && (p.status === "running" || p.status === "pending")) : undefined;
  const questions = question ? questionsOf(question.input) : [];
  const head = replies[0], firstAt = iso(users[0]?.created);
  return {
    outcome, replies, progress,
    reply: head ? { runId: head.runId, messageId: head.messageId, at: head.at, text: head.text } : null,
    lastRunAt: last && outcome !== "incomplete" && outcome !== "idle" ? iso(last.completed ?? last.created) : head?.at ?? null,
    wroteAt: iso(users.at(-1)?.created),
    asking: question && questions.length ? { partId: question.id, questions } : null,
    going: outcome === "incomplete" ? last?.parentId ?? null : null,
    agent: last?.agent ?? [...msgs].reverse().find((m) => m.agent)?.agent ?? sessionAgent,
    first: users[0] && firstAt ? { text: userText(users[0].id), at: firstAt } : null,
    writes: newestWrites(users.slice(1).flatMap((m) => {
      const at = iso(m.created);
      return at ? [{ at, digest: digestOf(userText(m.id)), desk: false }] : [];
    })),
  };
}
