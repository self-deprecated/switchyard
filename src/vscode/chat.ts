// A chat of VS Code's agent host (the Agent Host Protocol's `ChatState`) as 10 & 2 reads it: how its newest turn stands,
// each finished turn's reply with the words that started it, and what it waits on the user for.
import type { ItemStatus, PastReply } from "../contract.ts";
import { limited } from "../work.ts";
import { digestOf, newest as newestOf, type Write } from "../typed.ts";

type Part = { kind?: string; content?: unknown; request?: any; response?: unknown; toolCall?: any };
type Turn = { id: string; startedAt?: string; duration?: number; message?: any; responseParts?: Part[]; state?: string };
export type ChatState = { resource: string; status?: number; modifiedAt?: string; turns?: Turn[]; turnsNextCursor?: string; activeTurn?: Turn };

export type Asked = {
  id: string; kind: "input" | "approval"; text: string;
  /** Its options' labels, for one question with a choice. */
  choices: string[] | null;
  /** The one question a reply can answer, as the host has it; null when only VS Code can. */
  question: any | null;
};
export type Projection = {
  status: ItemStatus; turnId: string | null; startedAt: string | null; progress: string | null; asked: Asked | null;
  lastRunAt: string | null; wroteAt: string | null; first: { text: string; at: string; complete: boolean } | null;
  replies: PastReply[];
  /**
   * The messages marked the user's. None as typed at a computer: VS Code doesn't say which program a message came from,
   * and its sessions take them from a phone and from other programs too.
   */
  writes: Write[];
  /** The window has only the newest turns of it here. */
  more: boolean;
  /** The model the newest turn was sent to, which the next one keeps. */
  model: unknown;
};

/** A chat's own id, in either form VS Code writes its address: `ahp-chat:/<id>`, or `ahp-chat://<id>/<its session>`. */
export const chatIdOf = (uri: unknown): string | null => /^ahp-chat:\/(?:\/(?!default\/|subagent\/)(?=[^/]+\/))?([A-Za-z0-9._~-]{1,200})(?:\/[A-Za-z0-9_=-]+)?$/.exec(String(uri))?.[1] ?? null;

const NOTE_CHARS = 4000;
const iso = (ms: number) => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const plain = (v: any): string => (typeof v === "string" ? v : typeof v?.markdown === "string" ? v.markdown : "").trim();
/** What VS Code itself says first in a session it makes a worktree for. */
const NOTICE = /^Created isolated worktree for branch `[^`]*`$/;

/** What the agent said last in a turn: its text after its last tool call. */
export function saidLast(parts: Part[] = []): string {
  const after = parts.slice(parts.findLastIndex((p) => p?.kind === "toolCall") + 1);
  return after.filter((p) => p?.kind === "markdown" && typeof p.content === "string" && !NOTICE.test(p.content.trim())).map((p) => p.content as string).join("").trim();
}
const byUser = (t: Turn) => t.message?.origin?.kind === "user" && typeof t.message.text === "string" && t.message.text.trim() ? t.message.text.trim() as string : null;

export function askedOf(turn: Turn | undefined): Asked | null {
  for (const p of turn?.responseParts ?? []) {
    if (p?.kind === "inputRequest" && p.response === undefined && typeof p.request?.id === "string") return inputAsked(p.request);
    // An MCP server it called wants the user to sign in: the run waits on that, in VS Code.
    if (p?.kind === "toolCall" && p.toolCall?.status === "auth-required") return { id: String(p.toolCall.toolCallId), kind: "approval", text: "It needs you to sign in to one of its tools.", choices: null, question: null };
    if (p?.kind === "toolCall" && (p.toolCall?.status === "pending-confirmation" || p.toolCall?.status === "pending-result-confirmation")) {
      // The tool's own words for it, never the command: that can hold a secret.
      const what = plain(p.toolCall.intention) || plain(p.toolCall.displayName);
      return { id: String(p.toolCall.toolCallId), kind: "approval", text: `It needs your permission${what ? `: ${what}` : ""}.`, choices: null, question: null };
    }
  }
  return null;
}
/**
 * What an input request is for, as VS Code marks it (`ChatInputRequestPurpose`, undocumented; the same on 1.148, 1.151
 * and 1.152). Only `askUser` is the agent's own question. The rest use the same form to get a go-ahead (a plan to start,
 * a hand-off, whether to take a session over from another program, which would then both write to it), a password for a
 * command, or an answer to a tool of someone else's: those are the user's to give in VS Code, as is one it doesn't name.
 */
const purposeOf = (r: any): unknown => r?._meta?.purpose;
export function inputAsked(r: any): Asked {
  const questions: any[] = Array.isArray(r.questions) ? r.questions : [];
  const options = (q: any): string[] => Array.isArray(q?.options) ? q.options.map((o: any) => String(o?.label ?? "")).filter(Boolean) : [];
  const said = (q: any) => plain(q?.message) || plain(q?.title), message = plain(r.message);
  const purpose = purposeOf(r), one = purpose === "askUser" && questions.length === 1 && ["text", "single-select"].includes(questions[0]?.kind) && !r.url ? questions[0] : null;
  // One question's own words are often just its field's name beside the message that asks it.
  const text = questions.length <= 1
    ? `${message || said(questions[0]) || "It has a question for you."}${options(questions[0]).length ? ` Options: ${options(questions[0]).join(" / ")}.` : ""}`
    : [message, ...questions.map((q) => `${said(q)}${options(q).length ? ` Options: ${options(q).join(" / ")}.` : ""}`)].filter(Boolean).join(" ");
  return { id: r.id, kind: purpose === "planReview" || purpose === "handoff" ? "approval" : "input", text, choices: one?.kind === "single-select" && options(one).length > 1 ? options(one) : null, question: one };
}

export function project(chat: ChatState): Projection {
  const turns = chat.turns ?? [], active = chat.activeTurn, last = turns.at(-1);
  const ended = (t: Turn) => iso(Date.parse(t.startedAt ?? "") + (t.duration ?? 0));
  const asked = askedOf(active), newest = active ?? last;
  const mine = [...turns, ...(active ? [active] : [])].filter((t) => byUser(t) !== null);
  const replies: PastReply[] = turns.flatMap((t) => {
    const text = t.state === "complete" ? saidLast(t.responseParts) : "", at = ended(t);
    return text && at ? [{ runId: t.id, messageId: `${t.id}:reply`, at, text, prompt: byUser(t) }] : [];
  }).reverse();
  return {
    status: asked ? "waiting" : active ? "running" : last?.state === "error" ? "failed" : last?.state === "cancelled" ? "cancelled" : last ? "completed" : "idle",
    turnId: active?.id ?? null, startedAt: active?.startedAt ?? null, progress: active ? saidLast(active.responseParts).slice(0, NOTE_CHARS) || null : null, asked,
    lastRunAt: last ? ended(last) : null, wroteAt: mine.at(-1)?.startedAt ?? null,
    first: mine[0]?.startedAt ? { text: limited(byUser(mine[0])!), at: mine[0].startedAt, complete: !chat.turnsNextCursor } : null,
    replies, writes: newestOf(mine.flatMap((t, n) => t.startedAt ? [{ at: t.startedAt, digest: digestOf(byUser(t)!), desk: false, ...(n === 0 && !chat.turnsNextCursor ? { first: true } : {}) }] : [])), more: !!chat.turnsNextCursor, model: newest?.message?.model,
  };
}
