// OpenCode 2's own background service (measured on 2.6.7; the same routes and file from 2.0.22 to 2.7.0's source): one
// server for all of this user's sessions, which every terminal attaches to, starting it when there's none. So a message
// sent there shows in the terminal, and no plugin is needed. It says where it is in service.json, in its state folder,
// with the password it wants (HTTP Basic, user "opencode"); OpenCode's own clients find it the same way
// (packages/client/src/promise/service.ts), but no documentation of OpenCode's describes the file. The password is never
// logged or kept.
//
// 10 & 2 starts no server of its own for 2.x. The service, as it starts, goes on with every turn no process has ended, so
// one running in a private server would run twice.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileCommand } from "../command.ts";
import type { CodingModel } from "../contract.ts";
import { call } from "./live.ts";
import type { Endpoint } from "./live.ts";

export const defaultServiceFile = (env: NodeJS.ProcessEnv = process.env) => join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "service.json");

/** Whether what listens on a port of this computer is this user's. Linux says; elsewhere (null) the file's owner has to do. */
function listenerIsOurs(port: number): boolean | null {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined) return null;
  try {
    const at = ":" + port.toString(16).toUpperCase().padStart(4, "0");
    const listening = ["tcp", "tcp6"].flatMap((f) => { try { return readFileSync(`/proc/net/${f}`, "utf8").split("\n"); } catch { return []; } })
      .map((l) => l.trim().split(/\s+/)).filter((c) => c[1]?.endsWith(at) && c[3] === "0A");
    return listening.length ? listening.every((c) => Number(c[7]) === uid) : false;
  } catch { return null; }
}

/** Where service.json says the service is: only this user's own file, process and listener, on this computer. */
export function registered(file: string, platform: NodeJS.Platform = process.platform): Endpoint | null {
  try {
    const st = statSync(file);
    if (platform !== "win32" && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)) return null;
    const r = JSON.parse(readFileSync(file, "utf8"));
    const at = /^http:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d{1,5})\/?$/.exec(r.url);
    if (!at || typeof r.password !== "string" || !r.password || !Number.isInteger(r.pid) || r.pid <= 0) return null;
    process.kill(r.pid, 0); // Throws when it's gone, or another account's.
    if (listenerIsOurs(Number(at[2])) === false) return null;
    // One listening on every address is reached on this computer's own.
    const host = at[1]!.startsWith("[") ? "[::1]" : "127.0.0.1";
    return { via: "service", kind: "serve", pid: r.pid, url: `http://${host}:${at[2]}`, auth: "Basic " + Buffer.from(`opencode:${r.password}`).toString("base64"),
      directory: null, sessions: {}, startedAt: 0 };
  } catch { return null; }
}

export type ServiceOptions = { command: string[]; file: string; /** OpenCode's config folder, whose service.json can turn the service off. */ configDir: string; log: (m: string) => void; startTimeoutMs?: number };

export class Service {
  private readonly opts: ServiceOptions;
  private starting: Promise<Endpoint> | null = null;
  /** The one that last proved to be the process its file names. */
  private known: string | null = null;
  constructor(opts: ServiceOptions) { this.opts = opts; }

  /** The service: null when none is registered, "silent" when it is but doesn't answer as itself. */
  async find(): Promise<Endpoint | "silent" | null> {
    const ep = registered(this.opts.file);
    if (!ep) return null;
    const key = `${ep.pid} ${ep.url} ${ep.auth}`;
    if (this.known === key) return ep;
    const r = await call(ep, "GET", "/api/info", { timeoutMs: 1500 }).catch(() => null);
    // 2.0's first releases have no /api/info: those are refused too, as OpenCode updates itself.
    if (r?.status !== 200 || r.body?.pid !== ep.pid || !/^(2\.|0\.0\.0-)/.test(String(r.body?.version))) return "silent";
    this.known = key;
    return ep;
  }

  /** Whether the user turned the service off (`opencode service set disabled true`): each terminal then has a server of its own. */
  get disabled(): boolean {
    try { return JSON.parse(readFileSync(join(process.env.OPENCODE_CONFIG_DIR || this.opts.configDir, "service.json"), "utf8")).disabled === true; } catch { return false; }
  }

  /** Starts it as OpenCode does (`opencode service start`, which leaves a running one be), one start at a time. */
  start(): Promise<Endpoint> {
    this.starting ??= this.launch().finally(() => { this.starting = null; });
    return this.starting;
  }
  private async launch(): Promise<Endpoint> {
    const [bin, ...first] = this.opts.command;
    // What it printed isn't quoted: OpenCode's errors can hold its settings.
    const failed = await new Promise<Error | null>((done) => { execFileCommand(bin!, [...first, "service", "start"], { cwd: homedir(), timeout: this.opts.startTimeoutMs ?? 60_000 }, done); });
    const ep = await this.find();
    if (!ep || ep === "silent") throw new Error(`OpenCode's background service couldn't start${failed ? " (its own command failed)" : ""}`);
    this.opts.log(`opencode: started OpenCode's background service (pid ${ep.pid})`);
    return ep;
  }
}

