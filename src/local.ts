// Several work systems on this machine. T3 keeps its old ids; the others own a prefix, so adding an adapter never
// changes existing stars or operation keys. Policy is checked here even when a caller skips the voice-side check.
import { checkReport, type SetupResult } from "./contract.ts";
import type { Action, ActionKind, Adapter, AnyAction, AnyKind, DocSummary, DocumentText, FirstAsk, GroupCapability, LaunchProfile, ManageKind, MoveTarget, PastReply, Place, QueuedMessage, Receipt, Report, ThreadTask, UsageQuery, UsageSnapshot, WorkItem } from "./contract.ts";
import { allows, answers, applyCeiling, ceilingRefusal, DEFAULT_POLL_SECONDS, IMPLIED_ACTIONS, isBuilder, ORG_REFUSAL, reachOf, rulesOf, steers, visible, viewCheck, withinCeiling, type Agent, type Policy, type PolicyCeiling, type ProjectCheck, DEFAULT_SETTLED_DAYS } from "./policy.ts";
import { NAMES } from "./agents.ts";
import { ANSWERED, promptRefusal } from "./util.ts";
import { indexSends, typedOf, type Found, type Sent, type Write } from "./typed.ts";
import { discoverDocuments, DocumentRegistry, toSummary, type ThreadDocContext } from "./documents.ts";
import { ProjectIcons, type DiscoveredIcon, type IconPick } from "./icon.ts";
import { replaceRows, spliceIndex, spliceRow, type Refusals, type View, listed, newest } from "./view.ts";
import { privacyRefusal } from "./privacy.ts";

/**
 * How a send goes, beyond its action: `scheduled`, one set up for later, with when it was agreed, when it was due (none
 * for a chain's: when another thread finished) and the phone's zone then (schedules.ts), so an agent's message can say
 * so (Claude Code's inbox, claude/inbox.ts).
 */
export type How = { source?: "Slipway" | "Approve AL" | "Switchyard"; scheduled?: { agreedAt: string; at?: string; zone: string } };

export type IndexedList = {
  items: readonly WorkItem[];
  iconRoots: ReadonlySet<string>;
  nextSnooze: number;
  /** All changed positions in ascending order, only for the exact prior array with no moves. */
  replacements?: readonly number[];
};
type Decorated = {
  source: readonly WorkItem[];
  items: WorkItem[];
  roots: Map<string, string | undefined>;
  written: Set<number>;
  sends: number | string | null;
};

export type LocalAdapter = {
  prefix: string;
  /**
   * `personWrites`: the messages its work system marks as a person's in a thread, newest last (typed.ts), from which each
   * item's `typed` is made; an adapter without it reports no `typed` (the brain then takes nothing as you writing).
   * `readsChecks`: it reads its threads' test runs (`Report.checks`, stage 3.10); each item says so (`testRuns`).
   * `sendLeftOut`: whether a send of 10 & 2's, as it went (asked once, after), is never among `personWrites` (no message, or
   * one it leaves out by its own mark), so the Ledger's record of it goes rather than claim your same words later.
   */
  adapter: Adapter & {
    readonly isLoaded?: boolean;
    readonly threadGroups?: GroupCapability;
    /**
     * A system which normally keeps its last reply on a read error must fail a setup check instead. `read`: only the
     * text, progress and question are used (request.ts), so an adapter may leave out what costs more to find.
     */
    report(id: string, purpose?: "setup" | "read"): Promise<Report>;
    /** `check`: what this view has seen of each folder. Without one, as before a send, the adapter looks itself. */
    refusals?(check?: ProjectCheck): Refusals;
    places?(check?: ProjectCheck): Place[];
    /**
     * The folder a process this connector starts for the action would work in: new work's project (`start_work`, by
     * place id), or a session nothing has open (`follow_up`). Null when it goes to something already running.
     */
    workFolder?(kind: ActionKind, id: string): string | null;
    /**
     * Once loaded: immutable snapshots. Replace a row when it, its personWrites or its iconRoot
     * changes. Include just the roots used by visible rows. Other adapters can simply implement list.
     */
    indexedList?(check?: ProjectCheck, before?: readonly WorkItem[]): IndexedList;
    currentItem?(id: string): WorkItem | undefined;
    personWrites?(id: string): Write[];
    readonly readsChecks?: boolean;
    sendLeftOut?(action: Action, key: string): boolean;
    /** It takes files with a message (`Attachment`). */
    readonly attaches?: boolean;
    /** Everything a send needs that sends nothing itself (T3 Code: its files uploaded). Why it can't go, or null. */
    prepare?(action: Action, key: string): Promise<string | null>;
    execute(action: Action, key: string, how?: How): Promise<Receipt>;
    answerHold?(id: string, questionId: string, run: boolean): Promise<Receipt | "unsupported">;
    /** The access a thread runs with, where a copy of it, or its move, would start with that (`fork`, `move`). */
    runtimeMode?(id: string): LaunchProfile["runtimeMode"] | undefined;
    /** Local paths for linked-document discovery; never sent off this machine. */
    docContext?(id: string, check?: ProjectCheck): ThreadDocContext | null;
    /** The project of a thread that's no longer listed, where its archiving can be undone (`unarchive`). */
    archivedRoot?(id: string): string | undefined;
    /** Lightweight repository root lookup for project icons during `Local.list()` (avoids per-item policy re-checks). */
    iconRoot?(id: string): string | null;
    /** What it shows for its projects itself, by root: used for every row of that root, whichever adapter lists it. */
    iconPicks?(): ReadonlyMap<string, IconPick>;
    /** Coding-agent token spend and/or live provider quota limits on this machine (e.g. T3 Code). */
    usage?(query: UsageQuery): Promise<UsageSnapshot>;
  };
  /** Only adapters with backend idempotency may resend an outcome lost in a crash. */
  retrySafe?: boolean;
};

