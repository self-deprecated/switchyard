// What one link's brain has been given of `tenandtwo://work`, so the connector can say when to read again and answer a
// read with only what changed. Pure bookkeeping: no I/O, no timers.
import { createHash, randomBytes } from "node:crypto";
import type { ActionKind, CliSignal, GroupCapability, LaunchProfile, CodingModel, Place, WirePlace, WorkItem, Older } from "./contract.ts";
import { DEFAULT_SETTLED_DAYS, type ReachAccess, type Rules, type SettledDays } from "./policy.ts";
import { redactOutbound } from "./redact.ts";
import type { Held } from "./held.ts";

export type Refusals = Record<string, Partial<Record<ActionKind, string>>>;
export type Connection = { prefix: string; name: string; connected: boolean; threadGroups?: GroupCapability };
/**
 * `ceiling`: the most a launch may run with here, so a proposal asking for more is refused before it's read back.
 * `rules`: what sends and starts set up for later may do here; `schedules`: what this computer holds for later, always
 * whole (docs/launch/engine.md §5; stage 4a). An older brain ignores both.
 */
export type View = { limitedProjects?: true; org?: string[]; items: WorkItem[]; places: Place[]; icons?: Record<string, string>; connections: Connection[]; refusals: Refusals; ceiling: LaunchProfile["runtimeMode"]; rules?: Rules; schedules?: Held[]; reach?: ReachAccess; signals?: CliSignal[]; signalsRev?: number; older?: Older };
type WireItem = WorkItem & { threadGroupFrom?: number };
/** On the wire, repeated groups refer to the first such row, and places share model catalogs. */
export type Read = Omit<View, "items" | "places"> & { items: WireItem[]; places: WirePlace[]; catalogs: Record<string, CodingModel[]>; rev: string; full: boolean; removed: string[]; groupOnly?: string[] };

/** Only for fresh wire copies. Nested values still go through the normal, non-mutating redactor. */
function maskFields(copy: Record<string, unknown>) {
  for (const key of Object.keys(copy)) copy[key] = redactOutbound(copy[key], key);
  return copy;
}

/** A delta replaces a whole item, so absent optional times and question ids also clear old values.
 * The brain treats a missing typed pair as two unknown times. Omit it only when both are null.
 * Other nulls (e.g. group membership and schedule guards) carry information. Leave the rows
 * Sent uses for comparisons untouched. */
export function encodeRead(read: Read): string {
  const wire = maskFields({ ...read, items: undefined });
  wire.items = read.items.map((i) => maskFields({
    ...i,
    settledAt: undefined,
    lastRunAt: i.lastRunAt ?? undefined,
    questionId: i.questionId ?? undefined,
    visitedAt: i.visitedAt ?? undefined,
    wroteAt: i.wroteAt ?? undefined,
    createdAt: i.createdAt ?? undefined,
    typed: i.typed?.at === null && i.typed.desk === null ? undefined : i.typed,
  }));
  return JSON.stringify(wire);
}

/** Repeating an 80-character name on thousands of rows can push the whole view past 8 MiB. Keep
 * conflicting names on the same id distinct. The first occurrence still gets the usual name masking. */
function packGroups(items: WorkItem[]): WireItem[] {
  if (items.length < 2) return items;
  const first = new Map<string, number>();
  let packed: WireItem[] | undefined;
  for (let k = 0; k < items.length; k++) {
    const item = items[k]!;
    if (!item.threadGroup) continue;
    const key = JSON.stringify(item.threadGroup);
    const from = first.get(key);
    if (from === undefined) { first.set(key, k); continue; }
    packed ??= items.slice();
    const { threadGroup, ...rest } = item;
    packed[k] = { ...rest, threadGroupFrom: from };
  }
  return packed ?? items;
}

/** Only immutable places and deeply frozen model lists are safe to reuse between messages. */
const catalogKeys = new WeakMap<CodingModel[], string>();
const packedPlaces = new WeakMap<Place, WirePlace>();

