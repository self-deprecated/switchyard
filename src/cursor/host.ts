// Grok Build's own way in, which needs nothing installed: every `grok` window runs a background service, the agent host,
// that keeps its sessions and listens on a private socket (`~/.grok/agent-host/daemon-<pid>.sock`; `daemon.sock` for one that
// windows share, `grok --leader`). `grok agent-host status` lists them. The desktop app has the same one, where Cursor has
// turned it on for the account (`~/.grok/agent-host-daemon/daemon.sock`). It speaks Connect (JSON over HTTP/2) for the
// service `agent.v1.AgentHostService`, which is undocumented: measured on Grok Build 2.0.31, its shapes read in that release's
// own code, and anything that doesn't answer as they say is left alone.
//
// What goes in shows in the window as the user's own, at once. A session is held by one service at a time, and another one
// refuses to write to it, so a send can't split it.
import http2 from "node:http2";
import { connect } from "node:net";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { answersFor } from "../claude/adapter.ts";

/** Grok Build's folder: `$GROK_HOME`, else ~/.grok. */
export const grokHome = (env: NodeJS.ProcessEnv = process.env) => env.GROK_HOME?.trim() || join(homedir(), ".grok");

export type Question = { id: string; prompt: string; options: { id: string; label: string }[]; multiple: boolean };
/** What a session waits on. `questions`: the agent's own, which may be answered; none for a permission, a plan or a form. */
export type Asked = { id: string; questionId: string; text: string; questions: Question[] };
/** A session a service has open now. */
export type Held = { socket: string; status: "idle" | "running" | "waiting"; turnId: string | null; asked: Asked | null };
/** `late`: it was asked and hasn't answered, so it may have done it. */
export type Said = { ok: true; value: any } | { ok: false; late: boolean; code: string; error: string };
/** `busy`: a turn is running that didn't take the words, and nothing would be there to take them after it; none were sent. */
export type Sent = "ok" | "unknown" | "unreachable" | "busy" | { error: string };

