// A review is an ordinary follow-up to a visible local coding session. Never answer a question,
// confirm a plan, start a new session, take over connector hooks or load a builder sign-in.
import { mkdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { which } from "./command.ts";
import { managed } from "./managed.ts";
import { AGENTS, isBuilder, readSettings, type Policy } from "./policy.ts";
import { createAdapters, Ledger, parsePolicy } from "./adapters.ts";
import { inTurn } from "./turns.ts";
import { VERSION } from "./version.ts";
import type { WorkItem, Report } from "./contract.ts";
import type { How } from "./local.ts";

export const agents = Object.freeze(AGENTS.filter((a): a is Exclude<typeof a, "lovable" | "v0"> => !isBuilder(a)));
export type AgentName = typeof agents[number];
export type Request = { version: 1; agent: AgentName } & (
  | { action: "list" }
  | { action: "read"; id: string }
  | { action: "send"; id: string; key: string; message: string; source?: How["source"] }
);
export type Session = Pick<WorkItem, "id" | "title" | "group" | "status" | "updatedAt">;
export type Result =
  | { ok: true; sessions: Session[] }
  | { ok: true; report: Pick<Report, "text" | "progress" | "question"> }
  | { ok: true }
  | { ok: false; code: "managed" | "disabled" | "unavailable" | "waiting" | "refused"; unknown?: boolean };

/** A request or policy file that can't be used as it is. Its message holds nothing of a session, so the CLI prints it. */
export class RequestError extends Error {}

/** What the policy file allows `agent` as it is now, or null when it's off. */
function allowed(policyFile: string, agent: AgentName): Policy | null {
  let text: string, raw: any;
  try { text = readSettings(policyFile); }
  catch (cause) { throw new RequestError(`Can't read the policy file (${(cause as NodeJS.ErrnoException).code ?? "unknown error"}).`, { cause }); }
  try { raw = JSON.parse(text); } catch (cause) { throw new RequestError("The policy file isn't valid JSON.", { cause }); }
  // The full connector defaults T3 on. Standalone callers must explicitly opt in to every agent.
  if (!raw?.agents?.[agent] || raw.agents[agent].on === false) return null;
  // parsePolicy also validates project roots and permission ceilings. No connection is made to a brain.
  let policy: Policy;
  try { policy = parsePolicy(JSON.stringify({ ...raw, brain: "ws://localhost", answer: false })); }
  catch (cause) { throw new RequestError((cause as Error).message.replace(/^connector policy:/, "Policy file:"), { cause }); }
  if (!policy[agent]) return null;
  for (const other of AGENTS) if (other !== agent) policy[other] = false;
  return policy;
}

/** A folder's one name, whatever links or (on Windows) letter case it was reached by. Some Windows drives can't say. */
function realFolder(directory: string): string {
  try { return realpathSync.native(directory); } catch { return directory; }
}

/** Another process may hold the ledger: tried for a second, as SQLite would by itself, but without stopping this thread. */
async function openLedger(directory: string): Promise<Ledger> {
  for (const end = performance.now() + 1000; ; await new Promise((r) => setTimeout(r, 25))) {
    try { return new Ledger(directory, 0); }
    catch (e) { if ((((e as { errcode?: number }).errcode ?? 0) & 0xff) !== 5 /* SQLITE_BUSY */ || performance.now() >= end) throw e; }
  }
}

/**
 * Opens just one adapter. SDK and CLI share state and always use provider-prefixed IDs. Calls for one agent and
 * state folder in this process run one at a time, in the order they were made (turns.ts).
 */
export async function request(input: Request, policyFile: string, state: string): Promise<Result> {
  const request = { ...input };
  const agent = request.agent;
  if (request.version !== 1) throw new RequestError("Unsupported version: version must be 1.");
  if (!agents.includes(agent)) throw new RequestError(`Unsupported agent: agent must be one of ${agents.join(", ")}.`);
  if (request.action !== "list") {
    if (request.action !== "read" && request.action !== "send") throw new RequestError("Invalid action: action must be list, read or send.");
    if (typeof request.id !== "string" || !request.id.startsWith(agent + ":") ||
        request.id.length <= agent.length + 1) throw new RequestError(`Invalid session: id must be one that list gave, starting with "${agent}:".`);
  }
  if (request.action === "send") {
    const { key, message, source } = request;
    if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new RequestError("Invalid follow-up: key must be 1 to 128 letters, digits, underscores or dashes.");
    if (typeof message !== "string" || !message.trim() || message.length > 128000) throw new RequestError("Invalid follow-up: message must be 1 to 128000 characters, not all spaces.");
    if (source !== undefined && !["Slipway", "Approve AL", "Switchyard"].includes(source)) throw new RequestError("Invalid follow-up: unknown source.");
  }
  if (managed()) return { ok: false, code: "managed" };
  const policy = allowed(policyFile, agent);
  if (!policy) return { ok: false, code: "disabled" };
  // Whole paths, and the folder made, now: the process may have changed folder by this call's turn.
  const directory = resolve(state, "sessions", agent), file = resolve(policyFile);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // The version too: another copy of this module in the process may answer in another form.
  const same = request.action === "send" ? null : JSON.stringify([VERSION, file, request.action === "read" ? request.id : null]);
  return inTurn(realFolder(directory), same, async (waited) => {
    // The policy may have been narrowed while this waited.
    const now = waited ? allowed(file, agent) : policy;
    return now ? run(request, agent, now, directory) : { ok: false, code: "disabled" };
  });
}

async function run(request: Request, agent: AgentName, policy: Policy, directory: string): Promise<Result> {
  const ledger = await openLedger(directory);
  try {
    const { adapter, start } = createAdapters({
      directory, policy, ledger, log: () => {}, once: request.action,
      // Prefer the CLI matching the running server after a T3 upgrade.
      t3Cli: agent === "t3" ? process.env.T3_CLI ?? which("t3-running") ?? "t3" : undefined,
      // Not for a send to Gemini: a later line can change a file's id, so only reading them all finds every copy.
      only: request.action === "read" || (request.action === "send" && agent !== "gemini") ? request.id.slice(agent.length + 1) : undefined,
      exact: request.action === "send",
    });
    try {
      await start();
      if (request.action === "list") {
        if (!adapter.isLoaded) return { ok: false, code: "unavailable" };
        const sessions = (await adapter.list()).map(({ id, title, group, status, updatedAt }) => ({
          id: agent === "t3" ? "t3:" + id : id, title, group, status, updatedAt,
        }));
        return { ok: true, sessions };
      }
      const id = agent === "t3" ? request.id.slice(3) : request.id;
      if (request.action === "read") {
        if (!adapter.isLoaded || !(await adapter.list()).some((i) => i.id === id)) return { ok: false, code: "unavailable" };
        const { text, progress, question } = await adapter.report(id, "read");
        return { ok: true, report: { text, progress, question } };
      }
      const { key, message } = request;
      const action = { kind: "follow_up", itemId: id, message, replyPrompt: null } as const;
      // Only fixed codes leave this program. Adapter errors may quote private paths or commands.
      let code: "refused" | "waiting" | "unavailable" = "refused";
      const receipt = await ledger.execute(action, key, {
        retrySafe: false,
        refuse: async () => {
          const item = (await adapter.list()).find((i) => i.id === id);
          if (!item) {
            code = "unavailable";
            return { ok: false, error: "Session unavailable or outside the permitted projects." };
          }
          if (item.pendingQuestion || item.gate) {
            code = "waiting";
            return { ok: false, error: "Resolve the pending question or approval in the agent first." };
          }
          const reason = await adapter.check(action);
          return reason ? { ok: false, error: reason } : null;
        },
        execute: () => adapter.dispatch(action, key, { source: request.source ?? "Switchyard" }),
        leftOut: () => adapter.sendLeftOut(action, key),
      });
      return receipt.ok ? { ok: true } : { ok: false, code, unknown: receipt.unknown === true };
    } finally { await adapter.close(); }
  } finally { await ledger.close(); }
}