function wirePlace(place: Place): WirePlace {
  const cached = packedPlaces.get(place);
  if (cached) return cached;
  const { models, ...p } = place;
  const wire: WirePlace = p;
  if (models?.length) {
    let catalog = catalogKeys.get(models);
    if (!catalog) {
      catalog = createHash("sha256").update(JSON.stringify(models)).digest("hex").slice(0, 12);
      if (Object.isFrozen(models) && models.every(Object.isFrozen)) catalogKeys.set(models, catalog);
    }
    wire.catalog = catalog;
  }
  const immutable = !models || (models.length ? catalogKeys.has(models) : Object.isFrozen(models));
  if (immutable && Object.isFrozen(place)) packedPlaces.set(place, Object.freeze(wire));
  return wire;
}

/**
 * Places as the link sends them: most share one list of models (every Claude Code folder, most of a T3's projects), so
 * each list goes once, in `catalogs`, under a key made from it, which changes only when the list does (its order and
 * each model's provider included). A place that offers none has no key (docs/launch/thread-model.md).
 */
export function pack(places: Place[]): { places: WirePlace[]; catalogs: Record<string, CodingModel[]> } {
  const catalogs: Record<string, CodingModel[]> = {};
  const wire = places.map((place): WirePlace => {
    const packed = wirePlace(place);
    if (packed.catalog) catalogs[packed.catalog] ??= place.models!;
    return packed;
  });
  return { places: wire, catalogs };
}

/**
 * Whether two items agree on the fields the brain's briefing diffs on, what a question waits on, and when you last
 * wrote in it yourself (the engine's stage 3.9: news you've seen is dropped, and Away ends); an updatedAt-only change
 * means nothing to it. Compared directly to avoid allocating JSON strings per item across thousands of threads.
 */
function sameTyped(a: WorkItem["typed"], b: WorkItem["typed"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.at === b.at && a.desk === b.desk;
}
function sameBriefed(a: WorkItem, b: WorkItem): boolean {
  return a.status === b.status
    && a.title === b.title
    && a.settled === b.settled
    && a.snoozedUntil === b.snoozedUntil
    && a.pendingQuestion === b.pendingQuestion
    && (a.questionId ?? null) === (b.questionId ?? null)
    && (a.questionKind ?? null) === (b.questionKind ?? null)
    && (a.lastRunAt ?? null) === (b.lastRunAt ?? null)
    && a.group === b.group
    && a.parentId === b.parentId
    && (a.visitedAt ?? null) === (b.visitedAt ?? null)
    && (a.icon ?? null) === (b.icon ?? null)
    && (a.pinned ?? false) === (b.pinned ?? false)
    && sameJson(a.moved, b.moved)
    && sameJson(a.pullRequests, b.pullRequests)
    && sameTyped(a.typed, b.typed);
}
/** Structural equality matching `JSON.stringify(a) === JSON.stringify(b)` for plain WorkItem objects without allocating strings. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  for (const k in oa) {
    if (oa[k] === undefined) continue;
    if (!sameJson(oa[k], ob[k])) return false;
  }
  for (const k in ob) {
    if (ob[k] === undefined) continue;
    if (oa[k] === undefined) return false;
  }
  return true;
}
/**
 * How far a place's `activeAt` may move before that alone is worth a notice. It moves all the time an agent works, and
 * each notice keeps the account's brain awake; it only orders projects, and every other notice's read brings it up to date.
 */
const ACTIVE_AT_MS = 10 * 60_000;
function samePlaces(sent: Place[], now: Place[]): boolean {
  return sent.length === now.length && sent.every((a, k) => {
    const b = now[k]!;
    if (a === b) return true;
    const near = a.activeAt === b.activeAt || Math.abs(Date.parse(b.activeAt ?? "") - Date.parse(a.activeAt ?? "")) < ACTIVE_AT_MS;
    return near && sameJson(a, { ...b, activeAt: a.activeAt });
  });
}
/** When anything last happened in a thread: a message, a reply, you opening it, or it being settled. Never when it was made. */
function activeAt(i: WorkItem): number {
  let at = active.get(i);
  if (at === undefined) {
    at = 0;
    for (const t of [i.updatedAt, i.lastRunAt, i.wroteAt, i.typed?.at, i.visitedAt, i.settledAt]) {
      const ms = t ? Date.parse(t) : NaN;
      if (ms > at) at = ms;
    }
    if (Object.isFrozen(i)) active.set(i, at);
  }
  return at;
}
const active = new WeakMap<WorkItem, number>();

const DAY_MS = 24 * 3600_000;
export type Listed = { items: WorkItem[]; left: number };

/**
 * The threads the brain is told of, and how many top-level ones aren't among them (docs/launch/connector-threads.md):
 * - every open thread, however old;
 * - a settled one for `days` after anything last happened in it, so work in an old thread brings it back;
 * - never a settled subagent, which nothing there names or acts on. They were 13,381 of a busy T3's 14,593 threads.
 * One with an unsettled subagent somewhere below stays, so that one's root is still found.
 */
export function listed(items: WorkItem[], days: SettledDays = DEFAULT_SETTLED_DAYS, now = Date.now()): Listed {
  const known = lists.get(items);
  // The same snapshot gives the same list, so a quiet check still compares one reference, until a thread's days are up.
  if (known && known.days === days && now >= known.at && now < known.until) return known;
  const parents = new Set<string>();
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const i of items) {
    if (i.settled) continue;
    for (let up = i.parentId; up !== null && !parents.has(up); up = byId.get(up)?.parentId ?? null) parents.add(up);
  }
  const kept = days === "all" ? Infinity : days * DAY_MS;
  let left = 0, until = Infinity;
  const out = items.filter((i) => {
    if (!i.settled || parents.has(i.id)) return true;
    if (i.parentId !== null) return false;
    const ends = activeAt(i) + kept;
    if (ends <= now) { left++; return false; }
    if (ends < until) until = ends;
    return true;
  });
  const list = { items: out, left, days, at: now, until };
  if (Object.isFrozen(items)) { Object.freeze(out); lists.set(items, list); }
  return list;
}
const lists = new WeakMap<WorkItem[], Listed & { days: SettledDays; at: number; until: number }>();