/** Nothing listens there: its window has closed. */
const GONE = "gone";
/** One name for a path, whatever links lead to it. */
const real = (path: string) => { try { return join(realpathSync(dirname(path)), basename(path)); } catch { return path; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
/** The folders that keep sessions: the terminal's, one per strict sandbox profile, and the desktop app's (each channel and backend has its own). */
export function storeRoots(home: string): string[] {
  const desktop = list(home).filter((d) => d.startsWith("agent-host-daemon")).map((d) => join(home, d));
  return [join(home, "agent-host"), ...list(join(home, "daemon", "run")).map((d) => join(home, "daemon", "run", d)),
    ...desktop.flatMap((d) => [d, ...list(join(d, "backends")).map((b) => join(d, "backends", b))])];
}
/**
 * Whether a service goes on after the turn it's running. A `grok -p` run's ends with it, and drops what was queued behind;
 * its socket looks like a window's, but only a window has one beside it for handing a session over (on Linux and macOS;
 * on Windows neither does, so nothing is queued there). One that windows share has its leader's.
 */
const stays = (socket: string) => [".ho", ".leader.sock"].some((x) => existsSync(socket + x)) || /[/\\]agent-host-daemon/.test(socket);
/** Whether a socket is this user's alone. On Windows it's a pipe with a name nobody could guess, which the file in the user's own folder gives, and the service's pid ("grok-agent-host-<32 hex digits> 13872"). */
function trusted(path: string): string | null {
  try {
    if (process.platform === "win32") {
      const name = /^(grok-[\w-]*[0-9a-f]{32}) \d+\s*$/.exec(readFileSync(path, "utf8"))?.[1];
      return name ? `\\\\.\\pipe\\${name}` : null;
    }
    const st = lstatSync(path);
    return st.isSocket() && st.uid === process.getuid!() && (st.mode & 0o077) === 0 ? path : null;
  } catch { return null; }
}
/** Where the sockets go instead when a store's path is too long for one, whatever `XDG_RUNTIME_DIR` says (seen on Linux). */
const short = () => { const u = process.getuid?.(); return u === undefined ? [] : [...new Set([`/run/user/${u}`, process.env.XDG_RUNTIME_DIR, tmpdir(), "/tmp"])].flatMap((d) => d ? [join(d, `grok-${u}`)] : []); };
export const socketsIn = (root: string) => list(root).filter((f) => /^daemon(?:-[\w-]+)?\.sock$/.test(f)).map((f) => join(root, f));

function open(socket: string) {
  const session = http2.connect("http://localhost", { createConnection: () => connect(socket) });
  session.on("error", () => {});
  return session;
}
const headers = (method: string, stream: boolean) => ({ ":method": "POST", ":path": `/agent.v1.AgentHostService/${method}`, "content-type": stream ? "application/connect+json" : "application/json", "connect-protocol-version": "1" });

/** One call. */
export function call(socket: string, method: string, body: object, ms: number): Promise<Said> {
  return new Promise((resolve) => {
    const real = trusted(socket);
    if (!real) return resolve({ ok: false, late: false, code: existsSync(socket) ? "unavailable" : GONE, error: "there's no such service" });
    const session = open(real), chunks: Buffer[] = [];
    let connected = false, status = 0;
    const end = (said: Said) => { clearTimeout(timer); session.destroy(); resolve(said); };
    const lost = (error: string, code = "unavailable") => end({ ok: false, late: connected, code, error });
    const timer = setTimeout(() => lost("it didn't answer"), ms);
    session.once("connect", () => { connected = true; });
    // A socket nobody listens on is left by a window that was killed.
    session.once("error", (e) => lost(e.message, !connected && ["ENOENT", "ECONNREFUSED"].includes(String((e as NodeJS.ErrnoException).code)) ? GONE : undefined));
    const r = session.request(headers(method, false));
    r.on("response", (h) => { status = Number(h[":status"]); });
    r.on("data", (d: Buffer) => { chunks.push(d); });
    r.on("error", (e) => lost(e.message));
    r.on("end", () => {
      let value: any;
      try { value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return lost("its answer wasn't JSON"); }
      if (status === 200) end({ ok: true, value });
      else if (typeof value?.code === "string") end({ ok: false, late: false, code: value.code, error: String(value.message ?? value.code) });
      else lost(`it answered ${status}`);
    });
    r.end(JSON.stringify(body));
  });
}
/** A stream's messages as they come, until it ends or what this returns is called. */
export function follow(socket: string, method: string, body: object, on: (m: any) => void, ended: () => void = () => {}): () => void {
  const real = trusted(socket);
  if (!real) { queueMicrotask(ended); return () => {}; }
  const session = open(real), json = Buffer.from(JSON.stringify(body)), head = Buffer.alloc(5);
  let buf = Buffer.alloc(0), over = false;
  const stop = () => { if (over) return; over = true; session.destroy(); ended(); };
  head.writeUInt32BE(json.length, 1);
  session.once("error", stop); session.once("close", stop);
  // Watching never keeps this process up.
  session.once("connect", () => session.unref());
  const r = session.request(headers(method, true));
  r.on("error", stop); r.on("end", stop);
  r.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (let n: number; !over && buf.length >= 5 && buf.length >= 5 + (n = buf.readUInt32BE(1)); buf = buf.subarray(5 + n)) {
      if (buf[0]! & 2) return stop();
      let m: any;
      try { m = JSON.parse(buf.subarray(5, 5 + n).toString("utf8")); } catch { continue; }
      on(m);
    }
  });
  r.end(Buffer.concat([head, json]));
  return stop;
}
const first = (socket: string, method: string, body: object, ms: number) => new Promise<any>((resolve) => {
  const stop = follow(socket, method, body, (m) => { if (!m.keepalive) { resolve(m); stop(); } }, () => { clearTimeout(timer); resolve(null); });
  const timer = setTimeout(() => stop(), ms);
});

