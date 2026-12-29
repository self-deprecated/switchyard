// A stand-in for the service a Grok Build window runs (src/cursor/host.ts), on a real private socket, as 2.0.31 answers. It
// keeps its sessions on disk as Grok does (store.mjs), and records what it's asked.
import http2 from "node:http2";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { grokSession } from "./store.mjs";

export type FakeTurn = { id: string; ask?: string; at: number; says?: string; run?: string; ended?: number; shell?: object[]; edited?: boolean; plan?: string; simulated?: boolean };
type Session = { cwd: string; turns: FakeTurn[]; run: string | null; queue: { turnId: string; text: string; messageId: string }[]; waits: any[]; injected: Map<string, any>; attached: Set<(m: object) => void>; title?: string };

export class FakeHost {
  readonly root: string;
  readonly socket: string;
  readonly sessions = new Map<string, Session>();
  /** Every write asked for: method and body. */
  readonly asked: { method: string; body: any }[] = [];
  /** Takes requests and never answers them. */
  mute = false;
  /** Does what these ask, and never says so. */
  readonly loses = new Set<string>();
  /** Answers these with nothing in them, having done nothing. */
  readonly empty = new Set<string>();
  /** Says it took words as a turn, which never comes. */
  drops = false;
  /** How many answers to interactions fail first. */
  failing = 0;
  /** How long a queued turn is neither queued nor running before it runs. */
  gapMs = 0;
  /** A step of the running turn ends at once, so words steered into it go in; false: it's in one long step. */
  steps = true;
  private readonly watching = new Set<{ id: string; send: (m: object) => void }>();
  private readonly server = http2.createServer();
  private readonly open = new Set<http2.ServerHttp2Session>();
  constructor(home: string, name = `daemon-${process.pid}`) { this.root = join(home, "agent-host"); this.socket = join(this.root, `${name}.sock`); }