/**
 * At most `most` rows of a list too big to send, in their order: open threads before settled ones, then the most
 * recently active. A computer with too much to say stays connected and says the most useful part.
 */
export function newest(list: Listed, most: number): Listed {
  if (list.items.length <= most) return list;
  const known = shorter.get(list.items);
  if (known?.most === most) return { items: known.items, left: list.left + known.dropped };
  const keep = new Set([...list.items].sort((a, b) => Number(a.settled) - Number(b.settled) || activeAt(b) - activeAt(a)).slice(0, most));
  const items = list.items.filter((i) => keep.has(i));
  const dropped = list.items.filter((i) => i.parentId === null && !keep.has(i)).length;
  if (Object.isFrozen(list.items)) shorter.set(list.items, { most, items: Object.freeze(items) as WorkItem[], dropped });
  return { items, left: list.left + dropped };
}
const shorter = new WeakMap<WorkItem[], { most: number; items: WorkItem[]; dropped: number }>();

const rest = (v: View) => JSON.stringify([v.limitedProjects, v.connections, v.refusals, v.ceiling, v.rules ?? null, v.schedules ?? null, v.reach, v.signalsRev ?? 0, v.older]);

// A check and its following read often compare the very same two snapshots. Remember which rows
// Local replaced, inserted or removed, without keeping any earlier snapshot alive. A link
// that missed an edit compares the snapshots normally.
type Edit = { positions: number[] } | { splice: number };
const edits = new WeakMap<WorkItem[], WeakMap<WorkItem[], Edit>>();

/** Only track positions when the link will see this exact array, before any concatenation.
 * The optional indices cover every possible change, in list order for send attribution. */
export function replaceRows(before: WorkItem[], replacement: (k: number) => WorkItem | undefined, track: boolean, indices?: readonly number[]): WorkItem[] {
  const after = [...before];
  let positions: number[] | undefined = track ? [] : undefined;
  const end = indices?.length ?? after.length;
  for (let i = 0; i < end; i++) {
    const k = indices?.[i] ?? i;
    const row = replacement(k);
    if (!row) continue;
    if (positions && (positions.length >= 512 || row.id !== before[k]!.id)) positions = undefined;
    positions?.push(k);
    after[k] = row;
  }
  Object.freeze(after);
  if (positions && Object.isFrozen(before)) edits.set(after, new WeakMap([[before, { positions }]]));
  return after;
}

/** A single insertion or removal, with every other input row unchanged by reference. */
export function spliceIndex(before: readonly WorkItem[], after: readonly WorkItem[]): number {
  if (Math.abs(before.length - after.length) !== 1) return -1;
  const shorter = before.length < after.length ? before : after;
  const longer = shorter === before ? after : before;
  let k = 0;
  while (k < shorter.length && shorter[k] === longer[k]) k++;
  for (let i = k; i < shorter.length; i++) if (shorter[i] !== longer[i + 1]) return -1;
  return k;
}

