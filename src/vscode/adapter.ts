// GitHub Copilot in VS Code (measured on 1.148), through the agent host every VS Code window runs (vscode/host.ts). Nothing
// is installed in VS Code: its sessions are listed, read, followed up, steered, stopped and started as its own window does
// it, and shown there as they go. While VS Code is closed its sessions are read from disk, and Copilot CLI goes on with
// them where that's installed (vscode/closed.ts).
//
// VS Code's host also runs Claude and Codex, and lists sessions of Copilot CLI's. Those are the user's in their own agents,
// which have adapters here, so only Copilot's sessions made in VS Code are this one's. A permission is never given.
import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Action, Adapter, CodingModel, FirstAsk, PastReply, Place, Receipt, Report, WorkItem } from "../contract.ts";
import { allows, answers, ceilingRefusal, registeredPlaces, steers, viewCheck, visible, withinCeiling, type Policy, type ProjectCheck, type RuntimeMode } from "../policy.ts";
import type { ThreadDocContext } from "../documents.ts";
import { AcpAdapter } from "../acp/adapter.ts";
import { answersFor } from "../claude/adapter.ts";
import { Store } from "../claude/store.ts";
import { describe, promptRefusal } from "../util.ts";
import { earlierThan, firstAsk, folderOf, gitRoot, group, lastActive } from "../work.ts";
import { entryDirs, Host, readEntries, ROOT, type Entry, type Said } from "./host.ts";
import { callsOf, checksOf } from "./checks.ts";
import { ClosedSource, storePaths } from "./closed.ts";
import type { Write } from "../typed.ts";
import { chatIdOf, project, type ChatState, type Projection } from "./chat.ts";

const PROVIDER = "copilotcli", NAME = "VS Code";
/** SessionStatus bits. */
const ERROR = 1 << 1, BUSY = 1 << 3, ARCHIVED = 1 << 6;
/** How many of a chat's newest turns are read. */
const TURNS = 20;
/** Chats read ahead of being asked for, newest first: beyond them, a session is listed by its summary alone. */
const AHEAD = 20;
/** How long the list waits for a window that's silent: one that's well answers in a fraction of it. */
const GRACE_MS = 1000;

export type Options = {
  policy: Policy; db: string; log: (m: string) => void; now?: () => number; client?: { name: string; version: string };
  /** How long inactive sessions remain in the briefing. */
  days?: number;
  dirs?: string[]; requestMs?: number; rescanMs?: number; settleMs?: number;
  /** For its closed sessions: the databases that keep them, Copilot's folder and its ACP mode, and what runs a turn (acp/adapter.ts). */
  stores?: string[]; copilotDir?: string; copilot?: string[]; stateDir?: string; only?: string; entryScript?: string; acceptanceTimeoutMs?: number;
};

/** One chat: a session's own, by the session's id, or another in it (added, forked or a side chat), by its own. */
type Session = { id: string; chat: string | null; host: Host; summary: any; cwd: string; root: string };
type Chat = { state: ChatState; projection: Projection };
/** `chats`: null for one the window was asked for and didn't say. `silent`: it's behind with an answer, so nothing waits for it. */
type Link = { host: Host; silent: boolean; sessions: Map<string, any>; chats: Map<string, Chat | null>; stale: Set<string>; reading: Map<string, Promise<Chat>>; models: CodingModel[]; approvesAll: boolean };
type Row = { session: Session; chat: Chat | null; item: WorkItem };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const path = (uri: unknown): string | null => { try { return typeof uri === "string" && uri.startsWith("file:") ? fileURLToPath(uri) : null; } catch { return null; } };
const idOf = (uri: string) => /^ahp-session:\/([A-Za-z0-9._~-]{1,200})$/.exec(uri)?.[1] ?? null;
/** Whether the user can write in a chat, to Copilot: not an agent's own worker, nor one another agent runs. */
const own = (c: any) => ["user", "fork", "sideChat"].includes(c?.origin?.kind ?? "user") && (c.interactivity ?? "full") === "full" && (c.provider ?? PROVIDER) === PROVIDER;
/** What `p` gives, or "late" when that takes longer than `ms`. */
async function within<A>(p: Promise<A>, ms: number): Promise<A | "late"> {
  let timer: NodeJS.Timeout;
  try { return await Promise.race([p, new Promise<"late">((r) => { timer = setTimeout(r, ms, "late"); })]); } finally { clearTimeout(timer!); }
}