/** Each work system's own name (agents.ts `NAMES`, which this file can't import without the adapters). */
const SYSTEMS: Record<Agent, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi", opencode: "OpenCode", gemini: "Gemini CLI", copilot: "Copilot CLI", cursor: "Cursor", antigravity: "Antigravity", vscode: "VS Code", t3: "T3 Code", lovable: "Lovable", v0: "v0" };
const target = (a: AnyAction) => a.kind === "start_work" ? a.placeId : a.itemId;

/** How many of a thread's replies a search for a document by name looks through for what they link. */
const SEARCHED_REPLIES = 20;

/**
 * Why a start can't run on the model it names, said as "<place> said: …": Pi and OpenCode offer none through 10 & 2
 * yet; the others offer what their place lists now (docs/launch/thread-model.md).
 */
export function modelRefusal(app: string): string {
  const name = NAMES[app as Agent] ?? "That coding app";
  if (app === "pi" || app === "opencode") return `${name} can't start on a chosen model through 10 & 2 yet.`;
  return `${name} doesn't offer that model ${app === "t3" ? "for this project " : ""}now.`;
}

export class Local implements Adapter {
  readonly name = "local";
  private readonly installed: LocalAdapter[];
  private readonly original: Policy;
  private blocked = new Set<keyof Policy>();
  private revision = 0;
  private readonly policy: Policy;
  private docs = new DocumentRegistry();
  private readonly projectIcons = new ProjectIcons();
  private activeIcons = new Map<string, string>();
  private readonly decorated = new Map<LocalAdapter, Decorated>();
  private readonly loaded = new Set<LocalAdapter>();
  private readonly loadListeners = new Set<(items: WorkItem[]) => void>();

  /**
   * 10 & 2's own sends, as the Ledger recorded them (typed.ts): what `typed` leaves out; `claim`, the Ledger keeping the
   * message each was found as.
   */
  private readonly sends: () => Sent[];
  private readonly claim: (key: string, found: Found) => void;
  private readonly sendsVersion?: () => number;

  constructor(entries: LocalAdapter[], policy: Policy, sends: () => Sent[] = () => [], claim: (key: string, found: Found) => void = () => {}, sendsVersion?: () => number) {
    if (new Set(entries.map((e) => e.prefix)).size !== entries.length || entries.some((e) => e.prefix.includes(":"))) throw new Error("Each local adapter needs a unique prefix without a colon");
    this.installed = entries;
    this.original = { ...policy };
    this.policy = policy;
    this.sends = sends;
    this.claim = claim;
    this.sendsVersion = sendsVersion;
    for (const e of entries) if (e.adapter.isLoaded !== false) this.loaded.add(e);
  }

  /** Adapters, the schedule queue and CLI share this object. Always start from the
   * original settings, even when replacing an earlier, more restrictive ceiling. */
  setCeiling(ceiling: PolicyCeiling) {
    const { policy, blockedByOrg } = applyCeiling(this.original, ceiling);
    for (const key of ["deniedImplied", "guard", "rules", "documents", "reach"] as const) {
      if (!(key in policy)) delete this.policy[key];
    }
    Object.assign(this.policy, policy);
    this.blocked = blockedByOrg;
    this.revision++;
    this.docs = new DocumentRegistry();
    this.activeIcons.clear();
    this.decorated.clear();
  }

  // Tell the brain why a tool disappeared so its local checks can give the same
  // refusal. Never transmit paths, command patterns or the original settings.
  get orgRestrictions(): string[] {
    const restrictions: string[] = [];
    for (const kind of [...this.original.actions, ...IMPLIED_ACTIONS, "move"] as const) {
      if (this.orgBlocksAction(kind) || kind === "queue_send_now" && this.blocked.has("steer") && this.installed.some((e) => e.adapter.manages?.includes(kind) && steers(this.original, this.agent(e)))) restrictions.push(kind);
    }
    for (const key of ["maxRuntimeMode", "rules", "documents"] as const) if (this.blocked.has(key)) restrictions.push(key);
    for (const e of this.installed) if (this.blocked.has(this.agent(e))) restrictions.push("agent:" + e.prefix);
    return restrictions;
  }
  get policyRevision() { return this.revision; }
  get reach() { return reachOf(this.policy); }
  get orgDocumentsOff() { return this.blocked.has("documents") && !this.documentsEnabled; }
  get orgReachLimited() { return this.blocked.has("reach"); }
  get orgAnswerOff() { return this.blocked.has("answer"); }
  private agent(e: LocalAdapter) { return (e.prefix || "t3") as Agent; }
  private get entries() { return this.installed.filter((e) => !this.blocked.has(this.agent(e))); }

