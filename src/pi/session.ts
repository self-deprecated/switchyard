// A Pi session file, read incrementally into the little Driver needs. Format v3 (docs/session-format.md in Pi): the
// first line is a header `{type:"session",id,cwd,timestamp}`; every other line is an entry `{type,id,parentId,timestamp}`
// and the entries form a tree. The active branch is the parent chain up from the file's last entry, which is where Pi
// puts its leaf when it opens the session. Messages: `{type:"message",message:{role,content,stopReason?}}`.
import { openSync, closeSync, readSync, fstatSync, type BigIntStats } from "node:fs";
import type { Checks, ItemStatus, PastReply } from "../contract.ts";
import { checksIn, fold, receipts, stepsOf, type OwnChecks, type Places, type Ran, type Step } from "../checks.ts";
import { wordless } from "../claude/transcript.ts";
import { EARLIER_MAX, limited } from "../work.ts";
import { Tail } from "../util.ts";
import { digest, joins, recordAt, seenOf, type Reader, type Ref, type Seen, type State } from "../cache.ts";
import { digestOf, newest, type Write } from "../typed.ts";

/** A message's text: a string, or its text blocks joined. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("") : "";
}

/** Pi's `parseSkillBlock`: a message sent with `/skill:<name>`, the skill's whole file, then the user's words if any. */
const SKILL_BLOCK = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;
/** What the user asked in a message: with a skill, only their words after it, or `/skill:<name>` when there are none. */
function asked(text: string): string {
  const skill = SKILL_BLOCK.exec(text);
  return skill ? skill[4]?.trim() || `/skill:${skill[1]}` : text;
}

const iso = (v: unknown): string | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

/** Long prompts and progress notes are cut; a finished reply is kept whole (it's what Driver reads out). */
const PROMPT_CHARS = 20_000, NOTE_CHARS = 4000;

/**
 * Every entry keeps only its parent, so the branch can be walked; messages keep what the briefing and reports read.
 * `u`: a user message (its words). `a`: an assistant message (how it stopped, its text). `t`: a tool result (the checks and edits it ends).
 */
type Node = { id: string; p: string | null; at: string | null } & ({ k: "u"; text: string } | { k: "a"; stop: string | null; text: string; from: Where } | { k: "t"; steps: Step[] } | { k: "o" });
/** Which bytes of the file an entry is. */
type Where = [at: number, length: number];
/** The words 10 & 2 keeps of an entry, from the entry itself: read once as it's met, and again when they're restored. */
const nameIn = (e: any): string | null => e.name.trim() || null;
const firstIn = (e: any): string => limited(asked(textOf(e.message.content).trim()));
const saidIn = (e: any): { stop: string | null; text: string } => {
  const stop = typeof e.message.stopReason === "string" ? e.message.stopReason : null, text = textOf(e.message.content);
  return { stop, text: stop === "stop" || stop === "length" ? text : text.slice(0, NOTE_CHARS) };
};

/** What the entries of a branch come to so far, one after another (`step`): all that the ones after them go by. */
type Reply = { runId: string | null; id: string; at: string; text: string; prompt: string | null; from: Where; checks?: Checks };
type Fold = Omit<Projection, "progress" | "replies" | "times" | "checks" | "soFar" | "askedId"> & {
  progress: { text: string; from: Where } | null; prompt: { id: string; text: string } | null; replies: Map<string, Reply>;
  /** When the replies that `restore` left in the file finished, by their key in `replies`. */
  older: Map<string, string>;
  /** What the current run ran of its checks and edited, in order, and where the session's test runs stood before it (checks.ts `fold`). */
  steps: Step[]; tested: Places;
};
const START: Fold = { status: "idle", unanswered: false, updatedAt: null, lastRunAt: null, wroteAt: null, progress: null, prompt: null, writes: [], replies: new Map(), older: new Map(), steps: [], tested: {} };
/** The newest reply; of two at the same time, the one whose run came first. */
const newestOf = (f: Fold): Reply | undefined => [...f.replies.values()].reduce<Reply | undefined>((a, b) => a && a.at.localeCompare(b.at) >= 0 ? a : b, undefined);
/** Every reply's key and time, newest first. */
const timesOf = (f: Fold): [string, string][] => [...[...f.replies].map(([key, r]): [string, string] => [key, r.at]), ...f.older].sort(([, a], [, b]) => b.localeCompare(a));

