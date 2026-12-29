// The connector runs on the T3 host, so it mints its own narrowly scoped session with T3's CLI
// instead of a pairing flow. The token lives only in memory; the session is revoked on shutdown
// and expires on its own if the connector dies.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileCommand, resolveCommand, which } from "../command.ts";

/** `kept`: an earlier call's (kept.ts), so T3 may have forgotten it since. */
export type T3Session = { token: string; sessionId: string; expiresAt: string; kept?: boolean };

/** Read the thread list, usage summaries and run thread commands (no provider management, file or terminal access). */
export const CONNECTOR_SCOPES = ["orchestration:read", "orchestration:operate", "diagnostics:read"] as const;

/** The locally installed T3 CLI, with optional leading arguments. */
export type Cli = readonly string[];

/** T3 Code's own folder: $T3CODE_HOME as T3 reads it (`~` is the home folder), else ~/.t3. */
export function t3Home(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.T3CODE_HOME?.trim();
  if (!raw) return join(homedir(), ".t3");
  return resolve(raw === "~" ? homedir() : /^~[/\\]/.test(raw) ? join(homedir(), raw.slice(2)) : raw);
}

/**
 * With no `t3` on the PATH, the desktop app's own: at each start it writes a launcher for the CLI it carries into T3's
 * folder, though a user may never have installed the command (T3's DesktopCliShim.ts, since before 0.1.0).
 */
export function installed(cli: Cli): Cli {
  if (cli[0] !== "t3" || which("t3")) return cli;
  const own = join(t3Home(), "bin", process.platform === "win32" ? "t3.cmd" : "t3");
  return existsSync(own) ? [own, ...cli.slice(1)] : cli;
}

// On Windows the desktop app's `t3.cmd` starts T3 Code.exe as Node, which isn't a script command.ts can run without
// cmd.exe, so every word passed here is plain: fixed words, the connector's label, the scopes, a ttl and T3's session
// ids (UUIDs). That start is Electron's, slower cold, so it's given longer there.
const TIMEOUT_MS = process.platform === "win32" ? 60_000 : 30_000;

function t3(as: Cli, args: string[]): Promise<string> {
  const cli = installed(as);
  return new Promise((resolve, reject) => {
    execFileCommand(cli[0]!, [...cli.slice(1), ...args], { timeout: TIMEOUT_MS }, (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

export async function issueSession(opts: { cli: Cli; label: string; ttl: string; scopes: readonly string[] }): Promise<T3Session> {
  const args = ["auth", "session", "issue", "--json", "--ttl", opts.ttl, "--label", opts.label];
  for (const s of opts.scopes) args.push("--scope", s);
  const j = JSON.parse(await t3(opts.cli, args)) as { token?: string; sessionId?: string; expiresAt?: string };
  if (!j.token || !j.sessionId) throw new Error("t3 auth session issue returned no token");
  return { token: j.token, sessionId: j.sessionId, expiresAt: j.expiresAt ?? "" };
}

export async function revokeSession(cli: Cli, sessionId: string): Promise<void> {
  await t3(cli, ["auth", "session", "revoke", sessionId]);
}

/** `revokeSession` as the process ends, when only what's waited for on the spot still happens. */
export function revokeSessionNow(cli: Cli, sessionId: string, timeout: number): void {
  try {
    const [file, ...first] = installed(cli);
    const r = resolveCommand(file!, [...first, "auth", "session", "revoke", sessionId]);
    spawnSync(r.file, r.args, { stdio: "ignore", windowsHide: true, timeout, ...(r.verbatim ? { windowsVerbatimArguments: true } : {}) });
  } catch { /* its ttl ends it */ }
}