  // Cached rows can outlive a folder change until the adapter's next scan. Its
  // document context checks visibility now, including T3's trusted worktrees.
  // `check` is a view's, for its many rows. An action passes none, so it looks itself.
  private hidden(e: LocalAdapter, id: string, check: ProjectCheck = visible) {
    if (this.blocked.has(this.agent(e))) return true;
    if (!this.blocked.has("projects") || isBuilder(e.prefix)) return false;
    const ctx = e.adapter.docContext?.(id, check);
    const folder = ctx ? (ctx.worktreeTrusted ? ctx.projectRoot : ctx.cwd ?? ctx.projectRoot) ?? "" : e.adapter.archivedRoot?.(id);
    return folder === undefined || !check(this.policy, folder);
  }
  private visiblePlaces(e: LocalAdapter, check: ProjectCheck = visible) {
    if (this.orgBlocksAction("start_work")) return [];
    const places = e.adapter.places?.(check) ?? [];
    if (!this.blocked.has("projects") || isBuilder(e.prefix)) return places;
    if (!this.policy.projects.length) return [];
    // Adapters without workFolder (including T3) filter their own project roots.
    return places.filter((p) => !e.adapter.workFolder || check(this.policy, e.adapter.workFolder("start_work", p.id) ?? ""));
  }
  threadBlocked(id: string) {
    if (!this.blocked.size) return false;
    const r = this.find(id);
    return !!r && this.hidden(r.e, r.id);
  }
  private thread(id: string) {
    const r = this.route(id);
    if (this.hidden(r.e, r.id)) throw new Error(ORG_REFUSAL);
    return r;
  }
  orgBlocksAction(kind: AnyKind) { return allows(this.original, kind) && !allows(this.policy, kind); }
  orgRefusal(a: AnyAction, scheduled = false): string | null {
    if (!this.blocked.size) return null;
    const r = this.find(target(a));
    const agent = r && this.agent(r.e);
    if (scheduled && this.blocked.has("rules") && (this.rules === "off" || (a.kind === "start_work" && this.rules !== "start"))) return ORG_REFUSAL;
    if (agent && this.blocked.has(agent)) return ORG_REFUSAL;
    if (this.orgBlocksAction(a.kind) && allows(this.original, a.kind, agent)) return ORG_REFUSAL;
    if (a.kind === "start_work") {
      if (!withinCeiling(this.policy, a.profile, agent) && withinCeiling(this.original, a.profile, agent)) return ORG_REFUSAL;
      if (r && this.blocked.has("projects") && !isBuilder(r.e.prefix) && !this.visiblePlaces(r.e).some((p) => p.id === r.id)) return ORG_REFUSAL;
    } else {
      if (r && this.hidden(r.e, r.id)) return ORG_REFUSAL;
      if (a.kind === "follow_up" && a.questionId && this.orgAnswerOff) return ORG_REFUSAL;
      // Into the run going on now, as a message to a running thread is.
      if (a.kind === "queue_send_now" && agent && this.blocked.has("steer") && steers(this.original, agent)) return ORG_REFUSAL;
      // A copy keeps the thread's access, and a move starts its agent, so they're held to what new work may have.
      const mode = a.kind === "fork" || a.kind === "move" ? r?.e.adapter.runtimeMode?.(r.id) : undefined;
      if (mode && !withinCeiling(this.policy, { runtimeMode: mode }, agent) && withinCeiling(this.original, { runtimeMode: mode }, agent)) return ORG_REFUSAL;
    }
    return null;
  }

