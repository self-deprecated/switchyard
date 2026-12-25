// A Gemini CLI session file (measured on 0.68.0 and 0.70.0): `<GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/
// session-<time>-<id prefix>.jsonl`. The first line is the session's metadata `{sessionId, projectHash, startTime,
// lastUpdated, kind}`; after it, messages `{id, timestamp, type: "user"|"gemini"|"info"|"error"|"warning", content,
// toolCalls?}` (a message written again with the same id replaces it), and edits to both: `{"$set": {...}}` merges into
// the metadata (`summary`, the session's title, among others), `{"$patch": {id | updates, removeIds, orderIds}}` changes
// messages, `{"$rewindTo": id}` drops that message and everything after it. Releases before JSON lines wrote one JSON
// object, `session-….json`, with the metadata and a `messages` list; that's read too.
import { readFileSync, statSync, type BigIntStats } from "node:fs";
import { iso, JsonLines, project, type Msg, type Projection } from "../acp/session.ts";

/** A message's text: a string, or its parts' text joined. */
export function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p: any) => typeof p?.text === "string" && !p.thought ? p.text : "").join("") : "";
}

/**
 * What Gemini itself leaves out of a session's history: its own context, hook context, slash commands, `?` help. Words
 * Driver sends that start with "/" go with a space in front (acp/adapter.ts `promptText`), so they're the user's words.
 */
export const ignoredUserText = (raw: string) => { const t = raw.trim(); return !t || raw.startsWith("/") || raw.startsWith("?") || t.startsWith("<session_context>") || t.startsWith("<hook_context>"); };

/** What's kept of a message: all `view` reads. The rest (tool results, diffs, images) is most of a file, and never read again. */
type Kept = { id: string; timestamp: unknown; type: unknown; text: string; calls: boolean };
const kept = (m: any): Kept => ({ id: m.id, timestamp: m.timestamp, type: m.type, text: partsText(m.content), calls: Array.isArray(m.toolCalls) && m.toolCalls.length > 0 });

/** The metadata kept, for the same reason: a `$set` can carry a whole history (`messages`, which older releases wrote). */
const META = ["sessionId", "projectHash", "startTime", "lastUpdated", "summary", "kind"] as const;

export class GeminiSession {
  readonly path: string;
  private readonly lines: JsonLines | null;
  private meta: Partial<Record<typeof META[number], unknown>> = {};
  private messages = new Map<string, Kept>();
  private cached: { asks: string[]; projection: Projection } | null = null;
  /** Which version of an old-format file `messages` came from; "" while that isn't certain. */
  private stamp = "";
  mtime = "";
  /** Whether the last read got all there was: not when the system refused a file for a moment, which the next one tries again. */
  whole = false;

  constructor(path: string) { this.path = path; this.lines = path.endsWith(".jsonl") ? new JsonLines(path) : null; }

  get id(): string | null { return typeof this.meta.sessionId === "string" ? this.meta.sessionId : null; }
  get projectHash(): string | null { return typeof this.meta.projectHash === "string" ? this.meta.projectHash : null; }
  get startTime(): string | null { return iso(this.meta.startTime); }
  get lastUpdated(): string | null { return iso(this.meta.lastUpdated); }
  get summary(): string | null { return typeof this.meta.summary === "string" && this.meta.summary.trim() ? this.meta.summary.trim() : null; }
  /** "main" for a session the user had; a subagent's has its own kind. Older files have none. */
  get kind(): string { return typeof this.meta.kind === "string" ? this.meta.kind : "main"; }

