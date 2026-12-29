// Which coding-agent processes are running, where, and since when: how the ACP agents' adapters tell a session open in a
// terminal or an editor (Gemini CLI and Copilot CLI keep no lock or registry of their own sessions). Linux reads /proc;
// macOS asks `ps` and `lsof`; elsewhere (Windows) the folder can't be read, so a process counts for every folder.
import { execFile, type ExecFileOptions } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { Listing, type Lister } from "../listing.ts";
import { linuxStartMs, parsePsStart, pidState, procStart } from "../claude/registry.ts";

/** A running process: its arguments, its working folder (null when it can't be read), when it started (ms), and what started it, when that's told. */
export type Proc = { pid: number; ppid?: number; args: string[]; cwd: string | null; startMs: number };
type Match = (args: string[]) => boolean;

/** On Linux, every process of this user whose arguments `match` says is the agent; null when /proc can't be read. */
export function processes(match: Match): Proc[] | null {
  try { return linux(match); } catch { return null; }
}

let reads = 0;
/** Before a send's check, where that's quick (Linux): `recentProcesses` lists again, however recent what it has is. */
export const readAnew = () => { reads++; };

/** What's known of an agent's processes: the last listing that worked, and whether the newest one failed. */
export type Listed = { procs: Proc[]; failed: boolean };

/**
 * `processes`, kept for `ttlMs` per `match`, since a scan runs on every burst of file events. A terminal opened
 * meanwhile is seen at the next listing. One that fails keeps the last answer, so the list doesn't flip an open session
 * to closed, and says so. They're also listed again as soon as one of those listed has ended.
 */
export function recentProcesses(list: (match: Match) => Proc[] | null = processes, ttlMs = 10_000, now = Date.now): (match: Match) => Listed {
  const kept = new Map<Match, Listed & { at: number; read: number }>();
  return (match) => {
    const last = kept.get(match);
    if (last && last.read === reads && now() - last.at < ttlMs && (process.platform !== "linux" || last.procs.every((p) => pidState(p.pid, null) !== "dead"))) return last;
    const procs = list(match), next = { at: now(), read: reads, procs: procs ?? last?.procs ?? [], failed: procs === null };
    kept.set(match, next);
    return next;
  };
}

/** The same where a command lists them (listing.ts): asking only looks at the last listing, `ready` makes one for a read. */
export type ProcessList = ((match: Match) => Listed) & Lister & { ready(needed: () => boolean): Promise<void> | undefined };
/**
 * One listing for all the agents in `matches`, from macOS's `ps` and `lsof` or Windows' PowerShell: at most every `ttlMs`
 * for reads, and only while a session could be open (`needed`). `rows`: the listing itself, which a test makes its own.
 */
export function sharedProcesses(matches: Match[], platform = process.platform, ttlMs = 10_000, now = Date.now, rows: () => Promise<Row[]> = platform === "darwin" ? ps : powershell, limitMs = 11_000): ProcessList {
  let good: Proc[] = [];
  const made = new Listing(platform === "darwin" ? "ps" : "PowerShell", async () => {
    const found = (await rows()).filter((p) => p.pid !== process.pid && matches.some((m) => m(p.args)));
    return good = platform === "darwin" ? await withFolders(found) : found.map((p) => ({ ...p, cwd: null }));
  }, limitMs, now);
  return Object.defineProperty(Object.assign((match: Match): Listed => ({ procs: good.filter((p) => match(p.args)), failed: !made.last?.rows }), {
    ready: (needed: () => boolean) => made.recent(() => (!made.last || now() - made.last.at >= ttlMs) && needed()),
    begin: () => made.begin(), since: (count: number) => made.since(count), unsure: made.unsure,
  }), "count", { get: () => made.count }) as ProcessList;
}
/** How this system tells the processes of the agents in `matches`. */
export const agentProcesses = (matches: Match[]): ProcessList | ((match: Match) => Listed) => process.platform === "linux" ? recentProcesses() : sharedProcesses(matches);

function linux(match: (args: string[]) => boolean): Proc[] {
  const out: Proc[] = [], stat = readFileSync("/proc/stat", "utf8");
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (!args.length || !match(args)) continue;
      // Another user's process can't be read; it isn't this user's session either.
      const cwd = readlinkSync(`/proc/${name}/cwd`), startMs = linuxStartMs(procStart(Number(name), "linux"), stat);
      // The parent is the second field after the name, which is in brackets and can hold anything.
      const ppid = Number(/^.*\) \S (\d+)/s.exec(readFileSync(`/proc/${name}/stat`, "utf8"))?.[1]);
      if (startMs !== null) out.push({ pid: Number(name), ppid, args, cwd, startMs });
    } catch { /* gone, or not ours */ }
  }
  return out;
}