/**
 * Waits for the service to have loaded a folder, as OpenCode's own commands do (its cli/src/services/plugin-startup.ts):
 * until its first look is done it lists no plugins there, not even its own, and its agents and their rules aren't known.
 */
export async function loaded(ep: Endpoint, directory: string, timeoutMs: number): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const r = await call(ep, "GET", "/api/plugin?location%5Bdirectory%5D=" + encodeURIComponent(directory), { timeoutMs });
    if (r.status !== 200) return false;
    if (Array.isArray(r.body?.data) && r.body.data.length) return true;
  }
  return false;
}

// --- Models -----------------------------------------------------------------------------------------------------------

/** A model's id here: OpenCode's own way to write one, "provider/model". A model's id may have slashes; a provider's can't. */
export const modelRef = (id: string) => { const i = id.indexOf("/"); return { providerID: id.slice(0, i), id: id.slice(i + 1) }; };
const named = (id: string, name: unknown, provider?: unknown): CodingModel => {
  const ref = modelRef(id), said = (v: unknown, or: string) => typeof v === "string" && v.trim() ? v.trim() : or;
  return { id, name: said(name, ref.id), provider: said(provider, ref.providerID) };
};

/**
 * The models 2.x's service offers in a folder. The first look at one lists none, or not all, until its plugins have loaded
 * (OpenCode says so of this route): so it's asked until two answers in a row agree, for a few seconds. Its answer has keys
 * in it: only names are kept.
 */
export async function serviceModels(ep: Endpoint, directory: string, waitMs = 8000): Promise<CodingModel[]> {
  for (let last: CodingModel[] = [], end = Date.now() + waitMs; ; await new Promise((r) => setTimeout(r, 300))) {
    const models = await modelsNow(ep, directory);
    if ((models.length && models.length === last.length) || Date.now() >= end) return models;
    last = models;
  }
}
async function modelsNow(ep: Endpoint, directory: string): Promise<CodingModel[]> {
  const where = "?location%5Bdirectory%5D=" + encodeURIComponent(directory);
  const [models, providers] = await Promise.all(["model", "provider"].map((p) => call(ep, "GET", `/api/${p}${where}`, { timeoutMs: 10_000 })));
  if (models!.status !== 200 || !Array.isArray(models!.body?.data)) throw new Error("it didn't list them");
  const names = new Map((Array.isArray(providers!.body?.data) ? providers!.body.data : []).map((p: any) => [p?.id, p?.name]));
  return models!.body.data.filter((m: any) => typeof m?.id === "string" && typeof m.providerID === "string" && m.enabled !== false && m.status !== "deprecated")
    .map((m: any) => named(`${m.providerID}/${m.id}`, m.name, names.get(m.providerID)));
}
/** The models a 1.x server offers in a folder (`/config/providers`, 1.19.6). */
export async function serverModels(ep: Endpoint, directory: string): Promise<CodingModel[]> {
  const r = await call(ep, "GET", "/config/providers", { directory, timeoutMs: 10_000 });
  if (r.status !== 200 || !Array.isArray(r.body?.providers)) throw new Error("it didn't list them");
  return r.body.providers.flatMap((p: any) => Object.values(p?.models ?? {}).map((m: any) => named(`${p.id}/${m?.id}`, m?.name, p.name)));
}
/**
 * `opencode models`, for when no server runs. 1.x's `--verbose` follows each id with the model as JSON, for its name; 2.x
 * has ids only, and `--standalone` there keeps it from starting the background service. The version is the database's, which
 * an update not run yet leaves behind: so the other way is tried too (each refuses the other's flag).
 */
export async function listModels(command: string[], v2: boolean): Promise<CodingModel[]> {
  const [bin, ...first] = command;
  const ask = (flag: string) => new Promise<CodingModel[]>((done, fail) => {
    execFileCommand(bin!, [...first, "models", flag], { cwd: homedir(), timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => err ? fail(new Error("`opencode models` failed")) : done(parseModels(stdout)));
  });
  const [flag, other] = v2 ? ["--standalone", "--verbose"] : ["--verbose", "--standalone"];
  return ask(flag!).catch(() => ask(other!));
}
export function parseModels(out: string): CodingModel[] {
  const models: CodingModel[] = [];
  for (const block of out.split(/^(?=[^\s/{}"]+\/\S+\s*$)/m)) {
    const [id, ...rest] = block.split(/\r?\n/);
    if (!id || !/^[^\s/{}"]+\/\S+$/.test(id.trim())) continue;
    let name: unknown;
    try { name = JSON.parse(rest.join("\n")).name; } catch { /* only its id */ }
    models.push(named(id.trim(), name));
  }
  return models;
}
