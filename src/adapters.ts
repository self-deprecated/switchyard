// The same local coding agents, policy checks and session IDs for the connector and other hosts.
// The host owns the ledger, credentials, extension installation and when to start and close things.
import { join } from "node:path";
import { ONCE_MS, T3Adapter, t3Home } from "./t3/adapter.ts";
import { keptAuth } from "./t3/kept.ts";
import { ClaudeAdapter } from "./claude/adapter.ts";
import { CodexAdapter, defaultCodexHome } from "./codex/adapter.ts";
import { PiAdapter } from "./pi/adapter.ts";
import { piAgentDir } from "./pi/extension.ts";
import { isPi } from "./pi/open.ts";
import { OpenCodeAdapter } from "./opencode/adapter.ts";
import { CursorAdapter } from "./cursor/adapter.ts";
import { AcpAdapter, type Source } from "./acp/adapter.ts";
import { agentProcesses } from "./acp/processes.ts";
import { GeminiSource, isGemini } from "./gemini/source.ts";
import { CopilotSource } from "./copilot/source.ts";
import { AntigravitySource, isAntigravity } from "./antigravity/source.ts";
import { VSCodeAdapter } from "./vscode/adapter.ts";
import { Local, type LocalAdapter } from "./local.ts";
import { visible, type Policy } from "./policy.ts";
import { describe } from "./util.ts";
import type { HeldSummary } from "./gate.ts";
import type { Ledger } from "./ledger.ts";
import type { Request } from "./request.ts";

export { Ledger } from "./ledger.ts";
export { parsePolicy } from "./policy.ts";

export type AdapterOptions = {
  label?: string;
  t3Cli?: string;
  client?: { name: string; title: string; version: string };
  policy: Policy;
  directory: string;
  ledger: Ledger;
  log: (message: string) => void;
  extra?: LocalAdapter[];
  /** The bytes of a file sent with a message, by its id (contract.ts `Attachment`); null when the host hasn't them. Without it, no agent takes files. */
  attachment?: (id: string) => Promise<Uint8Array | null>;
  entryScript?: string;
  /**
   * The one session a one-shot call is for, by its agent's own id: the others are left unread where they can be, so
   * they're missing or half told. Never for a list. T3 Code is asked for just that one where it can be; VS Code reads as
   * it always does.
   */
  only?: string;
  /** With `only`, for a send: a file's name never says it isn't the session's (Pi's can be a copy under another's). */
  exact?: boolean;
  hooks?: { path?: string; configDir: string };
  onHolds?: (agent: "t3" | "claude", held: HeldSummary[]) => void;
  onUnheld?: () => void;
  onT3Error?: (error: string) => void;
  /**
   * For this one request, then closed: `start` gives up on a T3 Code that's closed, rather than wait for it to be
   * opened, and asks the agents only for what the request uses. It never starts new work, so no agent lists its models.
   */
  once?: Request["action"];
};

export function createAdapters(opts: AdapterOptions) {
  const { directory, policy, ledger, log } = opts;
  const entryScript = opts.entryScript ?? join(import.meta.dirname, import.meta.url.endsWith(".ts") ? "cli.ts" : "cli.js");
  const readModels = !opts.once;
  const settings = (name: string) => ({
    policy, log, only: opts.only, db: join(directory, name + ".db"), stateDir: join(directory, name),
  });
  const t3Cli = [opts.t3Cli ?? process.env.T3_CLI ?? "t3"], label = opts.label ?? "switchyard";
  const t3 = policy.t3 ? new T3Adapter({
    ...(process.env.T3_URL ? { baseUrl: process.env.T3_URL } : {}), cli: t3Cli, label, log, policy, worktreeBase: policy.worktreeBase,
    visible: (root, check = visible) => check(policy, root),
    ...(opts.once ? { onceMs: ONCE_MS, only: opts.only, whileClosed: opts.once !== "send", auth: keptAuth(t3Cli, label, [process.env.T3_URL, t3Home()]) } : {}),
    ...(opts.attachment ? { attachment: opts.attachment } : {}),
    onRevoked: () => opts.onT3Error?.("T3 Code refused the session (revoked there?)"),
    onHolds: (held) => opts.onHolds?.("t3", held),
  }) : null;
  const claude = policy.claude ? new ClaudeAdapter({
    ...settings("claude"), configDir: opts.hooks?.configDir, hookSocketPath: opts.hooks?.path, listenHooks: !!opts.hooks,
    // Only a send asks what this Claude Code can do: it goes as a background session where there are some.
    readModels, readVersion: !opts.once || opts.once === "send",
    // A Claude session in T3 has its holds handled by T3.
    claimGate: t3 ? (session, socket, command, matched) => t3.claimGate(session, socket, command, matched) : undefined,
    onUnheld: opts.onUnheld, onHolds: (held) => opts.onHolds?.("claude", held),
  }) : null;
  const acp = (source: Source) => new AcpAdapter({ ...settings(source.agent), source, entryScript, readModels });
  // One listing for them all, and only these adapters: a one-shot request lists what runs as it is asked.
  const processes = agentProcesses([isGemini, isAntigravity, isPi]);
  const coding = [
    t3, claude,
    policy.codex && new CodexAdapter({ ...settings("codex"), codexHome: defaultCodexHome(), client: opts.client, readModels, entryScript,
      // Only a send is worth starting Codex's daemon for, which can take minutes the first time: the rest reads without.
      ...(opts.once && opts.once !== "send" ? { autoStart: false, ownServer: true } : {}) }),
    policy.pi && new PiAdapter({ ...settings("pi"), exact: opts.exact, agentDir: piAgentDir(), entryScript, processes, readModels }),
    policy.opencode && new OpenCodeAdapter({ ...settings("opencode"), readModels }),
    policy.gemini && acp(new GeminiSource({ processes })),
    policy.copilot && acp(new CopilotSource({ vscode: !policy.vscode })),
    policy.antigravity && acp(new AntigravitySource({ processes })),
    policy.cursor && new CursorAdapter({ ...settings("cursor"), readModels, entryScript }),
    policy.vscode && new VSCodeAdapter({ ...settings("vscode"), client: opts.client, entryScript }),
  ].filter((a) => !!a);
  // Only T3 has backend command IDs. An uncertain native send must never be repeated.
  const adapter = new Local([
    ...coding.map((a) => ({ prefix: a === t3 ? "" : a.name, adapter: a, retrySafe: a === t3 })),
    ...(opts.extra ?? []),
  ], policy, () => ledger.sends(), (key, found) => {
    try { ledger.claim(key, found); } catch (e) { log(`ledger: couldn't keep a send's message (${describe(e)})`); }
  }, () => ledger.sendsVersion);
  // Start independently. An unavailable agent cannot stop the others from working, nor `start` from ending: T3 Code and
  // Codex go on looking for a server that isn't there, and `watch` tells when it is.
  const start = () => Promise.all(coding.map(async (a) => {
    try {
      await a.start();
      if (a !== t3) log(`${a.name}: reading sessions`);
    } catch (e) {
      log(`${a.name}: ${describe(e)}`);
      if (a === t3) opts.onT3Error?.(`T3 Code: ${describe(e)}`);
    }
  }));
  return { adapter, t3, claude, start };
}
