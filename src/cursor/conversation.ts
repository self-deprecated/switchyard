// A conversation as Cursor and Grok Build both keep it, in SQLite as protobuf blobs named by their hash: `store.db` for a
// chat of Cursor's CLI (`blobs`, its newest state named in `meta`), `session.sqlite` for Grok Build's (`cursorDiskKV`,
// named in its manifest). Undocumented: the fields are those of `agent.v1.ConversationStateStructure` in the code of Cursor's
// CLI 2026.12.23 and Grok Build 2.0.31. The desktop app (3.36.19) already has a second layout of it (`listed`). Only read, and
// what doesn't fit is left out: a layout that's newer still isn't read at all.
import { DatabaseSync } from "node:sqlite";
import type { Ran } from "../vscode/checks.ts";

type Field = { n: number; v: number | Buffer };
/** A protobuf message's fields, in order; null when it isn't one. */
export function fields(b: Buffer): Field[] | null {
  const out: Field[] = [];
  let i = 0;
  const varint = () => {
    let r = 0, scale = 1, byte: number;
    do { if (i >= b.length) throw new Error("cut off"); byte = b[i++]!; r += (byte & 127) * scale; scale *= 128; } while (byte > 127);
    return r;
  };
  try {
    while (i < b.length) {
      const tag = varint(), n = Math.floor(tag / 8), wire = tag % 8, size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (!n || (size < 0 && wire !== 0) || i + size > b.length) return null;
      if (wire === 0) out.push({ n, v: varint() }); else { out.push({ n, v: b.subarray(i, i + size) }); i += size; }
    }
  } catch { return null; }
  return out;
}
const all = (m: Field[] | null, n: number): Buffer[] => (m ?? []).flatMap((f) => f.n === n && typeof f.v !== "number" ? [f.v] : []);
const sub = (m: Field[] | null, n: number): Field[] | null => { const v = all(m, n).at(-1); return v ? fields(v) : null; };
const num = (m: Field[] | null, n: number): number | null => { const v = m?.findLast((f) => f.n === n)?.v; return typeof v === "number" ? v : null; };
const str = (m: Field[] | null, n: number): string | null => all(m, n).at(-1)?.toString("utf8") ?? null;

export type Turn = {
  /** The user's message, by its own id; null for a turn nobody asked for. `typed`: a person's, not Cursor's own words in their name. */
  ask: { id: string; text: string; at: number | null; typed: boolean } | null;
  /** The last thing said, and whether a tool was used after it. */
  text: string; pending: boolean;
  calls: Ran[];
  run: { id: string; status: "running" | "completed" | "failed" | "cancelled"; started: number | null; ended: number | null } | null;
};
export type Conversation = {
  turns: Turn[];
  /** Calls the agent has made and has no result for, as the model's own JSON has them. */
  pending: { id: string; name: string; args: any }[];
};
const RUN = [null, "running", "completed", "failed", "cancelled"] as const;

/** One turn, from its blob. */
function turnOf(raw: Buffer, load: (id: Buffer) => Buffer | null): Turn | null {
  const t = sub(fields(raw), 1);
  if (!t) return null;
  const user = all(t, 1).at(-1), said = user ? fields(load(user) ?? user) : null, words = str(said, 1);
  const out: Turn = { ask: null, text: "", pending: false, calls: [], run: null };
  // 5: Cursor's own ("a background command ended"); 27, 28 and 42: another agent's, or a voice call's.
  if (words !== null) out.ask = { id: str(said, 2) ?? str(t, 10) ?? "", text: words, at: num(said, 25), typed: ![5, 27, 28, 42].some((n) => said!.some((f) => f.n === n && f.v !== 0)) };
  for (const id of all(t, 2)) {
    const step = fields(load(id) ?? id), text = str(sub(step, 1), 1), call = sub(step, 2);
    if (text?.trim()) { out.text = text.trim(); out.pending = false; }
    if (!call) continue;
    out.pending = true;
    // In plan mode the plan is a call, not text: it's what the turn has to say.
    const plan = str(sub(sub(call, 17), 1), 1);
    if (plan?.trim()) { out.text = plan.trim(); out.pending = false; continue; }
    const shell = sub(call, 1), edit = sub(call, 12) ?? sub(call, 3);
    if (edit) { if (all(sub(edit, 2), 1).length) out.calls.push({ tool: "edit", command: null, exit: null, output: "", edited: true }); }
    else if (shell) {
      const ran = sub(shell, 2), ok = sub(ran, 1), bad = sub(ran, 2), r = ok ?? bad;
      // An exit code of 0 is left out, as protobuf does.
      if (r && num(ran, 102) !== 1) out.calls.push({ tool: "bash", command: str(sub(shell, 1), 1) ?? str(r, 1), exit: num(r, 3) ?? 0, output: str(r, ok ? 10 : 9) || [str(r, 5), str(r, 6)].filter(Boolean).join("\n") });
    }
  }
  const run = sub(t, 17), status = RUN[num(run, 2) ?? 0];
  if (run && status) out.run = { id: str(run, 1) ?? str(t, 3) ?? "", status, started: num(run, 3), ended: num(run, 4) };
  return out;
}

