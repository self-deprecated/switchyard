// What T3 Code can do with a thread beyond talking to it: its queue, its model, its name, group and pin, a copy of it,
// and moving it to another machine T3 Code is linked to. Shapes only; the adapter checks, sends and watches. Tried on T3
// Code 0.1.18, all with the scopes a connector already has (`CONNECTOR_SCOPES`).
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { AnyAction, LinkedPullRequest, Moved, MoveTarget, QueuedMessage, ThreadTask } from "../contract.ts";

const list = (v: unknown): any[] => Array.isArray(v) ? v : [];

/** The first T3 Code that moves threads; an older one doesn't know the call. */
export const NO_MOVES = "T3 Code on this computer can't move threads yet. Update T3 Code there, then try again.";
export const movedAway = (to: string) => `That thread moved to ${to}. Continue it there.`;
const MOVING = (to: string) => `That thread is moving to ${to} now. Try again in a moment.`;

const HERE = "its address";
const isAddress = (s: string) => s.length < 100 && (isIP(s) || isIP(s.replace(/:\d+$/, ""))) > 0;
/** A word that's an address, with its port, or with the end of its sentence. */
const bare = (w: string) => /[.:]$/.test(w) && isAddress(w.slice(0, -1)) ? HERE + w.at(-1) : isAddress(w) ? HERE : null;
/** T3's words on a move that can't go or didn't, without the other computer's address or a folder's path, which stay here. */
export const withoutPlaces = (s: string) => s
  .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/(?:(?:[^\s\/@"'`<>]*@)?\[[^\]\s"'`<>]*\](?:[^\s"'`<>]*[^\s"'`<>.,;:!?)\]])?|[^\s"'`<>]*[^\s"'`<>.,;:!?)\]])/gi, HERE)
  .replace(/(?<![\w.-])[\w.-]+@[\w.-]+:[^\s"'`<>]*[^\s"'`<>.,;:!?)\]]/g, HERE)
  // Before names: a folder's can have dots in it too. An apostrophe in one ("O'Brien", "James' Mac") doesn't end it.
  .replace(/(["'`])(?:~?\/|[a-z]:[\\/]|\\\\)(?!\1)[^\n]{1,4096}?\1(?!\w|[^\n"'`]*[\\/][^\n"'`]*\1)/gi, "$1a folder$1")
  .replace(/(^|[\s"'`(\[=:<{])(?:~?\/(?=[^\s/])|[a-z]:[\\/]|\\\\)[^\s"'`<>)\]]*[^\s"'`<>.,;:!?)\]]/gi, "$1a folder")
  // A name on a network: what a lookup failed for, or one with a common ending (T3's own words have dots in them too).
  .replace(/\b(ENOTFOUND |EAI_[A-Z]+ |resolve host(?:name)? |host(?:name)?: ?|DNS:)[^\s"'`<>]*[^\s"'`<>.,;:!?)\]]/gi, `$1${HERE}`)
  .replace(/(?<![\w.-])[a-z0-9][a-z0-9.-]*\.(?:net|com|org|io|dev|app|local|lan|internal)(?::\d+)?(?![\w-]|\.\w)/gi, HERE)
  .replace(/(?<![\w.-])[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{2,5}(?!\w|[.:]\w)/gi, HERE)
  .replace(/\[([^[\]\s]+)\](?::\d+)?/g, (all, inside) => isAddress(inside) ? HERE : all)
  // Or after a colon, as in a certificate error's "IP Address:100.64.0.7".
  .replace(/[\w:.%-]+/g, (w) => bare(w) ?? w.replace(/^([^:]+:)(.+)$/, (all, before, after) => { const a = bare(after); return a ? before + a : all; }));

/** A thread's move, as its row in T3's list says it. */
export type Handoff = { state: string; environmentId: string; label: string; projectId?: string; threadId?: string; lastError?: string };
export function movedOf(h: Handoff | null | undefined): Moved | undefined {
  if (!h || typeof h.environmentId !== "string" || typeof h.label !== "string") return undefined;
  const to = { computerId: h.environmentId, to: h.label };
  switch (h.state) {
    case "pending": case "departing": return { state: "moving", ...to };
    case "departed": return { state: "moved", ...to, ...(typeof h.threadId === "string" ? { itemId: h.threadId } : {}) };
    case "failed": return { state: "failed", ...to, ...(typeof h.lastError === "string" ? { why: withoutPlaces(h.lastError).slice(0, 500) } : {}) };
    default: return undefined;
  }
}
/** Whether a thread is going, or has gone, to `to`, and to `place` there. Undefined: to `to`, and T3 doesn't say which project. */
export function goingTo(h: Handoff | null | undefined, to: string, place?: string): boolean | undefined {
  if (h?.environmentId !== to || h.state !== "pending" && h.state !== "departing" && h.state !== "departed") return false;
  return !place || h.projectId === place || (h.projectId ? false : undefined);
}
/** Tidying the copy left behind is all that's left to do here: T3 takes no message, and a second move is the other copy's. */
const LEFT_BEHIND: ReadonlySet<AnyAction["kind"]> = new Set(["settle", "unsettle", "snooze", "unsnooze", "archive", "unarchive", "pin", "unpin", "set_group"]);
export function movedRefusal(kind: AnyAction["kind"], h: Handoff | null | undefined): string | null {
  const m = movedOf(h);
  if (!m || m.state === "failed" || LEFT_BEHIND.has(kind)) return null;
  return m.state === "moved" ? movedAway(m.to) : MOVING(m.to);
}

type PullRequest = { repository?: unknown; number?: unknown; url?: unknown; snapshot?: { title?: unknown; state?: unknown; isDraft?: unknown; checksState?: unknown; reviewDecision?: unknown; mergeability?: unknown } | null };
const PRS = 8;
const word = (v: unknown) => typeof v === "string" && /^[a-z][a-z_-]{0,31}$/i.test(v) ? v.toLowerCase() : undefined;
/** The pull requests T3 links to a thread, with what it last saw of each; no call to where they're hosted. */
export function pullRequestsOf(links: readonly PullRequest[] | null | undefined): LinkedPullRequest[] | undefined {
  const out: LinkedPullRequest[] = [];
  for (const l of list(links)) {
    if (!l || !Number.isInteger(l.number) || typeof l.repository !== "string" || typeof l.url !== "string" || !/^https?:\/\//i.test(l.url) || !URL.canParse(l.url)) continue;
    // Its address alone: no sign-in or token one may carry.
    const at = new URL(l.url), url = at.origin + at.pathname;
    const s = l.snapshot, state = word(s?.state), checks = word(s?.checksState), review = word(s?.reviewDecision), merge = word(s?.mergeability);
    out.push({ number: l.number as number, repo: l.repository.slice(0, 200), url: url.slice(0, 500),
      ...(typeof s?.title === "string" ? { title: s.title.slice(0, 200) } : {}), ...(state ? { state } : {}), ...(s?.isDraft === true ? { draft: true as const } : {}),
      ...(checks ? { checks } : {}), ...(review ? { review } : {}), ...(merge ? { merge } : {}) });
    if (out.length === PRS) break;
  }
  return out.length ? out : undefined;
}

const waiting = (p: any) => list(p?.runs).filter((r) => r?.status === "queued" && typeof r.id === "string");
/** Whether each message waiting came with its words. */
export function queueIsWhole(p: any): boolean {
  const ids = new Set(list(p?.messages).filter((m) => typeof m?.text === "string").map((m) => m.id));
  return waiting(p).every((r) => ids.has(r.userMessageId));
}
/** The messages waiting in a thread's queue, in the order they'll go. `held`: a stop keeps them until told, or until the next message. */
export function queueOf(p: { runs?: any[]; messages?: any[] } | null | undefined): QueuedMessage[] {
  const texts = new Map(list(p?.messages).map((m) => [m?.id, m]));
  return waiting(p)
    .sort((a, b) => (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity) || (a.ordinal ?? 0) - (b.ordinal ?? 0))
    .map((r) => {
      const m = texts.get(r.userMessageId);
      return { id: r.id, text: typeof m?.text === "string" ? m.text : "", ...(typeof r.requestedAt === "string" ? { at: r.requestedAt } : {}), ...(r.queueHeld === true ? { held: true as const } : {}), ...(m?.attachments?.length ? { files: m.attachments.length } : {}) };
    });
}

/** Where T3 says a thread can go. `why`: why it can't go there now, in T3's words; with `places`, one has to be chosen. */
export function moveTargetsOf(r: { options?: any[] } | null | undefined): MoveTarget[] {
  return list(r?.options).filter((o) => typeof o?.environmentId === "string" && typeof o.label === "string").map((o) => {
    const places = (Array.isArray(o.projectChoices) ? o.projectChoices : []).filter((p: any) => typeof p?.id === "string" && typeof p.title === "string").map((p: any) => ({ id: p.id, name: p.title }));
    return { id: o.environmentId, name: o.label, ...(typeof o.reason === "string" ? { why: withoutPlaces(o.reason).slice(0, 500) } : {}), ...(places.length ? { places } : {}) };
  });
}

/** The schedules it can say. */
const WHEN = new Set(["fixed_time", "interval", "once", "webhook"]);
/** T3's own scheduled tasks, without what they tell the agent beyond its first words. */
export function tasksOf(r: { tasks?: any[] } | null | undefined): (ThreadTask & { projectId: string | null; runtimeMode?: string })[] {
  return list(r?.tasks).filter((t) => typeof t?.id === "string" && typeof t.title === "string" && WHEN.has(t.schedule?.type)).map((t) => ({
    id: t.id, ...(typeof t.runtimeMode === "string" ? { runtimeMode: t.runtimeMode } : {}), title: t.title, enabled: t.enabled === true, projectId: typeof t.projectId === "string" ? t.projectId : null,
    when: t.schedule?.type === "fixed_time" ? { at: t.schedule.timeOfDay, ...(t.schedule.weekdays ? { weekdays: t.schedule.weekdays } : {}) }
      : t.schedule?.type === "interval" ? { everyMs: t.schedule.everyMs } : t.schedule?.type === "once" ? { once: t.schedule.runAt } : { webhook: true as const },
    nextAt: t.nextRunAt ?? null, lastAt: t.lastRunAt ?? null, last: word(t.lastRunStatus) ?? "never" }));
}

/** The id of a copy, made from the key: T3 is told it, so the same key again can't make a second. */
export const forkId = (key: string) => `thread:10and2:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

/** The T3 command for an action that is one, or null. `group`: the one T3 already has under that id, icon and all. */
export function manageCommand(a: AnyAction, commandId: string, more: { group?: object; model?: object; activeRunId?: string | null } = {}): Record<string, unknown> | null {
  if (!("itemId" in a)) return null;
  const t = { commandId, threadId: a.itemId };
  switch (a.kind) {
    case "queue_resume": return { type: "queue.resume", ...t };
    case "queue_cancel": return { type: "queued-run.cancel", ...t, runId: a.queuedId };
    case "queue_edit": return { type: "queued-run.edit", ...t, runId: a.queuedId, text: a.message };
    case "queue_send_now": return { type: "queued-message.promote-to-steer", ...t, queuedRunId: a.queuedId, targetRunId: more.activeRunId };
    case "set_model": return { type: "thread.model-selection.set", ...t, modelSelection: more.model };
    case "rename": return { type: "thread.metadata.update", ...t, title: a.title };
    case "pin": return { type: "thread.pin", ...t };
    case "unpin": return { type: "thread.unpin", ...t };
    case "set_group": return { type: "thread.group.set", ...t, group: a.group && (more.group ?? { id: a.group.id, name: a.group.name }) };
    case "unarchive": return { type: "thread.unarchive", ...t };
    case "fork": return { type: "thread.fork", commandId, sourceThreadId: a.itemId, targetThreadId: forkId(commandId), sourcePoint: { type: "latest_stable" }, ...(a.title ? { title: a.title } : {}), createdBy: "user", creationSource: "mobile" };
    default: return null;
  }
}
