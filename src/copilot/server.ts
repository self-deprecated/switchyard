// The local server of a Copilot started with `--ui-server`: JSON-RPC (`Content-Length` frames) on a loopback port, with
// which the user's words, their answer or a stop go to the session that's open, with no extension. An ordinary Copilot has
// none (github/copilot-cli#5414 asks for one). Undocumented: `--help` doesn't list the flag, though the changelog names it.
// Measured on 1.0.129; 1.0.112's can't say which sessions it has open or what they wait on, so nothing goes to it. Whatever
// isn't as expected ends before anything is sent. Copilot writes the port only to its own log, in a folder only the user reads.
import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { formOf } from "./session.ts";

const HEAD = 256 * 1024;
/** How long after a Copilot's start its server may still be coming (it's up about 0.1 s after the session). */
const STARTS_MS = 60_000;

/** The port in a Copilot's log: the newest one its pid has. `late`: it has none, and it's too late for one to come. */
export function portIn(copilotDir: string, pid: number, now = Date.now()): { port: number | null; late: boolean } {
  let newest = -1, port: number | null = null;
  try {
    const dir = join(copilotDir, "logs");
    for (const name of readdirSync(dir)) { const m = /^process-(\d+)-(\d+)\.log$/.exec(name); if (m && Number(m[2]) === pid) newest = Math.max(newest, Number(m[1])); }
    if (newest < 0) return { port, late: false };
    const fd = openSync(join(dir, `process-${newest}-${pid}.log`), "r"), head = Buffer.alloc(HEAD);
    try { port = Number(/^\S+ \[INFO\] Embedded server started on port (\d+)\r?$/m.exec(head.toString("utf8", 0, readSync(fd, head, 0, HEAD, 0)))?.[1] ?? 0) || null; } finally { closeSync(fd); }
  } catch { return { port: null, late: false }; }
  return { port, late: port === null && now - newest > STARTS_MS };
}

/**
 * Whether this user's own process listens there. Only Linux says so in a file; elsewhere it rests on the log being the
 * user's own and its process running as them, and on the server knowing the session (`talkToServer`).
 */
function ours(port: number): boolean {
  if (process.platform !== "linux") return true;
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  try { return readFileSync("/proc/net/tcp", "utf8").split("\n").some((l) => { const f = l.trim().split(/\s+/); return f[1] === local && f[3] === "0A" && Number(f[7]) === process.getuid!(); }); }
  catch { return false; }
}

/** It answered with an error, so it did nothing. `unknown`: it's too old to have that call. */
class Refused extends Error { readonly unknown: boolean; constructor(e: any) { super(String(e?.message ?? "refused")); this.unknown = e?.code === -32601 || /unhandled method|method not found/i.test(this.message); } }
type Call = (method: string, params?: object) => Promise<any>;

/** One connection's calls, until it ends. */
function connection(port: number, onEnd: () => void): { call: Call; close: () => void } {
  const conn = createConnection(port, "127.0.0.1"), waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let buf: Buffer = Buffer.alloc(0), ids = 0;
  const write = (o: object) => { const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...o })); conn.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body])); };
  conn.on("error", onEnd); conn.on("close", onEnd);
  conn.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 64 * 1024 * 1024) return void conn.destroy();
    for (;;) {
      const at = buf.indexOf("\r\n\r\n"), size = at < 0 ? NaN : Number(/^content-length: *(\d+)$/im.exec(buf.toString("latin1", 0, at))?.[1]);
      if (at < 0) return;
      if (!Number.isInteger(size)) return void conn.destroy();
      if (buf.length < at + 4 + size) return;
      let m: any; try { m = JSON.parse(buf.toString("utf8", at + 4, at + 4 + size)); } catch { m = null; }
      buf = buf.subarray(at + 4 + size);
      // What it asks its clients is for the Copilot's own window: nothing is ever decided here.
      if (m?.method) { if (m.id !== undefined) write({ id: m.id, error: { code: -32601, message: "not offered" } }); continue; }
      const w = waiting.get(m?.id); waiting.delete(m?.id);
      if (m?.error) w?.reject(new Refused(m.error)); else w?.resolve(m?.result);
    }
  });
  return { call: (method, params = {}) => new Promise((resolve, reject) => { const id = ++ids; waiting.set(id, { resolve, reject }); write({ id, method, params }); }), close: () => conn.destroy() };
}

