import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { Action, Receipt } from "../contract.ts";
import { databasePath } from "../paths.ts";

/** What Driver keeps for a Claude session itself, since Claude has no such state. */
export type OverlayKind = "settle" | "snooze" | "archive" | "unsettle" | "unsnooze";
export type OverlayAction = Extract<Action, { kind: OverlayKind }>;
/**
 * Whether an action only writes 10 & 2's own record of a session, and so sends nothing to its agent. Those are checked by a
 * look at that session; any other kind, one added later too, has everything read before it goes.
 */
export function isOverlay(action: Action): action is OverlayAction {
  switch (action.kind) { case "settle": case "snooze": case "archive": case "unsettle": case "unsnooze": return true; default: return false; }
}
export type Overlay = { settledAt: string | null; snoozedAt: string | null; snoozedUntil: string | null; archived: number };
/** A session nothing was kept for. */
export const NO_OVERLAY: Overlay = { settledAt: null, snoozedAt: null, snoozedUntil: null, archived: 0 };
export type Operation = { hash: string; receipt: string | null };
/** `before`: when the session's last turn had ended as the run began ("" for none), or null where that wasn't kept. */
export type Run = { sessionId: string; pid: number | null; procStart: string | null; before: string | null };

/** Claude state lives in its own database, independent of the connector transport ledger. */
export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(databasePath(path));
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS claude_overlay (sessionId TEXT PRIMARY KEY, settledAt TEXT, snoozedAt TEXT, snoozedUntil TEXT, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS claude_operations (key TEXT PRIMARY KEY, hash TEXT NOT NULL, receipt TEXT);
      CREATE TABLE IF NOT EXISTS claude_runs (sessionId TEXT PRIMARY KEY, pid INTEGER, procStart TEXT);
      CREATE TABLE IF NOT EXISTS claude_started (sessionId TEXT PRIMARY KEY);`);
    // Added to a store from before it. Another process may be adding it at the same moment.
    const kept = () => (this.db.prepare("PRAGMA table_info(claude_runs)").all() as { name: string }[]).some((c) => c.name === "before");
    if (!kept()) try { this.db.exec(`ALTER TABLE claude_runs ADD COLUMN "before" TEXT`); } catch (e) { if (!kept()) throw e; }
  }
  overlay(id: string): Overlay {
    return (this.db.prepare("SELECT * FROM claude_overlay WHERE sessionId=?").get(id) as Overlay | undefined) ?? { ...NO_OVERLAY };
  }
  /** Every session's at once, for a pass over them all. */
  overlays(): Map<string, Overlay> {
    return new Map((this.db.prepare("SELECT * FROM claude_overlay").all() as (Overlay & { sessionId: string })[]).map((o) => [o.sessionId, o]));
  }
  operation(key: string): Operation | undefined { return this.db.prepare("SELECT hash, receipt FROM claude_operations WHERE key=?").get(key) as Operation | undefined; }
  /** Every operation's key: what an adapter's own sends were made from (Codex's message ids). */
  operationKeys(): string[] { return (this.db.prepare("SELECT key FROM claude_operations").all() as { key: string }[]).map((r) => r.key); }
  begin(key: string, hash: string, id?: string, before: string | null = null): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.operation(key) || (id && this.run(id))) { this.db.exec("ROLLBACK"); return false; }
      this.db.prepare("INSERT INTO claude_operations(key,hash) VALUES(?,?)").run(key, hash);
      if (id) this.db.prepare('INSERT INTO claude_runs(sessionId,"before") VALUES(?,?)').run(id, before);
      this.db.exec("COMMIT"); return true;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  completeOverlay(key: string, hash: string, id: string, kind: OverlayKind, at: string, until?: string): Receipt | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.operation(key)) { this.db.exec("ROLLBACK"); return null; }
      this.db.prepare("INSERT INTO claude_operations(key,hash) VALUES(?,?)").run(key, hash);
      this.apply(id, kind, at, until);
      const receipt = this.finish(key, { ok: true });
      this.db.exec("COMMIT");
      return receipt;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  /**
   * `completeOverlay`, for an adapter whose rows were made from these records at `version`. `version` then: what they're
   * made from once this one session's row is made again. It's the one given, and so out of date, if anything else was
   * written since that: the next look then makes every row again.
   */
  overlaid(version: string, key: string, hash: string, action: OverlayAction, now: number): { receipt: Receipt | null; version: string } {
    let receipt: Receipt | null = null;
    const after = this.after(version, () => { receipt = this.completeOverlay(key, hash, action.itemId, action.kind, new Date(now).toISOString(), action.kind === "snooze" ? action.until : undefined); });
    return { receipt, version: after };
  }
  /** `version` once `write` is all that was written since `version`; the one given if anything else was. */
  after(version: string, write: () => void): string {
    const others = (v: string) => v.split(":")[0], known = version === this.version();
    write();
    const after = this.version();
    return known && others(after) === others(version) ? after : version;
  }
  finish(key: string, receipt: Receipt): Receipt {
    this.db.prepare("UPDATE claude_operations SET receipt=? WHERE key=?").run(JSON.stringify(receipt), key);
    return receipt;
  }
  /** Sessions Driver started or sent to: headless runs, yet the user's work, so they're listed. */
  markStarted(id: string) { this.db.prepare("INSERT OR IGNORE INTO claude_started(sessionId) VALUES(?)").run(id); }
  startedByDriver(id: string): boolean { return this.db.prepare("SELECT 1 FROM claude_started WHERE sessionId=?").get(id) !== undefined; }
  run(id: string): Run | undefined { return this.db.prepare("SELECT * FROM claude_runs WHERE sessionId=?").get(id) as Run | undefined; }
  runs(): Run[] { return this.db.prepare("SELECT * FROM claude_runs").all() as Run[]; }
  started(id: string, pid: number, procStart: string | null) { this.db.prepare("UPDATE claude_runs SET pid=?,procStart=? WHERE sessionId=?").run(pid, procStart, id); }
  ended(id: string, pid?: number) {
    if (pid === undefined) this.db.prepare("DELETE FROM claude_runs WHERE sessionId=?").run(id);
    else this.db.prepare("DELETE FROM claude_runs WHERE sessionId=? AND pid=?").run(id, pid);
  }
  apply(id: string, kind: OverlayKind, at: string, until?: string) {
    this.db.prepare("INSERT OR IGNORE INTO claude_overlay(sessionId) VALUES(?)").run(id);
    if (kind === "settle") this.db.prepare("UPDATE claude_overlay SET settledAt=?,snoozedUntil=NULL WHERE sessionId=?").run(at, id);
    if (kind === "snooze") this.db.prepare("UPDATE claude_overlay SET snoozedAt=?,snoozedUntil=?,settledAt=NULL WHERE sessionId=?").run(at, until!, id);
    if (kind === "archive") this.db.prepare("UPDATE claude_overlay SET archived=1 WHERE sessionId=?").run(id);
    if (kind === "unsettle") this.db.prepare("UPDATE claude_overlay SET settledAt=NULL WHERE sessionId=?").run(id);
    if (kind === "unsnooze") this.db.prepare("UPDATE claude_overlay SET snoozedAt=NULL,snoozedUntil=NULL WHERE sessionId=?").run(id);
  }
  /** Differs once anything is written here: `<by others>:<by this process>`. */
  version(): string { const v = this.db.prepare("SELECT data_version AS others, total_changes() AS own FROM pragma_data_version").get() as { others: number; own: number }; return `${v.others}:${v.own}`; }
  close() { this.db.close(); }
}
