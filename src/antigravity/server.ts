// The local server inside every open `agy`, which is how words, answers and a stop reach a conversation that's open in a
// terminal. UNDOCUMENTED, and measured on 1.6.4 and 1.6.5: Connect's JSON over HTTP on 127.0.0.1, with a token. What it's
// checked by is its shape, and anything else counts as not reachable. Which `agy` says where it listens:
// - on macOS and Windows each terminal's own (`daemon/cli_<port>.json`), with nothing to set up;
// - everywhere, the shared server (`daemon/cli-server.json`), which terminals use with `agy --server` or the documented
//   setting `"sharedServer": "auto-start"`. On Linux a terminal of its own listens too, but tells nobody where (1.6.4
//   writes the first file only where Antigravity's computer use runs), so there the setting is needed.
// Any server takes words for any conversation, and only asking one about a conversation makes it load a second copy that
// writes to the same files. So the one that has it open must be told first, and until then the only method called is the
// list of what a server has loaded, which loads nothing. What words from here may do unasked is access.ts's to say.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { Agent, request } from "node:http";
import { join } from "node:path";

export type Server = { pid: number; port: number; token: string };

/** What a server says of a conversation it has loaded, as far as it's used here. */
export type Loaded = { status: string; trajectoryId: string; lastAsk: number; waitingSteps: { stepIndex: number; questions: Asked[] | null }[] };
/** One of Antigravity's own questions, handed back whole with its answer. */
export type Asked = { question: string; options: { id: string; text: string }[] };

/** The servers of this data folder that run now, from the files they leave (which stay after a crash). */
export function servers(dir: string): Server[] {
  let names: string[];
  try { names = readdirSync(join(dir, "daemon")); } catch { return []; }
  const found = names.filter((n) => /^cli(?:-server|_\d+)\.json$/.test(n)).map((n) => read(join(dir, "daemon", n))).filter((s) => !!s);
  return [...new Map(found.map((s) => [s.pid, s])).values()];
}

/** One such file. It holds the token, so it's only taken from this user's own private file, and no error repeats it. */
function read(path: string): Server | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024 || (process.getuid && (st.uid !== process.getuid() || st.mode & 0o077))) return null;
    const s = JSON.parse(readFileSync(fd, "utf8")), port = s.httpPort ?? s.port;
    if (s.protocolVersion !== undefined && s.protocolVersion !== 1) return null;
    if (!Number.isInteger(s.pid) || s.pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535 || typeof s.csrfToken !== "string" || !/^[\x21-\x7e]{8,512}$/.test(s.csrfToken)) return null;
    process.kill(s.pid, 0); // Gone, or another user's: this throws.
    return { pid: s.pid, port, token: s.csrfToken };
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

/** An open conversation's lock (`flock`, or `LockFileEx`), which the `agy` that has it open holds until it closes it. */
const lockOf = (dir: string, id: string) => join(dir, "presence", `${id}.lock`);

/** Which of these conversations are open in some `agy`; `pids`: every `agy` that runs, which is how Linux tells. */
export function lockedOf(dir: string, ids: string[], pids: number[]): Set<string> {
  if (process.platform !== "linux") return new Set(ids.filter((id) => locked(lockOf(dir, id))));
  const all = new Set(pids.flatMap((pid) => [...heldBy(dir, pid)]));
  return new Set(ids.filter((id) => all.has(id)));
}
/** macOS's own flag to `open`: with a lock shared with others, or not at all while one has it to itself. */
const O_SHLOCK = 0x10;
/** Whether another process has this file locked. One that can't be looked at counts as locked, as nothing may go beside it. */
function locked(path: string): boolean {
  let fd: number | undefined;
  try {
    // Windows opens a locked file, and refuses to read it.
    fd = openSync(path, process.platform === "darwin" ? constants.O_RDONLY | constants.O_NONBLOCK | O_SHLOCK : constants.O_RDONLY);
    if (process.platform === "win32") readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; } finally { if (fd !== undefined) closeSync(fd); }
}

/** On Linux, the conversations process `pid` has open. */
export function heldBy(dir: string, pid: number): Set<string> {
  const out = new Set<string>();
  try {
    const presence = join(realpathSync(dir), "presence");
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      let path: string;
      try { path = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const id = path.slice(presence.length + 1, -5);
      if (path === join(presence, `${id}.lock`)) out.add(id);
    }
  } catch { /* gone, or not ours */ }
  return out;
}

/**
 * On Linux, whether terminal `pid` shows a conversation, or did: its log, which it keeps open, names each one it opens
 * (undocumented, 1.6.4). One with no log to read may.
 */
