// OpenCode 2's tables (2.6.7's, those the adapter reads) and its background service: the routes the adapter uses, on
// 127.0.0.1 behind its password, and the service.json that says where it is. It runs in the test's own process, so the
// pid it gives is alive and its port this user's. `opencode service start` is fake-v2.ts, which writes the same file.
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "./db.ts";

const SCHEMA = `CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, directory text NOT NULL, title text, version text NOT NULL, metadata text,
    permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer, time_suspended integer, doorbell integer DEFAULT 0 NOT NULL);
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`;

export type RuleV2 = { action: string; resource: string; effect: string };
const allow = (action: string, resource = "*"): RuleV2 => ({ action, resource, effect: "allow" }), deny = (action: string, resource = "*"): RuleV2 => ({ action, resource, effect: "deny" });
/** The agents as 2.6.7 reports them with no settings, their rules trimmed to the ones that matter. */
export const AGENTS_V2 = () => [{ id: "build", permissions: [allow("*"), { action: "read", resource: "*.env", effect: "ask" }, deny("browser")] },
  { id: "plan", permissions: [allow("*"), deny("edit"), allow("edit", "/home/u/.opencode/plan/*")] }];

export class V2 {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync, o: { upgraded?: boolean } = {}) {
    this.db = db;
    if (!o.upgraded) db.exec("DROP TABLE part; DROP TABLE message; DROP TABLE session;");
    db.exec(SCHEMA);
  }
  session(directory: string, o: { title?: string; parentId?: string; agent?: string | null; permissions?: RuleV2[]; at?: number; claimed?: boolean; metadata?: object; model?: object } = {}): string {
    const id = newId("ses"), at = o.at ?? Date.now();
    this.db.prepare("INSERT INTO session_v2 (id, project_id, parent_id, directory, title, version, metadata, permission, agent, model, time_created, time_updated, time_suspended) VALUES (?,'p',?,?,?,'2.6.7',?,?,?,?,?,?,?)")
      .run(id, o.parentId ?? null, process.platform === "win32" ? directory.replaceAll("\\", "/") : directory, o.title ?? "Lap counter", o.metadata ? JSON.stringify(o.metadata) : null, o.permissions ? JSON.stringify(o.permissions) : null, o.agent === undefined ? "build" : o.agent, o.model ? JSON.stringify(o.model) : null, at, at, o.claimed ? at : null);
    return id;
  }
  private message(session: string, id: string, type: string, data: object, at: number) {
    this.db.prepare("INSERT INTO session_message VALUES (?,?,?,(SELECT coalesce(max(seq),0)+1 FROM session_message),?,?,?)").run(id, session, type, at, at, JSON.stringify(data));
    this.db.prepare("UPDATE session_v2 SET time_updated = max(time_updated, ?) WHERE id = ?").run(at, session);
    return id;
  }
  user(session: string, text: string, o: { id?: string; at?: number } = {}) { return this.message(session, o.id ?? newId("msg"), "user", { text, time: { created: o.at ?? Date.now() } }, o.at ?? Date.now()); }
  /** An assistant's step: finished with `text`, or still going (`going`). `tools` are its tool parts, as 2.x keeps them. */
  assistant(session: string, o: { text?: string; going?: boolean; aborted?: boolean; tools?: { name: string; state: object }[]; at?: number } = {}) {
    const at = o.at ?? Date.now(), id = newId("msg");
    this.message(session, id, "assistant", { agent: "build", ...(o.going ? {} : { finish: o.aborted ? "error" : "stop" }), ...(o.aborted ? { error: { type: "aborted" } } : {}), time: { created: at, ...(o.going ? {} : { completed: at + 5 }) } }, at);
    const parts = [...(o.tools ?? []).map((t) => ({ type: "tool", ...t })), ...(o.text ? [{ type: "text", text: o.text }] : [])];
    for (const [i, p] of parts.entries()) this.db.prepare("INSERT INTO session_part VALUES (?,?,?,?,?,?,?)").run(id, session, i, p.type, at, at, JSON.stringify(p));
    return id;
  }
}