/** What a launch sets, by the names VS Code gives them. */
export const configFor = (runtime: RuntimeMode, plan: boolean, worktree: boolean) => ({
  isolation: worktree ? "worktree" : "folder", mode: plan ? "plan" : "interactive",
  // VS Code has no edits-only level: below "auto" it asks, where its own rules don't already allow it.
  autoApprove: plan ? "default" : runtime === "full-access" ? "autoApprove" : runtime === "auto" ? "assisted" : "default",
});

export class VSCodeAdapter implements Adapter {
  readonly name = "vscode";
  readonly readsChecks = true;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  private readonly opts: Options;
  private readonly store: Store;
  private readonly now: () => number;
  private readonly source: ClosedSource;
  /** The sessions no window has. It keeps its records in the same store, so a send is one send whichever way it goes. */
  private readonly closedOnes: AcpAdapter;
  private readonly dirs: string[];
  private readonly links = new Map<string, Link>();
  /** Windows being connected to, each asked once at a time, and every connection open, theirs too. */
  private readonly joining = new Map<string, Promise<void>>();
  private readonly hosts = new Set<Host>();
  private rows = new Map<string, Row>();
  private roots = new Map<string, string>();
  private keys = new Map<string, string>();
  /** Its projects and models, as watchers last heard of them. */
  private offered = "[]";
  private questions = new Map<string, string | null>();
  private readonly listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private readonly watchers: FSWatcher[] = [];
  private readonly writes = new Set<Promise<Receipt>>();
  private timer: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private loaded = false;
  private closed = false;
  /** Windows that didn't answer when last connected to. */
  private readonly refused = new Set<string>();