  read(): void {
    this.whole = false;
    // As bigints: a Windows file id is too big for a number. The time is rounded as a plain stat's `mtime` is.
    const asked = Date.now();
    let st: BigIntStats;
    try { st = statSync(this.path, { bigint: true }); } catch { return; }
    const size = Number(st.size);
    this.mtime = new Date(Math.round(Number(st.mtimeNs / 1_000_000_000n) * 1000 + Number(st.mtimeNs % 1_000_000_000n) / 1e6)).toISOString();
    if (!this.lines) {
      // A whole JSON file, written at once: read again when it changes. Its version was taken before it's read, so a
      // write during the read shows as a change next time.
      const stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      if (stamp === this.stamp) { this.whole = true; return; }
      try {
        const text = readFileSync(this.path, "utf8"); this.whole = true;
        const o = JSON.parse(text);
        this.meta = {}; this.messages = new Map();
        this.setMeta(Object(o));
        for (const m of Array.isArray(o?.messages) ? o.messages : []) if (typeof m?.id === "string") this.messages.set(m.id, kept(m));
        this.cached = null;
        // Changed in the last 2 s, the coarsest clock a file system has (FAT's): another write could leave the same
        // stamp, so the next read reads it again.
        const changed = Number(st.mtimeMs > st.ctimeMs ? st.mtimeMs : st.ctimeMs);
        this.stamp = asked - changed > 2000 ? stamp : "";
      } catch { /* half-written: the next read gets it */ }
      return;
    }
    const { records, reset } = this.lines.read();
    if (reset) { this.meta = {}; this.messages = new Map(); }
    if (records.length || reset) this.cached = null;
    for (const r of records) this.apply(r);
    this.whole = this.lines.offset === size;
  }

  private setMeta(r: any) { for (const k of META) if (k in r) this.meta[k] = r[k]; }

  private apply(r: any) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return;
    if (typeof r.$rewindTo === "string") {
      let found = false;
      for (const id of [...this.messages.keys()]) { if (id === r.$rewindTo) found = true; if (found) this.messages.delete(id); }
      if (!found) this.messages.clear();
    } else if (r.$patch && typeof r.$patch === "object") {
      const p = r.$patch;
      for (const u of [...(typeof p.id === "string" ? [p] : []), ...(Array.isArray(p.updates) ? p.updates : [])]) {
        const m = typeof u?.id === "string" ? this.messages.get(u.id) : undefined;
        // Its `toolCalls` only replace results: they never add or remove a call.
        if (m && u.content !== undefined) m.text = partsText(u.content);
      }
      for (const id of Array.isArray(p.removeIds) ? p.removeIds : []) this.messages.delete(id);
      if (Array.isArray(p.orderIds)) {
        const ordered = p.orderIds.filter((id: unknown) => typeof id === "string" && this.messages.has(id)) as string[];
        const set = new Set(ordered), next = new Map<string, Kept>();
        for (const [id, m] of this.messages) if (!set.has(id)) next.set(id, m);
        for (const id of ordered) next.set(id, this.messages.get(id)!);
        this.messages = next;
      }
    } else if (r.$set && typeof r.$set === "object") this.setMeta(r.$set);
    else if (typeof r.sessionId === "string" && typeof r.projectHash === "string") this.setMeta(r);
    else if (typeof r.id === "string") { this.messages.delete(r.id); this.messages.set(r.id, kept(r)); }
  }

  /** The messages as the projection reads them. */
  private msgs(): Msg[] {
    const out: Msg[] = [];
    let inTurn = false;
    for (const m of this.messages.values()) {
      const at = iso(m.timestamp);
      if (m.type === "user") {
        if (ignoredUserText(m.text)) continue;
        out.push({ id: m.id, at, k: "u", text: m.text.trim() }); inTurn = true;
      } else if (m.type === "gemini") {
        out.push({ id: m.id, at, k: "a", text: m.text, final: !m.calls });
        if (m.calls) out.push({ id: `${m.id}:tools`, at, k: "t" });
        inTurn = m.calls;
      } else if (m.type === "error" && inTurn) { out.push({ id: m.id, at, k: "e" }); inTurn = false; }
    }
    return out;
  }
  private view() { return this.cached ??= (() => { const msgs = this.msgs(); return { asks: msgs.flatMap((m) => m.k === "u" ? [m.text] : []), projection: project(msgs) }; })(); }
  get projection(): Projection { return this.view().projection; }
  /** Whether the user has said anything in it yet (Gemini leaves files for sessions that never started). */
  get started(): boolean { return this.view().asks.length > 0; }
  /** Whether a user message with exactly these words is in it, after the first `after` user messages. */
  says(words: string, after = 0): boolean {
    return this.view().asks.slice(after).includes(words.trim());
  }
  get userCount(): number { return this.view().asks.length; }
}