type Request = { id: string; type: string; [k: string]: unknown };
type Reply = { type: "ack" } | { type: "error"; error: string };

/**
 * One request to the open session `sessionId`, as to 10 & 2's extension (pi/bridge.ts `talk`): "unreachable" when nothing
 * was sent, "silent" when it was and no reply came. Words never go to a session that waits on the user, for whom Copilot
 * would keep them until after the decision.
 */
export function talkToServer(port: number, sessionId: string, m: Request, timeoutMs = 5000): Promise<Reply | "unreachable" | "silent"> {
  if (!ours(port)) return Promise.resolve("unreachable");
  return new Promise((resolve) => {
    let sent = false, done = false;
    const finish = (r: Reply | "unreachable" | "silent") => { if (!done) { done = true; clearTimeout(timer); close(); resolve(r); } };
    const lost = () => finish(sent ? "silent" : "unreachable");
    // Had this process been frozen past the time, the reply to what was sent may be waiting to be read.
    const timer = setTimeout(() => { if (sent) setImmediate(lost); else lost(); }, timeoutMs);
    const { call, close } = connection(port, lost);
    const change: Call = (method, params) => { if (done) return new Promise(() => {}); sent = true; return call(method, { sessionId, ...params }); };
    const error = (e: string): Reply => ({ type: "error", error: e });
    (async (): Promise<Reply> => {
      await call("connect");
      // Its server has this very session open; asked without naming it.
      if (!(await call("sessions.listActive"))?.sessionIds?.includes?.(sessionId)) return error("not open there");
      if (m.type !== "abort" && typeof m.most === "number" && m.most < 3) {
        const { mode } = await call("session.permissions.getMode", { sessionId }) ?? {}, agent = await call("session.mode.get", { sessionId });
        // The same rule as the extension's `refusal`; autopilot goes on by itself, so it counts as full access.
        if (agent === "autopilot" || !(mode === "manual" || (mode === "assisted" && m.most >= 2))) return error("exceeds");
      }
      if (m.type === "answer") {
        const snap = await call("session.ui.snapshot", { sessionId }), of = (list: any) => Array.isArray(list) ? list.find((r) => r?.request?.toolCallId === m.questionId) : undefined;
        const asked = of(snap?.pendingElicitationRequests), form = asked && !asked.elicitationSource ? formOf(asked.request.requestedSchema) : null;
        if (!asked) return error("answered");
        if (!form) return error("not a question that words answer");
        const value = form.options.find((o) => o.label === m.value)?.value ?? m.value;
        const r = await change("session.ui.handlePendingElicitation", { requestId: asked.requestId, result: { action: "accept", content: { [form.field]: value } } });
        return r?.success === true ? { type: "ack" } : error("answered");
      }
      const { abortable } = await call("session.metadata.activity", { sessionId }) ?? {};
      if (typeof abortable !== "boolean") return error("unsupported");
      if (m.type === "abort") {
        if (!abortable) return error("idle");
        return (await change("session.abort"))?.success === true ? { type: "ack" } : error("not stopped");
      }
      const asks = (await call("session.permissions.pendingRequests", { sessionId }))?.items, snap = await call("session.ui.snapshot", { sessionId });
      const lists = [asks, snap?.pendingElicitationRequests, snap?.pendingUserInputRequests, snap?.pendingExitPlanModeRequests];
      if (!lists.every(Array.isArray)) return error("unsupported");
      if (lists.some((l) => l.length)) return error("waiting");
      const r = await change("session.send", { prompt: m.text, ...(abortable ? { mode: "immediate" } : {}) });
      return typeof r?.messageId === "string" ? { type: "ack" } : error("no message");
    })().then(finish, (e) => { if (e instanceof Refused) finish(error(e.unknown ? "unsupported" : e.message.slice(0, 200))); else lost(); });
  });
}