export function showing(dir: string, pid: number, id: string): boolean {
  try {
    const logs = join(realpathSync(dir), "log", "/");
    const open = readdirSync(`/proc/${pid}/fd`).flatMap((fd) => { try { return [readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return []; } });
    const own = [...new Set(open.filter((path) => path.startsWith(logs)))];
    return !own.length || own.some((path) => readFileSync(path).includes(id));
  } catch { return true; }
}

/** On macOS, the processes that have a conversation open; null when that can't be told. */
export const holdersOf = (dir: string, id: string): Promise<number[] | null> => new Promise((done) => {
  execFile("lsof", ["-t", "--", lockOf(dir, id)], { encoding: "utf8", timeout: 5000 }, (e, out) => {
    // It ends with 1 both when nothing has the file open and when it couldn't look.
    const pids = String(out).split("\n").filter(Boolean).map(Number);
    done(pids.length && pids.every(Number.isInteger) ? pids : e ? null : []);
  });
});

/** `unreachable`: nothing was sent. `silent`: it may have been. `refused`: the server answered, and took nothing. */
export type Answer = { ok: unknown } | "unreachable" | "silent" | "refused";
type Method = "GetCascadeTrajectorySteps" | "GetAllCascadeTrajectories" | "SendUserCascadeMessage" | "HandleCascadeUserInteraction" | "CancelCascadeInvocation";

export function call(server: Server, method: Method, body: object, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve) => {
    let connected = false, done = false;
    const finish = (a: Answer) => { if (!done) { done = true; clearTimeout(timer); req.destroy(); resolve(a); } };
    const lost = () => finish(connected ? "silent" : "unreachable");
    // An agent of its own: Node's shared one can be told to use a proxy, which would get the token.
    const req = request({ host: "127.0.0.1", port: server.port, path: `/exa.language_server_pb.LanguageServerService/${method}`, method: "POST", agent: new Agent(),
      headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-antigravity-csrf-token": server.token } }, (res) => {
      const parts: Buffer[] = []; let size = 0;
      res.on("data", (b: Buffer) => { parts.push(b); if ((size += b.length) > 64 * 1024 * 1024) lost(); });
      res.on("error", lost); res.on("aborted", lost);
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8"), status = res.statusCode ?? 0;
        let json: any; try { json = JSON.parse(text); } catch { return finish("silent"); }
        if (status === 200) return finish({ ok: json });
        // No such conversation, a token it doesn't know, or a question that isn't open (any more): it took nothing.
        const no = (status >= 400 && status < 500) || (method === "HandleCascadeUserInteraction" && /input not registered/.test(String(json?.message)));
        finish(no ? "refused" : "silent");
      });
    });
    // Timers run before sockets are read: had this process been frozen, the reply may be waiting.
    const timer = setTimeout(() => setImmediate(lost), Math.max(timeoutMs, 1));
    req.on("socket", (s) => s.once("connect", () => { connected = true; }));
    req.on("error", lost); req.on("close", lost);
    req.end(JSON.stringify(body));
  });
}

/** What a server has loaded, by conversation; null when it doesn't answer as Antigravity's does. */
export async function loaded(server: Server, timeoutMs: number): Promise<Map<string, Loaded> | null> {
  const got = await call(server, "GetAllCascadeTrajectories", {}, timeoutMs);
  if (typeof got === "string") return null;
  const all = (got.ok as any)?.trajectorySummaries ?? {};
  if (!all || typeof all !== "object") return null;
  return new Map(Object.entries<any>(all).flatMap(([id, c]) => typeof c?.status === "string" && typeof c.trajectoryId === "string"
    ? [[id, { status: c.status, trajectoryId: c.trajectoryId, lastAsk: Number.isInteger(c.lastUserInputStepIndex) ? c.lastUserInputStepIndex : 0, waitingSteps: (Array.isArray(c.waitingSteps) ? c.waitingSteps : []).map(waitingStep) }] as [string, Loaded]] : []));
}
/** The user's latest message in a conversation, as `server`, which has it open, keeps it, and when; null when it can't be read. */
export async function lastAsk(server: Server, id: string, now: Loaded, timeoutMs: number): Promise<{ input: any; at: number } | null> {
  const got = await call(server, "GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: now.lastAsk }, timeoutMs), step = typeof got === "object" ? (got.ok as any)?.steps?.[0] : null;
  return step?.type === "CORTEX_STEP_TYPE_USER_INPUT" && step.userInput ? { input: step.userInput, at: Date.parse(step.metadata?.createdAt) || 0 } : null;
}
/** A step waiting on the user: its questions, or null for anything else (a permission), which is never answered here. */
function waitingStep(w: any): Loaded["waitingSteps"][number] {
  const asked = w?.step?.requestedInteraction?.askQuestion?.questions;
  const whole = Array.isArray(asked) && asked.length && asked.every((q: any) => typeof q?.question === "string" && (q.options ?? []).every?.((o: any) => typeof o?.id === "string" && typeof o.text === "string"));
  // The first step's number, 0, is left out of the JSON as every default is.
  return { stepIndex: Number.isInteger(w?.stepIndex) ? w.stepIndex : 0, questions: whole ? asked.map((q: any) => ({ ...q, options: q.options ?? [] })) : null };
}
