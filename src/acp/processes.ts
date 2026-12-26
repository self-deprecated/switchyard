// Which coding-agent processes are running, where, and since when: how the ACP agents' adapters tell a session open in a
// terminal or an editor (Gemini CLI and Copilot CLI keep no lock or registry of their own sessions). Linux reads /proc;
// macOS asks `ps` and `lsof`; elsewhere (Windows) the folder can't be read, so a process counts for every folder.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { linuxStartMs, parsePsStart, procStart } from "../claude/registry.ts";

/** A running process: its arguments, its working folder (null when it can't be read), and when it started (ms). */
export type Proc = { pid: number; args: string[]; cwd: string | null; startMs: number };

/**
 * Every process of this user whose arguments `match` says is the agent; null when they couldn't be listed (a slow
 * PowerShell reached its time limit), which says nothing about what's running.
 */
export function processes(match: (args: string[]) => boolean, platform = process.platform): Proc[] | null {
  try {
    if (platform === "linux") return linux(match);
    if (platform === "darwin") return darwin(match);
    return windows(match);
  } catch { return null; }
}

let reads = 0;
/** Before a send's check, where that's quick (Linux): `recentProcesses` lists again, however recent what it has is. */
export const readAnew = () => { reads++; };

/** What's known of an agent's processes: the last listing that worked, and whether the newest one failed. */
export type Listed = { procs: Proc[]; failed: boolean };

/**
 * `processes`, kept for `ttlMs` per `match`: macOS's `ps` and `lsof` and Windows' PowerShell take seconds and hold the
 * connector up while they run, and a scan runs on every burst of file events. A terminal opened meanwhile is seen at
 * the next listing. One that fails keeps the last answer, so the list doesn't flip an open session to closed, and says so.
 */
export function recentProcesses(list: (match: (args: string[]) => boolean) => Proc[] | null = processes, ttlMs = 10_000, now = Date.now): (match: (args: string[]) => boolean) => Listed {
  const kept = new Map<(args: string[]) => boolean, Listed & { at: number; read: number }>();
  return (match) => {
    const last = kept.get(match);
    if (last && last.read === reads && now() - last.at < ttlMs) return last;
    const procs = list(match), next = { at: now(), read: reads, procs: procs ?? last?.procs ?? [], failed: procs === null };
    kept.set(match, next);
    return next;
  };
}

function linux(match: (args: string[]) => boolean): Proc[] {
  const out: Proc[] = [], stat = readFileSync("/proc/stat", "utf8");
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (!args.length || !match(args)) continue;
      // Another user's process can't be read; it isn't this user's session either.
      const cwd = readlinkSync(`/proc/${name}/cwd`), startMs = linuxStartMs(procStart(Number(name), "linux"), stat);
      if (startMs !== null) out.push({ pid: Number(name), args, cwd, startMs });
    } catch { /* gone, or not ours */ }
  }
  return out;
}

/** `ps -axww -o pid=,lstart=,args=`'s lines: the pid, a 24-character start date, then the arguments as one string. */
export function parsePs(text: string): { pid: number; startMs: number; args: string[] }[] {
  const out: { pid: number; startMs: number; args: string[] }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
    const startMs = m ? parsePsStart(m[2]!) : null;
    // ps joins the arguments with spaces; one with a space in it can't be told apart, which matching doesn't need.
    if (m && startMs !== null) out.push({ pid: Number(m[1]), startMs, args: m[3]!.trim().split(/\s+/) });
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

/** A listing always has a process in it, this one at least: with none, it failed without saying so. */
function listed<T>(rows: T[]): T[] {
  if (!rows.length) throw new Error("No processes listed");
  return rows;
}

function darwin(match: (args: string[]) => boolean): Proc[] {
  // Its dates have no zone: in UTC, as `parsePsStart` reads them.
  const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  const found = listed(parsePs(execFileSync("ps", ["-axww", "-o", "pid=,lstart=,args="], { encoding: "utf8", timeout: 3000, env, maxBuffer: 16 * 1024 * 1024 })))
    .filter((p) => p.pid !== process.pid && match(p.args));
  if (!found.length) return [];
  let cwds = new Map<number, string>();
  try { cwds = parseLsofCwd(execFileSync("lsof", ["-a", "-p", found.map((p) => p.pid).join(","), "-d", "cwd", "-Fpn"], { encoding: "utf8", timeout: 3000, env })); }
  catch (e) { cwds = parseLsofCwd(String((e as { stdout?: unknown }).stdout ?? "")); }
  return found.map((p) => ({ ...p, cwd: cwds.get(p.pid) ?? null }));
}

function windows(match: (args: string[]) => boolean): Proc[] {
  // The command line and start of each process; Windows doesn't say another process's working folder.
  const json = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine,@{n='Start';e={$_.CreationDate.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress"],
  { encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const rows: any[] = listed([JSON.parse(json || "[]")].flat());
  return rows.filter((r) => typeof r?.CommandLine === "string" && r.ProcessId !== process.pid)
    .map((r) => ({ pid: Number(r.ProcessId), args: windowsArgs(String(r.CommandLine)), cwd: null, startMs: Date.parse(r.Start) }))
    .filter((p) => Number.isFinite(p.startMs) && match(p.args));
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