/** What a pending interaction asks. Its kind is the service's own: only `askQuestionInteractionQuery` is the agent's question, and one with a settings card in it is a consent. */
export function askedOf(session: string, i: any): Asked {
  const id = String(i?.interactionId), questionId = createHash("sha256").update(session + id).digest("hex").slice(0, 16), q = i?.interactionQuery?.askQuestionInteractionQuery;
  if (q && !q.adminSettingApproval && !q.settingApproval && Array.isArray(q.args?.questions) && q.args.questions.length) {
    const questions: Question[] = q.args.questions.map((x: any) => ({ id: String(x?.id), prompt: String(x?.prompt ?? ""), multiple: x?.allowMultiple === true,
      options: (Array.isArray(x?.options) ? x.options : []).map((o: any) => ({ id: String(o?.id), label: String(o?.label ?? o?.id) })) }));
    return { id, questionId, questions, text: questions.map((x) => x.prompt).join("\n") };
  }
  const command = i?.execApproval?.operation?.shell?.command;
  return { id, questionId, questions: [], text: typeof command === "string" ? `wants to run ${command}` : i?.interactionQuery?.createPlanRequestQuery ? "has a plan for you to approve" : "needs your permission" };
}

const REFUSED = "This needs the user's permission, and they aren't at the computer to give it. Don't try another way; say what you'd do and leave it to them.";
/** What says no to something that needs permission; null for a kind this doesn't know. */
export function refusal(i: any): object | null {
  if (i?.execApproval) return { execApproval: { approved: false, unanswered: true, reason: REFUSED } };
  if (i?.workspaceHookApproval) return { workspaceHookApproval: { approved: false } };
  if (i?.mcpElicitation) return { mcpElicitation: { action: 2 /* decline */ } };
  const kind = ["switchMode", "webSearch", "webFetch", "generateImage"].find((k) => i?.interactionQuery?.[`${k}RequestQuery`]);
  return kind ? { interactionResponse: { [`${kind}RequestResponse`]: { rejected: { reason: REFUSED } } } } : null;
}

const sessionsIn = (r: Said): any[] => r.ok && Array.isArray(r.value?.sessions) ? r.value.sessions.filter((s: any) => typeof s?.sessionId === "string") : [];

export class Hosts {
  readonly home: string;
  /** What each session that's running or waiting is at, by its id, as last looked. */
  active = new Map<string, Held>();
  /** The services that answered then, and those that are there and didn't. */
  answering = new Set<string>();
  silent = new Set<string>();
  private gone = new Set<string>();
  private readonly ms: number;
  private readonly watched = new Map<string, () => void>();
  /** Those that let go of a watch at once, and when: not asked again for a while. */
  private readonly unwatched = new Map<string, number>();
  private looks = 0;
  private looked = 0;
  constructor(home: string, ms = 1500) { this.home = home; this.ms = ms; }
  /** Whether any window may be open, without asking. */
  present(): boolean { return this.sockets().length > 0; }
  private sockets(): string[] { return [...storeRoots(this.home), ...(join(this.home, "agent-host", "daemon-1234567.sock").length > 80 ? short() : [])].flatMap(socketsIn); }

