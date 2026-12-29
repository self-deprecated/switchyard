// Writes a conversation as Cursor's CLI and Grok Build keep it (src/cursor/conversation.ts), for tests: protobuf by hand, blobs
// named by their hash. `layout` 2 is the one the desktop app converts to.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const varint = (n) => { const o = []; while (n > 127) { o.push((n % 128) + 128); n = Math.floor(n / 128); } return Buffer.from([...o, n]); };
/** One field: a number, words, bytes or a message made of fields. */
export const f = (n, v) => typeof v === "number" ? Buffer.concat([varint(n * 8), varint(v)]) : (() => { const b = Array.isArray(v) ? Buffer.concat(v) : Buffer.from(v); return Buffer.concat([varint(n * 8 + 2), varint(b.length), b]); })();
const RUN = { running: 1, completed: 2, failed: 3, interrupted: 4 };

/**
 * A turn: `{ id, ask, at, says, run, ended, shell: [{ command, exit, output }], edited, plan, simulated }`, what's left out being absent.
 * Returns the database's rows and its root's id.
 */
function encode(turns, { pending = [], closed = [], layout = 1 } = {}) {
  const blobs = new Map(), put = (b) => { const id = createHash("sha256").update(b).digest(); blobs.set(id.toString("hex"), b); return id; };
  const ids = turns.map((t) => {
    const user = t.ask === undefined ? [] : [f(1, put(Buffer.concat([f(1, t.ask), f(2, t.id), f(25, t.at), ...(t.simulated ? [f(5, 1)] : [])])))];
    const steps = [
      ...(t.shell ?? []).map((s) => f(2, [f(1, [f(1, [f(1, s.command)]), f(2, [f(s.exit ? 2 : 1, [f(1, s.command), ...(s.exit ? [f(3, s.exit)] : []), f(5, s.output ?? "")])])])])),
      ...(t.edited ? [f(2, [f(12, [f(2, [f(1, [f(1, "x")])])])])] : []),
      ...(t.plan ? [f(2, [f(17, [f(1, [f(1, t.plan)])])])] : []),
      ...(t.says ? [f(1, [f(1, t.says)])] : []),
    ].map((s) => f(2, put(s)));
    const run = t.run && t.run !== "running" ? [f(17, [f(1, `run-${t.id}`), f(2, RUN[t.run]), f(3, t.at), f(4, t.ended ?? t.at + 1000)])] : [];
    return put(f(1, [...user, ...steps, f(3, `run-${t.id}`), ...run]));
  });
  const last = turns.at(-1), calls = pending.map((c) => f(4, JSON.stringify({ role: "assistant", content: [{ type: "text", text: "Let me ask." }, { type: "tool-call", toolCallId: c.id, toolName: c.name, args: c.args }] })));
  const rest = [...calls, ...closed.map((id) => f(34, id)), ...(last?.run === "running" ? [f(52, [f(1, `run-${last.id}`), f(2, 1), f(3, last.at)])] : [])];
  if (layout === 1) return { blobs, rows: [], root: put(Buffer.concat([...ids.map((id) => f(8, id)), ...rest])).toString("hex") };
  const header = Buffer.from(JSON.stringify({ version: 1, promptPrefix: [], summarySlot: [], body: [0, 0], turns: [0, Math.max(0, ids.length - 1)], ...(ids.length ? { lastTurn: ids.at(-1).toString("hex") } : {}), archives: [0, 0] })), size = Buffer.alloc(4);
  size.writeUInt32LE(header.length);
  return { blobs, rows: ids.slice(0, -1), root: put(Buffer.concat([size, header, ...rest])).toString("hex") };
}
/** Written in place, all at once, as the real ones do: Windows doesn't let a file be deleted while a reader has it open. */
const write = (path, sql, fill) => {
  const db = new DatabaseSync(path);
  try { db.exec(`PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; ${sql}`); fill(db); db.exec("COMMIT"); } finally { db.close(); }
};

/** A Grok Build session's folder in the store `root`. */
export function grokSession(root, id, cwd, turns, o = {}) {
  const dir = join(root, "sessions", id), { blobs, rows, root: head } = encode(turns, o), at = turns.at(-1)?.ended ?? turns.at(-1)?.at ?? Date.now();
  mkdirSync(dir, { recursive: true });
  write(join(dir, "session.sqlite"), "DROP TABLE IF EXISTS ItemTable; DROP TABLE IF EXISTS cursorDiskKV; CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)", (db) => {
    const kv = db.prepare("INSERT INTO cursorDiskKV VALUES(?,?)");
    for (const [k, b] of blobs) kv.run(`agentKv:blob:${k}`, b);
    rows.forEach((b, i) => kv.run(`agentHost:turns:${String(i).padStart(12, "0")}`, b));
    db.prepare("INSERT INTO ItemTable VALUES('agentHost:sessionManifest',?)").run(JSON.stringify({ sessionId: id, manifestVersion: o.manifest ?? o.layout ?? 1, latestRootBlobIdHex: head }));
  });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ schemaVersion: 1, sessionId: id, createdAtMs: turns[0]?.at ?? at, updatedAtMs: at, isArchived: o.archived === true, workspacePaths: [cwd], latestRootBlobIdHex: head, ...(o.title ? { title: o.title } : {}) }));
  return dir;
}
/** The database of a chat of Cursor's CLI, in the chat's folder. */
export function cursorStore(dir, turns, o = {}) {
  const { blobs, root } = encode(turns, o);
  write(join(dir, "store.db"), "DROP TABLE IF EXISTS blobs; DROP TABLE IF EXISTS meta; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)", (db) => {
    for (const [k, b] of blobs) db.prepare("INSERT INTO blobs VALUES(?,?)").run(k, b);
    db.prepare("INSERT INTO meta VALUES('0',?)").run(Buffer.from(JSON.stringify({ latestRootBlobId: root })).toString("hex"));
  });
}
