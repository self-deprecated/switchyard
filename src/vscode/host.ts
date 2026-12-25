// A connection to VS Code's agent host over the Agent Host Protocol (https://microsoft.github.io/agent-host-protocol/;
// measured on VS Code 1.148, protocol 1.2.0). Every VS Code window runs or shares a host and says where it listens in
// `<user data>/agent-host/local-endpoint/entries/<identity>.json`: a private socket (a named pipe on Windows) or a local
// port, and the token it takes. VS Code documents this for other clients (its LOCAL_ENDPOINT.md). The token gives a client
// everything the user can do there, so it's never logged, and an endpoint that isn't on this computer is never used.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

export const ROOT = "ahp-root://";
/** Offered in order; a host takes one compatible with its own. */
const VERSIONS = ["1.2.0", "1.1.0", "1.0.0"];

export type Entry = { type: "editor" | "standalone"; pid: number; instanceId: string; connectionToken: string;
  endpoint: { type: "socket"; path: string } | { type: "tcp"; host: string; port: number } };

/** Where VS Code (Stable and Insiders) keeps this user's data. */
export function userDataDirs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  if (env.VSCODE_PORTABLE) return [join(env.VSCODE_PORTABLE, "user-data")];
  const base = env.VSCODE_APPDATA || (platform === "win32" ? env.APPDATA || join(home, "AppData", "Roaming")
    : platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME || join(home, ".config"));
  return ["Code", "Code - Insiders"].map((name) => join(base, name));
}
const folder = (userData: string) => join(userData, "agent-host", "local-endpoint", "entries");
export const entryDirs = (dirs = userDataDirs()) => dirs.map(folder);

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
export const identity = (e: Pick<Entry, "type" | "pid" | "instanceId">) => createHash("sha256").update([e.type, e.pid, e.instanceId].join("\0")).digest("hex");

/** One entry, if it's one VS Code wrote, for a host on this computer. */
export function parseEntry(name: string, text: string): Entry | null {
  let e: any;
  try { e = JSON.parse(text); } catch { return null; }
  const p = e?.endpoint;
  if (e?.schemaVersion !== 2 || (e.type !== "editor" && e.type !== "standalone") || !Number.isInteger(e.pid) || e.pid <= 0
    || typeof e.instanceId !== "string" || typeof e.connectionToken !== "string" || !e.connectionToken || name !== `${identity(e)}.json`) return null;
  const local = p?.type === "socket" ? typeof p.path === "string" && !!p.path
    : p?.type === "tcp" && ["127.0.0.1", "localhost", "::1"].includes(p.host) && Number.isInteger(p.port) && p.port > 0 && p.port < 65536;
  return local ? { type: e.type, pid: e.pid, instanceId: e.instanceId, connectionToken: e.connectionToken, endpoint: p } : null;
}
/** The hosts running now, an editor's own before a standalone one. */
export function readEntries(dirs = entryDirs()): Entry[] {
  const out: Entry[] = [];
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir).filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).sort(); } catch { continue; }
    for (const name of names) {
      try { const e = parseEntry(name, readFileSync(join(dir, name), "utf8")); if (e && alive(e.pid)) out.push(e); } catch { /* just gone */ }
    }
  }
  return out.sort((a, b) => a.type.localeCompare(b.type));
}

export type Said = { ok: true } | { ok: false; why: string } | "unknown";

export class Host {
  readonly entry: Entry;
  private readonly ws: WebSocket;
  private readonly clientId = `switchyard-${randomUUID()}`;
  private nextId = 1;
  private nextSeq = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly said = new Map<number, (s: Said) => void>();
  private readonly requestMs: number;
  closed = false;
  /** Its root state, as it was on connecting; `onEvent` carries the changes. */
  root: any = {};
  onEvent: (channel: string, method: string, body: any) => void = () => {};
  onClose: () => void = () => {};

  private constructor(entry: Entry, requestMs: number) {
    this.entry = entry; this.requestMs = requestMs;
    const query = `?tkn=${encodeURIComponent(entry.connectionToken)}`, p = entry.endpoint;
    const url = p.type === "socket" ? `ws+unix:${p.path}:/${query}` : `ws://${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.port}/${query}`;
    this.ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024, handshakeTimeout: requestMs });
    this.ws.on("message", (d) => { let m: any; try { m = JSON.parse(String(d)); } catch { return; } this.take(m); });
    // The error can quote the address, token and all: only that it closed is passed on.
    this.ws.on("error", () => this.end());
    this.ws.on("close", () => this.end());
  }
  static async connect(entry: Entry, client: { name: string; version: string }, requestMs = 15_000): Promise<Host> {
    const h = new Host(entry, requestMs);
    await new Promise<void>((resolve, reject) => { h.ws.once("open", resolve); h.ws.once("close", () => reject(new Error("VS Code didn't take the connection"))); });
    try {
      const r = await h.request("initialize", { channel: ROOT, protocolVersions: VERSIONS, clientId: h.clientId, clientInfo: client, initialSubscriptions: [ROOT] });
      h.root = r?.snapshots?.find((s: any) => s?.resource === ROOT)?.state ?? {};
      return h;
    } catch (e) { h.close(); throw e; }
  }

  private take(m: any) {
    if (m?.method && m.id !== undefined) return this.send(m.method === "ping" ? { id: m.id, result: {} } : { id: m.id, error: { code: -32601, message: "not offered by this client" } });
    if (m?.method) {
      const p = m.params ?? {};
      if (m.method === "action") {
        const seq = p.origin?.clientId === this.clientId ? p.origin.clientSeq : undefined, waiting = seq === undefined ? undefined : this.said.get(seq);
        if (waiting) { this.said.delete(seq); waiting(typeof p.rejectionReason === "string" ? { ok: false, why: p.rejectionReason } : { ok: true }); }
        if (p.rejectionReason === undefined) this.onEvent(String(p.channel), "action", p.action);
      } else this.onEvent(String(p.channel), m.method, p);
      return;
    }
    const waiting = this.pending.get(m?.id);
    if (!waiting) return;
    this.pending.delete(m.id);
    if (m.error) waiting.reject(new Error(String(m.error.message ?? "VS Code refused"))); else waiting.resolve(m.result);
  }
  private send(o: object) { if (!this.closed) this.ws.send(JSON.stringify({ jsonrpc: "2.0", ...o })); }
  request<T = any>(method: string, params: object): Promise<T> {
    if (this.closed) return Promise.reject(new Error("VS Code closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`VS Code didn't answer ${method}`)); }, this.requestMs);
      const done = <A,>(f: (a: A) => void) => (a: A) => { clearTimeout(timer); f(a); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.send({ id, method, params });
    });
  }
  /** Does something as the user: the host says it back once it's done, or why it won't. */
  dispatch(channel: string, action: object): Promise<Said> {
    if (this.closed) return Promise.resolve({ ok: false, why: "VS Code closed" });
    const clientSeq = this.nextSeq++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.said.delete(clientSeq); resolve("unknown"); }, this.requestMs);
      this.said.set(clientSeq, (s) => { clearTimeout(timer); resolve(s); });
      this.send({ method: "dispatchAction", params: { channel, clientSeq, action } });
    });
  }
  private end() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error("VS Code closed"));
    for (const f of this.said.values()) f("unknown");
    this.pending.clear(); this.said.clear();
    this.onClose();
  }
  close() { this.end(); this.ws.terminate(); }
}