  constructor(opts: Options) {
    this.opts = opts; this.now = opts.now ?? Date.now; this.dirs = opts.dirs ?? entryDirs();
    this.store = new Store(opts.db);
    this.source = new ClosedSource({ stores: opts.stores ?? (opts.dirs ? [] : storePaths()), elsewhere: () => this.held(), log: opts.log, dir: opts.copilotDir, command: opts.copilot });
    this.closedOnes = new AcpAdapter({ policy: opts.policy, source: this.source, db: opts.db, stateDir: opts.stateDir ?? join(dirname(opts.db), "vscode"), log: opts.log, now: opts.now, only: opts.only, days: opts.days,
      entryScript: opts.entryScript, acceptanceTimeoutMs: opts.acceptanceTimeoutMs, readModels: false, readCacheMs: 0 });
  }
  /** Dropped whenever a window, its sessions or the rows change. */
  private heldIds: Set<string> | null = null;
  /** The sessions a window has, listed or not (an archived one, say). */
  private held(): Set<string> {
    if (this.heldIds) return this.heldIds;
    const ids = new Set<string>(this.rows.keys());
    for (const link of this.links.values()) for (const [uri, s] of link.sessions) {
      const id = idOf(uri);
      if (id) ids.add(id);
      for (const c of Array.isArray(s.chats) ? s.chats : []) { const chat = chatIdOf(c?.resource); if (chat && c.resource !== this.chatUri(s)) ids.add(chat); }
    }
    return this.heldIds = ids;
  }
  /** Whether a session is read and sent to without a window: none has it, or a turn begun while none did is still running. */
  private isClosed(id: string, held = this.held()): boolean { return !held.has(id) || !!this.store.run(id); }
  async start(): Promise<void> {
    if (this.closed) throw new Error("VS Code adapter is closed");
    if (this.loaded) return;
    await this.refresh();
    await this.closedOnes.start();
    if (this.closed) return;
    this.loaded = true;
    this.closedOnes.watch((ids, urgent) => { const held = this.held(), changed = ids.filter((id) => this.isClosed(id, held)); if (changed.length) for (const l of this.listeners) l(changed, urgent); });
    // A window opening or closing changes these folders; the interval covers one that isn't there yet.
    for (const dir of this.dirs) try { const w = watch(dir, { persistent: false }, () => this.schedule()); w.on("error", () => w.close()); this.watchers.push(w); } catch { /* not there yet */ }
    this.timer = setInterval(() => this.schedule(), this.opts.rescanMs ?? 15_000); this.timer.unref();
  }
  get isLoaded(): boolean { return this.loaded; }
  /** VS Code being closed isn't a fault: there's nothing to list then. */
  connected(): boolean { return this.loaded && !this.closed && this.opts.policy.vscode === true; }
  private schedule(ms = this.opts.settleMs ?? 250) {
    if (this.closed || this.soon) return;
    this.soon = setTimeout(() => { this.soon = null; void this.refresh(); }, ms); this.soon.unref();
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) { this.again = true; return this.refreshing; }
    this.refreshing = (async () => {
      do {
        this.again = false;
        try { await this.connect(); await this.build(); } catch (e) { this.opts.log(`vscode: couldn't read VS Code's sessions (${describe(e)}); will retry`); }
      } while (this.again && !this.closed);
    })();
    try { await this.refreshing; } finally { this.refreshing = null; }
  }
  /**
   * Connects to the windows there's no connection to. One that takes the connection and never answers (hung, suspended, in a
   * debugger) looks like a slow one, so each joins on its own when it answers. A refresh gives new ones a moment, so that a
   * window that's well is there at once, and doesn't wait again for one that's still silent. Starting waits for them all, as
   * long as a request may take: a one-shot `list` has no later one to show what it left out.
   */
  private async connect() {
    if (!this.opts.policy.vscode) return;
    const asked = readEntries(this.dirs).filter((e) => !this.links.has(e.instanceId) && !this.joining.has(e.instanceId)).map((entry) => {
      const id = entry.instanceId, waited = !this.loaded || !this.refused.has(id), join = this.join(entry).finally(() => this.joining.delete(id));
      this.joining.set(id, join);
      return waited ? join : null;
    });
    const all = Promise.all(asked);
    await (this.loaded ? within(all, GRACE_MS) : all);
  }
  private async join(entry: Entry): Promise<void> {
    const id = entry.instanceId;
    let host: Host | null = null;
    try {
      host = await Host.connect(entry, this.opts.client ?? { name: "switchyard", version: "1" }, this.opts.requestMs);
      if (this.closed) return host.close();
      const h = host, link: Link = { host: h, silent: false, sessions: new Map(), chats: new Map(), stale: new Set(), reading: new Map(), models: [], approvesAll: false };
      this.agents(link, h.root.agents); this.config(link, h.root.config?.values, true);
      this.hosts.add(h);
      h.onEvent = (channel, method, body) => this.event(link, channel, method, body);
      h.onClose = () => { this.hosts.delete(h); if (this.links.get(id) === link) { this.links.delete(id); this.heldIds = null; this.schedule(); } };
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await h.request("listSessions", { channel: ROOT, ...(cursor ? { cursor } : {}) });
        for (const s of r?.items ?? []) if (typeof s?.resource === "string" && !link.sessions.has(s.resource)) link.sessions.set(s.resource, s);
        cursor = typeof r?.nextCursor === "string" ? r.nextCursor : undefined;
        if (!cursor) break;
      }
      // Only now: a window that hasn't said what it has is neither listed in part nor given work.
      this.links.set(id, link); this.heldIds = null; this.refused.delete(id);
    } catch (e) {
      host?.close();
      if (this.closed || this.refused.has(id)) return;
      this.refused.add(id); this.opts.log(`vscode: ${describe(e)}`);
    }
    // It joined, or what was last known of it goes: the list may have been made without waiting for this.
    if (this.loaded) this.schedule();
  }
  private agents(link: Link, agents: any) {
    const own = Array.isArray(agents) ? agents.find((a: any) => a?.provider === PROVIDER) : null, seen = new Set<string>();
    link.models = (Array.isArray(own?.models) ? own.models : []).filter((m: any) => typeof m?.id === "string" && !seen.has(m.id) && seen.add(m.id)).map((m: any) => ({ id: m.id, name: String(m.name ?? m.id) }));
  }
  private config(link: Link, values: any, whole = false) {
    if (whole || (values && "globalAutoApproveEnabled" in values)) link.approvesAll = values?.globalAutoApproveEnabled === true;
  }
  private event(link: Link, channel: string, method: string, body: any) {
    if (channel === ROOT) {
      this.heldIds = null;
      if (method === "root/sessionAdded" && typeof body.summary?.resource === "string") link.sessions.set(body.summary.resource, body.summary);
      else if (method === "root/sessionRemoved") link.sessions.delete(body.session);
      else if (method === "root/sessionSummaryChanged") { const s = link.sessions.get(body.session); if (s) link.sessions.set(body.session, { ...s, ...body.changes }); }
      else if (body?.type === "root/agentsChanged") this.agents(link, body.agents);
      else if (body?.type === "root/configChanged") { this.config(link, body.config, body.replace === true); return; }
      else return;
    } else if (channel.startsWith("ahp-chat:")) link.stale.add(channel);
    else return;
    // Words stream in many times a second: a running turn is read again at most once in a while.
    this.schedule(method === "action" && /delta|reasoning|usage|toolCallDelta|toolCallContent/i.test(String(body?.type)) ? 1000 : undefined);
  }

  /** A chat as it is now, read again when something in it has changed. */
  private read(link: Link, uri: string): Promise<Chat> {
    // One being read again comes first: what's kept is known to be old, and nothing may be sent by it.
    const going = link.reading.get(uri), kept = link.chats.get(uri);
    if (going) return going;
    if (kept && !link.stale.has(uri)) return Promise.resolve(kept);
    const reading = (async () => {
      link.stale.delete(uri);
      const r = await link.host.request("subscribe", { channel: uri, view: { turns: TURNS } });
      const state = r?.snapshot?.state;
      if (!state || typeof state !== "object") throw new Error("VS Code didn't say what's in that chat");
      const chat = { state, projection: project(state) };
      link.chats.set(uri, chat);
      if (link.silent) { link.silent = false; this.schedule(); }
      return chat;
    })();
    link.reading.set(uri, reading);
    void reading.catch(() => { link.stale.add(uri); if (!link.chats.has(uri)) link.chats.set(uri, null); }).finally(() => link.reading.delete(uri));
    return reading;
  }

  private sessions(): Session[] {
    const found = new Map<string, Session>(), check = viewCheck(this.opts.policy), cutoff = this.now() - (this.opts.days ?? 14) * 86_400_000;
    for (const link of this.links.values()) for (const [uri, s] of [...link.sessions].flatMap(([uri, s]) => this.chats(uri, s))) {
      const id = idOf(uri) ?? chatIdOf(uri), cwd = path(s.workingDirectories?.[0]), project = path(s.project?.uri) ?? cwd;
      if (!id || !cwd || !project || s.provider !== PROVIDER || s._meta?.["vscode.external"] === true || s.status & ARCHIVED) continue;
      if (!(s.status & BUSY) && !(Date.parse(s.modifiedAt) >= cutoff)) continue;
      // A worktree VS Code made for the project is beside it, so it's the project that's shown or not.
      const root = cwd.startsWith(`${project}.worktrees/`) || cwd.startsWith(`${project}.worktrees\\`) ? project : cwd;
      if (!check(this.opts.policy, root)) continue;
      // Windows can share a store: the one running it has it, else the first.
      const prior = found.get(id);
      if (!prior || (!(prior.summary.status & BUSY) && s.status & BUSY)) found.set(id, { id, chat: this.chatUri(s), host: link.host, summary: s, cwd, root });
    }
    // A window that closed its connection and is being asked again keeps what was last known of it until it answers or
    // doesn't. Nothing is sent by that: a send reads the chat first, and there's no connection to read it on.
    for (const { session: s } of this.rows.values()) {
      const id = s.host.entry.instanceId;
      if (!this.links.has(id) && this.joining.has(id) && !this.refused.has(id) && check(this.opts.policy, s.root)) found.set(s.id, s);
    }
    return [...found.values()];
  }
  /** A session's chats, each as a session is told: the others by their own title and state, in its folder. */
  private chats(uri: string, s: any): [string, any][] {
    const first = this.chatUri(s), all: any[] = Array.isArray(s.chats) ? s.chats : [], main = all.find((c) => c?.resource === first);
    // The session's own state is all its chats' together: one running makes it busy.
    return [...(!main || own(main) ? [[uri, main?.status === undefined ? s : { ...s, status: main.status | (s.status & ARCHIVED) }] as [string, any]] : []),
      ...all.filter((c) => c !== main && own(c) && chatIdOf(c.resource)).map((c): [string, any] => [c.resource, { ...s, title: c.title, status: (c.status ?? 1) | (s.status & ARCHIVED), defaultChat: c.resource, createdAt: null }])];
  }
  private linkOf(host: Host): Link | null { return this.links.get(host.entry.instanceId) ?? null; }
  private chatUri(s: any): string | null { return typeof s.defaultChat === "string" ? s.defaultChat : typeof s.chats?.[0]?.resource === "string" ? s.chats[0].resource : null; }

  private async build() {
    const sessions = this.sessions().sort((a, b) => (b.summary.status & BUSY) - (a.summary.status & BUSY) || String(b.summary.modifiedAt).localeCompare(String(a.summary.modifiedAt)));
    const chats = await Promise.all(sessions.map(async (s, i): Promise<Chat | null | "late"> => {
      const link = this.linkOf(s.host), uri = s.chat, before = this.rows.get(s.id);
      if (!link) return before?.chat ?? null;
      if (!uri) return null;
      if (i >= AHEAD && !(s.summary.status & BUSY) && !link.chats.get(uri)) return null;
      try {
        const reading = this.read(link, uri), chat = await (this.loaded ? within(reading, link.silent ? 0 : GRACE_MS) : reading);
        if (chat !== "late") return chat;
        link.silent = true;
        // By what was last known, until it answers. A new one waits for that: it may turn out to be empty, and not listed.
        return link.chats.get(uri) ?? before?.chat ?? (link.chats.has(uri) || before ? null : "late");
      } catch { return link.chats.get(uri) ?? null; }
    }));
    if (this.closed) return;
    // A new check: what `sessions` saw may have changed while the chats were read.
    const next = new Map<string, Row>(), check = viewCheck(this.opts.policy);
    sessions.forEach((s, i) => { const chat = chats[i]!, row = chat === "late" ? null : this.row(s, chat, check); if (row) next.set(s.id, row); });
    this.rows = next; this.heldIds = null;
    this.roots.clear();
    for (const root of [...[...next.values()].map((r) => gitRoot(r.session.root, check)), ...registeredPlaces(this.opts.policy)]) if (root && check(this.opts.policy, root)) this.roots.set(hash(root).slice(0, 12), root);
    const changed: string[] = []; let urgent = false;
    for (const [id, { item, chat }] of next) {
      const key = JSON.stringify([item.status, item.title, item.settled, item.snoozedUntil, item.questionId, item.lastRunAt, chat?.projection.replies[0]?.messageId, chat?.projection.progress]);
      if (this.keys.get(id) !== key) { changed.push(id); urgent ||= item.pendingQuestion && this.questions.get(id) !== item.questionId; }
      this.keys.set(id, key); this.questions.set(id, item.questionId ?? null);
    }
    for (const id of [...this.keys.keys()]) if (!next.has(id)) { changed.push(id); this.keys.delete(id); this.questions.delete(id); }
    // Signing in, or a first window, brings projects with no chat changed.
    const offered = JSON.stringify(this.places().map((p) => [p.id, p.name, p.models])), other = offered !== this.offered;
    this.offered = offered;
    if (changed.length || other) for (const l of this.listeners) l(changed, urgent);
    // What a window that closed had, or one that opened has now: this tells its own listener.
    if (this.loaded) await this.closedOnes.list();
  }
  private row(session: Session, chat: Chat | null, check?: ProjectCheck): Row | null {
    const overlay = this.store.overlay(session.id), s = session.summary, p = chat?.projection;
    if (overlay.archived || p?.status === "idle") return null;
    const updatedAt = chat?.state.modifiedAt ?? s.modifiedAt, lastRunAt = p ? p.lastRunAt : updatedAt, asked = p?.asked ?? null;
    const newer = (at: string | null) => !!at && !!lastRunAt && lastRunAt > at;
    const title = typeof s.title === "string" && s.title.trim() ? s.title.trim() : `a ${NAME} session in ${group(session.root, check)}`;
    return { session, chat, item: {
      id: session.id, title, group: group(session.root, check), status: p?.status ?? (s.status & BUSY ? "running" : s.status & ERROR ? "failed" : "completed"),
      updatedAt, settled: !!overlay.settledAt && !newer(overlay.settledAt), settledAt: overlay.settledAt,
      snoozedUntil: overlay.snoozedUntil && Date.parse(overlay.snoozedUntil) > this.now() && !asked && !newer(overlay.snoozedAt) ? overlay.snoozedUntil : null,
      parentId: null, pendingQuestion: !!asked, questionId: asked ? hash(session.id + asked.id).slice(0, 16) : null, ...(asked ? { questionKind: asked.kind } : {}),
      lastRunAt, wroteAt: p?.wroteAt ?? null, createdAt: typeof s.createdAt === "string" ? s.createdAt : null,
    } };
  }

  async list(): Promise<WorkItem[]> {
    const closed = await this.closedOnes.list(), held = this.held();
    return [...[...this.rows.values()].filter((r) => !this.isClosed(r.session.id, held)).map((r) => ({ ...r.item })), ...closed.filter((i) => this.isClosed(i.id, held))];
  }
  places(check?: ProjectCheck): Place[] {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "start_work", "vscode")) return [];
    // Signed out, or no window open: it could start nothing.
    const link = this.starter();
    if (!link) return [];
    const names = [...this.roots.values()].map((r) => basename(r)), latest = lastActive([...this.rows.values()].map((r) => ({ cwd: r.session.root, at: r.item.updatedAt })), undefined, check);
    return [...this.roots].map(([id, root]) => ({ id, name: basename(root) + (names.filter((n) => n === basename(root)).length > 1 ? ` (${id})` : ""), folder: folderOf(root),
      activeAt: latest.get(root) ?? null, models: link.models.map((m) => ({ ...m })) }));
  }
  private starter(): Link | null { return [...this.links.values()].find((l) => l.models.length > 0) ?? null; }
  private get(id: string): Row {
    const row = this.rows.get(id);
    if (!row || !visible(this.opts.policy, row.session.root)) throw new Error("That session isn't visible to 10 & 2.");
    return row;
  }
  /** The row with its chat read, as it is now. */
  private async fresh(id: string): Promise<{ row: Row; chat: Chat; link: Link; uri: string }> {
    const row = this.get(id), link = this.linkOf(row.session.host), uri = row.session.chat;
    if (!link || !uri) throw new Error("That session's VS Code window is closed.");
    const chat = await this.read(link, uri);
    return { row: this.row(row.session, chat) ?? row, chat, link, uri };
  }
  docContext(id: string, check: ProjectCheck = visible): ThreadDocContext | null {
    if (this.isClosed(id)) return this.closedOnes.docContext(id, check);
    const row = this.rows.get(id);
    return row && check(this.opts.policy, row.session.root) ? { agent: "vscode", cwd: row.session.cwd, projectRoot: gitRoot(row.session.cwd, check) ?? row.session.cwd, sessionDir: null } : null;
  }
  async report(id: string, purpose?: "setup" | "read"): Promise<Report> {
    if (this.isClosed(id)) {
      const r = await this.closedOnes.report(id, purpose === "setup" ? purpose : undefined), own = this.opts.policy.checks;
      const checks = r.reply?.runId ? this.source.checks(id, r.reply.runId, own) : undefined, running = this.store.run(id) ? this.source.checks(id, null, own) : undefined;
      return { ...r, ...(checks ? { checks } : {}), ...(running ? { running } : {}) };
    }
    const { projection: p, state } = (await this.fresh(id)).chat, last = p.replies[0] ?? null;
    const turns = [...state.turns ?? [], ...(state.activeTurn ? [state.activeTurn] : [])].map((t) => ({ id: t.id, calls: callsOf(t.responseParts) }));
    const own = this.opts.policy.checks, checks = last?.runId ? checksOf(turns, last.runId, own) : undefined, running = p.turnId ? checksOf(turns, p.turnId, own) : undefined;
    return { text: last?.text ?? "", progress: p.status === "running" ? p.progress : null, question: p.asked?.text ?? null, choices: p.asked?.choices ?? null,
      reply: last ? { runId: last.runId, messageId: last.messageId, at: last.at } : null, ...earlierThan(last?.at, p.replies, p.more),
      ...(checks ? { checks } : {}), ...(running ? { running } : {}), ...(p.turnId ? { runningId: p.turnId, ...(p.startedAt ? { runningSince: p.startedAt } : {}) } : {}) };
  }
  async replies(id: string): Promise<PastReply[]> { return this.isClosed(id) ? this.closedOnes.replies(id) : (await this.fresh(id)).chat.projection.replies.map((r) => ({ ...r })); }
  async firstAsk(id: string): Promise<FirstAsk | null> { if (this.isClosed(id)) return this.closedOnes.firstAsk(id); const f = (await this.fresh(id)).chat.projection.first; return f ? firstAsk(f.text, f.at, f.complete) : null; }
  personWrites(id: string): Write[] { return this.isClosed(id) ? this.source.writes(id) : this.rows.get(id)?.chat?.projection.writes ?? []; }
  async markRead(): Promise<"unsupported"> { return "unsupported"; }
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void { this.listeners.add(onChange); return () => { this.listeners.delete(onChange); }; }

  async check(action: Action): Promise<string | null> {
    if (this.goesClosed(action)) return this.closedOnes.check(action);
    if ("itemId" in action && this.rows.has(action.itemId)) try { this.rows.set(action.itemId, (await this.fresh(action.itemId)).row); } catch { /* said below, or by what's known */ }
    return this.preflight(action);
  }
  private goesClosed(action: Action): boolean { return this.loaded && !this.closed && "itemId" in action && this.isClosed(action.itemId); }
  private preflight(action: Action): string | null {
    const policy = this.opts.policy;
    if (this.closed || !this.loaded) return "VS Code sessions aren't loaded right now.";
    if (!policy.vscode) return "VS Code sessions are disabled on this machine.";
    if (!allows(policy, action.kind, "vscode")) return "This machine's local policy doesn't allow that action.";
    if (action.kind === "start_work") {
      if (!this.roots.has(action.placeId)) return "That project isn't visible to 10 & 2.";
      if (!withinCeiling(policy, action.profile, "vscode")) return ceilingRefusal(policy, action.profile, "vscode", NAME);
      const link = this.starter();
      if (!link) return "VS Code isn't open on that computer, or Copilot isn't signed in there.";
      if (action.model && !link.models.some((m) => m.id === action.model)) return "VS Code doesn't offer that model now.";
      if (link.approvesAll && (action.profile.interactionMode === "plan" || action.profile.runtimeMode !== "full-access")) return "VS Code is set to approve everything, which is more than this work is allowed. Change its global auto-approve setting on that computer first.";
      return null;
    }
    const row = this.rows.get(action.itemId);
    if (!row) return "That session isn't visible to 10 & 2.";
    if (action.kind === "snooze" && !Number.isFinite(Date.parse(action.until))) return "That snooze time isn't valid.";
    if (action.kind === "follow_up") return promptRefusal(action, row.item) ?? this.followUpRefusal(row);
    if (action.kind === "stop") return row.item.status === "running" || row.item.status === "waiting" ? null : "That session isn't running right now.";
    return null;
  }
  private followUpRefusal(row: Row): string | null {
    const asked = row.chat?.projection.asked;
    if (asked?.kind === "approval") return "It's waiting for your permission in VS Code. Answer it there.";
    if (asked) return !asked.question ? "It's waiting for your answer in VS Code. Answer it there." : answers(this.opts.policy, "vscode") ? null : "It's waiting for an answer in VS Code, and this computer doesn't let 10 & 2 answer.";
    return steers(this.opts.policy, "vscode") ? null : "It's open in VS Code, and this computer doesn't let 10 & 2 send to open sessions.";
  }
  refusals(check?: ProjectCheck): Record<string, { follow_up?: string }> {
    if (!this.loaded || this.closed || !allows(this.opts.policy, "follow_up", "vscode")) return {};
    const held = this.held(), out: Record<string, { follow_up?: string }> = {};
    for (const [id, why] of Object.entries(this.closedOnes.refusals(check))) if (this.isClosed(id, held)) out[id] = why;
    for (const [id, row] of this.rows) { const why = this.isClosed(id, held) ? null : this.followUpRefusal(row); if (why) out[id] = { follow_up: why }; }
    return out;
  }

  async execute(action: Action, key: string): Promise<Receipt> {
    if (this.closed) return { ok: false, error: "VS Code adapter is closed." };
    const digest = hash(JSON.stringify(action)), prior = this.repeat(key, digest);
    if (prior) return prior;
    if (this.goesClosed(action)) {
      const receipt = await this.closedOnes.execute(action, key);
      this.schedule();
      return receipt;
    }
    const why = await this.check(action);
    if (why) return { ok: false, error: why };
    if (action.kind !== "follow_up" && action.kind !== "start_work" && action.kind !== "stop") {
      const receipt = this.store.completeOverlay(key, digest, action.itemId, action.kind, new Date(this.now()).toISOString(), action.kind === "snooze" ? action.until : undefined);
      await this.build();
      return receipt ?? this.repeat(key, digest) ?? this.unknown();
    }
    if (!this.store.begin(key, digest)) return this.repeat(key, digest) ?? this.unknown();
    const write = (async () => {
      let receipt: Receipt;
      try { receipt = action.kind === "start_work" ? await this.startWork(action) : action.kind === "stop" ? await this.stop(action.itemId) : await this.followUp(action); }
      catch (e) { receipt = { ok: false, error: `VS Code said: ${describe(e)}` }; }
      this.store.finish(key, receipt);
      this.schedule();
      return receipt;
    })();
    this.writes.add(write);
    try { return await write; } finally { this.writes.delete(write); }
  }
  private unknown(): Receipt { return { ok: false, unknown: true, error: "I can't tell whether VS Code received that. 10 & 2 won't send it again." }; }
  private repeat(key: string, digest: string): Receipt | null {
    const prior = this.store.operation(key);
    if (!prior) return null;
    return prior.hash !== digest ? { ok: false, error: "That operation key was already used for different words or settings." } : prior.receipt ? JSON.parse(prior.receipt) : this.unknown();
  }
  private receipt(said: Said): Receipt { return said === "unknown" ? this.unknown() : said.ok ? { ok: true } : { ok: false, error: `VS Code said: ${said.why}` }; }

  /** The answer to its one question, words into the turn that's running, or a new turn: whichever the chat is ready for. */
  private async followUp(action: Extract<Action, { kind: "follow_up" }>): Promise<Receipt> {
    const { chat: { projection: p }, link, uri, row } = await this.fresh(action.itemId);
    // Asked again now the chat has just been read: it may have moved on since the check.
    const why = promptRefusal(action, row.item) ?? this.followUpRefusal(row);
    if (why) return { ok: false, error: why };
    const message = { text: action.message, origin: { kind: "user" }, ...(p.model ? { model: p.model } : {}) };
    if (p.asked) {
      const q = p.asked.question, words = answersFor([{ question: "q", options: p.asked.choices ?? [], multiSelect: false }], action.message).q!;
      const option = q.kind === "single-select" ? q.options.find((o: any) => o.label === words) : null;
      if (q.kind === "single-select" && !option && q.allowFreeformInput !== true) return { ok: false, error: `That isn't one of its options: ${(p.asked.choices ?? []).join(" / ")}.` };
      const value = q.kind === "text" ? { kind: "text", value: words } : { kind: "selected", value: option?.id ?? "", ...(option ? {} : { freeformValues: [words] }) };
      // Not marked as a person's answer in VS Code's own window (`agentHost.inputResponseSource`): that would let Copilot
      // take the words as leave for what it does next.
      return this.receipt(await link.host.dispatch(uri, { type: "chat/inputCompleted", requestId: p.asked.id, response: "accept", answers: { [q.id]: { state: "submitted", value } } }));
    }
    // Signed out, it takes the words too, and the turn fails (measured on 1.151.1).
    if (p.status !== "running" && !link.models.length) return { ok: false, error: "Copilot isn't signed in in VS Code on that computer. Sign in there first." };
    // VS Code takes words for a model of the user's own that it no longer has, and then fails the turn. Any other it isn't
    // offering may be one it knows by another name now.
    const model = String((p.model as any)?.id ?? "");
    if (p.status !== "running" && model.startsWith("modelsource~") && !link.models.some((m) => m.id === model)) return { ok: false, error: "VS Code no longer has the model that session uses. Pick another one there." };
    if (p.status === "running") return this.receipt(await link.host.dispatch(uri, { type: "chat/pendingMessageSet", kind: "steering", id: randomUUID(), message }));
    return this.receipt(await link.host.dispatch(uri, { type: "chat/turnStarted", turnId: randomUUID(), startedAt: new Date(this.now()).toISOString(), message }));
  }
  private async stop(id: string): Promise<Receipt> {
    const { chat: { projection: p }, link, uri } = await this.fresh(id);
    if (!p.turnId) return { ok: false, error: "That session isn't running right now." };
    return this.receipt(await link.host.dispatch(uri, { type: "chat/turnCancelled", turnId: p.turnId, duration: Math.max(0, this.now() - Date.parse(p.startedAt ?? "")) || 0 }));
  }
  private async startWork(action: Extract<Action, { kind: "start_work" }>): Promise<Receipt> {
    const link = this.starter()!, root = this.roots.get(action.placeId), { profile } = action;
    if (!root || !existsSync(root)) return { ok: false, error: "That project isn't on this computer anymore." };
    const id = randomUUID(), uri = `ahp-session:/${id}`, config = configFor(profile.runtimeMode, profile.interactionMode === "plan", profile.workspace === "worktree");
    await link.host.request("createSession", { channel: uri, provider: PROVIDER, workingDirectories: [pathToFileURL(root).href], config });
    const drop = (error: string): Receipt => { void link.host.request("disposeSession", { channel: uri }).catch(() => {}); return { ok: false, error }; };
    const state = (await link.host.request("subscribe", { channel: uri }))?.snapshot?.state, chat = state ? this.chatUri(state) : null;
    // An organisation's policy, or a VS Code that names these otherwise, may have set something else: never more than asked.
    const set = state?.config?.values ?? {};
    if (!chat || Object.entries(config).some(([k, v]) => set[k] !== v)) return drop("VS Code didn't start it the way 10 & 2 asked, so nothing was sent.");
    // The host says an action back only to those following its channel.
    await link.host.request("subscribe", { channel: chat, view: { turns: 1 } });
    link.stale.add(chat);
    if (action.title) await link.host.dispatch(uri, { type: "session/titleChanged", title: action.title });
    const said = await link.host.dispatch(chat, { type: "chat/turnStarted", turnId: randomUUID(), startedAt: new Date(this.now()).toISOString(),
      message: { text: action.message, origin: { kind: "user" }, model: { id: action.model ?? link.models[0]!.id } } });
    if (said !== "unknown" && !said.ok) return drop(`VS Code said: ${said.why}`);
    return said === "unknown" ? this.unknown() : { ok: true, itemId: id };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    for (const w of this.watchers) w.close();
    await Promise.allSettled([...this.writes]);
    for (const h of [...this.hosts]) h.close();
    await this.refreshing?.catch(() => {});
    await Promise.all(this.joining.values());
    await this.closedOnes.close();
    this.listeners.clear(); this.loaded = false;
    this.store.close();
  }
}
