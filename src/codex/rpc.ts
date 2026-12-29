// A client for the Codex CLI's shared app-server daemon (measured on codex-cli 0.167.0): WebSocket over the daemon's
// control socket ($CODEX_HOME/app-server-control/app-server-control.sock: on macOS and Linux a symlink into /tmp, on
// Windows a Windows Unix-domain socket, which Node can't open, so reached there through `codex app-server proxy`), JSON-RPC
// 2.0 without the "jsonrpc" field. One connection: `initialize` then `initialized`, then requests both ways and notifications.
//   us → Codex:  {id, method, params} · {method, params} · {id, result} / {id, error} (answers to its requests)
//   Codex → us:  {id, result} / {id, error} · {method, params} (notifications) · {id, method, params} (its requests:
//                approvals and questions, `currentTime/read`)
// Where no daemon runs, the same over the stdin and stdout of an app-server of this program's own, a frame a line.
import type { ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { WebSocket } from "ws";

/** Codex refused the request: a definite answer, so nothing was done. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(message: string, code: number, data: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** The request may or may not have reached Codex: the socket dropped, or Codex didn't answer in time. */
export class ConnectionError extends Error {}

/** A request from Codex to this client, answered (or not) with `respond`. Its id is only meaningful on this connection. */
export type ServerRequest = { id: number | string; method: string; params: any };

export type Initialized = { userAgent?: string; codexHome?: string; platformFamily?: string; platformOs?: string };

export type ConnectOptions = {
  clientName: string;
  clientTitle: string;
  version: string;
  onNotification: (method: string, params: any) => void;
  onRequest: (request: ServerRequest) => void;
  /** Notifications this connection never needs (streaming deltas). */
  optOut?: string[];
  timeoutMs?: number;
  /**
   * Pings this often, and drops a connection that doesn't answer by the next one. Codex's proxy (Windows) keeps its end
   * open when the daemon goes away, so without this a restarted daemon would never be reconnected to.
   */
  heartbeatMs?: number;
};

/** What carries the frames: the daemon's WebSocket, or an app-server's own stdin and stdout. */
type Wire = { send: (frame: string) => boolean; close: () => void };
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class CodexRpc {
  private wire!: Wire;
  private readonly opts: ConnectOptions;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closedError: Error | null = null;
  private readonly closeListeners: ((e: Error) => void)[] = [];
  init: Initialized = {};

  private constructor(opts: ConnectOptions) { this.opts = opts; }

  private overSocket(ws: WebSocket): this {
    const opts = this.opts;
    this.wire = { send: (frame) => { if (ws.readyState !== WebSocket.OPEN) return false; ws.send(frame); return true; }, close: () => ws.close() };
    ws.on("message", (data) => this.onFrame(String(data)));
    ws.on("close", (code) => this.fail(new Error(`Codex closed the connection (${code})`)));
    ws.on("error", (err) => this.fail(err));
    if (opts.heartbeatMs) {
      let answered = true;
      ws.on("pong", () => { answered = true; });
      const beat = setInterval(() => {
        if (!answered) { ws.terminate(); return; }
        answered = false;
        try { ws.ping(); } catch { /* closing */ }
      }, opts.heartbeatMs);
      beat.unref();
      ws.on("close", () => clearInterval(beat));
    }
    return this;
  }
  private overStdio(child: ChildProcess): this {
    const input = child.stdin!;
    // Its input ending is what stops an app-server: it ends any turn it runs, and lets go of its threads, then exits.
    this.wire = { send: (frame) => input.writable && (input.write(frame + "\n"), true), close: () => { input.end(); } };
    input.on("error", (e) => this.fail(e));
    child.on("error", (e) => this.fail(e));
    child.on("exit", (code) => this.fail(new Error(`Codex's app-server stopped (${code})`)));
    // Split on LF only: a JSON string may hold U+2028, which a line reader would split on.
    let parts: Buffer[] = [];
    child.stdout!.on("data", (chunk: Buffer) => {
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10)) {
        const line = Buffer.concat([...parts, chunk.subarray(0, i)]).toString("utf8");
        parts = []; chunk = chunk.subarray(i + 1);
        this.onFrame(line);
      }
      if (chunk.length) parts.push(chunk);
    });
    return this;
  }

  /**
   * Opens the connection, over the socket at a path or a stream something else opened to it (Codex's proxy), and completes
   * the handshake. Rejects when nothing listens there (ENOENT/ECONNREFUSED) or Codex refuses.
   */
  static async connect(to: string | (() => Duplex), opts: ConnectOptions): Promise<CodexRpc> {
    const options = { handshakeTimeout: opts.timeoutMs ?? 10_000, maxPayload: 256 << 20, perMessageDeflate: false };
    const ws = typeof to === "string" ? new WebSocket(`ws+unix://${to}:/`, options)
      : new WebSocket("ws://codex/", { ...options, createConnection: to as any });
    await new Promise<void>((resolve, reject) => {
      // ws's own handshake timeout needs a socket's timeout event, which a proxy's stream never gives: time it here too.
      const timer = setTimeout(() => { ws.terminate(); reject(new Error("Codex didn't answer the connection in time")); }, opts.timeoutMs ?? 10_000);
      const settle = (f: () => void) => { clearTimeout(timer); f(); };
      ws.once("open", () => settle(resolve));
      ws.once("unexpected-response", (_req, r) => settle(() => { ws.terminate(); reject(new Error(`Codex refused the connection (HTTP ${r.statusCode})`)); }));
      ws.once("error", (e) => settle(() => reject(e)));
    });
    return new CodexRpc(opts).overSocket(ws).handshake();
  }
  /** The same over an app-server started for this (`codex app-server`, its stdin and stdout piped), which ends with it. */
  static over(child: ChildProcess, opts: ConnectOptions): Promise<CodexRpc> { return new CodexRpc(opts).overStdio(child).handshake(); }

  private async handshake(): Promise<this> {
    const opts = this.opts;
    try {
      this.init = await this.request<Initialized>("initialize", {
        clientInfo: { name: opts.clientName, title: opts.clientTitle, version: opts.version },
        // `requestAttestation` is required from 0.167 on; Driver never generates attestations.
        capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: opts.optOut ?? [] },
      }, opts.timeoutMs ?? 10_000);
      this.send({ method: "initialized" });
    } catch (e) {
      this.close();
      throw e;
    }
    return this;
  }

  get closed(): boolean { return this.closedError !== null; }

  onClose(listener: (e: Error) => void) {
    if (this.closedError) listener(this.closedError);
    else this.closeListeners.push(listener);
  }

  /** Rejects with RpcError when Codex refuses, ConnectionError when the outcome is unknown (timeout, dropped socket). */
  request<T = any>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
    if (this.closedError) return Promise.reject(new ConnectionError(this.closedError.message));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new ConnectionError(`Codex did not answer ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      if (!this.send({ id, method, params })) {
        clearTimeout(timer); this.pending.delete(id);
        reject(new ConnectionError("Codex connection is not open"));
      }
    });
  }

  /** Answers one of Codex's requests on this connection. False when the socket is gone. */
  respond(id: number | string, result: unknown): boolean { return this.send({ id, result }); }
  respondError(id: number | string, code: number, message: string): boolean { return this.send({ id, error: { code, message } }); }

  close() {
    this.fail(new Error("closed"));
    try { this.wire.close(); } catch { /* already closing */ }
  }

  private send(frame: object): boolean {
    return this.wire.send(JSON.stringify(frame));
  }

  private onFrame(text: string) {
    let m: any;
    try { m = JSON.parse(text); } catch { return; }
    if (m === null || typeof m !== "object") return;
    if (m.method === undefined && m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id); clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(String(m.error.message ?? "Codex refused the request"), Number(m.error.code ?? 0), m.error.data));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== "string") return;
    try {
      if (m.id !== undefined) this.opts.onRequest({ id: m.id, method: m.method, params: m.params ?? {} });
      else this.opts.onNotification(m.method, m.params ?? {});
    } catch { /* A handler's bug must not take the connection down. */ }
  }

  private fail(error: Error) {
    if (this.closedError) return;
    this.closedError = error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new ConnectionError(error.message)); }
    this.pending.clear();
    for (const l of this.closeListeners) { try { l(error); } catch { /* listener bug */ } }
  }
}
