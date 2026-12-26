import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, fstatSync, openSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { databasePath } from "../paths.ts";
import { VERSION } from "../version.ts";
import type { OwnChecks } from "../checks.ts";
import { fileOf, sampleOf, Transcript, type Seen } from "./transcript.ts";

/** Raise it when what a row holds, or how a record is read, changes without a new package version. */
const FORMAT = 3;
/** How far a session grows before it's saved again: what a start after a crash reads twice, a few ms of parsing each. */
const SAVE_EVERY = 1024 * 1024;
/** How long the cache is left alone after it couldn't be opened, read or written (locked, a full disk). */
const RETRY_MS = 60_000;

/** `stub`: only why it isn't listed (`Transcript.save`). */
type Kept = { file: string; to: number; stub: boolean };
type Body = Seen & { state: { stub: boolean; head: object | null } };

/**
 * What each transcript was parsed to, or why it isn't listed, kept between processes so the next one reads only what was
 * added. It's disposable and apart from the operations store: a cache that's missing, corrupt, locked or can't be written
 * means parsing as if there were none, never an error. It holds no words of a session, only where they are in its transcript
 * (`Transcript.save`), and it's the user's alone all the same (0600): it says which folders they work in, and when.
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
      // Each row is committed on its own, so a process killed part way keeps what it had parsed. Nothing waits for the disk:
      // what a power cut spoils is found (`seal`) and parsed again. What's deleted is zeroed.
      db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA secure_delete=ON;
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
   * only for the very same file, unchanged, or grown with every sampled block of what was read as it was (an unfinished
   * last line too: more may have been written over it, not after it), and only with every record it takes words from as it
   * was.
   */
  load(path: string, log?: (s: string) => void, own: OwnChecks = {}): Transcript | null {
    this.kept.delete(path);
    const row = this.with((sql) => sql("SELECT seal, body FROM transcripts WHERE path=?").get(path)) as { seal: string; body: string } | null | undefined;
    if (!row || row.seal !== this.seal(path, own, row.body)) return null;
    try {
      const { file, to, sample, state }: Body = JSON.parse(row.body);
      const fd = openSync(path, "r");
      try {
        const now = fstatSync(fd, { bigint: true });
        if (fileOf(now) !== file) {
          const [dev, ino, size] = file.split(",");
          if (String(now.dev) !== dev || String(now.ino) !== ino || now.size <= BigInt(size!) || sampleOf(fd, to) !== sample) return null;
        }
        // Grown past what decides whether it's listed: decided again, on exactly that much.
        if (!state.head && now.size >= this.head) return null;
        const transcript = Transcript.restore(path, state, fd, log, own);
        // As `read` has it, which this may not need: of a session's transcripts in several folders, the newest counts.
        transcript.mtime = fstatSync(fd).mtime.toISOString();
        transcript.file = now; transcript.seen = { file: fileOf(now), to, sample };
        this.kept.set(path, { file, to, stub: state.stub });
        return transcript;
      } finally { closeSync(fd); }
    } catch { return null; }
  }

  /**
   * Keeps what `t` was parsed to: when it's new here, has grown by `SAVE_EVERY`, or with `all`, has changed at all. `out`:
   * whether it's one that isn't listed whoever has it open, of which only that is kept. One rewritten while this process
   * read it (`seen`) isn't kept, so the next start is right; an older row of it is of use only if it's still true (`load`).
   */
  save(t: Transcript, out: () => boolean, all = false): void {
    const kept = this.kept.get(t.path), { seen } = t;
    if (!seen || (kept && !all && kept.stub === t.stub && Math.abs(seen.to - kept.to) < SAVE_EVERY)) return;
    const stub = out();
    if (kept && kept.file === seen.file && kept.stub === stub) return;
    this.with((sql) => {
      if (t.offset >= this.head && !t.head) {
        // It grew that long while this process read it. The next one judges it on that much, as if reading it anew.
        const { cwd, t3, entrypoint } = t.start(this.head);
        t.head = { cwd, t3, entrypoint };
      }
      // One left out on its first records is known by those; any other, only read to its end.
      if (t.more && !(stub && t.head)) return;
      const body = JSON.stringify({ ...seen, state: t.save(stub) as Body["state"] } satisfies Body);
      sql("INSERT OR REPLACE INTO transcripts VALUES(?,?,?)").run(t.path, this.seal(t.path, t.own, body), body);
      this.kept.set(t.path, { file: seen.file, to: seen.to, stub });
    });
  }

  /**
   * Drops the rows of transcripts no longer `wanted`: gone, archived or too old. `all`: other processes' rows too, not only
   * the ones this one knows of. `complete`: every transcript was looked for; when a folder couldn't be read, only rows
   * whose file is gone are dropped.
   */
  sweep(wanted: (path: string) => boolean, all: boolean, complete: boolean): void {
    const gone = (path: string) => !wanted(path) && (complete || !existsSync(path));
    if (!all && ![...this.kept.keys()].some(gone)) return;
    this.with((sql) => {
      const paths = all ? (sql("SELECT path FROM transcripts").all() as { path: string }[]).map((r) => r.path) : [...this.kept.keys()];
      for (const path of paths.filter(gone)) { sql("DELETE FROM transcripts WHERE path=?").run(path); this.kept.delete(path); }
    });
  }
  close(): void {
    const db = this.db;
    this.db = null;
    try { db?.close(); } catch { /* disposable */ }
  }
}
