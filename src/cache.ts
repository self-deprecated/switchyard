// What the readers of the agents that keep a session in a file share: telling a file that grew from one rewritten, and
// keeping what each was parsed to for the next process.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, fstatSync, openSync, readSync, rmSync, type BigIntStats } from "node:fs";
import { createHash, hash } from "node:crypto";
import { databasePath } from "./paths.ts";
import { VERSION } from "./version.ts";

/**
 * What's compared of what was read before a file that grew is read on from there: this many blocks, both ends and evenly
 * between, so 72 KB of a file of any size, and all of a smaller one.
 */
const BLOCKS = 18, BLOCK = 4096;
/** A hash of the sampled blocks of the first `to` bytes. */
function sampleOf(fd: number, to: number): string {
  const hash = createHash("sha256"), all = to <= BLOCKS * BLOCK, b = Buffer.alloc(all ? to : BLOCK);
  for (let i = 0; i < (all ? 1 : BLOCKS); i++) hash.update(b.subarray(0, readSync(fd, b, 0, b.length, Math.floor(i * (to - b.length) / (BLOCKS - 1)))));
  return hash.digest("hex");
}
/** Which file it is and which version of it. As bigints, since a Windows file id or a time in ns is past 2^53. */
const fileOf = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join();
/** What was read of a file: the `file` as it was then (`fileOf`), up to where, and a sample of it (`sampleOf`). */
export type Seen = { file: string; to: number; sample: string };
/**
 * Whether what's new in a file follows what was read of it, `from` bytes: it's all there still, as far as a sample tells.
 * Otherwise it was rewritten in place, longer, and is read on from the middle of something else.
 */
export function joins(fd: number, file: BigIntStats, from: number, seen: Seen | null): boolean {
  return !from || (!!seen && (seen.file === fileOf(file) || Number(file.size) <= from || sampleOf(fd, seen.to) === seen.sample));
}
/** What's been read of it now, `to` bytes, `last` of them the last read at once; null once it didn't follow (`joined`). */
export function seenOf(fd: number, file: BigIntStats, to: number, joined: boolean, last: Buffer): Seen | null {
  const now = fileOf(file);
  // The start of a file, read at once, is its own sample.
  const sample = to === last.length && to <= BLOCKS * BLOCK ? createHash("sha256").update(last).digest("hex") : sampleOf(fd, to);
  // Written to meanwhile: only after what was read, if what was read last is still there.
  if (joined && fileOf(fstatSync(fd, { bigint: true })) !== now) {
    const again = Buffer.alloc(last.length);
    joined = readSync(fd, again, 0, last.length, to - last.length) === last.length && again.equals(last);
  }
  return joined ? { file: now, to, sample } : null;
}
/** Where a record is in its file, and a digest of it: what's kept outside the file in place of its words. */
export type Ref = [at: number, length: number, digest: string];
export const digest = (bytes: Buffer | string) => hash("sha256", bytes, "hex").slice(0, 32);
/** The record `ref` is of, read again; throws when what's there isn't the very same bytes. */
export function recordAt(fd: number, [at, length, was]: Ref): any {
  const bytes = Buffer.alloc(length);
  for (let n = 0, got; n < length; n += got) if (!(got = readSync(fd, bytes, n, length - n, at + n))) throw new Error("The file is shorter than it was.");
  if (digest(bytes) !== was) throw new Error("The file isn't as it was.");
  return JSON.parse(bytes.toString("utf8"));
}

/** How far a session grows before it's saved again: what a start after a crash reads twice, a few ms of parsing each. */
const SAVE_EVERY = 1024 * 1024;
/** How long the cache is left alone after it couldn't be opened, read or written (locked, a full disk). */
const RETRY_MS = 60_000;

/** A session's file as its reader has it, from the start (claude/transcript.ts, pi/session.ts). */
export interface Reader {
  readonly path: string;
  /** The file as it was when last read, and what was read of it (`Seen`); `more`: it was longer than that. */
  file: BigIntStats | null; seen: Seen | null; readonly more: boolean;
  /** Restored from a row that says only why it isn't listed: it can stay left out, never be listed as it is. */
  stub: boolean;
  /**
   * Its state, for another process to read on from its last whole line: never a word of the session, only where each is in
   * the file. `stub`: only what says it isn't listed. Null when it can't be told so.
   */
  save(stub: boolean): State | null;
}
export type State = { stub: boolean; [key: string]: unknown };
/** `stub`: only why it isn't listed (`Reader.save`). */
type Kept = { file: string; to: number; stub: boolean };
type Body = Seen & { state: State };