  get manages(): ManageKind[] {
    return [...new Set(this.entries.flatMap((e) => (e.adapter.manages ?? []).filter((a) => allows(this.policy, a, this.agent(e)) && (a !== "queue_send_now" || steers(this.policy, this.agent(e))))))];
  }
  get actions(): ActionKind[] {
    return [...new Set(this.entries.flatMap((e) => [...e.adapter.actions]))].filter((a) => allows(this.policy, a));
  }
  get ceiling() { return this.policy.maxRuntimeMode; }
  get pollMs() { return (this.policy.pollSeconds ?? DEFAULT_POLL_SECONDS) * 1000; }
  /** Whether commands on this computer's list wait for the phone (Commands that wait; the policy's `guard`). */
  get holds(): boolean { return (this.policy.guard?.length ?? 0) > 0; }
  /** What sends and starts set up for later may do here (the policy's `rules`). */
  get rules() { return rulesOf(this.policy); }
  get documentsEnabled(): boolean { return (this.policy.documents ?? "off") !== "off"; }
  get supportsUsage(): boolean { return this.entries.some((e) => typeof e.adapter.usage === "function"); }
  get isLoaded(): boolean { return this.entries.some((e) => e.adapter.isLoaded !== false); }
  /** Every work system has read its state at least once. */
  get allLoaded(): boolean { return this.entries.every((e) => e.adapter.isLoaded !== false); }
  private id(e: LocalAdapter, id: string): string { return e.prefix ? `${e.prefix}:${id}` : id; }
  private find(id: string) {
    const at = id.indexOf(":");
    const e = this.installed.find((e) => at > 0 && e.prefix === id.slice(0, at));
    if (e) return { e, id: id.slice(at + 1) };
    const plain = this.installed.find((e) => !e.prefix);
    return plain && { e: plain, id };
  }
  private route(id: string) {
    const r = this.find(id);
    if (!r) throw new Error("That work system isn't available on this machine.");
    if (this.blocked.has(this.agent(r.e))) throw new Error(ORG_REFUSAL);
    return r;
  }
  /** With the work system's own id. `check` has seen that it lists the kind, so one that takes only `Action` gets only those. */
  private action(a: AnyAction, id: string): Action { return (a.kind === "start_work" ? { ...a, placeId: id } : { ...a, itemId: id }) as Action; }
  /**
   * Whether one whose outcome was lost may be sent again. T3 has no key for a move, so a second could take code changed
   * since; and by then a message sent now could join another run than the one it was for.
   */
  retrySafe(a: AnyAction): boolean { return a.kind !== "move" && a.kind !== "queue_send_now" && this.route(target(a)).e.retrySafe === true; }
  connections() {
    return this.entries.map(({ prefix, adapter }) => {
      const { threadGroups } = adapter;
      return { prefix, name: adapter.name, connected: adapter.connected(), ...(threadGroups ? { threadGroups } : {}), ...(adapter.attaches ? { attaches: true as const } : {}) };
    });
  }
  connectionStatus() { return this.connections().map(({ name, connected }) => ({ name, connected })); }
  /**
   * Whether the work system holding `id` (an item, or a place for new work) has loaded and is connected now: a
   * schedule for it waits while it isn't (T3 Code not running). Throws when no work system here takes that id.
   */
  ready(id: string): boolean {
    const r = this.route(id);
    return r.e.adapter.isLoaded !== false && r.e.adapter.connected(r.id);
  }
  /** The work system's own name for `id`'s ("T3 Code"), as a schedule held for it says. */
  systemOf(id: string): string {
    const name = this.route(id).e.adapter.name;
    return SYSTEMS[name as Agent] ?? name;
  }
  connected(id?: string): boolean {
    if (id === undefined) return this.entries.some((e) => e.adapter.connected());
    const r = this.route(id);
    return r.e.adapter.connected(r.id);
  }
  list(): Promise<WorkItem[]> {
    // Ordinary callers can reorder their list without disturbing the snapshot used by a link.
    return this.collect((items) => Object.isFrozen(items) ? [...items] : items);
  }
  /** One snapshot for a linked check or read: the threads `listed` picks, at most `most`. No folder decision survives this synchronous callback. */
  view(most = Infinity): Promise<View & { nextSnooze: number }> {
    const days = this.policy.settledDays ?? DEFAULT_SETTLED_DAYS;
    return this.collect((all, check, nextSnooze) => { const { items, left } = newest(listed(all, days), most); return {
      items, older: { days: days === "all" ? null : days, left }, nextSnooze, places: this.places(check), icons: this.icons(), connections: this.connections(),
      // A setup hint only. No path, count of excluded rows or probe outside the allowed folders.
      ...((this.original.projects !== "*" || this.blocked.has("projects")) && this.entries.some((e) => !isBuilder(e.prefix)) ? { limitedProjects: true as const } : {}),
      org: this.orgRestrictions, refusals: this.refusals(items, check), ceiling: this.ceiling, rules: this.rules,
    }; });
  }
  private async collect<T>(finish: (items: WorkItem[], check: ProjectCheck, nextSnooze: number) => T): Promise<T> {
    // Finish slow reads before taking any synchronous snapshot. This also lets a shell event finish
    // updating its indexes when it was the event that caused this list.
    const entries = this.entries.filter((e) => e.adapter.isLoaded !== false);
    const revision = this.revision;
    // A project ceiling needs a fresh context check for each row and its parent.
    // Avoid reusing indexed rows or icon roots before that check.
    const restricted = (e: LocalAdapter) => this.blocked.has("projects") && !isBuilder(e.prefix);
    const plain = await Promise.all(entries.map((e) => e.adapter.indexedList && !restricted(e) ? null : e.adapter.list()));
    if (revision !== this.revision) return this.collect(finish);
    // Most T3 threads have no recent writes. Read the ledger at most once, on the first that needs it.
    // Callers without a revision counter can still supply changing sends through the original callback.
    let sends: Sent[] | undefined, signature: string | number | undefined;
    const ledger = () => sends ??= this.sends();
    const version = () => signature ??= this.sendsVersion?.() ?? JSON.stringify(ledger());
    let index: ReturnType<typeof indexSends> | undefined;
    const sendsFor = (id: string, writes: Write[]) => writes.length ? (index ??= indexSends(ledger()))(id, writes) : [];
    // Re-check each root once per list, including on an idle poll. Both policy and icon discovery can
    // change without a work-system event. A trusted worktree mustn't grant access to another adapter.
    const check = viewCheck(this.policy);
    const icons = new Map<string, string>();
    const discovered = new Map<string, DiscoveredIcon | null>();
    const picks = new Map<string, IconPick>();
    for (const e of entries) for (const [root, pick] of e.adapter.iconPicks?.() ?? []) picks.set(root, pick);
    const iconFor = (root: string, trusted = false) => {
      if (!trusted && !check(this.policy, root)) return;
      let icon = discovered.get(root);
      if (icon === undefined) {
        icon = this.projectIcons.forRoot(root, picks.get(root));
        discovered.set(root, icon);
      }
      if (icon) icons.set(icon.key, icon.dataUri);
      return icon?.key;
    };
    let nextSnooze = Infinity;
    const lists = entries.map((e, n) => {
      const prior = plain[n] ? undefined : this.decorated.get(e);
      const source = plain[n] ? undefined : e.adapter.indexedList?.(check, prior?.source);
      if (source && source.nextSnooze < nextSnooze) nextSnooze = source.nextSnooze;
      const raw = restricted(e) ? plain[n]!.filter((i) => !this.hidden(e, i.id, check)) : source?.items ?? plain[n]!;
      const roots = new Map<string, string | undefined>();
      let iconsMoved = false;
      for (const root of source?.iconRoots ?? []) {
        const key = iconFor(root);
        roots.set(root, key);
        if (prior?.roots.has(root) && prior.roots.get(root) !== key) iconsMoved = true;
      }
      const moved = prior && prior.items.length !== raw.length;
      const sendsMoved = prior && prior.written.size > 0 && prior.sends !== version();
      if (prior && prior.source === raw && !sendsMoved && !iconsMoved) return prior.items;
      const written = new Set(moved ? undefined : prior?.written);
      let claimed = false;
      const claim = (key: string, found: Found) => { claimed = true; this.claim(key, found); };
      const decorate = (i: WorkItem, position: number): WorkItem => {
        const id = this.id(e, i.id);
        const writes = e.adapter.personWrites?.(i.id);
        if (source) {
          if (writes?.length) written.add(position);
          else written.delete(position);
        }
        const typed = writes && typedOf(id, writes, sendsFor(id, writes), claim, i.createdAt);
        let icon: string | undefined;
        if (e.adapter.iconRoot) {
          const root = e.adapter.iconRoot(i.id);
          if (root) icon = source ? roots.get(root) : iconFor(root);
        } else if (e.adapter.docContext) {
          const ctx = e.adapter.docContext(i.id, check);
          const root = ctx?.projectRoot ?? ctx?.cwd;
          if (root) icon = iconFor(root, ctx?.worktreeTrusted);
        }
        const item = { ...i, id, parentId: i.parentId === null || this.hidden(e, i.parentId, check) ? null : this.id(e, i.parentId),
          ...(typed ? { typed: source ? Object.freeze(typed) : typed } : {}), ...(icon ? { icon } : {}), testRuns: e.adapter.readsChecks === true };
        // A provider can keep the same rows until its next scan. Expire the snooze on our copy.
        if (!source && item.snoozedUntil) {
          const at = Date.parse(item.snoozedUntil);
          if (at <= Date.now()) item.snoozedUntil = null;
          else if (at < nextSnooze) nextSnooze = at;
        }
        return source ? Object.freeze(item) : item;
      };
      const changedIcon = (row: WorkItem) => {
        const root = e.adapter.iconRoot?.(row.id);
        return root && prior?.roots.get(root) !== roots.get(root);
      };
      const at = moved && !sendsMoved && !iconsMoved ? spliceIndex(prior.source, raw) : -1;
      let items: WorkItem[];
      if (!prior) items = raw.map(decorate);
      else if (at >= 0) {
        const adding = raw.length > prior.items.length;
        // Keep attribution attached to its row even when an archive shifts the suffix.
        for (const k of prior.written) {
          if (k < at) written.add(k);
          else if (adding || k > at) written.add(adding ? k + 1 : k - 1);
        }
        items = spliceRow(prior.items, at, adding ? decorate(raw[at]!, at) : undefined, entries.length === 1);
      } else if (moved) {
        // More than one change. Reuse an old row only on an exact match.
        const before = prior.source;
        const offset = before.length - raw.length;
        items = raw.map((row, k) => {
          const old = before[k] === row ? k : k + offset;
          if (row !== before[old]) return decorate(row, k);
          if (iconsMoved && changedIcon(row)) return decorate(row, k);
          if (prior.written.size && prior.written.has(old)) {
            if (sendsMoved) return decorate(row, k);
            written.add(k);
          }
          return prior.items[old]!;
        });
      } else {
        // A ledger write or an expired icon can change a row the shell didn't replace.
        const positions = sendsMoved || iconsMoved ? undefined : source?.replacements;
        items = replaceRows(prior.items, (k) => {
          if (raw[k] !== prior.source[k] || (sendsMoved && written.has(k)) || (iconsMoved && changedIcon(raw[k]!))) return decorate(raw[k]!, k);
        }, entries.length === 1, positions);
      }
      // A claim may have failed to persist. Check the ledger again next time before trusting attribution.
      if (source) {
        Object.freeze(items);
        this.decorated.set(e, { source: raw, items, roots, written, sends: written.size && !claimed ? version() : null });
      }
      if (!this.loaded.has(e)) {
        this.loaded.add(e);
        for (const listener of this.loadListeners) listener(items);
      }
      return items;
    });
    this.activeIcons = icons;
    // concat copies whole arrays. flat walks every index, even on an unchanged T3 list.
    return finish(lists.length === 1 ? lists[0]! : Array<WorkItem>().concat(...lists), check, nextSnooze);
  }
  icons(): Record<string, string> {
    return Object.fromEntries(this.activeIcons);
  }
  private blockedFollowUp(agent: Agent, item: WorkItem) {
    return item.pendingQuestion ? this.orgAnswerOff && answers(this.original, agent)
      : item.status === "running" && this.blocked.has("steer") && steers(this.original, agent);
  }
  /** Per item, the allowed actions its work system would refuse right now and why. */
  refusals(items: WorkItem[] = [], check = viewCheck(this.policy)): Refusals {
    const out: Refusals = {};
    for (const e of this.entries) {
      if (e.adapter.isLoaded === false) continue;
      for (const [id, reasons] of Object.entries(e.adapter.refusals?.(check) ?? {})) {
        if (this.hidden(e, id, check)) continue;
        const kept = Object.fromEntries(Object.entries(reasons).filter(([kind]) => allows(this.policy, kind as ActionKind)));
        if (Object.keys(kept).length) out[this.id(e, id)] = kept;
      }
    }
    if (this.orgAnswerOff || this.blocked.has("steer")) for (const item of items) {
      const r = this.find(item.id);
      if (r && this.blockedFollowUp(this.agent(r.e), item)) (out[item.id] ??= {}).follow_up = ORG_REFUSAL;
    }
    return out;
  }
  places(check = viewCheck(this.policy)): Place[] {
    return this.entries.filter((e) => e.adapter.isLoaded !== false).flatMap((e) =>
      this.visiblePlaces(e, check).map((p) => !e.prefix && Object.isFrozen(p) ? p : { ...p, id: this.id(e, p.id) }));
  }
  /**
   * Whether macOS lets this program into the protected folders (privacy.ts) that projects where new work can start
   * are in; asking makes macOS show its prompt, so the login service asks once it has read every work system.
   */
  async privacy(): Promise<string[]> {
    if (process.platform !== "darwin") return [];
    const refusals = new Set<string>();
    for (const e of this.entries) {
      // T3 and hosted builders start work elsewhere. Listing their places again cannot prompt for a local folder.
      if (e.adapter.isLoaded === false || !e.adapter.workFolder) continue;
      for (const p of this.visiblePlaces(e)) {
        const why = await privacyRefusal(e.adapter.workFolder("start_work", p.id));
        if (why) refusals.add(why);
      }
    }
    return [...refusals];
  }
  /** The same read and access checks as a report, without discovering linked documents
   * or sending any reply content. A live app is required on both sides of the read. */
  async checkReply(id: string): Promise<SetupResult> {
    try {
      const r = this.thread(id);
      const revision = this.revision;
      if (!this.ready(id)) return "failed";
      const report = await r.e.adapter.report(r.id, "setup");
      if (this.revision !== revision || this.threadBlocked(id) || !this.ready(id)) return "failed";
      return checkReport(report);
    } catch { return "failed"; }
  }
  async report(id: string, purpose?: "read"): Promise<Report> {
    const r = this.thread(id);
    const docs = this.docs;
    const rep = await r.e.adapter.report(r.id, purpose);
    if (docs !== this.docs) throw new Error(ORG_REFUSAL);
    const access = this.policy.documents ?? "off";
    if (access === "off") return rep;
    const ctx = r.e.adapter.docContext?.(r.id);
    if (!ctx) return rep;
    const found = await discoverDocuments({
      threadId: id,
      replyText: rep.text,
      ctx,
      access,
      visibleProject: (folder) => visible(this.policy, folder),
      repositories: this.policy.projects,
    });
    if (docs !== this.docs) throw new Error(ORG_REFUSAL);
    if (!found.length) return rep;
    this.docs.register(id, found);
    return { ...rep, docs: found.map(toSummary) };
  }
  /** The thread's documents `query` names ("the mechanics file"), linked by any reply or in its workspace (documents.ts). */
  async findDocuments(id: string, query: string): Promise<DocSummary[]> {
    const access = this.policy.documents ?? "off";
    if (access === "off") throw new Error(this.orgDocumentsOff ? ORG_REFUSAL : "Document reading is turned off on this computer.");
    const r = this.thread(id);
    const docs = this.docs;
    const ctx = r.e.adapter.docContext?.(r.id);
    if (!ctx) throw new Error("That thread isn't visible to 10 & 2.");
    const [latest, past] = await Promise.all([r.e.adapter.report(r.id), r.e.adapter.replies?.(r.id) ?? []]);
    const found = await discoverDocuments({
      threadId: id,
      replyText: [latest.text, ...past.slice(0, SEARCHED_REPLIES).map((p) => p.text)].join("\n\n"),
      ctx,
      access,
      visibleProject: (folder) => visible(this.policy, folder),
      repositories: this.policy.projects,
      query,
    });
    if (docs !== this.docs) throw new Error(ORG_REFUSAL);
    this.docs.register(id, found);
    return found.map(toSummary);
  }
  async readDocument(id: string, docId: string): Promise<DocumentText> {
    const access = this.policy.documents ?? "off";
    if (access === "off") throw new Error(this.orgDocumentsOff ? ORG_REFUSAL : "Document reading is turned off on this computer.");
    if (!/^[0-9a-f]{16}$/.test(docId)) throw new Error("That document id isn't valid.");
    const r = this.thread(id);
    if (!r.e.adapter.docContext?.(r.id)) throw new Error("That thread isn't visible to 10 & 2.");
    // Docs are registered as a report finds them, so after a restart the thread's are found again first.
    if (!this.docs.has(id, docId)) await this.report(id);
    if (this.blocked.has("documents") && !this.docs.has(id, docId)) throw new Error(ORG_REFUSAL);
    const docs = this.docs;
    const document = await docs.read(id, docId, access);
    if (docs !== this.docs) throw new Error(ORG_REFUSAL);
    return document;
  }
  async replies(id: string): Promise<PastReply[]> { const r = this.thread(id); return r.e.adapter.replies?.(r.id) ?? Promise.resolve([]); }
  async firstAsk(id: string): Promise<FirstAsk | null> { const r = this.thread(id); return r.e.adapter.firstAsk?.(r.id) ?? Promise.resolve(null); }
  // Each looked at again once it answers: what this computer or its organization allows may have changed meanwhile.
  async queued(id: string): Promise<QueuedMessage[]> {
    const revision = this.revision;
    const r = this.thread(id), q = await r.e.adapter.queued?.(r.id) ?? [];
    this.thread(id);
    return revision === this.revision ? q : this.queued(id);
  }
  /** None where this computer doesn't let its threads move: what they could move to isn't said either. */
  async moveTargets(id: string): Promise<MoveTarget[]> {
    const r = this.thread(id);
    const may = () => allows(this.policy, "move", this.agent(r.e));
    const targets = may() ? await r.e.adapter.moveTargets?.(r.id) ?? [] : [];
    this.thread(id);
    return may() ? targets : [];
  }
  get computerId(): string | null { return this.entries.map((e) => e.adapter.computerId).find((id) => !!id) ?? null; }
  async tasks(): Promise<ThreadTask[]> {
    const revision = this.revision;
    const all = (await Promise.all(this.entries.map(async (e) => {
      const tasks = await e.adapter.tasks?.() ?? [];
      return tasks.map((t) => ({ ...t, id: this.id(e, t.id) }));
    }))).flat();
    return revision === this.revision ? all : this.tasks();
  }
  async setTask(id: string, to: "on" | "off" | "run"): Promise<Receipt> {
    const r = this.route(id);
    if (!r.e.adapter.setTask) return { ok: false, error: "This work system has no scheduled tasks." };
    // The organization's doing only where the owner allows it.
    if (allows(this.original, "set_task", this.agent(r.e)) && (this.orgBlocksAction("set_task") || to === "on" && this.blocked.has("rules") && rulesOf(this.original) === "start")) return { ok: false, error: ORG_REFUSAL };
    return r.e.adapter.setTask(r.id, to);
  }
  async readUsage(query: UsageQuery): Promise<UsageSnapshot[] | null> {
    const readers = this.entries.filter((e) => typeof e.adapter.usage === "function");
    if (!readers.length) return null;
    const results = await Promise.all(
      readers.map((e) => e.adapter.usage!(query).catch(() => null)),
    );
    return results.filter((r): r is UsageSnapshot => r !== null);
  }
  async check(a: AnyAction): Promise<string | null> {
    const revision = this.revision;
    const org = this.orgRefusal(a);
    if (org) return org;
    if (!allows(this.policy, a.kind)) return `10 & 2 isn't allowed to ${a.kind.replaceAll("_", " ")} on this machine.`;
    if (a.kind === "start_work" && !withinCeiling(this.policy, a.profile)) return ceilingRefusal(this.policy, a.profile);
    const r = this.route(target(a));
    if (![...r.e.adapter.actions, ...r.e.adapter.manages ?? []].includes(a.kind)) return `This work system can't ${a.kind.replaceAll("_", " ")}.`;
    // An answer to one question (a tap) goes only while the thread asks that question by the work system's latest view,
    // looked at last thing before dispatch: the brain's copy may be behind (answered here, or asked again since). A work
    // system that hasn't loaded yet is refused by its own check.
    if (a.kind === "follow_up" && r.e.adapter.isLoaded !== false && ((a.questionId !== undefined && a.replyPrompt === undefined) || this.orgAnswerOff || this.blocked.has("steer"))) {
      const adapter = r.e.adapter;
      const now = adapter.currentItem ? adapter.currentItem(r.id) : (await adapter.list()).find((i) => i.id === r.id);
      if (a.questionId !== undefined && (!now?.pendingQuestion || now.questionId !== a.questionId)) return ANSWERED;
      if (now && this.blockedFollowUp(this.agent(r.e), now)) return ORG_REFUSAL;
    }
    if ("attachments" in a && a.attachments?.length && !r.e.adapter.attaches) return `${SYSTEMS[r.e.adapter.name as Agent] ?? "That coding app"} can't take files from 10 & 2 yet. Nothing was sent.`;
    const why = await r.e.adapter.check?.(this.action(a, r.id)) ?? null;
    if (why) return why;
    // A folder macOS keeps closed to this program would leave the work waiting on a prompt nobody sees (privacy.ts).
    const closed = await privacyRefusal(r.e.adapter.workFolder?.(a.kind as ActionKind, r.id));
    if (closed) return closed;
    // A model the place doesn't list now would start on something nobody chose, or not at all: nothing is sent.
    if (a.kind === "start_work" && a.model !== undefined) {
      const { adapter } = r.e;
      if (!adapter.places?.().find((p) => p.id === r.id)?.models?.some((m) => m.id === a.model)) return modelRefusal(adapter.name);
    }
    // A follow-up can become an answer or stop a held command before the next work update gets
    // to the brain. Compare the work system's own view after its asynchronous checks have finished.
    if (a.kind === "follow_up" && a.replyPrompt !== undefined) {
      const adapter = r.e.adapter;
      const now = adapter.isLoaded === false ? undefined : adapter.currentItem ? adapter.currentItem(r.id) : (await adapter.list()).find((i) => i.id === r.id);
      const moved = promptRefusal(a, now);
      if (moved) return moved;
    }
    return revision === this.revision ? null : this.check(a);
  }
  async execute(a: AnyAction, key: string): Promise<Receipt> {
    const reason = await this.check(a);
    if (reason) return { ok: false, error: reason };
    return this.dispatch(a, key);
  }
  /** Why an action can't be sent now: `check`'s reason, or the deadline passing while it ran. Asked just before dispatch. */
  async refusal(a: AnyAction, deadline: number): Promise<string | null> {
    if (Date.now() >= deadline) return "That operation expired. Nothing was sent.";
    return await this.check(a) ?? (Date.now() >= deadline ? "That operation expired. Nothing was sent." : null);
  }
  /**
   * What a send needs before it goes (`LocalAdapter.adapter.prepare`), after `refusal`: why it can't, or null. Asked where
   * nothing is recorded yet, so a failure here is known to have sent nothing. `dispatch` prepares one that wasn't.
   */
  async prepare(a: AnyAction, key: string): Promise<string | null> {
    const r = this.route(target(a));
    return await r.e.adapter.prepare?.(this.action(a, r.id), key) ?? null;
  }
  /** Sends an action already checked (`refusal`) to its work system. */
  async dispatch(a: AnyAction, key: string, how?: How): Promise<Receipt> {
    const org = this.orgRefusal(a, !!how?.scheduled);
    if (org) return { ok: false, error: org };
    const r = this.route(target(a));
    const receipt = await (how ? r.e.adapter.execute(this.action(a, r.id), key, how) : r.e.adapter.execute(this.action(a, r.id), key));
    return receipt.ok && receipt.itemId ? { ...receipt, itemId: this.id(r.e, receipt.itemId) } : receipt;
  }
  /** Whether send `a` (key `key`), as it went, is never among its work system's `personWrites` (`LocalAdapter`). */
  sendLeftOut(a: AnyAction, key: string): boolean {
    try {
      const r = this.route(target(a));
      return r.e.adapter.sendLeftOut?.(this.action(a, r.id), key) === true;
    } catch { return false; }
  }
  /**
   * Answers a held command (Commands that wait; gate.ts): Let it run or Stop it, from the phone's release path only.
   * "unsupported": its work system holds none (only Claude Code's, and T3 Code's Claude threads, do).
   */
  answerHold(id: string, questionId: string, run: boolean): Promise<Receipt | "unsupported"> {
    if (run && (this.orgAnswerOff || this.orgBlocksAction("follow_up"))) return Promise.resolve({ ok: false, error: ORG_REFUSAL });
    const r = this.thread(id);
    return r.e.adapter.answerHold?.(r.id, questionId, run) ?? Promise.resolve("unsupported");
  }
  markRead(id: string, watermark: string, key: string): Promise<Receipt | "unsupported"> {
    const r = this.thread(id);
    return r.e.adapter.markRead?.(r.id, watermark, key) ?? Promise.resolve("unsupported");
  }
  /** A link can diff a newly loaded system itself. Other observers get all its ids as before. */
  watch(onChange: (ids: string[], urgent: boolean) => void, onLoad?: () => void): () => void {
    const loaded = onLoad ?? ((items: WorkItem[]) => onChange(items.map((i) => i.id), false));
    this.loadListeners.add(loaded);
    const stops = this.installed.map((e) => e.adapter.watch((ids, urgent) => {
      if (!this.blocked.has(this.agent(e))) onChange(ids.map((id) => this.id(e, id)), urgent);
    }));
    return () => { this.loadListeners.delete(loaded); stops.forEach((stop) => stop()); };
  }
  async close() { await Promise.all(this.installed.map((e) => e.adapter.close())); }
}
