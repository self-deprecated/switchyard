import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename } from "node:path";
import { databasePath } from "../paths.ts";
import { VERSION } from "../version.ts";
import type { OwnChecks } from "../checks.ts";
import { Transcript } from "./transcript.ts";

/** Raise it when what a row holds, or how a record is read, changes without a new package version. */
const FORMAT = 1;
/** How much of each end of what was parsed is compared before a file that grew is read on from there. */
const EDGE = 4096;
/** How far a session grows before it's saved again: what a start after a crash reads twice, a few ms of parsing each. */
const SAVE_EVERY = 1024 * 1024;
/** How long the cache is left alone after it couldn't be opened, read or written (locked, a full disk). */
const RETRY_MS = 60_000;

type Kept = { parsed: number; edges: string };
type Body = Kept & { file: string[]; state: object };

/** A hash of the first and last few KB of the `parsed` bytes. */
function edgesOf(fd: number, parsed: number): string {
  const hash = createHash("sha256"), n = Math.min(EDGE, parsed), b = Buffer.alloc(n);
  for (const at of [0, parsed - n]) hash.update(b.subarray(0, readSync(fd, b, 0, n, at)));
  return hash.digest("hex");
}
/** Which file this is and which version of it, exactly: as bigints, since a Windows file id or a time in ns is past 2^53. */
function fileOf(fd: number): string[] {
  const s = fstatSync(fd, { bigint: true });
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
}

/**
 * What each listed transcript was parsed to, kept between processes so the next one reads only what was added. It's
 * disposable and apart from the operations store: a cache that's missing, corrupt, locked or can't be written means
 * parsing as if there were none, never an error. It holds private text (`Transcript.save`), so it's the user's alone
 * (0600), and only of sessions that are listed (`sweep`).
 */
export class Cache {
  private readonly path: string;
  private db: DatabaseSync | null = null;
  private retryAt = 0;
  /** What this process knows each transcript's row to hold. */
  private kept = new Map<string, Kept>();
  private readonly head: number;
  /** `head`: how much of a transcript decides whether it's listed at all (adapter.ts `HEAD_BYTES`). */
  constructor(path: string, head: number) { this.path = path; this.head = head; }