  async look(): Promise<void> {
    const n = ++this.looks;
    const active = new Map<string, Held>(), answering = new Set<string>(), silent = new Set<string>(), gone = new Set<string>();
    await Promise.all(this.sockets().map(async (socket) => {
      const r = await call(socket, "ListSessions", { allWorkspaces: true, activeOnly: true }, this.ms);
      if (!r.ok) { if (r.code === GONE) gone.add(real(socket)); else silent.add(real(socket)); return; }
      answering.add(real(socket));
      await Promise.all(sessionsIn(r).map(async (s) => { active.set(String(s.sessionId), await this.held(socket, s)); }));
    }));
    // One begun after it has said more already.
    if (n < this.looked) return;
    this.looked = n; this.active = active; this.answering = answering; this.silent = silent; this.gone = gone;
  }
  private async held(socket: string, s: any): Promise<Held> {
    const waiting = s.status === "AGENT_HOST_SESSION_STATUS_AWAITING_INPUT", running = s.status === "AGENT_HOST_SESSION_STATUS_RUNNING", id = String(s.sessionId);
    let asked: Asked | null = null;
    if (waiting) {
      // Waited for longer than a list is: on a busy computer it can take a while, and what it asks is all that matters now.
      const m = await first(socket, "WatchSessionInteractions", { sessionId: id }, Math.max(this.ms, 5000)), all: any[] = m?.snapshot?.interactions ?? [];
      const each = all.map((i) => askedOf(id, i)), was = this.active.get(id);
      asked = each.find((a) => a.questions.length) ?? each[0] ?? (was && was.turnId === s.runningTurnId ? was.asked : null) ?? { id: "", questionId: createHash("sha256").update(id + s.runningTurnId).digest("hex").slice(0, 16), text: "needs an answer", questions: [] };
    }
    return { socket, status: waiting ? "waiting" : running ? "running" : "idle", turnId: typeof s.runningTurnId === "string" ? s.runningTurnId : null, asked };
  }
  /**
   * What has session `id` of the store in `root` open: null for nothing, "silent" for a window that doesn't answer. A
   * window's lease on it names its socket; the desktop app has one service for all of its own.
   */
  holder(root: string, id: string): Held | "silent" | null {
    const active = this.active.get(id);
    if (active) return active;
    let socket = join(root, "daemon.sock"), pid = 0;
    if (!/[/\\]agent-host-daemon/.test(root)) {
      try { const l = readFileSync(join(root, "session-leases", `${id}.lock`), "utf8").split(/\r?\n/); socket = l[1] ?? ""; pid = Number(l[0]); } catch { return null; }
    }
    const at = real(socket);
    if (this.answering.has(at)) return { socket, status: "idle", turnId: null, asked: null };
    // Open in a window this couldn't ask, as far as can be told: never taken for closed.
    return this.silent.has(at) || (pid > 0 && !this.gone.has(at) && existsSync(socket) && alive(pid)) ? "silent" : null;
  }
  /** Tells of changes in the windows' sessions as they happen. The desktop app's service isn't watched: it ends once nobody uses it. */
  watch(changed: () => void): void {
    const wanted = new Set([...this.answering].filter((s) => !/[/\\]agent-host-daemon/.test(s) && Date.now() - (this.unwatched.get(s) ?? 0) > 60_000));
    for (const [s, stop] of this.watched) if (!wanted.has(s)) { this.watched.delete(s); stop(); }
    for (const s of wanted) if (!this.watched.has(s)) { this.unwatched.set(s, Date.now()); this.watched.set(s, follow(s, "WatchSessions", { allWorkspaces: true }, (m) => { this.unwatched.delete(s); if (!m.keepalive && !m.snapshot) changed(); }, () => { if (this.watched.delete(s) && !this.unwatched.has(s)) changed(); })); }
  }
  close(): void { const all = [...this.watched.values()]; this.watched.clear(); for (const stop of all) stop(); }

  /** The session as its service has it this moment. */
  async now(socket: string, id: string): Promise<Held | null> {
    const s = sessionsIn(await call(socket, "ListSessions", { allWorkspaces: true, sessionId: id }, Math.max(this.ms, 5000))).find((x) => x.sessionId === id);
    return s ? this.held(socket, s) : null;
  }