export type Projection = {
  status: ItemStatus;
  /** The last message waits on Pi (the user's words or a tool's result, with no reply yet). */
  unanswered: boolean;
  updatedAt: string | null;
  lastRunAt: string | null;
  wroteAt: string | null;
  progress: string | null;
  replies: PastReply[];
  /** When the latest reply and those before it finished, newest first: known after a restart too, unlike the older `replies`. */
  times: { at: string }[];
  /** The checks of the run the latest reply ended, and of the run still going so far. */
  checks: Checks | undefined; soFar: Checks | undefined;
  /** The user's latest message, which names the run it began (`PastReply.runId`). */
  askedId: string | null;
  /**
   * What a person typed (`WorkItem.typed`, typed.ts): the user's messages on the active branch after its first, which Pi
   * doesn't say a person typed (a session a script started looks the same), so it's never counted. Not known to be at
   * this computer (`desk` false): an extension's `sendUserMessage` writes the same user message, so none of them ends
   * Away (the Skeptic on 3.9 and 3.10: in doubt, not yours). An extension's notice is a custom message, not the user's.
   */
  writes: Write[];
};

export class PiSession implements Reader {
  readonly path: string;
  offset = 0;
  id: string | null = null;
  cwd: string | null = null;
  createdAt: string | null = null;
  version: number | null = null;
  name: string | null = null;
  /**
   * The first user message in the file (`asked`: a skill's own words), cut to its start and end (`limited`), and its time
   * (the header's, if the entry has none).
   */
  first: { text: string; at: string | null; from: Where } | null = null;
  private named: Where | null = null;
  mtime = new Date(0).toISOString();
  /** The header was read and isn't a Pi session's. */
  invalid = false;
  private nodes = new Map<string, Node>();
  private last: string | null = null;
  private lines = 0;
  private tail = new Tail();
  private dropping = false;
  private inode: bigint | null = null;
  private cached: Projection | null = null;
  /** What `cached` was made from. */
  private folded: Fold = START;
  file: BigIntStats | null = null;
  seen: Seen | null = null;
  stub = false;
  /** Where the entry being applied is. */
  private here: Where = [0, 0];
  /**
   * What another process had made of the file up to where this one read on (`restore`): the active branch, folded, with only
   * its newest reply's words, and the ids of all the entries. Null once it's been read from its start.
   */
  private base: { fold: Fold; ids: string } | null = null;
  private known: Set<string> | null = null;
  /** Something came after `base` that it doesn't say enough for: all of it is read again before it's looked at. */
  private lost = false;
  /** Checks and edits still waiting for their results, by the call's id: what they are, never what was typed. */
  private calls = new Map<string, Ran | "edit">();
  private readonly own: OwnChecks;
  constructor(path: string, own: OwnChecks = {}) { this.path = path; this.own = own; }

