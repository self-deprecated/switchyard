// Loaded before a test (`node --import`) to run it on Linux as if on AS_SYSTEM, "darwin" or "win32" (systems.test.ts):
// what a session's process is told by there is a command, which takes a while and can fail. ps, lsof, tasklist and
// PowerShell are played here. Each says what ran as it began, and AS_FAILS is how many in a hundred fail. A path is still
// this system's, as is all else. A named pipe is a socket of that name in the working folder.
import childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export type Played = { pid: number; args: string[]; cwd: string | null; startMs: number };
export type System = {
  platform: "darwin" | "win32";
  /** What runs, besides this process. One with `cwd` null has no folder that can be read. */
  procs: Map<number, Played>;
  /** Begins a run of 10 & 2's own: a process no listing begun before it has. Ends it. */
  run(): number; end(pid: number): void;
  /** Listings begun in the background, and those that held everything up. */
  begun: number; stopped: number;
  /** Whether the next ones fail; null: as AS_FAILS says. */
  failing: boolean | null;
  /** Called as each command begins, with its name. */
  onBegin: ((name: string) => void) | null;
};

const platform = process.env.AS_SYSTEM as System["platform"] | undefined;
export const system: System | null = platform ? play(platform) : null;

function play(platform: System["platform"]): System {
  const started = Date.now() - process.uptime() * 1000, { execFile, execFileSync } = childProcess, kill = process.kill.bind(process), fails = Number(process.env.AS_FAILS ?? 0);
  let next = 900_000, dice = 7;
  const s: System = { platform, procs: new Map(), begun: 0, stopped: 0, failing: null, onBegin: null,
    run() { const pid = ++next; s.procs.set(pid, { pid, args: ["node", "turn.js"], cwd: null, startMs: Date.now() }); return pid; }, end(pid) { s.procs.delete(pid); } };
  const now = () => [{ pid: process.pid, args: ["node", "test.js"], cwd: process.cwd(), startMs: started }, ...s.procs.values()];
  /** As ps writes a start (LC_ALL=C, TZ=UTC): "Sat Dec 26 12:34:56 2026". */
  const date = (ms: number) => new Date(ms).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) ([\d:]+).*$/, "$1 $3 $2 $5 $4");
  /** What a command writes, or null for one that isn't played. */
  const says = (file: string, args: readonly string[]): string | null => {
    const name = basename(file).replace(/\.exe$/, "");
    if (name === "ps") return now().map((p) => `${p.pid} ${date(p.startMs)} ${args.some((a) => a.endsWith("comm=")) ? p.args[0] : p.args.join(" ")}`).join("\n") + "\n";
    if (name === "tasklist") return now().map((p) => `"${basename(p.args[0]!)}.exe","${p.pid}","Console","1","1 K"`).join("\r\n") + "\r\n";
    if (name === "powershell") return JSON.stringify(now().map((p) => ({ ProcessId: p.pid, CommandLine: p.args.join(" "), Start: new Date(p.startMs).toISOString() })));
    if (name !== "lsof") return null;
    const asked = args[args.indexOf("-p") + 1]!.split(",").map(Number);
    return now().filter((p) => asked.includes(p.pid) && p.cwd !== null).map((p) => `p${p.pid}\nfcwd\nn${p.cwd}\n`).join("");
  };
  const failed = () => s.failing ?? (dice = (dice * 1103515245 + 12345) % 2147483648) / 65536 % 100 < fails;
  (childProcess as any).execFile = (file: string, args: string[], ...rest: any[]) => {
    const name = basename(file).replace(/\.exe$/, "");
    if (says(file, args) === null) return (execFile as any)(file, args, ...rest);
    s.onBegin?.(name);
    const out = says(file, args)!, bad = failed(), done = rest.at(-1); s.begun++;
    // By no timer a test could be holding.
    let turns = 3; const turn = () => { if (turns--) setImmediate(turn); else done(bad ? Object.assign(new Error(`${name} failed`), { stdout: "" }) : null, bad ? "" : out, ""); }; setImmediate(turn);
    return null;
  };
  (childProcess as any).execFileSync = (file: string, args: string[], ...rest: any[]) => {
    const out = says(file, args); if (out === null) return (execFileSync as any)(file, args, ...rest);
    s.stopped++; if (failed()) throw new Error(`${basename(file)} failed`); return out;
  };
  // What a test really starts runs too, until it has ended.
  const { spawn } = childProcess;
  (childProcess as any).spawn = (file: string, ...rest: any[]) => {
    const child = (spawn as any)(file, ...rest), { pid } = child;
    if (pid) { s.procs.set(pid, { pid, args: [basename(file), ...Array.isArray(rest[0]) ? rest[0] : []], cwd: null, startMs: Date.now() }); child.once("exit", () => s.procs.delete(pid)); }
    return child;
  };
  syncBuiltinESMExports();
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid < 900_000 || pid >= 1_000_000) return kill(pid, signal);
    if (!s.procs.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    if (signal !== 0) s.procs.delete(pid); return true;
  }) as typeof process.kill;
  if (platform === "win32") {
    // Where Windows would find it: this is only looked for, never run.
    const bin = mkdtempSync(join(tmpdir(), "as-windows-")); writeFileSync(join(bin, "tasklist.exe"), "MZ" + " ".repeat(1024)); process.on("exit", () => rmSync(bin, { recursive: true, force: true }));
    process.env.PATH = `${bin};${process.env.PATH}`;
  }
  Object.defineProperty(process, "platform", { value: platform });
  return s;
}
