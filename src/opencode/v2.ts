// Reading OpenCode 2's history (measured on 2.6.7; its tables are the same in 2.7.0's source): sessions in `session_v2`,
// their messages in `session_message` in order of `seq`, and what an assistant's step said or ran in `session_part`.
import type { DatabaseSync } from "node:sqlite";
import type { OwnChecks, Step } from "../checks.ts";
import { fromStorage, json, toolSteps, view, type Msg, type Part, type SessionRow } from "./db.ts";
import { rulesOf } from "./rules.ts";

const tables = (db: DatabaseSync) => new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_v2')").all() as { name: string }[]).map((t) => t.name));

/**
 * Whether this database's sessions are 2.x's. An update from 1.x copies them into `session_v2` and leaves `session` as it
 * was, so having both says nothing: the one with the newest session is the one in use (the copies keep their times, so
 * just after an update it's 2.x). Someone who went back to 1.x is on 1.x again with their next message there.
 */
export function usesV2(db: DatabaseSync): boolean {
  const have = tables(db);
  if (!have.has("session_v2") || !have.has("session")) return have.has("session_v2");
  const newest = (table: string) => (db.prepare(`SELECT max(time_updated) AS at FROM ${table}`).get() as { at: number | null }).at ?? 0;
  return newest("session_v2") >= newest("session");
}

/** As db.ts `sessions`, less /btw side threads, which OpenCode lists only with the session they're beside. */
export function sessionsV2(db: DatabaseSync, since: number, also: string[] = [], only: string[] | null = null): SessionRow[] {
  const rows = db.prepare(`SELECT id, project_id, directory, title, agent, permission, time_created, time_updated, version, time_suspended,
      (SELECT max(time_updated) FROM session_message WHERE session_id = s.id) AS m, (SELECT max(time_updated) FROM session_part WHERE session_id = s.id) AS p
    FROM session_v2 s WHERE parent_id IS NULL AND time_archived IS NULL AND (time_updated >= ? OR id IN (SELECT value FROM json_each(?)))
      AND json_extract(metadata, '$."$opencode_experimental_side"') IS NOT 1
      AND (? OR id IN (SELECT value FROM json_each(?))) ORDER BY time_updated DESC`).all(since, JSON.stringify(also), only ? 0 : 1, JSON.stringify(only ?? [])) as any[];
  return rows.map((s) => ({
    id: s.id, projectId: s.project_id, directory: fromStorage(s.directory), title: s.title ?? "", agent: s.agent ?? null,
    permission: rulesOf(json(s.permission)), version: s.version ?? "", createdAt: s.time_created, updatedAt: s.time_updated,
    signature: `v2:${s.time_updated}:${s.m ?? 0}:${s.p ?? 0}`, claimed: s.time_suspended !== null,
  }));
}

/**
 * Whether OpenCode would go on with a turn by itself as its background service starts: it takes every turn begun and not
 * ended for one whose process died (its session/execution/restart.ts; measured). One may still be running, in a private
 * server (`opencode run`), and would then run twice.
 */
export function unfinished(db: DatabaseSync): boolean {
  const doorbell = db.prepare("SELECT 1 FROM pragma_table_info('session_v2') WHERE name = 'doorbell'").get() ? " OR doorbell = 1" : "";
  return !!db.prepare(`SELECT 1 FROM session_v2 WHERE time_suspended IS NOT NULL${doorbell} LIMIT 1`).get();
}