  /** Reads what's new since the last read; with `limit`, stops once that many bytes of the file have been read. */
  read(limit = Infinity): void {
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return; }
    try {
      // File ids as bigints: a Windows one (NTFS's, a sequence number in its high bits) is too big for a number.
      const st = fstatSync(fd, { bigint: true }), size = Number(st.size);
      let last = 0;
      if ((this.inode !== null && this.inode !== st.ino) || size < this.offset || !joins(fd, st, this.offset, this.seen)) Object.assign(this, new PiSession(this.path, this.own));
      this.inode = st.ino; this.file = st;
      this.mtime = st.mtime.toISOString();
      const buffer = Buffer.alloc(this.offset < size ? 64 * 1024 : 0);
      while (this.offset < Math.min(size, limit)) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - this.offset), this.offset);
        if (!n) break;
        this.offset += n; last = n;
        const chunk = buffer.subarray(0, n);
        let pos = 0, end: number;
        while ((end = chunk.indexOf(10, pos)) !== -1) {
          if (!this.dropping) {
            let entry: unknown;
            const bytes = this.tail.end(chunk.subarray(pos, end));
            this.here = [this.offset - n + end - bytes.length, bytes.length];
            try { entry = JSON.parse(bytes.toString("utf8")); } catch { entry = null; }
            this.apply(entry);
          }
          this.dropping = false;
          pos = end + 1;
        }
        if (!this.dropping) this.tail.add(chunk.subarray(pos));
        // Images and big tool output make long lines. An unfinished one is never kept without bound.
        if (this.tail.length > 16 * 1024 * 1024) { this.tail.clear(); this.dropping = true; }
        this.cached = null;
      }
      if (last) this.seen = seenOf(fd, st, this.offset, buffer.subarray(0, last));
    } finally { closeSync(fd); }
  }

  apply(e: any): void {
    this.lines++;
    if (!e || typeof e !== "object") return;
    if (this.lines === 1) {
      if (e.type !== "session" || typeof e.id !== "string") { this.invalid = true; return; }
      this.id = e.id; this.cwd = typeof e.cwd === "string" ? e.cwd : null; this.createdAt = iso(e.timestamp);
      this.version = typeof e.version === "number" ? e.version : 1;
      return;
    }
    if (this.invalid) return;
    // Version 1 files have no ids: each entry follows the one before.
    const id = typeof e.id === "string" ? e.id : `#${this.lines}`;
    const parent = "parentId" in e ? (typeof e.parentId === "string" ? e.parentId : null) : this.last;
    const at = iso(e.timestamp);
    if (e.type === "session_info" && typeof e.name === "string") { this.name = nameIn(e); this.named = this.here; }
    let node: Node = { id, p: parent, at, k: "o" };
    if (e.type === "message" && e.message && typeof e.message === "object") {
      const m = e.message;
      if (m.role === "user") {
        const text = textOf(m.content);
        node = { id, p: parent, at, k: "u", text: text.slice(0, PROMPT_CHARS) };
        if (this.first === null && text.trim()) this.first = { text: firstIn(e), at: at ?? this.createdAt, from: this.here };
      } else if (m.role === "assistant") {
        node = { id, p: parent, at, k: "a", ...saidIn(e), from: this.here };
        for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall" && typeof b.id === "string") {
          const ran = b.name === "edit" || b.name === "write" ? "edit" : b.name === "bash" && typeof b.arguments?.command === "string" ? checksIn(b.arguments.command, this.own) : null;
          if (ran) this.calls.set(b.id, ran === "edit" ? ran : wordless(ran));
        }
      } else if (m.role === "toolResult") node = { id, p: parent, at, k: "t", steps: this.ended(m) };
    }
    if (this.base) {
      // Only an entry that goes on from the last can be added to what was made of them: not one on another branch, nor one
      // that takes an earlier one's id.
      this.known ??= new Set(this.base.ids.split("\n"));
      if (parent !== this.last || this.known.has(id)) this.lost = true;
      this.known.add(id);
    }
    this.nodes.set(id, node);
    this.last = id;
  }

  /**
   * What a tool's result ends. Pi's bash gives an exit of 0 no error, and any other one as an error whose last line says it
   * (measured on 1.11.0); one with another end (stopped, timed out, refused by an extension) says nothing of its checks.
   */
  private ended(m: any): Step[] {
    const call = this.calls.get(m.toolCallId);
    if (!call) return [];
    this.calls.delete(m.toolCallId);
    if (call === "edit") return m.isError === true ? [] : ["edit"];
    const text = textOf(m.content), exit = /(?:^|\n\n)Command exited with code [1-9]\d*$/;
    return stepsOf(call, m.isError === false ? true : m.isError === true && exit.test(text) ? false : null, m.isError === true ? text.replace(exit, "") : text, this.cwd);
  }

  /** The active branch, oldest first: the parent chain up from the last entry. */
  private branch(): Node[] {
    const out: Node[] = [], seen = new Set<string>();
    for (let id = this.last; id !== null && !seen.has(id);) {
      seen.add(id);
      const node = this.nodes.get(id);
      if (!node) break;
      out.push(node); id = node.p;
    }
    return out.reverse();
  }

  /** What the active branch comes to, from `base` on when there is one. */
  private fold(): Fold {
    const from = this.base?.fold ?? START, f: Fold = { ...from, writes: [...from.writes], replies: new Map(from.replies), older: new Map(from.older), steps: [...from.steps] };
    for (const node of this.base ? this.nodes.values() : this.branch()) this.step(f, node);
    f.writes = newest(f.writes);
    return f;
  }
  private step(f: Fold, node: Node) {
    if (node.k === "o") return;
    f.updatedAt = node.at ?? f.updatedAt;
    if (node.k === "u") {
      if (f.prompt && node.at) f.writes.push({ at: node.at, digest: digestOf(node.text), desk: false });
      f.prompt = { id: node.id, text: node.text }; f.wroteAt = node.at;
      f.status = "idle"; f.unanswered = true; f.progress = null;
      if (f.steps.length) { f.tested = fold(f.steps, f.tested).after; f.steps = []; }
    } else if (node.k === "t") { f.unanswered = true; f.steps.push(...node.steps); }
    else {
      f.unanswered = false;
      if (node.text.trim()) f.progress = { text: node.text.slice(0, NOTE_CHARS), from: node.from };
      const outcome: ItemStatus | null = node.stop === "stop" || node.stop === "length" ? "completed" : node.stop === "error" ? "failed" : node.stop === "aborted" ? "cancelled" : null;
      if (outcome) {
        f.status = outcome; f.lastRunAt = node.at ?? f.lastRunAt; f.progress = null;
        if (outcome === "completed" && node.text.trim() && node.at) {
          const runId = f.prompt?.id ?? null, before = this.base && newestOf(f);
          // A clock that went back: which reply is the newest now can be one `base` doesn't have.
          if (before && before.at.localeCompare(node.at) >= 0) this.lost = true;
          f.older.delete(runId ?? node.id);
          f.replies.set(runId ?? node.id, { runId, id: node.id, at: node.at, text: node.text, prompt: f.prompt?.text ?? null, from: node.from, checks: receipts(f.steps, f.tested) });
        }
      } else f.status = "idle";
    }
  }
  /**
   * What the active branch says: how its latest run ended, and every finished run's reply with the words that started it
   * (once restored, only the newest one's, without them, until it's read `whole`).
   */
  get projection(): Projection {
    if (this.cached) return this.cached;
    let f = this.fold();
    if (this.lost) { this.whole(); f = this.fold(); }
    this.folded = f;
    const { prompt, progress, replies, older: _older, steps, tested, ...rest } = f;
    return this.cached = { ...rest, checks: newestOf(f)?.checks, soFar: receipts(steps, tested), askedId: prompt?.id ?? null, times: timesOf(f).slice(0, EARLIER_MAX + 1).map(([, at]) => ({ at })), progress: progress?.text ?? null, replies: [...replies.values()].sort((a, b) => b.at.localeCompare(a.at)).map(({ runId, id, at, text, prompt }) => ({ runId, messageId: id, at, text, prompt })) };
  }

  /** Whether the file was longer than what's been read of it when last looked at (true when it never was). */
  get more(): boolean { return !this.file || this.offset < Number(this.file.size); }
  /** Reads a restored one from its start, for all that `save` leaves out. One that's gone stays as it was. */
  whole(): void {
    if (!this.base && !this.stub) return;
    const whole = new PiSession(this.path, this.own);
    whole.read();
    if (whole.offset) Object.assign(this, whole);
  }
  /**
   * What another process needs to read on from the last whole line (cache.ts): never a word of the session, only where its
   * name, its first words and its newest are. Null when those aren't there any more.
   */
  save(stub: boolean): State | null {
    const { id, cwd, createdAt, version, invalid, lines, dropping } = this, offset = dropping ? this.offset : this.offset - this.tail.length;
    const header = { stub, id, cwd, createdAt, version, invalid, lines, dropping, offset };
    if (stub) return header;
    void this.projection;
    const { prompt, progress, replies, older: _older, ...run } = this.folded, reply = newestOf({ ...START, replies }), ids = [...(this.base?.ids ? [this.base.ids] : []), ...this.nodes.keys()];
    if ([...this.nodes.keys()].some((id) => id.includes("\n"))) return null;
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return null; }
    /** An entry's place and digest, when what's there still says `words`. */
    const ref = <T,>([at, length]: Where, of: (e: any) => T, words: T): Ref => {
      const bytes = Buffer.alloc(length);
      if (readSync(fd, bytes, 0, length, at) !== length || of(JSON.parse(bytes.toString("utf8"))) !== words) throw new Error("The file isn't as it was.");
      return [at, length, digest(bytes)];
    };
    const { first } = this;
    try {
      return { ...header, last: this.last, ids: ids.join("\n"), run, calls: [...this.calls], prompt: prompt?.id ?? null, name: this.name !== null && this.named ? ref(this.named, nameIn, this.name) : null,
        first: first && { at: first.at, from: ref(first.from, firstIn, first.text) }, progress: progress && ref(progress.from, (e) => saidIn(e).text.slice(0, NOTE_CHARS), progress.text),
        older: timesOf(this.folded).filter(([key]) => key !== (reply?.runId ?? reply?.id)).slice(0, EARLIER_MAX),
        reply: reply && { runId: reply.runId, id: reply.id, at: reply.at, checks: reply.checks, from: ref(reply.from, (e) => saidIn(e).text, reply.text) } };
    } catch { return null; } finally { closeSync(fd); }
  }
  /**
   * What `save` gave, with its words read from `fd`, the same file: throws when an entry isn't as it was. `header`: only
   * that is wanted of it.
   */
  static restore(path: string, state: any, fd: number, header = false, own: OwnChecks = {}): PiSession {
    const t = new PiSession(path, own), { id, cwd, createdAt, version, invalid, lines, dropping, offset } = state, st = fstatSync(fd, { bigint: true });
    Object.assign(t, { id, cwd, createdAt, version, invalid, lines, dropping, offset, stub: state.stub || header, inode: st.ino, mtime: st.mtime.toISOString() });
    if (t.stub) return t;
    const words = <T,>(ref: Ref | null, of: (e: any) => T): { words: T; from: Where } | null => ref && { words: of(recordAt(fd, ref)), from: [ref[0], ref[1]] };
    const name = words(state.name, nameIn), first = words(state.first?.from ?? null, firstIn), progress = words(state.progress, (e) => saidIn(e).text.slice(0, NOTE_CHARS)), said = words(state.reply?.from ?? null, (e) => saidIn(e).text);
    if (name) { t.name = name.words; t.named = name.from; }
    if (first) t.first = { text: first.words, at: state.first.at, from: first.from };
    const { runId, id: messageId, at, checks } = state.reply ?? {};
    t.last = state.last; t.calls = new Map(state.calls);
    t.base = { ids: state.ids, fold: { ...state.run, prompt: state.prompt === null ? null : { id: state.prompt, text: "" }, progress: progress && { text: progress.words, from: progress.from },
      replies: new Map(said ? [[runId ?? messageId, { runId, id: messageId, at, text: said.words, prompt: null, from: said.from, checks }]] : []), older: new Map(state.older) } };
    return t;
  }
}