/**
 * What each of an agent's session files was parsed to, or why it isn't listed, kept between processes so the next one reads
 * only what was added. It's disposable and apart from the operations store: a cache that's missing, corrupt, locked or can't
 * be written means parsing as if there were none, never an error. It holds no words of a session, only where they are in its
 * file (`Reader.save`), and it's the user's alone all the same (0600): it says which folders they work in, and when.
 */
export abstract class SessionCache<T extends Reader> {
  private readonly path: string;
  private db: DatabaseSync | null = null;
  private retryAt = 0;
  /** What this process knows each file's row to hold. */
  private kept = new Map<string, Kept>();
  constructor(path: string) { this.path = path; }
  /** Whether a row's state still decides, for a file now this long, whether it's listed. */
  protected decided(_state: State, _size: number): boolean { return true; }
  /** Just before a file is saved: what only its row needs is worked out. */
  protected ready(_t: T): void {}
  /** Whether what's been read of a file that isn't listed settles that, though there's more of it. */
  protected abstract settled(t: T): boolean;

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
   * What a row must have been written with to be used: the same package, and all else that decides how records are read
   * (`how`: the row's own format, the policy's `checks`), and the same bytes as were written, whatever a failing disk did to
   * them since.
   */
  private seal(path: string, how: unknown[], body: string): string {
    return createHash("sha256").update(JSON.stringify([VERSION, ...how, path])).update(body).digest("hex");
  }

  /**
   * The file as far as it was parsed before, to read on from, or null to parse it from its start. Its row counts
   * only for the very same file, unchanged, or grown with every sampled block of what was read as it was (an unfinished
   * last line too: more may have been written over it, not after it), and only with every record it takes words from as it
   * was: `restore` reads them from `fd`, the same file, and throws when one isn't.
   */
  protected restored(path: string, how: unknown[], restore: (state: any, fd: number) => T): T | null {
    this.kept.delete(path);
    const row = this.with((sql) => sql("SELECT seal, body FROM transcripts WHERE path=?").get(path)) as { seal: string; body: string } | null | undefined;
    if (!row || row.seal !== this.seal(path, how, row.body)) return null;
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
        if (!this.decided(state, Number(now.size))) return null;
        const t = restore(state, fd);
        t.file = now; t.seen = { file: fileOf(now), to, sample };
        this.kept.set(path, { file, to, stub: state.stub });
        return t;
      } finally { closeSync(fd); }
    } catch { return null; }
  }

  /**
   * Keeps what `t` was parsed to: when it's new here, has grown by `SAVE_EVERY`, or with `all`, has changed at all. `out`:
   * whether it's one that isn't listed whoever has it open, of which only that is kept. One rewritten while this process
   * read it (`seen`) isn't kept, so the next start is right; an older row of it is of use only if it's still true (`load`).
   */
  protected keep(t: T, how: unknown[], out: () => boolean, all: boolean): void {
    const kept = this.kept.get(t.path), before = t.seen;
    if (!before || (kept && !all && kept.stub === t.stub && Math.abs(before.to - kept.to) < SAVE_EVERY)) return;
    const stub = out();
    if (kept && kept.file === before.file && kept.stub === stub) return;
    this.with((sql) => {
      this.ready(t);
      // One left out on its first records is known by those; any other, only read to its end.
      if (t.more && !(stub && this.settled(t))) return;
      const { seen } = t, state = seen && t.save(stub);
      if (!state) return;
      const body = JSON.stringify({ ...seen, state } satisfies Body);
      sql("INSERT OR REPLACE INTO transcripts VALUES(?,?,?)").run(t.path, this.seal(t.path, how, body), body);
      this.kept.set(t.path, { file: seen.file, to: seen.to, stub });
    });
  }

  /**
   * Drops the rows of files no longer `wanted`: gone, archived or too old. `all`: other processes' rows too, not only
   * the ones this one knows of. `complete`: every file was looked for; when a folder couldn't be read, only rows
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