  /** Runs `use` on the open cache; null when it can't be used, which nothing here may turn into an error. */
  private with<T>(use: (sql: (text: string) => StatementSync) => T): T | null {
    if (Date.now() < this.retryAt) return null;
    try {
      const db = this.db ??= this.open();
      return use((text) => db.prepare(text));
    } catch (e) {
      this.close();
      // SQLITE_CORRUPT and SQLITE_NOTADB: begin again. Anything else may be another process's good file.
      if ([11, 26].includes(((e as { errcode?: number }).errcode ?? 0) & 0xff)) this.remove(); else this.retryAt = Date.now() + RETRY_MS;
      return null;
    }
  }
  private open(): DatabaseSync {
    // Made private before SQLite writes to it; its -wal and -shm files take the same mode.
    closeSync(openSync(this.path, "a", 0o600)); chmodSync(this.path, 0o600);
    const db = new DatabaseSync(databasePath(this.path));
    try {
      // Each row is committed on its own, so a process killed part way keeps what it had parsed. What's deleted is zeroed.
      db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS transcripts (path TEXT PRIMARY KEY, seal TEXT NOT NULL, body TEXT NOT NULL);`);
      return db;
    } catch (e) { db.close(); throw e; }
  }
  private remove() {
    this.kept.clear();
    try { for (const end of ["", "-wal", "-shm"]) rmSync(this.path + end, { force: true }); }
    catch { this.retryAt = Date.now() + RETRY_MS; /* Windows, while another process has it open */ }
  }
  /**
   * What a row must have been written with to be used: the same package, format, `checks` and home folder (which decide
   * how records are read), and the same bytes as were written, whatever a failing disk did to them since.
   */
  private seal(path: string, own: OwnChecks, body: string): string {
    return createHash("sha256").update(JSON.stringify([VERSION, FORMAT, own, homedir(), path])).update(body).digest("hex");
  }

  /**
   * The transcript as far as it was parsed before, to `read` on from, or null to parse it from its start. Its row counts
   * only for the very same file, unchanged, or grown with both ends of what was parsed as they were.
   */
  load(path: string, log?: (s: string) => void, own: OwnChecks = {}): Transcript | null {
    this.kept.delete(path);
    const row = this.with((sql) => sql("SELECT seal, body FROM transcripts WHERE path=?").get(path)) as { seal: string; body: string } | null | undefined;
    if (!row || row.seal !== this.seal(path, own, row.body)) return null;
    try {
      const { file, parsed, edges, state }: Body = JSON.parse(row.body);
      const fd = openSync(path, "r");
      try {
        const now = fileOf(fd), size = Number(now[2]);
        if (now.join() !== file.join()) {
          if (now[0] !== file[0] || now[1] !== file[1] || size <= Number(file[2]) || edgesOf(fd, parsed) !== edges) return null;
        }
        // Grown past what decides whether it's listed: decided again, on exactly that much.
        if (parsed < this.head && size >= this.head) return null;
      } finally { closeSync(fd); }
      const transcript = Transcript.restore(path, state, log, own);
      this.kept.set(path, { parsed, edges });
      return transcript;
    } catch { return null; }
  }

  /** Keeps what `t` was parsed to: when it's new here, has grown by `SAVE_EVERY`, or with `all`, at all. */
  save(t: Transcript, all = false): void {
    const kept = this.kept.get(t.path), { parsed } = t;
    if (!t.path || (kept && (parsed === kept.parsed || (!all && Math.abs(parsed - kept.parsed) < SAVE_EVERY)))) return;
    this.with((sql) => {
      let fd: number;
      try { fd = openSync(t.path, "r"); } catch { return; }
      try {
        const file = fileOf(fd), size = Number(file[2]);
        // Cut short since it was read, or rewritten under a reader that couldn't tell: not kept, so the next start,
        // which reads it all, is right.
        if (size < t.offset || (kept && (parsed < kept.parsed || edgesOf(fd, kept.parsed) !== kept.edges))) { sql("DELETE FROM transcripts WHERE path=?").run(t.path); return; }
        // Already changed since it was read: kept as the shorter file that was read, which only a grown one can follow.
        if (size !== t.offset || fstatSync(fd).mtime.toISOString() !== t.mtime) file.splice(2, 3, String(t.offset), "", "");
        if (t.offset >= this.head && t.head === undefined) {
          // It grew that long while this process read it. The next one judges it by its folder there, as if reading it anew.
          const start = new Transcript(t.path, () => {}, t.own);
          start.read(this.head); t.head = start.cwd;
        }
        const now: Kept = { parsed, edges: edgesOf(fd, parsed) }, body = JSON.stringify({ ...now, file, state: t.save() } satisfies Body);
        sql("INSERT OR REPLACE INTO transcripts VALUES(?,?,?)").run(t.path, this.seal(t.path, t.own, body), body);
        this.kept.set(t.path, now);
      } finally { closeSync(fd); }
    });
  }

  /**
   * Drops the rows of sessions no longer `listed`: gone, archived, too old, hidden by the policy, or T3's. `all`: other
   * processes' rows too, not only the ones this one knows of. `complete`: every transcript was looked for; when a folder
   * couldn't be read, only rows whose file is gone are dropped.
   */
  sweep(listed: (id: string) => boolean, all: boolean, complete: boolean): void {
    const gone = (path: string) => !listed(basename(path, ".jsonl")) && (complete || !existsSync(path));
    if (!all && ![...this.kept.keys()].some(gone)) return;
    this.with((sql) => {
      const paths = all ? (sql("SELECT path FROM transcripts").all() as { path: string }[]).map((r) => r.path) : [...this.kept.keys()];
      const drop = paths.filter(gone);
      for (const path of drop) { sql("DELETE FROM transcripts WHERE path=?").run(path); this.kept.delete(path); }
      // Out of the write-ahead log as well, which keeps what was written until it's used again.
      if (drop.length) sql("PRAGMA wal_checkpoint(TRUNCATE)").all();
    });
  }
  close(): void {
    const db = this.db;
    this.db = null;
    try { db?.close(); } catch { /* disposable */ }
  }
}