/** `ps -axww -o pid=,ppid=,lstart=,args=`'s lines: the pid, its parent's (if asked for), a 24-character start date, then the arguments as one string. */
export function parsePs(text: string): { pid: number; ppid?: number; startMs: number; args: string[] }[] {
  const out: { pid: number; ppid?: number; startMs: number; args: string[] }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(?:(\d+)\s+)?([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    const startMs = m ? parsePsStart(m[3]!) : null;
    // ps joins the arguments with spaces; one with a space in it can't be told apart, which matching doesn't need.
    if (m && startMs !== null) out.push({ pid: Number(m[1]), ...(m[2] ? { ppid: Number(m[2]) } : {}), startMs, args: m[4]!.trim().split(/\s+/) });
  }
  return out;
}

/** `lsof -Fpn`'s output: `p<pid>` lines, each followed by `n<path>` for the cwd asked for. */
export function parseLsofCwd(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) out.set(pid, line.slice(1));
  }
  return out;
}

type Row = Omit<Proc, "cwd">;
/** A listing always has a process in it, this one at least: with none, it failed without saying so. */
function listed<T>(rows: T[]): T[] {
  if (!rows.length) throw new Error("No processes listed");
  return rows;
}
/** What a command writes; one that fails or runs past its time limit rejects, with what it wrote until then. */
const output = (file: string, args: string[], opts: ExecFileOptions) => new Promise<string>((done, fail) => {
  execFile(file, args, { windowsHide: true, ...opts, encoding: "utf8" }, (e, stdout) => e ? fail(Object.assign(e, { stdout })) : done(stdout));
});

// ps's dates have no zone: in UTC, as `parsePsStart` reads them.
const darwinEnv = () => ({ ...process.env, LC_ALL: "C", TZ: "UTC" });
const ps = async (): Promise<Row[]> =>
  listed(parsePs(await output("ps", ["-axww", "-o", "pid=,ppid=,lstart=,args="], { timeout: 3000, env: darwinEnv(), maxBuffer: 16 * 1024 * 1024 })));
async function withFolders(found: Row[]): Promise<Proc[]> {
  if (!found.length) return [];
  const cwds = parseLsofCwd(await output("lsof", ["-a", "-p", found.map((p) => p.pid).join(","), "-d", "cwd", "-Fpn"], { timeout: 3000, env: darwinEnv() })
    .catch((e) => String(e.stdout ?? "")));
  // One with no folder counts for them all, so only one that's still there: not one that ended since ps had it, nor another
  // account's, whose sessions aren't this user's (as on Linux).
  const ours = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  return found.flatMap((p) => { const cwd = cwds.get(p.pid) ?? null; return cwd !== null || ours(p.pid) ? [{ ...p, cwd }] : []; });
}

async function powershell(): Promise<Row[]> {
  // The command line and start of each process; Windows doesn't say another process's working folder.
  const json = await output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,@{n='Start';e={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress"],
  { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
  const rows: any[] = listed([JSON.parse(json || "[]")].flat());
  return rows.filter((r) => typeof r?.CommandLine === "string")
    .map((r) => ({ pid: Number(r.ProcessId), ppid: Number(r.ParentProcessId), args: windowsArgs(String(r.CommandLine)), startMs: Date.parse(r.Start) }))
    .filter((p) => Number.isFinite(p.startMs));
}

/**
 * A Windows command line as the program reads it (the C runtime's rules): spaces and tabs separate arguments outside
 * double quotes, which are removed; backslashes are literal except before a quote, where each pair is one backslash and
 * an odd one left over makes the quote itself literal. `"C:\Program Files\nodejs\node.exe"` is one argument.
 */
export function windowsArgs(line: string): string[] {
  const out: string[] = [];
  let arg = "", quoted = false, any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\") {
      let n = 0;
      while (line[i + n] === "\\") n++;
      if (line[i + n] !== '"') arg += "\\".repeat(n);
      else arg += "\\".repeat(n >> 1) + (n % 2 ? '"' : "");
      // An even run leaves its quote to open or close a quoted part; an odd one used it.
      i += line[i + n] === '"' && n % 2 ? n : n - 1;
      any = true;
    } else if (c === '"') { quoted = !quoted; any = true; }
    else if ((c === " " || c === "\t") && !quoted) { if (any) out.push(arg); arg = ""; any = false; }
    else { arg += c; any = true; }
  }
  if (any) out.push(arg);
  return out;
}