export async function fakeService(v2: V2, file: string, o: { write?: boolean } = {}) {
  const password = "pw-" + newId("x"), auth = "Basic " + Buffer.from("opencode:" + password).toString("base64");
  const state = {
    active: new Set<string>(), forms: [] as any[], permissions: [] as any[], agents: AGENTS_V2(), saved: [] as { action: string; resource: string }[],
    models: [{ id: "mock-model", providerID: "mock", name: "Mock Model", enabled: true, status: "active" }, { id: "org/other", providerID: "mock", name: "Other", enabled: true, status: "active" }, { id: "off", providerID: "mock", name: "Off", enabled: false, status: "active" }],
    /** How a prompt is taken: answered; kept with its answer lost; lost altogether; or refused with a status. */
    accept: true as true | "kept" | "lost" | number,
    pid: process.pid, silent: false,
    /** How many looks at a folder find it still loading: no plugins, no agents. */
    cold: 0,
  };
  const seen: { method: string; path: string; query: string; body: any }[] = [], streams = new Set<ServerResponse>(), inbox: any[] = [];
  const say = (type: string, data: object = {}) => { for (const s of streams) s.write(`data: ${JSON.stringify({ type, data })}\n\n`); };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    let raw = ""; for await (const c of req) raw += c;
    const url = new URL(req.url!, "http://x"), body = raw ? JSON.parse(raw) : null, path = decodeURIComponent(url.pathname), on = `${req.method} ${path}`;
    const send = (status: number, value?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(value === undefined ? undefined : JSON.stringify(value)); };
    if (req.headers.authorization !== auth) return send(401, {});
    if (state.silent) return;
    seen.push({ method: req.method!, path, query: decodeURIComponent(url.search), body });
    const list = (data: unknown) => send(200, { data });
    if (on === "GET /api/info") return send(200, { version: "2.6.7", pid: state.pid });
    if (on === "GET /api/session/active") return list(Object.fromEntries([...state.active].map((id) => [id, { type: "running" }])));
    if (on === "GET /api/plugin") return list(state.cold > 0 && state.cold-- ? [] : [{ id: "opencode.agent" }]);
    if (on === "GET /api/agent") return list(state.cold ? [] : state.agents);
    if (on === "GET /api/model") return list(state.models);
    if (on === "GET /api/provider") return list([{ id: "mock", name: "Mock", settings: { apiKey: "never-kept" } }]);
    if (on === "GET /api/permission/saved") return list(state.saved);
    if (on === "GET /api/event") { res.writeHead(200, { "content-type": "text/event-stream" }); streams.add(res); res.on("close", () => streams.delete(res)); return void res.write(`data: {"type":"server.connected","data":{}}\n\n`); }
    if (on === "POST /api/session") {
      const id = v2.session(body.location.directory, { title: body.title, agent: body.agent, permissions: body.permissions, model: body.model });
      return list({ id, ...body });
    }
    const m = /^\/api\/session\/([^/]+)(?:\/(.+))?$/.exec(path), id = m?.[1] ?? "", what = m?.[2] ?? "";
    if (!v2.db.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(id)) return send(404, {});
    if (req.method === "GET" && !what) { const r = v2.db.prepare("SELECT agent, permission FROM session_v2 WHERE id = ?").get(id) as any; return list({ id, agent: r.agent ?? undefined, permissions: r.permission ? JSON.parse(r.permission) : undefined }); }
    if (req.method === "PATCH" && !what) { v2.db.prepare("UPDATE session_v2 SET permission = ? WHERE id = ?").run(JSON.stringify(body.permissions), id); return send(204); }
    if (req.method === "DELETE" && !what) { v2.db.prepare("DELETE FROM session_v2 WHERE id = ?").run(id); return send(204); }
    if (req.method === "GET" && what === "permission") return list(state.permissions.filter((p) => p.sessionID === id));
    if (req.method === "GET" && what === "form") return list(state.forms.filter((f) => f.sessionID === id));
    if (req.method === "GET" && what === "inbox") return list(inbox.filter((i) => i.sessionID === id));
    if (req.method === "GET" && what.startsWith("message/")) {
      const row = v2.db.prepare("SELECT id, data FROM session_message WHERE id = ?").get(what.slice(8)) as any;
      return row ? list({ id: row.id, ...JSON.parse(row.data) }) : send(404, {});
    }
    if (on.endsWith("/prompt")) {
      if (typeof state.accept === "number") return send(state.accept, {});
      const item = { id: body.id, sessionID: id, type: "user", payload: { text: body.text }, delivery: "steer" };
      if (state.accept !== "lost") {
        if (state.active.has(id)) inbox.push(item);
        else { v2.user(id, body.text, { id: body.id }); v2.assistant(id, { text: `ACK ${body.text}` }); }
      }
      return state.accept === true ? list(item) : void req.socket.destroy();
    }
    if (on.endsWith("/interrupt")) { const interrupted = state.active.delete(id), parent = (v2.db.prepare("SELECT parent_id AS p FROM session_v2 WHERE id = ?").get(id) as { p: string | null }).p; if (interrupted && parent) setTimeout(() => state.active.add(parent), 200); if (interrupted) v2.assistant(id, { aborted: true }); return send(200, { interrupted }); }
    const reply = /^form\/([^/]+)\/reply$/.exec(what), i = reply ? state.forms.findIndex((f) => f.id === reply[1]) : -1;
    if (reply) { if (i < 0) return send(409, {}); state.forms.splice(i, 1); return send(204); }
    return send(404, {});
  }
  const server = createServer((req, res) => { handle(req, res).catch(() => res.destroy()); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const info = () => ({ id: "one", version: "2.6.7", url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, pid: process.pid, password });
  const write = (change: object = {}, mode = 0o600) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ ...info(), ...change }), { mode }); };
  if (o.write !== false) write();
  return { state, seen, inbox, streams, say, write, info, password, writes: () => seen.filter((s) => s.method !== "GET"),
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) };
}