// A user message carries its own text. Assistant steps follow it in sequence, with text in ordinal order.
// Never turn an interrupted step's partial output into a finished reply.
export function readTurnHistory(db: DatabaseSync, id: string, agent: string | null = null) {
  const msgs: Msg[] = [], parts: Part[] = [];
  let user: string | null = null;
  const rows = db.prepare(`SELECT id, type, time_created, json_extract(data,'$.text') AS text,
    json_extract(data,'$.time.completed') AS completed, json_extract(data,'$.finish') AS finish,
    json_extract(data,'$.error.type') AS error, json_extract(data,'$.agent') AS agent
    FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq`).all(id);
  const add = (messageId: string, ordinal: number, part: Partial<Part>) => {
    parts.push({ id: messageId + ":" + ordinal, messageId, type: "text", text: null, synthetic: false, tool: null, status: null, input: null, ...part });
  };
  for (const m of rows) {
    const messageId = String(m.id), role = m.type === "user" ? "user" : "assistant";
    if (role === "user") { user = messageId; if (typeof m.text === "string") add(messageId, 0, { text: m.text }); }
    msgs.push({ id: messageId, role, parentId: role === "user" ? null : user, created: Number(m.time_created),
      completed: typeof m.completed === "number" ? m.completed : null, finish: typeof m.finish === "string" ? m.finish : null,
      error: m.error === "aborted" ? "MessageAbortedError" : m.error || m.finish === "error" ? "error" : null,
      agent: typeof m.agent === "string" ? m.agent : null, summary: false });
  }
  for (const p of db.prepare(`SELECT message_id, ordinal, type, json_extract(data,'$.text') AS text, json_extract(data,'$.state.status') AS status,
      CASE WHEN type = 'tool' THEN json_extract(data,'$.state.input') END AS input
    FROM session_part WHERE session_id=? AND (type='text' OR (type='tool' AND json_extract(data,'$.name')='question')) ORDER BY message_id, ordinal`).all(id)) {
    if (p.type === "tool") add(String(p.message_id), Number(p.ordinal), { type: "tool", tool: "question", status: p.status as string | null, input: typeof p.input === "string" ? p.input : null });
    else if (typeof p.text === "string") add(String(p.message_id), Number(p.ordinal), { text: p.text });
  }
  return view(msgs, parts, agent);
}

/** As db.ts `runSteps`: the tools of the assistant's steps between the user's message `runId` and their next. */
export function runStepsV2(db: DatabaseSync, sessionId: string, runId: string, own: OwnChecks = {}): Step[] {
  const rows = db.prepare(`SELECT p.message_id || ':' || p.ordinal AS id, json_extract(p.data,'$.name') AS tool, json_extract(p.data,'$.state.status') AS status,
      CASE WHEN json_extract(p.data,'$.name') = 'shell' THEN json_extract(p.data,'$.state.input.command') END AS command,
      CASE WHEN json_extract(p.data,'$.name') = 'shell' THEN json_extract(p.data,'$.state.metadata.exit') END AS exit,
      CASE WHEN json_extract(p.data,'$.name') = 'shell' THEN json_extract(p.data,'$.state.input.workdir') END AS workdir
    FROM session_message m CROSS JOIN session_part p ON p.session_id = m.session_id AND p.message_id = m.id
    WHERE m.session_id = ?1 AND m.type = 'assistant' AND p.type = 'tool'
      AND m.seq > (SELECT seq FROM session_message WHERE id = ?2 AND session_id = ?1)
      AND m.seq < coalesce((SELECT min(seq) FROM session_message WHERE session_id = ?1 AND type = 'user' AND seq > (SELECT seq FROM session_message WHERE id = ?2)), 1e18)
    ORDER BY m.seq, p.ordinal`).all(sessionId, runId) as any[];
  const home = (db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(sessionId) as { directory?: unknown } | undefined)?.directory;
  const contentOf = db.prepare("SELECT json_extract(data,'$.state.content') AS content FROM session_part WHERE session_id = ? AND message_id = ? AND ordinal = ?");
  return toolSteps(rows, "shell", home, own, (id) => {
    const [message, ordinal] = id.split(":"), part = contentOf.get(sessionId, message!, Number(ordinal)) as { content: unknown } | undefined;
    if (!part) return undefined;
    const content = json(part.content);
    return { output: Array.isArray(content) ? content.map((c) => typeof c?.text === "string" ? c.text : "").join("\n") : "" };
  });
}