/** Apply the same splice to the decorated snapshot. Links one revision behind need only the affected row. */
export function spliceRow(before: WorkItem[], at: number, added: WorkItem | undefined, track: boolean): WorkItem[] {
  const after = [...before];
  if (added) after.splice(at, 0, added);
  else after.splice(at, 1);
  Object.freeze(after);
  if (track && Object.isFrozen(before)) edits.set(after, new WeakMap([[before, { splice: at }]]));
  return after;
}

/** Concatenation loses the edit record. A second adapter may have copied just a few rows
 * alongside thousands of identical references. Stop collecting positions if the list moved
 * or doing the full comparison would be cheaper. */
function replacements(before: WorkItem[], after: WorkItem[]): Edit | undefined {
  if (before.length !== after.length || after.length <= 256) return;
  const positions: number[] = [];
  for (let k = 0; k < after.length; k++) {
    if (before[k] === after[k]) continue;
    if (positions.length === 128 || before[k]!.id !== after[k]!.id) return;
    positions.push(k);
  }
  return { positions };
}

/**
 * Most lists keep their order or add/remove a thread in one place. Match both ends by id,
 * indexing only the middle where rows can have moved. The unmatched old ids are the removals.
 */
function align(before: WorkItem[], after: WorkItem[], touched?: Set<string>) {
  const unmatched = new Map<string, WorkItem>();
  if (before === after) return { items: after, take: (k: number) => before[k], unmatched };
  const edit = edits.get(after)?.get(before) ?? replacements(before, after);
  if (edit && "splice" in edit) {
    const added = after.length > before.length;
    const row = (added ? after : before)[edit.splice]!;
    if (!touched?.size || (touched.size === 1 && touched.has(row.id))) {
      if (!added) unmatched.set(row.id, row);
      return { items: added ? [row] : [], take: () => undefined, unmatched };
    }
  } else if (edit) {
    const { positions } = edit;
    // A reply may be announced without a new row. Only skip the rest if every touch is included.
    let remaining = touched?.size ?? 0;
    if (touched && remaining) for (const k of positions) if (touched.has(after[k]!.id)) remaining--;
    if (!remaining) {
      return { items: positions.map((k) => after[k]!), take: (i: number) => before[positions[i]!], unmatched };
    }
  }
  let start = 0, oldEnd = before.length, end = after.length;
  const matches = (a: WorkItem, b: WorkItem) => a === b || a.id === b.id;
  while (start < oldEnd && start < end && matches(before[start]!, after[start]!)) start++;
  while (oldEnd > start && end > start && matches(before[oldEnd - 1]!, after[end - 1]!)) { oldEnd--; end--; }
  for (let k = start; k < oldEnd; k++) unmatched.set(before[k]!.id, before[k]!);
  const take = (k: number) => {
    if (k < start) return before[k];
    if (k >= end) return before[k + oldEnd - end];
    const id = after[k]!.id;
    const prev = unmatched.get(id);
    unmatched.delete(id);
    return prev;
  };
  return { items: after, take, unmatched };
}

export class Sent {
  /** A fresh prefix per connector run, so a rev from an earlier run is never mistaken for this one's. */
  private readonly prefix = randomBytes(4).toString("hex");
  private n = 0;
  rev: string | null = null;
  private items: WorkItem[] = [];
  private places: Place[] = [];
  private referenced = new Set<string>();
  private others = "";
  private lastSignalsRev = 0;
  private openAskSignals = new Set<string>();
  /** Icon hashes already sent on this link so delta reads only carry newly discovered icons. */
  private sentIcons = new Set<string>();
  /** Ids the work systems said changed (a new reply can leave every listed field alone). */
  private touched = new Set<string>();

  touch(ids: string[]) { for (const id of ids) this.touched.add(id); }

