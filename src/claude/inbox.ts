import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import type { RuntimeMode } from "../policy.ts";
import { PIPE } from "./registry.ts";
import type { How } from "../local.ts";
import { clockOf, prevDate, validZone } from "../zone.ts";

/**
 * A live Claude Code session's inbox (Claude Code 2.1.224+, "cross-session messaging"): a Unix socket each session binds
 * (a named pipe on Windows, from 2.1.234), named in its registry entry (`messagingSocketPath`), where a script may post a message
 * (code.claude.com/docs/en/cross-session-messaging, "The session's inbox socket"). A busy session reads it between tool
 * calls; an idle one starts a turn with it. It reaches Claude as a message from another session, never as the user's
 * consent, so it can't answer a permission prompt.
 *
 * With `priority: "now"` (the Agent SDK's field for a user message; undocumented for the inbox), it doesn't wait behind
 * an open dialog: Claude Code closes the dialog as declined, then gives Claude the message. Measured on 2.1.332, 2.1.352
 * and 2.1.358: a question ends that way and Claude reads the words next; a permission prompt is refused, never approved
 * (2.1.358). It isn't a way to stop a run: it cuts off a reply being written, but a command that's running goes on to
 * its end, and Claude starts a turn with the message.
 */

/** Who the message says it's from, shown in the terminal as "Message from @10-2". */
export const SENDER = "10 & 2";

/**
 * The permission class a message attests (the envelope's `from-mode`). A session that bypasses permission prompts holds a
 * message from a prompting sender for its user's approval, and a prompting one holds a bypassing sender's. Driver speaks
 * for the user, so it matches the session's class, but claims `bypass` only where this machine's policy lets Driver's
 * own work bypass prompts too; otherwise the message waits for the user's OK in that session.
 */
export function attestedMode(sessionMode: string | null, ceiling: RuntimeMode): "bypass" | "prompting" {
  return sessionMode === "bypassPermissions" && ceiling === "full-access" ? "bypass" : "prompting";
}

/** Whether a message to a session in `sessionMode` will be held for its user's approval rather than delivered. */
export function heldFor(sessionMode: string | null, mode: "bypass" | "prompting"): boolean {
  return (sessionMode === "bypassPermissions") !== (mode === "bypass");
}

/**
 * The message as Claude Code's own peer envelope, so the session names its sender and checks its class: the user's
 * confirmed words, unchanged and first (the terminal shows a message's first line), then one line saying whose they are.
 * One set up for later says when it was set up and when it was to go, on the user's clock (docs/launch/engine.md §5).
 */
export function envelope(message: string, mode: "bypass" | "prompting", scheduled?: How["scheduled"], source?: How["source"]): string {
  // A closing tag inside the words would end the envelope early, and Claude Code would then reject it whole.
  const words = message.replaceAll("</cross-session-message>", "</cross-session-message >");
  const whose = source ? `(Message from ${source}.)` : scheduled ? setUp(scheduled) : "(Your user said this to 10 & 2, their voice assistant, and confirmed it.)";
  return `<cross-session-message from-name="${source ?? SENDER}" from-mode="${mode}">\n${words}\n\n${whose}\n</cross-session-message>`;
}

/**
 * The user's words for a question Claude asked, when they close it rather than fill it in (`priority: "now"`): Claude is
 * told the user declined to answer there, so this says which question they're for.
 */
export const answerTo = (questions: { question: string }[], words: string) =>
  `${words}\n\n(This answers what you just asked: ${questions.map((q) => `"${q.question.slice(0, 300)}"`).join(" ")} It closed in the terminal to bring you this.)`;

/** Claude Code's own line in the transcript for a message from this sender that it holds for the user's OK (2.1.358). */
export const heldRecord = (r: any, sender: string) => r?.type === "system" && typeof r.content === "string"
  && r.content.startsWith("Held peer message") && r.content.includes(`peer claims name: ${sender})`);

