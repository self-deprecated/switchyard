// T3 Code's threads while it's closed, from its own database: nothing else reads them then (T3's `t3 thread` needs the
// server too). Only for one request that lists or reads. Undocumented, so taken by its shape: the lock T3's server holds
// must be free, before and after (`t3Starting`), and the projection's version the one known here, else nothing is read.
// Measured on T3 0.1.17; the tables and columns used are those of its first version (0.1.0, October 2026).
// Never for sending: T3 runs each message itself, from commands it numbers, and a row written behind it would be neither.
import { statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { databasePath } from "../paths.ts";

/** `orchestration_v2_projection_metadata.schema_version`, which T3 raises when it makes these tables anew. */
const PROJECTION = 2;
/** How many of a thread's newest runs are looked through for its latest reply. */
const RUNS = 50;
const T = "orchestration_v2_projection_";

/**
 * Reads `userdata/statev2.sqlite` with no trace. Opened read-only the usual way, SQLite makes its `-shm` and `-wal`
 * beside a cleanly closed database and leaves them. `immutable` makes none, but reads past a `-wal`, so it's only for a
 * database without one; with one (T3 was killed) the files are there already. Node takes such an address from 22.15 on;
 * before, this fails and T3 is unavailable while closed.
 */
function open(home: string): DatabaseSync {
  const file = join(home, "userdata", "statev2.sqlite");
  const waiting = (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
  return waiting ? new DatabaseSync(databasePath(file), { readOnly: true, timeout: 0 })
    : new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
}

/** What `read` gets from the database, or null: T3 isn't closed for sure, its database isn't as known, or it changed meanwhile. */
function whileClosed<R>(home: string, closed: () => boolean, read: (db: DatabaseSync) => R): R | null {
  if (!closed()) return null;
  let db: DatabaseSync | undefined;
  try {
    db = open(home);
    const row = db.prepare(`SELECT schema_version AS v FROM ${T}metadata WHERE projection_name = 'thread-projections'`).get();
    if (row?.v !== PROJECTION) return null;
    const got = read(db);
    return closed() ? got : null;
  } catch { return null; } finally { db?.close(); }
}

const json = (v: unknown): any => JSON.parse(String(v));

/** Nothing runs with T3 closed: a run it was in the middle of has stopped, and one that was queued hasn't started. */
const ended = (status: unknown) => ["completed", "interrupted", "failed", "cancelled"].includes(String(status)) ? String(status) : "interrupted";

/** The threads and projects as the first frame of T3's shell stream gives them, as far as a list needs. */
export function closedShell(home: string, closed: () => boolean): { projects: any[]; threads: any[] } | null {
  return whileClosed(home, closed, (db) => {
    const projects = db.prepare("SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL").all()
      .map((p) => ({ id: p.project_id, title: p.title, workspaceRoot: p.workspace_root }));
    const threads = db.prepare(`SELECT t.payload_json AS thread, r.status AS status, r.completed_at AS done FROM ${T}threads t
      LEFT JOIN ${T}runs r ON r.thread_id = t.thread_id AND r.ordinal = (SELECT max(ordinal) FROM ${T}runs WHERE thread_id = t.thread_id AND status NOT IN ('queued', 'rolled_back'))
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL`).all().map((row) => {
      const t = json(row.thread);
      return { id: t.id, projectId: t.projectId, title: t.title, status: row.status === null ? "idle" : ended(row.status), updatedAt: t.updatedAt, createdAt: t.createdAt,
        settledAt: t.settledAt, settledOverride: t.settledOverride, snoozedUntil: t.snoozedUntil, snoozedAt: t.snoozedAt, lineage: t.lineage, worktreePath: t.worktreePath,
        modelSelection: t.modelSelection, latestRunCompletedAt: row.done };
    });
    return { projects, threads };
  });
}

/** A thread's newest runs and their messages, as `getThreadProjection` gives them. */
export function closedThread(home: string, closed: () => boolean, id: string): { runs: any[]; messages: any[] } | null {
  return whileClosed(home, closed, (db) => {
    const runs = db.prepare(`SELECT payload_json AS run FROM ${T}runs WHERE thread_id = ? AND status NOT IN ('queued', 'rolled_back') ORDER BY ordinal DESC LIMIT ${RUNS}`).all(id)
      .map((r) => json(r.run)).reverse().map((r) => ({ ...r, status: ended(r.status) }));
    const of = db.prepare(`SELECT payload_json AS message FROM ${T}messages WHERE run_id = ? AND thread_id = ? ORDER BY created_at, message_id`);
    return { runs, messages: runs.flatMap((r) => of.all(r.id, id).map((m) => json(m.message))) };
  });
}