  /** Whether the brain should read again, and whether it's urgent (a new question waiting on the user). */
  changed(v: View): { any: boolean; urgent: boolean } {
    if (this.rev === null) return { any: true, urgent: false };
    let any = this.touched.size > 0 || v.items.length !== this.items.length;
    let urgent = false;
    if ((v.signalsRev ?? 0) !== this.lastSignalsRev) {
      any = true;
      for (const s of v.signals ?? []) {
        if (s.state === "open" && (s.verb === "ask" || s.wantsCall) && !this.openAskSignals.has(s.id)) { urgent = true; break; }
      }
    }
    if (!any) any = !samePlaces(this.places, v.places) || rest(v) !== this.others;
    if (this.items === v.items) return { any, urgent };
    const rows = align(this.items, v.items);
    for (let k = 0; k < rows.items.length; k++) {
      const i = rows.items[k]!;
      const before = rows.take(k);
      if (before === i) continue;
      if (!any && (!before || !sameBriefed(before, i) || !sameJson(before.threadGroup, i.threadGroup))) any = true;
      if (!urgent && i.pendingQuestion && (!before?.pendingQuestion || (before.questionId ?? null) !== (i.questionId ?? null))) urgent = true;
      if (any && urgent) return { any: true, urgent: true };
    }
    return { any, urgent };
  }

  /** Answers a read: a delta when `since` is the last rev this link was given, else the whole view. */
  read(v: View, since: string | null): Read {
    const delta = since !== null && since === this.rev;
    const items: WorkItem[] = delta ? [] : v.items;
    const removed: string[] = [];
    const groupOnly: string[] = [];
    let iconsChanged = !delta;
    if (delta && (this.items !== v.items || this.touched.size)) {
      const rows = align(this.items, v.items, this.touched);
      const single = this.touched.size === 1 ? this.touched.values().next().value : undefined;
      for (let k = 0; k < rows.items.length; k++) {
        const i = rows.items[k]!;
        const old = rows.take(k);
        if (old === i && !this.touched.size) continue;
        const touched = single === undefined ? this.touched.has(i.id) : i.id === single;
        if (old?.icon !== i.icon) iconsChanged = true;
        if (touched || !sameJson(old, i)) items.push(i);
        // A touched id can have a new reply with identical listed fields. Never suppress that read.
        if (!touched && old && !sameJson(old.threadGroup, i.threadGroup) && sameBriefed(old, i)) groupOnly.push(i.id);
      }
      for (const [id, old] of rows.unmatched) {
        if (old.icon) iconsChanged = true;
        removed.push(id);
      }
    }
    if (iconsChanged) {
      this.referenced.clear();
      for (const i of v.items) if (i.icon) this.referenced.add(i.icon);
    }
    if (!delta) this.sentIcons.clear();
    const icons: Record<string, string> = {};
    for (const key of this.referenced) {
      const uri = v.icons?.[key];
      if (!uri) continue;
      if (!delta || !this.sentIcons.has(key)) {
        icons[key] = uri;
        this.sentIcons.add(key);
      }
    }
    for (const key of this.sentIcons) if (!this.referenced.has(key)) this.sentIcons.delete(key);
    // Local shares immutable snapshots. Keep a copy of the order for ordinary, mutable lists.
    this.items = Object.isFrozen(v.items) ? v.items : v.items.slice();
    const packed = pack(v.places);
    // Other adapters may edit an existing place or one of its models in place.
    this.places = v.places.map((p) => packedPlaces.has(p) ? p : { ...p, models: p.models?.map((m) => ({ ...m })) });
    this.others = rest(v);
    this.lastSignalsRev = v.signalsRev ?? 0;
    this.openAskSignals = new Set((v.signals ?? []).filter((s) => s.state === "open").map((s) => s.id));
    this.touched.clear();
    this.rev = `${this.prefix}-${++this.n}`;
    return { ...(v.limitedProjects ? { limitedProjects: true } : {}), ...(v.org?.length ? { org: v.org } : {}), rev: this.rev, full: !delta, items: packGroups(items), removed, ...(groupOnly.length ? { groupOnly } : {}), ...packed, ...(Object.keys(icons).length ? { icons } : {}), connections: v.connections, refusals: v.refusals, ceiling: v.ceiling,
      ...(v.rules ? { rules: v.rules } : {}), ...(v.schedules ? { schedules: v.schedules } : {}), ...(v.reach ? { reach: v.reach } : {}), ...(v.older ? { older: v.older } : {}),
      ...(v.signals?.length || v.signalsRev ? { signals: v.signals ?? [], signalsRev: v.signalsRev ?? 0 } : {}) };
  }
}