  /**
   * The user's words: into the turn that's running, at its next step, or as the next message. They count once the session
   * itself has them, by the id they went with. A turn may be in one long step: after `steerMs` they're taken back, which the
   * service confirms, and queued behind it instead, where the window shows them (`stays`). `own`: the turn they made, if not into
   * one of the user's; `started` hears of it at once, as it may need `mind` before the words show. `tools`: all that turn may
   * use, where the window may do more than this computer lets a message do; then they're never steered, as a turn of the
   * user's has whatever they gave it.
   */
  async send(held: Held, id: string, text: string, timeoutMs: number, tools?: string[], started: (turnId: string) => void = () => {}, steerMs = stays(held.socket) ? Math.min(timeoutMs, 10_000) : timeoutMs): Promise<{ said: Sent; own: string | null }> {
    let own: string | null = null;
    const made = (turnId: unknown) => { if (typeof turnId === "string" && turnId) started(own = turnId); };
    return { said: await this.give(held, id, text, timeoutMs, made, steerMs, tools), own };
  }
  private async give(held: Held, id: string, text: string, timeoutMs: number, made: (turnId: unknown) => void, steerMs: number, tools?: string[]): Promise<Sent> {
    const messageId = randomUUID();
    let state = "", seen = false, wake = () => {};
    const stop = follow(held.socket, "AttachSession", { sessionId: id, clientInstanceId: `switchyard-${messageId}` }, (m) => {
      const u = m.interactionUpdate;
      if (u?.userMessageAppended?.userMessage?.messageId === messageId) seen = true;
      if (u?.contextInjectionState?.injectionId === messageId) { state = Object.keys(u.contextInjectionState.state ?? {})[0] ?? ""; seen ||= state === "delivered"; }
      wake();
    });
    const until = async (done: () => boolean, ms: number) => {
      for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise<void>((r) => { const t = setTimeout(r, Math.min(250, ms)); wake = () => { clearTimeout(t); r(); }; });
      return done();
    };
    // Its answer is lost, but not the words: the turn they're in now may be one of their own.
    const late = async () => {
      if (!await until(() => seen, timeoutMs)) return "unknown";
      const now = await this.now(held.socket, id);
      if (now?.turnId !== held.turnId) made(now?.turnId);
      return "ok";
    };
    // Taken as a turn of its own: shown by now, or waiting behind another that a service that stays is running.
    const shown = async () => await until(() => seen, timeoutMs) || (stays(held.socket) && (await this.now(held.socket, id))?.status !== "idle") ? "ok" : "unknown";
    const queue = async (behind: boolean): Promise<Sent> => {
      if (behind && !stays(held.socket)) return "busy";
      const r = await call(held.socket, "SendMessage", { sessionId: id, text, messageId, ...(tools ? { turnOptions: { allowedTools: tools } } : {}) }, timeoutMs);
      if (!r.ok) return r.late ? late() : r.code === GONE || r.code === "unavailable" ? "unreachable" : { error: r.error };
      if (typeof r.value?.turnId !== "string" || !r.value.turnId) return late();
      made(r.value.turnId);
      return behind ? "ok" : shown();
    };
    const action = (withdraw: boolean) => ({ sessionId: id, clientInstanceId: "switchyard", action: { injectContextAction: { injectionId: messageId, expectedRunId: held.turnId, ...(withdraw ? { withdraw } : {}), userContext: { userMessage: { text, messageId } } } } });
    try {
      if (held.status === "running" && held.turnId && !tools) {
        const r = await call(held.socket, "SendAction", action(false), timeoutMs);
        if (!r.ok) return r.late ? await late() : r.code === GONE || r.code === "unavailable" ? "unreachable" : { error: r.error };
        if (r.value?.deliveredAs !== "AGENT_HOST_SEND_DELIVERY_STEERED") {
          // The turn had just ended: they're the next message.
          if (typeof r.value?.turnId !== "string" || !r.value.turnId) return await late();
          made(r.value.turnId);
          return await shown();
        }
        const back = () => state === "cancelled" || state === "rejected";
        if (!await until(() => seen || back(), steerMs)) {
          await call(held.socket, "SendAction", action(true), 5000);
          await until(() => seen || back(), 3000);
        }
        if (seen) return "ok";
        if (!back()) return "unknown";
        // Surely not delivered, so they may go again: behind what runs now, or as the next message.
        const now = await this.now(held.socket, id);
        if (!now) return "unreachable";
        if (now.status === "waiting") return { error: "it's waiting for an answer now" };
        return await queue(now.status === "running");
      }
      return await queue(held.status === "running");
    } finally { stop(); }
  }
  /**
   * Stays with a turn 10 & 2 started, refusing whatever in it needs permission, until it has ended: its window doesn't show
   * those, and a permission is never given. The agent's own questions are left, as the window does show them. What this
   * doesn't know how to refuse stops the turn rather than leave it waiting for good.
   */
  async mind(socket: string, id: string, turnId: string): Promise<void> {
    const refused = new Set<string>();
    let stop: (() => void) | null = null;
    const watch = () => { stop ??= follow(socket, "WatchSessionInteractions", { sessionId: id }, (m) => {
      for (const i of m.snapshot?.interactions ?? m.state?.interactions ?? []) {
        if (i?.turnId !== turnId || refused.has(i.interactionId) || askedOf(id, i).questions.length) continue;
        refused.add(i.interactionId);
        const no = refusal(i);
        void (no ? call(socket, "RespondToInteraction", { sessionId: id, interactionId: i.interactionId, ...no }, 10_000) : call(socket, "InterruptTurn", { sessionId: id, turnId }, 10_000))
          // One that didn't get there is told of again by a new watch, and refused then.
          .then((r) => { if (!r.ok) { refused.delete(i.interactionId); const s = stop; stop = null; s?.(); } });
      }
    }, () => { stop = null; }); };
    try {
      for (let missed = 0, ran = false, still = 0; missed < 10; await new Promise((r) => setTimeout(r, 1000))) {
        watch();
        const r = await call(socket, "ListSessions", { allWorkspaces: true, sessionId: id }, 5000), s = sessionsIn(r).find((x) => x.sessionId === id);
        if (!r.ok && r.code === GONE) return;
        // A window that's busy may miss a few.
        if (!s) { missed++; continue; }
        missed = 0;
        if (s.runningTurnId === turnId) { ran = true; continue; }
        if (Array.isArray(s.queuedTurnIds) && s.queuedTurnIds.includes(turnId)) { still = 0; continue; }
        // Just taken, it may not be told of yet.
        if (ran || ++still > 3) return;
      }
    } finally { const s = stop as (() => void) | null; stop = null; s?.(); }
  }