/** The second layout: a JSON header, its length before it, naming which rows list the turns and the newest one apart, then the rest of the state. */
function listed(raw: Buffer): { turns: [number, number]; last: string | null; rest: Buffer } | null {
  try {
    const end = 4 + raw.readUInt32LE(0), h = JSON.parse(raw.subarray(4, end).toString("utf8"));
    return h.version === 1 && Number.isInteger(h.turns?.[0]) && Number.isInteger(h.turns?.[1]) ? { turns: h.turns, last: typeof h.lastTurn === "string" ? h.lastTurn : null, rest: raw.subarray(end) } : null;
  } catch { return null; }
}

/** Reads one conversation's database, keeping the turns it has read: a blob never changes. */
export class Reader {
  private readonly turns = new Map<string, Turn | null>();
  private readonly path: string;
  constructor(path: string) { this.path = path; }
  /** Its newest state, or null when it can't be read now. */
  read(): Conversation | null {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.path, { readOnly: true });
      const grok = this.path.endsWith(".sqlite");
      const get = db.prepare(grok ? "SELECT value AS b FROM cursorDiskKV WHERE key = 'agentKv:blob:' || ?" : "SELECT data AS b FROM blobs WHERE id = ?");
      const blob = (id: string) => { const b = (get.get(id) as { b?: Uint8Array } | undefined)?.b; return b instanceof Uint8Array ? Buffer.from(b) : null; };
      const load = (id: Buffer) => id.length === 32 ? blob(id.toString("hex")) : null;
      const named = db.prepare(grok ? "SELECT value AS v FROM ItemTable WHERE key = 'agentHost:sessionManifest'" : "SELECT value AS v FROM meta WHERE key = '0'").get() as { v?: string } | undefined;
      const about = JSON.parse(grok ? String(named?.v) : Buffer.from(String(named?.v), "hex").toString("utf8")), root = String(about?.latestRootBlobIdHex ?? about?.latestRootBlobId ?? "");
      if (!/^[0-9a-f]{64}$/.test(root)) return { turns: [], pending: [] };
      if (grok && ![1, 2].includes(about.manifestVersion)) return null;
      const raw = blob(root), at = raw && about.manifestVersion === 2 ? listed(raw) : null, state = raw && (at ? fields(at.rest) : about.manifestVersion === 2 ? null : fields(raw)), turns: Turn[] = [], kept = new Set<string>();
      if (!state) return null;
      const row = at && db.prepare("SELECT value AS b FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key"), key = (n: number) => `agentHost:turns:${String(n).padStart(12, "0")}`;
      const ids = at ? [...(row!.all(key(at.turns[0]), key(at.turns[1])) as { b: Uint8Array }[]).map((r) => Buffer.from(r.b)), ...(at.last ? [Buffer.from(at.last, "hex")] : [])] : all(state, 8);
      for (const id of ids) {
        const key = id.toString("hex"); kept.add(key);
        if (!this.turns.has(key)) { const raw = load(id) ?? id; this.turns.set(key, turnOf(raw, load)); }
        const t = this.turns.get(key); if (t) turns.push(t);
      }
      for (const key of this.turns.keys()) if (!kept.has(key)) this.turns.delete(key);
      // The run going on now is told of here, before its turn has a record of its own.
      const last = turns.at(-1), run = sub(state, 52), status = RUN[num(run, 2) ?? 0];
      if (last && !last.run && run && status) turns[turns.length - 1] = { ...last, run: { id: str(run, 1) ?? "", status, started: num(run, 3), ended: num(run, 4) } };
      const closed = new Set(all(state, 34).map((b) => b.toString("utf8")));
      const pending = all(state, 4).flatMap((b) => { try { return (JSON.parse(b.toString("utf8"))?.content ?? []) as any[]; } catch { return []; } })
        .filter((c) => c?.type === "tool-call" && typeof c.toolCallId === "string" && !closed.has(c.toolCallId)).map((c) => ({ id: c.toolCallId as string, name: String(c.toolName), args: c.args }));
      return { turns, pending };
    } catch { return null; }
    finally { try { db?.close(); } catch { /* closed */ } }
  }
}