const pad = (n: number) => String(n).padStart(2, "0");
/**
 * "(Your user set this up with 10 & 2 at 22:14, to be sent at 03:00, and confirmed it then.)", in the zone the user
 * agreed in (this computer's when that one isn't known here); the day said when it was set up on another ("yesterday at
 * 22:14", "on Thursday at 22:14"). A chain's: "to be sent when another thread finished".
 */
export function setUp(s: NonNullable<How["scheduled"]>): string {
  const zone = validZone(s.zone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const agreed = clockOf(Date.parse(s.agreedAt), zone);
  const due = clockOf(s.at ? Date.parse(s.at) : Date.now(), zone);
  const hm = (c: { hour: number; minute: number }) => `${pad(c.hour)}:${pad(c.minute)}`;
  const when = agreed.date === due.date ? `at ${hm(agreed)}` : agreed.date === prevDate(due.date) ? `yesterday at ${hm(agreed)}` : `on ${agreed.weekday} at ${hm(agreed)}`;
  return `(Your user set this up with 10 & 2 ${when}, ${s.at ? `to be sent at ${hm(due)}` : "to be sent when another thread finished"}, and confirmed it then.)`;
}

/**
 * The session's peer token, which Claude Code publishes beside its registry entry for other processes of the same user,
 * in `<pid>.<sha256 of its inbox>.key`: the pipe's name lower-cased after `\\.\pipe\` on Windows, the socket's resolved
 * path elsewhere. A key file of that pid named otherwise counts only when it records the session's own start, since a
 * crashed session's file stays behind and Windows soon gives its pid to another. On macOS and Linux the inbox takes a
 * message without it, and it's sent when it's there; on Windows the inbox reads nothing until it has it.
 */
export function peerToken(configDir: string, pid: number, socket: string, start: string | null): string | null {
  const dir = join(configDir, "sessions");
  const read = (file: string) => { try { return JSON.parse(readFileSync(join(dir, file), "utf8")); } catch { return null; } };
  const valid = (key: any) => typeof key?.peerToken === "string" && /^[A-Za-z0-9_-]{8,256}$/.test(key.peerToken) ? key.peerToken as string : null;
  const own = valid(read(peerKeyFile(pid, socket)));
  if (own) return own;
  if (start === null) return null;
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.startsWith(`${pid}.`) && f.endsWith(".key")); } catch { return null; }
  for (const file of files) {
    const key = read(file), recorded = key?.procStart ?? key?.procStartFt;
    if ((typeof recorded === "string" || typeof recorded === "number") && String(recorded) === start && valid(key)) return valid(key);
  }
  return null;
}
/** The key file Claude Code names for a session's inbox. */
export function peerKeyFile(pid: number, socket: string): string {
  const pipe = PIPE.test(socket) ? socket.replace(/^\\\\[.?]\\pipe\\/i, "") : null;
  const canonical = pipe !== null ? `\\\\.\\pipe\\${pipe.toLowerCase()}` : resolve(socket);
  return `${pid}.${createHash("sha256").update(canonical).digest("hex")}.key`;
}

/**
 * Posts one user message to an inbox: the optional auth line, then the message, each a JSON line. True once both were
 * written and the connection closed cleanly. Delivery is proven separately, from the session's transcript.
 */
export function post(socketPath: string, token: string | null, sessionId: string, uuid: string, content: string, now = false, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); socket.destroy(); resolve(ok); } };
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("error", () => finish(false));
    socket.on("connect", () => {
      const lines = (token ? JSON.stringify({ type: "auth", token }) + "\n" : "")
        + JSON.stringify({ type: "user", session_id: sessionId, uuid, message: { role: "user", content }, ...(now ? { priority: "now" } : {}) }) + "\n";
      socket.end(lines, () => finish(true));
    });
    socket.on("data", () => { /* The inbox answers nothing for a user message; anything else is ignored. */ });
  });
}