  /** Answers the agent's own question, and only the one named. */
  async answer(held: Held, id: string, asked: Asked, words: string): Promise<Sent | "gone"> {
    const answers = asked.questions.map((q) => {
      const says = (options: typeof q.options) => { const said = answersFor([{ question: "q", options: options.map((o) => o.label), multiSelect: false }], words).q; return options.find((o) => o.label === said); };
      // One by its own name first; else, where several may be picked, each that's named.
      const one = says(q.options), picked = one ? [one] : q.multiple ? q.options.filter((o) => says([o])) : [];
      return { questionId: q.id, selectedOptionIds: picked.map((o) => o.id), ...(picked.length ? {} : { freeformText: words.trim() }) };
    });
    const r = await call(held.socket, "RespondToInteraction", { sessionId: id, interactionId: asked.id, interactionResponse: { askQuestionInteractionResponse: { result: { success: { answers } } } } }, 10_000);
    if (!r.ok) return r.late ? "unknown" : r.code === "unavailable" ? "unreachable" : { error: r.error };
    return r.value.status === "AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED" ? "ok" : /ALREADY_RESOLVED|NOT_FOUND/.test(String(r.value.status)) ? "gone" : "unknown";
  }
  /** Stops the turn that's running, as its window's own stop does. */
  async stop(held: Held, id: string): Promise<Sent | "gone"> {
    if (!held.turnId) return "gone";
    const r = await call(held.socket, "InterruptTurn", { sessionId: id, turnId: held.turnId, initiatedBy: "AGENT_HOST_TURN_INTERRUPT_INITIATOR_USER_STOP" }, 10_000);
    return r.ok ? r.value.interrupted === true ? "ok" : "gone" : r.late ? "unknown" : r.code === "unavailable" ? "unreachable" : { error: r.error };
  }
}
