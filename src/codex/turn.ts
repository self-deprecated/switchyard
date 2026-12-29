// `switchyard codex-turn`: one turn of a Codex session nothing has open, or of new work, where no Codex daemon runs (it's
// off in Codex's config, or can't start here). An app-server of our own ends its turns when its input closes, so it's run
// by a detached process that carries on if the connector stops (as Pi's, pi/turn.ts), and lets go of the session once
// it's idle. Codex's own lock keeps any other Codex from writing the session meanwhile, and its queue still takes
// messages for it (adapter.ts `queue`). Measured on codex-cli 0.180.0.
import { spawnCommand } from "../command.ts";
import { CodexRpc, ConnectionError } from "./rpc.ts";
import type { ServerRequest } from "./rpc.ts";
import { capFor, type RuntimeMode } from "./settings.ts";

/** What to run, one JSON line on stdin, so the words never show in a process list. */
export type Turn = {
  /** Codex, as its program and first arguments. */
  codex: string[];
  client: { clientName: string; clientTitle: string; version: string };
  /** `thread/resume` or `thread/start`, and its parameters. */
  open: { method: "thread/resume" | "thread/start"; params: object };
  /** `turn/start`'s own, less the thread's id. */
  turn: { input: object[]; clientUserMessageId: string };
  /** Continuing a session: the most it may run with. New work has its settings in `open`. */
  ceiling?: RuntimeMode;
  /** The words only say to go ahead: a session in plan mode then leaves it. */
  goAhead?: boolean;
  /** New work that starts in plan mode, and its name. */
  plan?: boolean;
  name?: string;
  timeoutMs: number;
};
/** Its lines on stdout: the session's id once it's open, that the words are going, that Codex took them, or why it didn't. */
export type Said = { threadId?: string; sending?: true; sent?: true; error?: string };

/** Idle this long, with nothing queued having started, is over. */
const QUIET_MS = 1000;

/**
 * Nobody is at this run to approve anything: what it asks for is declined, and Codex tells the model so. Never granted.
 * A question gets no answer, which Codex takes as one left empty.
 */
function decline(rpc: CodexRpc, r: ServerRequest) {
  switch (r.method) {
    case "currentTime/read": return rpc.respond(r.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
    case "item/commandExecution/requestApproval": case "item/fileChange/requestApproval": return rpc.respond(r.id, { decision: "decline" });
    case "mcpServer/elicitation/request": return rpc.respond(r.id, { action: "decline", content: null });
    default: return rpc.respondError(r.id, -32000, "Nobody is here to answer that.");
  }
}

export async function runCodexTurn(input: NodeJS.ReadableStream = process.stdin): Promise<number> {
  let text = "";
  for await (const chunk of input) text += chunk.toString();
  let t: Turn;
  try { t = JSON.parse(text); if (!Array.isArray(t.codex) || !t.open || !t.turn) throw new Error("bad turn"); } catch { return 64; }
  // Whoever started it may be gone by now, and its end of the pipe with it.
  process.stdout.on("error", () => {});
  const say = (s: Said) => { process.stdout.write(JSON.stringify(s) + "\n"); };

  const [bin, ...first] = t.codex as [string, ...string[]];
  let quiet: NodeJS.Timeout | undefined, over!: () => void, threadId = "", started = false;
  const ended = new Promise<void>((r) => { over = r; });
  const status = (type: unknown) => {
    clearTimeout(quiet);
    if (started && type !== "active") quiet = setTimeout(over, QUIET_MS);
  };
  const child = spawnCommand(bin, [...first, "app-server"], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((r) => { child.once("exit", () => r()); child.once("error", () => r()); });
  let rpc: CodexRpc | undefined;
  try {
    rpc = await CodexRpc.over(child, {
      ...t.client, timeoutMs: t.timeoutMs,
      onNotification: (m, p) => { if (m === "thread/status/changed" && p.threadId === threadId) status(p.status?.type); },
      onRequest: (r) => { decline(rpc!, r); },
    });
    rpc.onClose(() => over());
    // Asked to stop: the app-server ends the turn as it goes. (On Windows this process just ends, and its pipe with it.)
    process.once("SIGTERM", over); process.once("SIGINT", over);
    const open: any = await rpc.request(t.open.method, t.open.params, t.timeoutMs);
    threadId = open.thread.id;
    say({ threadId });
    const mode = (mode: string) => ({ collaborationMode: { mode, settings: { model: open.model, reasoning_effort: null, developer_instructions: null } } });
    say({ sending: true });
    await rpc.request("turn/start", { threadId, ...t.turn, ...(t.ceiling ? capFor(open, t.ceiling) : {}),
      ...(t.plan ? mode("plan") : t.goAhead && open.collaborationMode?.mode === "plan" ? mode("default") : {}) }, t.timeoutMs);
    started = true;
    say({ sent: true });
    // Named once Codex has written the thread down; a name that doesn't take is no failure.
    for (let i = 0; t.name && i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try { await rpc.request("thread/name/set", { threadId, name: t.name }, 5000); break; } catch { /* not written yet */ }
    }
    // It may have ended before its answer was read.
    const now: any = await rpc.request("thread/read", { threadId }).catch(() => null);
    if (now) status(now.thread?.status?.type);
    await ended;
    return 0;
  } catch (e) {
    if (!(e instanceof ConnectionError)) say({ error: (e as Error).message });
    return 1;
  } finally {
    rpc?.close();
    // Its input closed, it ends by itself; one that hangs is ended.
    const kill = setTimeout(() => child.kill(), 10_000);
    await exited; clearTimeout(kill); clearTimeout(quiet);
  }
}