  /** `window`: false for the service of a `grok -p` run. */
  async start(mode = 0o600, window = true): Promise<this> {
    for (const d of ["sessions", "session-leases"]) mkdirSync(join(this.root, d), { recursive: true });
    this.server.on("session", (s) => { this.open.add(s); s.on("close", () => this.open.delete(s)); s.on("error", () => {}); });
    this.server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
      const method = String(headers[":path"]).split("/").at(-1)!, chunks: Buffer[] = [];
      stream.on("error", () => {});
      stream.on("data", (d: Buffer) => { chunks.push(d); if (headers["content-type"] === "application/connect+json") this.stream(stream, method, JSON.parse(Buffer.concat(chunks).subarray(5).toString())); });
      stream.on("end", () => { if (headers["content-type"] === "application/json") this.unary(stream, method, JSON.parse(Buffer.concat(chunks).toString() || "{}")); });
    });
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\grok-test-${randomUUID().replaceAll("-", "")}` : this.socket;
    await new Promise<void>((done) => this.server.listen(pipe, done));
    // On Windows the file names the pipe.
    if (process.platform === "win32") writeFileSync(this.socket, `${pipe.slice(9)} ${process.pid}\n`); else chmodSync(this.socket, mode);
    if (window) writeFileSync(`${this.socket}.ho`, "");
    return this;
  }
  async stop() { for (const s of this.open) s.destroy(); await new Promise<void>((done) => this.server.close(() => done())); for (const f of [this.socket, `${this.socket}.ho`]) rmSync(f, { force: true }); }

  /** A session open in this window. */
  add(cwd: string, turns: FakeTurn[], id: string = randomUUID()): string {
    this.sessions.set(id, { cwd, turns, run: null, queue: [], waits: [], injected: new Map(), attached: new Set() });
    writeFileSync(join(this.root, "session-leases", `${id}.lock`), `${process.pid}\n${this.socket}\n${process.pid}\n1\nboot\n`);
    this.save(id);
    return id;
  }
  save(id: string) { const s = this.sessions.get(id)!; grokSession(this.root, id, s.cwd, s.turns); }
  private tell(id: string, u: object) { for (const send of this.sessions.get(id)!.attached) send({ interactionUpdate: u }); }
  private shown(id: string, text: string, messageId: string) {
    const s = this.sessions.get(id)!;
    s.turns.push({ id: messageId, ask: text, at: Date.now(), run: "running" }); this.save(id);
    this.tell(id, { userMessageAppended: { userMessage: { text, messageId } } });
  }
  /** The user types, or a queued message's turn comes. */
  begin(id: string, text: string, turnId: string = randomUUID(), messageId: string = randomUUID()) { this.sessions.get(id)!.run = turnId; this.shown(id, text, messageId); return turnId; }
  /** The running turn ends, and the next queued one begins. */
  end(id: string, says = "Done.", run = "completed") {
    const s = this.sessions.get(id)!, t = s.turns.at(-1)!;
    Object.assign(t, { says, run, ended: Date.now() }); s.run = null; s.waits = []; this.save(id); this.waiting(id);
    const next = s.queue.shift(); if (next) setTimeout(() => this.begin(id, next.text, next.turnId, next.messageId), this.gapMs);
  }
  /** Something waits on the user in the running turn. */
  wait(id: string, what: object) { const s = this.sessions.get(id)!; s.waits.push({ interactionId: randomUUID(), turnId: s.run, ...what }); this.waiting(id); return s.waits.at(-1).interactionId as string; }
  question(id: string, questions: object[] = [{ id: "q1", prompt: "Which one?", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }], more: object = {}) { return this.wait(id, { interactionQuery: { askQuestionInteractionQuery: { args: { questions }, ...more } } }); }
  private waiting(id: string) { for (const w of this.watching) if (w.id === id) w.send({ state: { interactions: this.sessions.get(id)!.waits } }); }

  private stream(stream: http2.ServerHttp2Stream, method: string, body: any) {
    if (this.mute) return;
    stream.respond({ ":status": 200, "content-type": "application/connect+json" });
    const send = (m: object) => { if (stream.destroyed) return; const b = Buffer.from(JSON.stringify(m)), h = Buffer.alloc(5); h.writeUInt32BE(b.length, 1); stream.write(Buffer.concat([h, b])); };
    const s = this.sessions.get(body.sessionId);
    send({ keepalive: true });
    if (method === "WatchSessionInteractions") { const w = { id: body.sessionId, send }; this.watching.add(w); stream.on("close", () => this.watching.delete(w)); send({ snapshot: s?.waits.length ? { interactions: s.waits } : {} }); }
    else if (method === "AttachSession" && s) { s.attached.add(send); stream.on("close", () => s.attached.delete(send)); }
    else if (method === "WatchSessions") send({ snapshot: { sessions: [] } });
  }
  private unary(stream: http2.ServerHttp2Stream, method: string, body: any) {
    if (method !== "ListSessions") this.asked.push({ method, body });
    if (this.mute) return;
    if (this.empty.has(method)) { stream.respond({ ":status": 200, "content-type": "application/json" }); return stream.end("{}"); }
    const answer = (o: object, status = 200) => { if (stream.destroyed || this.loses.has(method)) return; stream.respond({ ":status": status, "content-type": "application/json" }); stream.end(JSON.stringify(o)); };
    const id = body.sessionId, s = this.sessions.get(id);
    if (method === "ListSessions") return answer({ sessions: [...this.sessions].filter(([k, v]) => (!id || k === id) && (!body.activeOnly || v.run)).map(([k, v]) => ({ sessionId: k, status: `AGENT_HOST_SESSION_STATUS_${v.waits.length ? "AWAITING_INPUT" : v.run ? "RUNNING" : "IDLE"}`, ...(v.run ? { runningTurnId: v.run } : {}), ...(v.queue.length ? { queuedTurnIds: v.queue.map((q) => q.turnId) } : {}) })) });
    if (!s) return answer({ code: "failed_precondition", message: `session ${id} already has an active writer` }, 400);
    const queue = (text: string, messageId: string) => {
      const turnId = randomUUID();
      if (s.run) s.queue.push({ turnId, text, messageId }); else if (!this.drops) setTimeout(() => this.begin(id, text, turnId, messageId), 5);
      answer({ turnId, deliveredAs: "AGENT_HOST_SEND_DELIVERY_QUEUE" });
    };
    if (method === "SendMessage") return queue(body.text, body.messageId);
    if (method === "SendAction") {
      const i = body.action.injectContextAction, m = i.userContext.userMessage, state = (k: string) => this.tell(id, { contextInjectionState: { injectionId: i.injectionId, state: { [k]: {} } } });
      if (i.withdraw) { answer({ turnId: s.run }); if (s.injected.delete(i.injectionId)) state("cancelled"); return; }
      if (s.run !== i.expectedRunId) return queue(m.text, m.messageId);
      answer({ turnId: s.run, deliveredAs: "AGENT_HOST_SEND_DELIVERY_STEERED" });
      state("queued"); s.injected.set(i.injectionId, m);
      if (this.steps) setTimeout(() => { if (s.injected.delete(i.injectionId)) { this.shown(id, m.text, m.messageId); state("delivered"); } }, 20);
      return;
    }
    if (method === "RespondToInteraction") {
      if (this.failing-- > 0) return answer({ code: "internal", message: "not now" }, 500);
      const at = s.waits.findIndex((w) => w.interactionId === body.interactionId);
      answer({ status: `AGENT_HOST_INTERACTION_RESPONSE_STATUS_${at < 0 ? "ALREADY_RESOLVED" : "ACCEPTED"}` });
      if (at >= 0) { s.waits.splice(at, 1); this.waiting(id); }
      return;
    }
    if (method === "InterruptTurn") { const on = s.run === body.turnId; answer({ interrupted: on }); if (on) this.end(id, "", "interrupted"); return; }
    answer({ code: "unimplemented", message: method }, 501);
  }
}
