// OpenCode 2.6.4 uses /api and a different history. Only use this for Driver's own server and sessions it
// started. A v1 installation can have experimental v2 tables alongside its real ones, so prefer v1 there.
import type { DatabaseSync } from "node:sqlite";
import { fromStorage, view, type Msg, type Part, type SessionRow } from "./db.ts";

export function v2Only(db: DatabaseSync): boolean {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_v2')").all();
  return tables.length === 1 && tables[0]?.name === "session_v2";
}

export function driverSessions(db: DatabaseSync, since: number, active: string[], started: (id: string) => boolean, only: string | null = null): SessionRow[] {
  const rows = db.prepare(`SELECT id, project_id, directory, title, agent, time_created, time_updated, version,
      (SELECT max(time_updated) FROM session_message WHERE session_id=s.id) AS m,
      (SELECT max(time_updated) FROM session_part WHERE session_id=s.id) AS p
    FROM session_v2 s WHERE parent_id IS NULL AND time_archived IS NULL
      AND (time_updated >= ? OR id IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR id = ?) ORDER BY time_updated DESC`).all(since, JSON.stringify(active), only, only);
  return rows.filter((s) => started(String(s.id))).map((s) => ({
    id: String(s.id), projectId: String(s.project_id), directory: fromStorage(String(s.directory)), title: String(s.title ?? ""),
    agent: typeof s.agent === "string" ? s.agent : null, permission: null, version: String(s.version),
    createdAt: Number(s.time_created), updatedAt: Number(s.time_updated), signature: `v2:${s.time_updated}:${s.m}:${s.p}`,
  }));
}

// A user message carries its own text. Assistant steps follow it in sequence, with text in ordinal order.
// Never turn an interrupted step's partial output into a finished reply.
export function readTurnHistory(db: DatabaseSync, id: string) {
  const msgs: Msg[] = [], parts: Part[] = [];
  let user: string | null = null;
  const rows = db.prepare(`SELECT id, type, time_created, json_extract(data,'$.text') AS text,
    json_extract(data,'$.time.completed') AS completed, json_extract(data,'$.finish') AS finish,
    json_extract(data,'$.error.type') AS error, json_extract(data,'$.agent') AS agent
    FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq`).all(id);
  const text = (messageId: string, value: unknown, ordinal: number) => {
    if (typeof value === "string") parts.push({ id: messageId + ":" + ordinal, messageId, type: "text", text: value,
      synthetic: false, tool: null, status: null, input: null });
  };
  for (const m of rows) {
    const messageId = String(m.id), role = m.type === "user" ? "user" : "assistant";
    if (role === "user") { user = messageId; text(messageId, m.text, 0); }
    msgs.push({ id: messageId, role, parentId: role === "user" ? null : user, created: Number(m.time_created),
      completed: typeof m.completed === "number" ? m.completed : null, finish: typeof m.finish === "string" ? m.finish : null,
      error: m.error === "aborted" ? "MessageAbortedError" : m.error || m.finish === "error" ? "error" : null,
      agent: typeof m.agent === "string" ? m.agent : null, summary: false });
  }
  for (const p of db.prepare(`SELECT message_id, ordinal, json_extract(data,'$.text') AS text
    FROM session_part WHERE session_id=? AND type='text' ORDER BY message_id, ordinal`).all(id)) {
    text(String(p.message_id), p.text, Number(p.ordinal));
  }
  return view(msgs, parts);
}
