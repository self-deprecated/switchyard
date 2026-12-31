// T3 Code as a work system: threads are items, projects are groups and the places new work starts. Reads come from
// the live shell stream, and from T3's config (its settings and providers: the models a new thread can start on, and
// the one it starts on unless told); writes are exactly four thread commands, answering a thread's question (a
// follow-up to a thread that asked one), launching a thread, marking a thread read, those of `ManageAction` (manage.ts),
// moving a thread among them, and turning a scheduled task on or off or running it, and nothing else (the connector's
// allowlist: `orchestration:operate` would also allow provider logins, installs, project changes and more).
import type { Action, Adapter, Checks, FirstAsk, GroupCapability, ItemStatus, LaunchProfile, CodingModel, PastReply, Place, Receipt, ReplyRef, Report, ThreadGroup, UsageDedupeSource, UsageLimitAccount, UsageQuery, UsageSnapshot, UsageTokenBucket, UsageWindow, WorkItem } from "../contract.ts";
import type { AnyAction, ManageAction, MoveTarget, QueuedMessage, ThreadTask } from "../contract.ts";
import { forkId, goingTo, manageCommand, movedOf, movedRefusal, moveTargetsOf, NO_MOVES, pullRequestsOf, queueIsWhole, queueOf, tasksOf, withoutPlaces, type Handoff } from "./manage.ts";
import { readThreadGroup } from "../contract.ts";
import { checksIn, gateFailed, noneRan, partOnly, stepsOf, Tested, verdictOf, type OwnChecks, type Ran, type Step } from "../checks.ts";
import { issueSession, revokeSession, t3Home, CONNECTOR_SCOPES, type Cli, type T3Session } from "./auth.ts";
import { closedShell, closedThread } from "./closed.ts";
export { t3Home };
import { ConnectionError, ORCHESTRATION_PROTOCOL, RpcClient, RpcError } from "./rpc.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databasePath } from "../paths.ts";
import { ANSWERED, choicesOf, describe, modelKey, promptRefusal } from "../util.ts";
import type { ThreadDocContext } from "../documents.ts";
import type { IndexedList } from "../local.ts";
import { earlierThan, firstAsk, worktreeStart } from "../work.ts";
import { digestOf, newest, type Write } from "../typed.ts";
import { textPick, type IconPick } from "../icon.ts";
import { allows, answers, ceilingRefusal, rulesOf, steers, withinCeiling, type Policy, type ProjectCheck } from "../policy.ts";
import type { Socket } from "node:net";
import { GATE_NOT_ALLOWED, GATE_NOT_SHOWN, GATE_ONE_AT_A_TIME, gateOf, gateRefusal, gateReport, Gates, type HeldSummary, NOT_ANSWERING, stopGate } from "../gate.ts";

const M = {
  subscribeShell: "orchestration.subscribeShell",
  getThreadFamily: "orchestration.getThreadFamily",
  getThreadProjection: "orchestration.getThreadProjection",
  getTurnItem: "orchestration.getTurnItem",
  dispatchCommand: "orchestration.dispatchCommand",
  launchThread: "orchestration.launchThread",
  /** Where to put a file's bytes, for a message to name it after: a signed address, good for ten minutes. */
  createUploadUrl: "attachments.createUploadUrl",
  /** T3's config, with its settings and providers; `orchestration:read` is enough, from T3 0.1.0 on. */
  getConfig: "server.getConfig",
  /** Settings and optional usage limit sources, available under `orchestration:read`. */
  subscribeConfig: "subscribeServerConfig",
  /** Refreshes provider quota limits and usage limit sources under `orchestration:read`. */
  refreshProviders: "server.refreshProviders",
  /** Daily/hourly token and USD spend summary from local coding-agent transcripts (`diagnostics:read`). */
  getUsageSummary: "server.getUsageSummary",
  /** Where a thread can move, and moving it (T3 0.1.18 on): `orchestration:read` and `orchestration:operate`. */
  handoffOptions: "threadHandoff.options",
  handoffStart: "threadHandoff.start",
  /** Its scheduled tasks: a list that's sent again on each change, and what changes one. */
  subscribeTasks: "scheduledTasks.subscribe",
  setTaskEnabled: "scheduledTasks.setEnabled",
  runTask: "scheduledTasks.runNow",
} as const;

/** How long a launch waits for its thread to reach the shell stream, so it can be named straight away. */
const LAUNCH_SEEN_MS = 5000;
/** How long a launch waits for T3's settings before starting on the project's own model instead. */
const SETTINGS_MS = 10_000;
/** How long `start` waits for a T3 that neither fails nor sends its threads. Claude Code gets as long for its version. */
const START_MS = 10_000;
const NOT_CONNECTED = "T3 is not connected right now.";
/** How long T3 may take over where a thread can move: it asks each linked computer. */
const TARGETS_MS = 20_000;
/** How long a move is waited for. It goes on after this: T3 owns it once it has started, and the thread's row says how it went. */
const MOVE_SEEN_MS = 15_000;
const QUEUE_GONE = "That message isn't waiting any more. Nothing was changed.";
const NOT_RUNNING = "That thread isn't running, so there's nothing to add it to. Let the waiting messages go instead.";
const ARCHIVED = "That thread is archived or deleted in T3 Code. Nothing was changed.";
const NO_MODEL = "T3 Code doesn't offer that model for this project now.";
/** The images T3 shows an agent as images, up to its limit; anything else goes as a file, which the agent opens itself. */
const T3_IMAGES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const T3_IMAGE_MAX = 10 << 20;
/** How long one file may take to reach T3, on this computer. */
const UPLOAD_MS = 30_000;
/** Sends whose files are with T3 and that haven't gone yet, at most: one refused after its files are never comes for them. */
const UPLOADS = 20;
/** A file as T3's messages name it, once its bytes are there. */
type Uploaded = { type: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number };
const NO_ANSWERS = "T3 Code is asking a question, and this computer doesn't let 10 & 2 answer them. Answer it in T3 Code.";
const FILES_LOST = "T3 Code no longer has those files. Nothing was sent. Try again.";
const NOW_HELD = "That thread has just held a command for your OK. Answer that first. Nothing was sent.";
const NO_FILES_HELD = "That thread is holding a command for you, and files can't go with your answer to it. Nothing was sent.";
const NO_STEERING = "It's still running in T3 Code, and this computer doesn't let 10 & 2 send to a running thread. Try again once it's done.";
/** How often T3's config is read for the models each project offers, besides at connect and at each launch. */
const CONFIG_MS = 10 * 60_000;

/** A background task T3 Code tracks on a thread (delegated subagent, awaited command, etc.). */
export type PendingBackgroundTask = {
  taskId?: string;
  kind?: string;
  description?: string | null;
  /** Raw shell command on `kind: "command"` tasks; never echoed into progress text. */
  command?: string | null;
  childThreadId?: string | null;
  awaited?: boolean;
};

/** The fields of a T3 shell thread the brain reads. */
export type ShellThread = {
  id: string;
  projectId: string;
  group?: (ThreadGroup & { icon?: unknown }) | null;
  title: string;
  status: string;
  updatedAt: string;
  archivedAt?: string | null;
  deletedAt?: string | null;
  settledAt?: string | null;
  settledOverride?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  latestRunCompletedAt?: string | null;
  /** Set while a run is working, whatever the latest run (`status`) did. */
  activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
  pendingRuntimeRequest?: { id: string; kind: string } | null;
  /** Background work T3 is waiting on (delegated subagents, awaited commands); keeps the thread in Working. */
  pendingBackgroundTasks?: PendingBackgroundTask[];
  /** Blocked waiting on another thread (`t3_thread_wait`). */
  blockedOnThreadWait?: boolean;
  /** Present (even null) only on servers that track visits (`threadVisitedTracking`). */
  lastVisitedAt?: string | null;
  /**
   * T3's last message `createdBy: "user"`: T3's own sends are written so too (`personWrote`), so what a person typed is
   * read from the thread when this moves.
   */
  latestUserAuthoredMessageAt?: string | null;
  lineage?: { parentThreadId: string | null; relationshipToParent: string | null } | null;
  /** The model the thread runs on, as T3 gives it; passed back unchanged when launching in its project. */
  modelSelection?: unknown;
  /** The newest run (a queued one, if any), the one at work, and when the newest one ended (null until it does). */
  latestRunId?: string | null;
  activeRunId?: string | null;
  createdAt?: string;
  /** How many rows the whole thread shows: what tells whether a read of it was a recent window or all of it. */
  visibleItemCount?: number;
  /** The thread's git worktree checkout path, if it runs in a worktree outside the project's root. */
  worktreePath?: string | null;
  runtimeMode?: string;
  pinnedAt?: string | null;
  /** Its move to another computer, under way, done or failed. */
  handoff?: Handoff | null;
  pullRequests?: any[];
};
/** The root is used only for the local policy: no path leaves the machine through Driver. */
type Project = { id: string; title: string; defaultModelSelection?: unknown; workspaceRoot?: string; repositoryIdentity?: { name?: string } | null;
  /** The picture T3 found or was given, and an emoji, monogram or symbol chosen over it. */
  faviconPath?: string | null; projectIcon?: { kind?: string; emoji?: unknown; text?: unknown; monogramText?: unknown; monogram?: unknown } | null };

/**
 * The parts of T3's settings (`server.getConfig`'s `settings`) that decide the model a new thread starts on. A model
 * is passed back to T3 as T3 gave it; only its provider instance (`instanceId`) is read here.
 */
export type T3Settings = {
  /** The machine's default model for new threads. */
  defaultModelSelection?: unknown;
  /** Once true, a project's own `defaultModelSelection` (from before per-project settings) no longer counts. */
  projectSettingsFolded?: boolean;
  providerInstances?: Record<string, { driver?: string; enabled?: boolean | null; config?: unknown } | undefined>;
  projectSettingsOverrides?: Record<string, { defaultModelSelection?: unknown; providerInstances?: Record<string, { enabled?: boolean | null } | undefined> } | undefined>;
  /** Models hidden from T3's pickers, and the order the user put them in, by provider instance. */
  providerModelPreferences?: Record<string, { hiddenModels?: unknown; modelOrder?: unknown } | undefined> | null;
};

/**
 * A provider instance as `server.getConfig`'s `providers` gives it (contracts' `ServerProvider`): the parts that decide
 * which of its models T3's picker offers a new thread.
 */
export type T3Provider = {
  instanceId: string;
  driver?: string;
  /** The name the user gave the instance in T3's settings, if any (`providerLabel`). */
  displayName?: string;
  status?: string;
  availability?: string;
  installed?: boolean;
  auth?: { status?: string } | null;
  /** From T3 0.1.11: an earlier check's models still offered after a later one failed. */
  modelsRetained?: boolean;
  subProviders?: { name: string; unavailableReason?: string }[];
  models?: { slug: string; name: string; isCustom?: boolean; isLegacy?: boolean; subProvider?: string }[];
  /** Ones that need a newer CLI, kept out of `models` by T3; never offered. */
  updateRequiredModels?: { slug: string }[];
  /** The runtime modes it runs with; T3 runs a thread on it as asking first when its mode isn't one of them. */
  supportedRuntimeModes?: string[];
  /** Live quota / rate-limit windows as T3 probed them (`ServerProviderUsageLimits`). */
  usageLimits?: T3UsageLimits;
};

/** One usage window as T3's `ServerProviderUsageWindow` sends it. */
export type T3UsageWindow = {
  id?: string;
  kind?: string;
  label?: string;
  usedPercent?: number;
  resetsAt?: string;
  windowDurationMins?: number;
};

/** Provider quota / rate-limit snapshot (`ServerProviderUsageLimits`). */
export type T3UsageLimits = {
  checkedAt?: string;
  windows?: T3UsageWindow[];
  zeroSpendCap?: boolean;
  credentialFingerprint?: string;
  resetCredits?: { availableCount?: number; nextExpiresAt?: string };
  needsUsageAccess?: boolean;
  unavailable?: { reason?: string; message?: string };
};

/** External / proxied quota source snapshot (`UsageLimitSourceSnapshot`). */
export type T3UsageLimitSource = {
  id?: string;
  kind?: string;
  label?: string;
  checkedAt?: string;
  accounts?: { id?: string; driver?: string; plan?: string; usageLimits?: T3UsageLimits }[];
  quotaAccounts?: { id?: string; label?: string; windows?: T3UsageWindow[] }[];
};
/** The last good read of T3's config. */
export type T3Config = { settings: T3Settings; providers: T3Provider[] };
/** A model a new thread in a project can start on: as the brain gets it, and as T3 takes it. */
export type Offer = { model: CodingModel; instanceId: string; slug: string };

/** Place snapshots may share a catalog, even across a config refresh. */
function freezeModels(models: CodingModel[]): CodingModel[] {
  for (const model of models) Object.freeze(model);
  Object.freeze(models);
  return models;
}
const NO_MODELS = freezeModels([]);
const MANAGES = ["queue_resume", "queue_cancel", "queue_edit", "queue_send_now", "set_model", "rename", "pin", "unpin", "set_group", "unarchive", "fork", "move"] as const;
const isManage = (a: AnyAction): a is ManageAction => (MANAGES as readonly string[]).includes(a.kind);
const isGone = (t: { archivedAt?: string | null; deletedAt?: string | null } | null | undefined) => Boolean(t?.archivedAt || t?.deletedAt);
/** What T3 answers, or why it didn't without an address or a path. */
const plainly = <T>(asked: Promise<T>): Promise<T> => asked.catch((e) => { throw new Error(withoutPlaces(describe(e))); });
/** A T3 from before a call: nothing was done. */
const unknownCall = (e: unknown) => e instanceof RpcError && /unknown request tag/i.test(e.message);

/** Within one config, only the preferred instance and project provider switches affect offeredModels. */
const catalogChoice = (settings: T3Settings, id: string, first: string | null) =>
  JSON.stringify([first, settings.projectSettingsOverrides?.[id]?.providerInstances]);

/** Drivers whose instances T3 leaves off until they're switched on (contracts' `DEFAULT_DISABLED_PROVIDER_DRIVERS`). */
const OFF_UNTIL_SWITCHED_ON = new Set(["cursor", "grok", "fx", "kiro", "muse", "pi", "opencode", "antigravity"]);

const instanceOf = (model: unknown): string | null => {
  const id = model && typeof model === "object" ? (model as { instanceId?: unknown }).instanceId : undefined;
  return typeof id === "string" ? id : null;
};

/**
 * Whether T3 lets new threads in a project run on a provider instance, by T3's own rule (contracts'
 * `resolveProjectProviderInstanceEnabled`): the project's switch for it, else the instance's own, else on only for the
 * built-in `codex` and `claudeAgent`. T3 refuses a launch on one that's off ("Provider instance … is disabled for
 * project …"): a voice start in "No project" was refused three times, on the `codex` instance
 * its latest thread used, which T3's settings had switched off.
 */
export function instanceOn(settings: T3Settings, projectId: string, instanceId: string): boolean {
  const own = settings.projectSettingsOverrides?.[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (typeof own === "boolean") return own;
  const instances = settings.providerInstances ?? {};
  const instance = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  if (!instance) return instanceId === "codex" || instanceId === "claudeAgent";
  const config = instance.config && typeof instance.config === "object" && !Array.isArray(instance.config) ? (instance.config as { enabled?: unknown }).enabled : undefined;
  const configOn = typeof config === "boolean" ? config : undefined;
  if (instance.enabled === false || configOn === false) return false;
  return instance.enabled ?? configOn ?? !OFF_UNTIL_SWITCHED_ON.has(String(instance.driver));
}

/**
 * A model T3 hides from its pickers (and isn't one of the instance's custom models): T3 passes over a project default
 * on one, rather than "silently pick a model nobody chose" (shared's `resolveProjectSettings`, from T3 0.1.10 on).
 */
function hidden(settings: T3Settings, model: unknown): boolean {
  const instance = instanceOf(model);
  const slug = slugOf(model);
  if (instance === null || slug === null) return false;
  const hiddenModels = settings.providerModelPreferences?.[instance]?.hiddenModels;
  if (!Array.isArray(hiddenModels) || !hiddenModels.includes(slug)) return false;
  return !customModels(settings, instance).some((c) => c.slug === slug);
}

const slugOf = (model: unknown): string | null => {
  const slug = model && typeof model === "object" ? (model as { model?: unknown }).model : undefined;
  return typeof slug === "string" ? slug : null;
};

/** An instance's custom models in T3's settings, as T3 reads them (shared's `readCustomModelEntries`): trimmed, once each. */
function customModels(settings: T3Settings, instanceId: string): { slug: string; name: string }[] {
  const config = settings.providerInstances?.[instanceId]?.config;
  const list = config && typeof config === "object" ? (config as { customModels?: unknown }).customModels : undefined;
  const out: { slug: string; name: string }[] = [];
  for (const c of Array.isArray(list) ? list : []) {
    const entry = typeof c === "string" ? { slug: c } : c && typeof c === "object" ? c as { slug?: unknown; name?: unknown } : {};
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    if (slug && !out.some((m) => m.slug === slug)) out.push({ slug, name: (typeof entry.name === "string" && entry.name.trim()) || slug });
  }
  return out;
}

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
/** A list from T3's config, or none: what it gives is read inside the shell stream's handler, which mustn't throw. */
const list = <T>(v: T[] | undefined): T[] => Array.isArray(v) ? v : [];

/** Drivers whose every current model T3 lists to its agents; the others' catalogs can run to hundreds, so 8 of them. */
const FULL_CATALOG = new Set(["codex", "claudeAgent", "muse", "grok"]);
const LISTED_MODELS = 8;

/**
 * Whether T3's picker offers a provider instance's models to a new thread in a project where it's `on` (web's
 * `isProviderInstancePickerReady`): available, and ready, or warning while a sub-provider, an earlier check's models
 * or a confirmed sign-in still stands.
 */
function pickerReady(p: T3Provider, on: boolean): boolean {
  if (!on || p.availability === "unavailable") return false;
  const models = list(p.models);
  if (p.status === "ready") return true;
  const usable = new Set(list(p.subProviders).filter((s) => s?.unavailableReason === undefined).map((s) => s?.name));
  if (p.status === "warning" && models.some((m) => m.subProvider !== undefined && usable.has(m.subProvider))) return true;
  if (p.subProviders !== undefined) return false;
  if (p.modelsRetained === true) return true;
  return p.status === "warning" && p.installed === true && p.auth?.status === "authenticated" && models.length > 0;
}

/** Each driver's name in T3 (contracts' `PROVIDER_DISPLAY_NAMES`). */
const DRIVER_NAMES = new Map([["antigravity", "Antigravity"], ["codex", "Codex"], ["claudeAgent", "Claude"], ["claude", "Claude"], ["cursor", "Cursor"], ["grok", "Grok"],
  ["fx", "fx"], ["kiro", "Kiro"], ["muse", "Muse Code"], ["acpRegistry", "ACP Registry"], ["pi", "Pi"], ["opencode", "OpenCode"]]);

/** An id made readable as T3 does it (client-runtime's `humanizeSlug`): "claude-proxy" → "Claude Proxy". */
const humanize = (slug: string) => slug.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * What T3 calls a provider instance in its pickers (client-runtime's `resolveProviderInstanceDisplayName`), so the user
 * hears the name they see there: the name they gave it, unless that's just its driver's; else its id made readable, when
 * it isn't the driver's own instance ("Claude Proxy"); else the driver's name ("Claude", "Codex").
 */
export function providerLabel(p: Pick<T3Provider, "instanceId" | "driver" | "displayName">): string {
  const own = typeof p.displayName === "string" ? p.displayName.trim() : "";
  const driver = typeof p.driver === "string" ? p.driver : "";
  const kind = DRIVER_NAMES.get(driver) ?? humanize(driver);
  if (own && own !== kind) return own;
  if (p.instanceId !== driver && humanize(p.instanceId)) return humanize(p.instanceId);
  return own || kind;
}

const USAGE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WINDOW_KINDS = new Set<UsageWindow["kind"]>(["session", "weekly", "monthly", "other"]);
const SOURCE_STATUSES = new Set<UsageDedupeSource["status"]>(["ok", "missing", "partial", "failed"]);

const isUsageDay = (v: unknown): v is string => typeof v === "string" && USAGE_DAY_RE.test(v);
const nonNegInt = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
const finiteNum = (v: unknown): number => typeof v === "number" && Number.isFinite(v) ? v : 0;

function validZoneOrHost(tz: unknown): string {
  const tryZone = (candidate: unknown): string | null => {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    try { new Intl.DateTimeFormat("en-US", { timeZone: candidate.trim() }); return candidate.trim(); } catch { return null; }
  };
  return tryZone(tz) ?? tryZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "UTC";
}

/** Formats `now` as `YYYY-MM-DD` in `timeZone`. */
export function dayInZone(now: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback below */ }
  return now.toISOString().slice(0, 10);
}

/** Short opaque SHA-256 digest used to deduplicate local transcript directories and credentials without sending raw values. */
function hashKey(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);
}

function parseUsageWindows(raw: unknown): UsageWindow[] {
  if (!Array.isArray(raw)) return [];
  const out: UsageWindow[] = [];
  for (const w of raw as T3UsageWindow[]) {
    if (!w || typeof w !== "object") continue;
    const id = typeof w.id === "string" && w.id.trim() ? w.id.trim() : "";
    const label = typeof w.label === "string" && w.label.trim() ? w.label.trim() : id;
    if (!id || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
    const kind = typeof w.kind === "string" && WINDOW_KINDS.has(w.kind as UsageWindow["kind"]) ? (w.kind as UsageWindow["kind"]) : "other";
    const usedPercent = Math.min(100, Math.max(0, Math.round(w.usedPercent * 10) / 10));
    const resetsAt = typeof w.resetsAt === "string" && Number.isFinite(Date.parse(w.resetsAt)) ? w.resetsAt : undefined;
    const windowDurationMins = typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins) && w.windowDurationMins > 0 ? Math.round(w.windowDurationMins) : undefined;
    out.push({ id, kind, label, usedPercent, ...(resetsAt ? { resetsAt } : {}), ...(windowDurationMins ? { windowDurationMins } : {}) });
  }
  return out;
}

function limitAccountFrom(base: { provider: string; driver?: string; source?: string; plan?: string }, u: T3UsageLimits): UsageLimitAccount {
  const windows = parseUsageWindows(u.windows);
  const checkedAt = typeof u.checkedAt === "string" && Number.isFinite(Date.parse(u.checkedAt)) ? u.checkedAt : undefined;
  const accountKey = typeof u.credentialFingerprint === "string" && u.credentialFingerprint.trim()
    ? hashKey([base.driver ?? base.provider, u.credentialFingerprint.trim()])
    : undefined;
  const resetCredits = u.resetCredits && typeof u.resetCredits.availableCount === "number" && u.resetCredits.availableCount > 0
    ? {
        availableCount: Math.round(u.resetCredits.availableCount),
        ...(typeof u.resetCredits.nextExpiresAt === "string" && Number.isFinite(Date.parse(u.resetCredits.nextExpiresAt)) ? { nextExpiresAt: u.resetCredits.nextExpiresAt } : {}),
      }
    : undefined;
  const unavailable = u.unavailable && typeof u.unavailable.reason === "string"
    ? { reason: u.unavailable.reason, ...(typeof u.unavailable.message === "string" && u.unavailable.message.trim() ? { message: u.unavailable.message.trim() } : {}) }
    : undefined;
  return {
    provider: base.provider,
    ...(base.driver ? { driver: base.driver } : {}),
    ...(base.source ? { source: base.source } : {}),
    ...(base.plan ? { plan: base.plan } : {}),
    ...(accountKey ? { accountKey } : {}),
    ...(checkedAt ? { checkedAt } : {}),
    windows,
    ...(u.zeroSpendCap === true ? { zeroSpendCap: true } : {}),
    ...(resetCredits ? { resetCredits } : {}),
    ...(u.needsUsageAccess === true ? { needsUsageAccess: true } : {}),
    ...(unavailable ? { unavailable } : {}),
  };
}

/** Extracts privacy-safe quota / rate-limit accounts from T3's `providers` and `usageLimitSources` (no emails or raw credentials). */
export function limitsFromConfig(providers: readonly T3Provider[], sources: readonly T3UsageLimitSource[]): UsageLimitAccount[] {
  const out: UsageLimitAccount[] = [];
  for (const p of providers) {
    if (!p?.usageLimits || typeof p.usageLimits !== "object") continue;
    out.push(limitAccountFrom({ provider: providerLabel(p), driver: typeof p.driver === "string" ? p.driver : undefined }, p.usageLimits));
  }
  for (const s of sources) {
    if (!s || typeof s !== "object") continue;
    const sourceLabel = typeof s.label === "string" && s.label.trim() ? s.label.trim() : typeof s.id === "string" ? s.id.trim() : "Quota hub";
    for (const acc of Array.isArray(s.accounts) ? s.accounts : []) {
      if (!acc?.usageLimits) continue;
      const driver = typeof acc.driver === "string" ? acc.driver : undefined;
      const provider = (driver ? DRIVER_NAMES.get(driver) ?? humanize(driver) : "") || sourceLabel;
      const plan = typeof acc.plan === "string" && acc.plan.trim() ? acc.plan.trim() : undefined;
      out.push(limitAccountFrom({ provider, driver, source: sourceLabel, plan }, acc.usageLimits));
    }
    for (const qa of Array.isArray(s.quotaAccounts) ? s.quotaAccounts : []) {
      if (!qa || !Array.isArray(qa.windows)) continue;
      const provider = typeof qa.label === "string" && qa.label.trim() ? qa.label.trim() : sourceLabel;
      const checkedAt = typeof s.checkedAt === "string" && Number.isFinite(Date.parse(s.checkedAt)) ? s.checkedAt : undefined;
      out.push({ provider, source: sourceLabel, ...(checkedAt ? { checkedAt } : {}), windows: parseUsageWindows(qa.windows) });
    }
  }
  return out;
}

/** Sanitizes a T3 `server.getUsageSummary` response, hashing local paths into opaque dedupe keys. */
export function parseUsageSummary(raw: unknown): { buckets: UsageTokenBucket[]; sources: UsageDedupeSource[]; accessRequests: string[] } {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const buckets: UsageTokenBucket[] = [];
  for (const b of Array.isArray(obj.buckets) ? (obj.buckets as Record<string, unknown>[]) : []) {
    if (!b || typeof b !== "object") continue;
    const day = isUsageDay(b.day) ? b.day : "";
    const providerRaw = typeof b.provider === "string" ? b.provider.trim() : "";
    const model = typeof b.model === "string" ? b.model.trim() : "";
    if (!day || !providerRaw || !model) continue;
    const totals = b.totals && typeof b.totals === "object" ? (b.totals as Record<string, unknown>) : {};
    buckets.push({
      day,
      provider: DRIVER_NAMES.get(providerRaw) ?? humanize(providerRaw),
      model,
      uncachedInputTokens: nonNegInt(totals.uncachedInputTokens),
      cachedInputTokens: nonNegInt(totals.cachedInputTokens),
      cacheCreationTokens: nonNegInt(totals.cacheCreationTokens),
      outputTokens: nonNegInt(totals.outputTokens),
      reasoningTokens: nonNegInt(totals.reasoningTokens),
      costUsd: finiteNum(b.costUsd),
      cacheSavingsUsd: finiteNum(b.cacheSavingsUsd),
      sessions: nonNegInt(b.sessions),
    });
  }
  const sources: UsageDedupeSource[] = [];
  for (const s of Array.isArray(obj.sources) ? (obj.sources as Record<string, unknown>[]) : []) {
    if (!s || typeof s !== "object") continue;
    const fp = s.fingerprint && typeof s.fingerprint === "object" ? (s.fingerprint as Record<string, unknown>) : {};
    const providerRaw = typeof fp.provider === "string" ? fp.provider.trim() : "";
    if (!providerRaw) continue;
    const physical = typeof fp.physicalSourceId === "string" && fp.physicalSourceId.trim() ? fp.physicalSourceId.trim() : "";
    const key = physical
      ? hashKey(["phys", providerRaw, physical])
      : hashKey([providerRaw, String(fp.hostId ?? ""), String(fp.volumeId ?? ""), String(fp.resolvedHomePath ?? "")]);
    const status = typeof s.status === "string" && SOURCE_STATUSES.has(s.status as UsageDedupeSource["status"]) ? (s.status as UsageDedupeSource["status"]) : "ok";
    sources.push({
      key,
      provider: DRIVER_NAMES.get(providerRaw) ?? humanize(providerRaw),
      status,
      distinctSessions: nonNegInt(s.distinctSessions),
      ...(s.refreshing === true ? { refreshing: true } : {}),
    });
  }
  const accessRequests = [...new Set(
    (Array.isArray(obj.accessRequests) ? (obj.accessRequests as Record<string, unknown>[]) : [])
      .map((r) => {
        const key = typeof r?.driver === "string" ? r.driver : typeof r?.provider === "string" ? r.provider : "";
        return key ? (DRIVER_NAMES.get(key) ?? humanize(key)) : "";
      })
      .filter(Boolean),
  )];
  return { buckets, sources, accessRequests };
}

/**
 * The models a new thread in a project can start on, as T3's own picker offers them: on each provider instance T3 has
 * on for the project and ready, its models and the custom ones in its settings, less those hidden (unless custom),
 * legacy and needing a newer CLI, in the user's order; 8 of a large catalog's (T3's listing for its agents), and every
 * custom one. Each with its instance's label (`providerLabel`), since one model can be on several (Claude and a Claude
 * Proxy), and the user chooses which. The instance a start with no model would use (`preferred`) first, then drivers'
 * own instances (`claudeAgent`, not a `claude-proxy`), then the rest, each in T3's order; one per name within an
 * instance, which is what's said (compared as the brain does, `modelKey`). The order decides only which of a name comes
 * first, never what's listed, so every id listed is one a launch takes, whichever instance a default has moved to.
 */
export function offeredModels(projectId: string, config: T3Config, preferred: unknown): Offer[] {
  const { settings } = config;
  const first = instanceOf(preferred);
  const rank = (p: T3Provider) => p.instanceId === first ? 0 : p.instanceId === p.driver ? 1 : 2;
  // A stable sort: T3's order within each rank.
  const providers = list(config.providers).filter((p) => p && typeof p.instanceId === "string" && pickerReady(p, instanceOn(settings, projectId, p.instanceId)))
    .sort((a, b) => rank(a) - rank(b));
  const out: Offer[] = [];
  for (const p of providers) {
    const provider = providerLabel(p);
    const prefs = settings.providerModelPreferences?.[p.instanceId];
    const hiddenModels = new Set(strings(prefs?.hiddenModels));
    const order = new Map(strings(prefs?.modelOrder).map((slug, n) => [slug, n]));
    const stale = new Set(list(p.updateRequiredModels).map((m) => m?.slug));
    // T3's snapshot of the custom ones can lag a removal, so its picker reads them from the settings.
    const builtIn = list(p.models).filter((m) => m && !m.isCustom && typeof m.slug === "string" && typeof m.name === "string");
    const own = new Set(builtIn.map((m) => m.slug));
    const custom = p.driver === "antigravity" ? [] : customModels(settings, p.instanceId)
      .filter((m) => m.slug.length <= 256 && !own.has(m.slug)).map((m) => ({ ...m, isCustom: true, isLegacy: false }));
    const visible = [...builtIn, ...custom]
      .map((m, n) => ({ m, n }))
      .filter(({ m }) => m.isCustom || !hiddenModels.has(m.slug))
      .sort((a, b) => (order.get(a.m.slug) ?? Infinity) - (order.get(b.m.slug) ?? Infinity) || a.n - b.n)
      .map(({ m }) => m)
      .filter((m) => !m.isLegacy && !stale.has(m.slug));
    const shown = FULL_CATALOG.has(String(p.driver)) ? visible : visible.filter((m, n) => m.isCustom || n < LISTED_MODELS);
    const said = new Set<string>();
    for (const m of shown) {
      const id = `${p.instanceId}:${m.slug}`;
      // start_work takes a model of at most 200 characters.
      if (id.length > 200 || said.has(modelKey(m.name))) continue;
      said.add(modelKey(m.name));
      out.push({ model: { id, name: m.name.trim(), provider }, instanceId: p.instanceId, slug: m.slug });
    }
  }
  return out;
}

/**
 * The model a new thread in a project starts on, as T3 picks a new thread's default (shared's `resolveProjectSettings`):
 * the project's default, else the machine's, from T3's settings; never one on a provider instance T3 has switched off
 * for the project, nor a project default T3 hides. A project whose default T3 has as null ("automatic") has none, not
 * the machine's. Without T3's settings, the project's default as the shell gives it. Failing those, the model of the
 * project's most recently active thread that T3 still allows. (T3's switch to its fallback model when a provider's
 * usage runs out isn't followed: the provider's own limit then stops the run.)
 */
export function newThreadModel(projectId: string, project: Project | undefined, threads: Iterable<ShellThread>, settings: T3Settings | null): unknown {
  const allowed = (model: unknown) => {
    const instance = instanceOf(model);
    return !settings || instance === null || instanceOn(settings, projectId, instance);
  };
  let candidates: unknown[];
  if (!settings) candidates = [project?.defaultModelSelection];
  else {
    // Its entry in T3's settings, even null; else, until T3 folds them into its settings, the project's own field.
    const stored = settings.projectSettingsOverrides?.[projectId]?.defaultModelSelection;
    const own = stored !== undefined ? stored : settings.projectSettingsFolded ? undefined : (project?.defaultModelSelection ?? undefined);
    candidates = own === null ? [] : [own && !hidden(settings, own) ? own : undefined, settings.defaultModelSelection];
  }
  const chosen = candidates.find((model) => model && allowed(model));
  if (chosen) return chosen;
  let newestThread: ShellThread | null = null;
  for (const t of threads) {
    if (t.projectId !== projectId || !t.modelSelection || !allowed(t.modelSelection)) continue;
    // The old descending sort put the last of two equally recent threads first.
    if (!newestThread || t.updatedAt >= newestThread.updatedAt) newestThread = t;
  }
  return newestThread?.modelSelection ?? null;
}

/**
 * The end of a checkout's path, as a place's `folder` ("mono/nix" of /home/me/code/mono/nix): enough to tell two
 * projects of one name apart and to say it ("mono nix"), never the whole path. claude/adapter.ts has the same.
 */
export const folderOf = (root: string) => root.replace(/[/\\]+$/, "").split(/[/\\]/).filter((s) => s && !/^[A-Za-z]:$/.test(s)).slice(-2).join("/");

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const FINISHED = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

/** Background tasks that keep a T3 thread in Working: subagents and awaited commands, not daemons left running (`awaited: false`). */
export function awaitedBackgroundTasks(t: ShellThread): PendingBackgroundTask[] {
  return Array.isArray(t.pendingBackgroundTasks) ? t.pendingBackgroundTasks.filter((b) => b && b.awaited !== false) : [];
}

const hasAwaitedBackgroundTasks = (t: ShellThread): boolean =>
  Array.isArray(t.pendingBackgroundTasks) && t.pendingBackgroundTasks.some((b) => b && b.awaited !== false);

/** A short progress line when a thread's own run ended while background work (subagents, awaited commands, thread waits) still runs. */
export function backgroundProgress(t: ShellThread, threads: Map<string, ShellThread>, runningChildren: ShellThread[] = []): string | null {
  const tasks = awaitedBackgroundTasks(t);
  if (tasks.length) {
    const names = tasks
      .map((b) => b.description?.trim() || (b.childThreadId ? threads.get(b.childThreadId)?.title?.trim() : "") || "")
      .filter(Boolean)
      .slice(0, 3);
    if (tasks.length === 1) {
      const kind = tasks[0]!.kind === "subagent" ? "subagent" : tasks[0]!.kind === "command" ? "background command" : "background task";
      return names[0] ? `Waiting on ${kind}: ${names[0]}.` : `Waiting on a ${kind}.`;
    }
    const what = tasks.every((b) => b.kind === "subagent") ? "subagents" : "background tasks";
    return names.length ? `Waiting on ${tasks.length} ${what}: ${names.join("; ")}.` : `Waiting on ${tasks.length} ${what}.`;
  }
  if (t.blockedOnThreadWait) return "Waiting on another thread.";
  if (t.pendingBackgroundTasks === undefined && runningChildren.length) {
    const names = runningChildren.map((c) => c.title.trim()).filter(Boolean).slice(0, 3);
    if (runningChildren.length === 1) return names[0] ? `Waiting on subagent: ${names[0]}.` : "Waiting on a subagent.";
    return names.length ? `Waiting on ${runningChildren.length} subagents: ${names.join("; ")}.` : `Waiting on ${runningChildren.length} subagents.`;
  }
  return null;
}

export function mapStatus(t: ShellThread): ItemStatus {
  if (t.pendingRuntimeRequest) return "waiting";
  // `status` is the latest run's: one queued and cancelled while another still works would read as cancelled.
  // T3 also keeps a thread in Working while awaited background tasks (subagents, awaited commands) or a thread wait run.
  if (t.activityRunStatus || ACTIVE.has(t.status) || t.blockedOnThreadWait || hasAwaitedBackgroundTasks(t)) return "running";
  if (t.status === "interrupted" || t.status === "cancelled") return "cancelled";
  if (t.status === "completed" || t.status === "failed" || t.status === "idle") return t.status;
  return "idle";
}

/** T3's own rule (client-runtime's effective snooze): a question or a newer finished run wakes it. */
export function snoozedUntil(t: ShellThread, now: number): string | null {
  if (!t.snoozedUntil || Date.parse(t.snoozedUntil) <= now || t.pendingRuntimeRequest) return null;
  if (t.snoozedAt && t.latestRunCompletedAt && Date.parse(t.latestRunCompletedAt) > Date.parse(t.snoozedAt)) return null;
  return t.snoozedUntil;
}

/** What T3 shows for a project, when it's something to send: a symbol (`lucide`) isn't. */
function iconPick(p: Project): IconPick | undefined {
  const own = p.projectIcon;
  const text = own && textPick(own.emoji ?? own.text ?? own.monogramText ?? own.monogram);
  return text || (typeof p.faviconPath === "string" && p.faviconPath) || undefined;
}

export function toWorkItem(t: ShellThread, projects: Map<string, string>, now: number, hasRunningSubagent = false): WorkItem {
  const base = mapStatus(t);
  // Older T3 servers omit `pendingBackgroundTasks`; fall back to unsettled running subagent children only then.
  const status: ItemStatus = t.pendingBackgroundTasks === undefined && hasRunningSubagent && base !== "waiting" ? "running" : base;
  const moved = movedOf(t.handoff), pullRequests = pullRequestsOf(t.pullRequests);
  return {
    id: t.id,
    title: t.title,
    group: projects.get(t.projectId) ?? "unknown project",
    status,
    updatedAt: t.updatedAt,
    settled: t.settledAt != null && t.settledOverride !== "active",
    settledAt: t.settledAt ?? null,
    snoozedUntil: snoozedUntil(t, now),
    parentId: t.lineage?.relationshipToParent === "subagent" ? (t.lineage.parentThreadId ?? null) : null,
    pendingQuestion: Boolean(t.pendingRuntimeRequest),
    lastRunAt: t.latestRunCompletedAt ?? null,
    questionId: t.pendingRuntimeRequest?.id ?? null,
    // Only a question for the user is answered from 10 & 2; any other request (a permission) waits for them in T3 Code.
    ...(t.pendingRuntimeRequest ? { questionKind: t.pendingRuntimeRequest.kind === "user_input" ? "input" as const : "approval" as const } : {}),
    visitedAt: t.lastVisitedAt ?? null,
    wroteAt: t.latestUserAuthoredMessageAt ?? null,
    createdAt: t.createdAt ?? null,
    ...(moved ? { moved } : {}),
    ...(pullRequests ? { pullRequests } : {}),
    ...(t.pinnedAt ? { pinned: true as const } : {}),
  };
}

/**
 * Whether a person typed T3 message `m` (`WorkItem.typed`, the engine's stage 3.9, ported from spike/away-watch), by
 * what T3 records of it, never its words: the user's, typed in T3's web or desktop app (`creationSource: "web"`, at a
 * computer) or its phone app (`"mobile"`, which 10 & 2's own sends also say: theirs are `driver:` ids). T3 writes as the
 * user's what nobody typed too: a usage limit's "Continue where you left off." (`limit-resume:`, `creationSource:
 * "server"`), a question's answers relayed, a restart's continuation (`"server"`), a scheduled task's
 * (`scheduledTaskId`), another thread's or agent's (`senderThreadId`, `"mcp"`, `"provider"`), a notice, a workflow's
 * script, an idle compaction. A message that doesn't say where it came from isn't counted.
 */
export const personWrote = (m: any): boolean =>
  m?.role === "user" && m.createdBy === "user" && (m.creationSource === "web" || m.creationSource === "mobile") && !m.scheduledTaskId && !m.senderThreadId
  && !m.notification && !m.workflowScript && !m.idleCompaction && !/^(limit-resume|driver):/.test(String(m.id ?? ""));

/** What a person typed in a thread's messages (`personWrote`), oldest first: at a computer unless T3's phone app. */
export function personWrites(messages: any[]): Write[] {
  return newest(messages.filter(personWrote).flatMap((m) => {
    const at = m.createdAt ?? m.updatedAt;
    return typeof at === "string" && Number.isFinite(Date.parse(at)) ? [{ at, digest: digestOf(String(m.text ?? "")), desk: m.creationSource === "web" }] : [];
  }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)));
}

/**
 * A thread first seen with T3's last user write older than this is taken as it is, unread: Away lasts at most 72 hours
 * and news is kept a day, so nothing reads a write older than that. Newer, the thread is read for who wrote.
 */
export const WROTE_CHECK_MS = 73 * 3_600_000;

/** Which reply a message is: its run's end, or (for a message outside any run) when it was last written. */
function replyRef(m: any, runs: any[], messages: any[]): ReplyRef | null {
  const run = m.runId ? runs.find((r) => r.id === m.runId) : null;
  const at = run?.completedAt ?? m.updatedAt ?? m.createdAt;
  return m.id && at ? { runId: m.runId ?? null, messageId: m.id, at, ...(startedBy(run, messages)?.createdBy === "agent" ? { byAgent: true as const } : {}) } : null;
}

/**
 * The message that started a run: the user's, or, when a background task the agent left running finishes, the note T3
 * writes as the agent's own to wake it.
 */
const startedBy = (run: any, messages: any[]) =>
  run ? (run.userMessageId && messages.find((m) => m.id === run.userMessageId)) || messages.find((m) => m.runId === run.id && m.role === "user") : undefined;

/**
 * The user's first message in a thread's projection: the oldest one of theirs with words, never a note the agent wrote
 * itself (`createdBy` "agent", as `startedBy` finds) or the system's, nor a workflow's script.
 */
function firstMessage(p: any): any {
  const own = (p.messages ?? []).filter((m: any) => m.role === "user" && (m.createdBy ?? "user") === "user" && !m.workflowScript && m.text?.trim() && m.createdAt);
  return own.reduce((first: any, m: any) => (!first || Date.parse(m.createdAt) < Date.parse(first.createdAt) ? m : first), null);
}

/** How many threads' whole histories are kept (`T3Adapter.history`): a long thread's is megabytes to read. */
const HISTORIES = 16;
/** How long a whole read that failed isn't tried again: meanwhile the window's replies are given straight away. */
const HISTORY_RETRY_MS = 60_000;
/**
 * The most a thread's replies may come to (as JSON), oldest dropped first: the link carries a message of at most 8 MB
 * (`MAX_FRAME`), and a long thread's every reply and prompt can come to more.
 */
const REPLIES_BYTES = 4 << 20;

/** T3 names a thread that arrived from another computer so. */
const isMoved = (id: unknown) => typeof id === "string" && id.startsWith("thread:import:");

/** Every finished run's reply in a thread's projection, newest first. */
export function pastReplies(p: any): PastReply[] {
  const messages: any[] = p.messages ?? [];
  // Looked up by run and by id, not searched for each run: a long thread has thousands of both.
  const byRun = Map.groupBy(messages, (m) => m.runId), byId = Map.groupBy(messages, (m) => m.id);
  const out: PastReply[] = [];
  // A run the user rolled back isn't in T3's thread any more (its window leaves it out), though the whole snapshot keeps it.
  for (const run of (p.runs ?? []).filter((r: any) => FINISHED.has(r.status) && r.status !== "rolled_back")) {
    const own = byRun.get(run.id) ?? [];
    const last = own.findLast((m) => m.role === "assistant" && !m.streaming && m.text?.trim());
    // The run's own messages, and the one it names as its start, which may be filed under another run or none.
    const near = run.userMessageId ? [...(byId.get(run.userMessageId) ?? []), ...own] : own;
    const ref = last ? replyRef(last, [run], near) : null;
    if (!ref) continue;
    // The agent's own note isn't anything the user asked: not read as what they asked, nor matched as their words.
    out.push({ ...ref, text: last.text, prompt: ref.byAgent ? null : startedBy(run, near)?.text?.trim() || null });
  }
  // One that moved here from another computer brings its words but no runs: each reply is the last before the next ask.
  if (isMoved(p.thread?.id)) {
    let asked: any = null, last: any = null;
    const add = () => { const ref = last && replyRef(last, [], []), byAgent = asked?.createdBy === "agent"; if (ref) out.push({ ...ref, ...(byAgent ? { byAgent } : {}), text: last.text, prompt: byAgent ? null : asked?.text?.trim() || null }); last = null; };
    for (const m of messages) {
      if (m.runId) continue;
      if (m.role === "user") { add(); asked = m; }
      else if (m.role === "assistant" && !m.streaming && m.text?.trim()) last = m;
    }
    add();
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** What a change has to touch before the briefing cares (updatedAt and item counts churn constantly). */
function digestKey(t: ShellThread, now: number, hasRunningSubagent = false): string {
  const base = mapStatus(t);
  const status: ItemStatus = t.pendingBackgroundTasks === undefined && hasRunningSubagent && base !== "waiting" ? "running" : base;
  const settled = t.settledAt != null && t.settledOverride !== "active";
  return JSON.stringify([status, settled, snoozedUntil(t, now), t.pendingRuntimeRequest?.id, t.pendingRuntimeRequest?.kind,
    t.title, t.latestRunCompletedAt, t.lastVisitedAt, t.projectId, t.lineage?.relationshipToParent === "subagent" ? t.lineage.parentThreadId : null,
    // A move and pull requests, as its row says them. Left out when there's none, so a key is as it was.
    ...(t.handoff || t.pullRequests?.length ? [movedOf(t.handoff), pullRequestsOf(t.pullRequests)] : [])]);
}

type Question = { id: string; options?: { label: string; value?: string }[]; allowCustomAnswer?: boolean };

const plain = (s: string) => s.replace(/\([^)]*\)/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * A follow-up as the answer to every question a thread asked at once: the option it names ("Laptop", for "Laptop
 * (Recommended)"), or else the message itself, which the agent reads in full each time. A question that takes only
 * its options and isn't given one is the user's to answer.
 */
export function answersFor(questions: Question[], message: string): Record<string, string> | { error: string } {
  if (questions.length === 0) return { error: "Couldn't find the question the thread is asking, so nothing was sent." };
  const answers: Record<string, string> = {};
  for (const q of questions) {
    // An option's own label first (a tap sends one), so "Deploy (later)" isn't taken for "Deploy", which reads the same
    // once the parenthetical is dropped.
    const option = q.options?.find((o) => o.label === message.trim())
      ?? q.options?.find((o) => plain(o.label) === plain(message) || (o.value !== undefined && plain(o.value) === plain(message)));
    if (option) answers[q.id] = option.value ?? option.label;
    else if (q.allowCustomAnswer === false) return { error: `The thread's question takes one of its options: ${(q.options ?? []).map((o) => o.label).join(" / ")}. Nothing was sent.` };
    else answers[q.id] = message;
  }
  return answers;
}

/**
 * Whether a message can join the thread's run without costing it anything, by what its provider says of itself (as T3's
 * own unattended sends decide, `unattendedSteerAllowed`): it steers, and doesn't cancel running tools to do so (Copilot
 * and Cursor do). Anything else, or anything unknown, queues:
 * - a run with a question or a permission open: T3 may take words sent then as declining it;
 * - one that's starting or compacting, unless a steer leaves the compaction alone (T3's `compactionBlocksSteering`);
 * - one with a message queued already, which a steer would overtake (pingdotgg/t3code#65733);
 * - Antigravity's: a steer it refuses fails the whole turn (pingdotgg/t3code#52877, open on 29 December 2026).
 */
export function takesSteer(p: any): boolean {
  const runs = list<any>(p?.runs);
  const run = runs.findLast((r) => ACTIVE.has(r?.status));
  if (run?.status !== "running" || runs.some((r) => r?.status === "queued")) return false;
  if (list<any>(p.runtimeRequests).some((r) => r?.status === "pending")) return false;
  const thread = list<any>(p.providerThreads).find((t) => t?.id === run.providerThreadId);
  const session = list<any>(p.providerSessions).find((s) => s?.id === thread?.providerSessionId);
  const turns = session?.capabilities?.turns;
  if (turns?.supportsActiveSteering !== true || turns.activeSteeringInterruptsTools === true || thread.driver === "antigravity") return false;
  return turns.activeSteeringDuringCompaction === true
    || !list<any>(p.turnItems).some((i) => i?.type === "compaction" && i.runId === run.id && i.status === "running");
}

/**
 * `steer`: the run takes a message now (`takesSteer`). T3 then decides again under the thread's lock (`deliveryIntent`
 * "auto"): it queues the message if the run has ended, been stopped or can't take it, and never restarts one that steers.
 */
export function toCommand(action: Action, commandId: string, attachments: readonly Uploaded[] = [], steer = false): Record<string, unknown> {
  switch (action.kind) {
    case "settle":
      return { type: "thread.settle", commandId, threadId: action.itemId };
    case "archive":
      return { type: "thread.archive", commandId, threadId: action.itemId };
    case "snooze":
      return { type: "thread.snooze", commandId, threadId: action.itemId, snoozedUntil: action.until };
    case "unsnooze":
      return { type: "thread.unsnooze", commandId, threadId: action.itemId, reason: "user" };
    case "unsettle":
      return { type: "thread.unsettle", commandId, threadId: action.itemId, reason: "user" };
    case "follow_up":
      // Starts a run on an idle thread; joins a busy one's run or queues behind it, never interrupting it.
      return {
        type: "message.dispatch",
        commandId,
        threadId: action.itemId,
        messageId: `driver:${commandId}`,
        text: action.message,
        attachments,
        createdBy: "user",
        creationSource: "mobile",
        ...(steer ? { deliveryIntent: "auto" } : {}),
        dispatchMode: { type: "queue_after_active" },
      };
    case "start_work":
      throw new Error("start_work is launched, not dispatched");
    case "stop":
      throw new Error("stop is interrupted, not dispatched via toCommand");
  }
}

/**
 * A short seed title from a prompt, as T3's own clients make one: the first line of the user's words (not a line saying
 * it was dictated, nor a quoted one), cut at a word to about 50 characters. brain/src/adapter.ts `titleFrom` is the same.
 */
export function titleFrom(message: string): string {
  const line = message.split("\n").map((l) => l.trim()).find((l) => l && !/^\(.*\)$/.test(l) && !l.startsWith(">")) ?? "";
  const words = line.replace(/\s+/g, " ");
  if (words.length <= 50) return words.replace(/[\s.,;:]+$/, "") || "New thread";
  const cut = words.slice(0, 50);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 25)).replace(/[\s.,;:]+$/, "")}…`;
}

/**
 * A launch, built in code from the profile: the project's own id, a fresh worktree or its own checkout (never a path),
 * and the files that go with it (`attachments`), which T3 takes only with the new thread's id given. With no title, T3 names the thread from its first message (`generateTitle`), showing a seed made from
 * it until then: T3 needs a title either way. A worktree starts from `base` (`worktreeStart`): a branch, which T3 fetches from origin first, or
 * "HEAD", the checkout's current commit; null runs it in the project's folder. The same `commandId` returns the same
 * thread (T3 keeps launch receipts).
 */
export function toLaunch(action: Extract<Action, { kind: "start_work" }>, commandId: string, modelSelection: unknown, base: string | null = "HEAD", attachments: readonly Uploaded[] = []): Record<string, unknown> {
  const p: LaunchProfile = action.profile;
  return {
    commandId,
    ...(attachments.length ? { threadId: threadFor(commandId) } : {}),
    creationSource: "mobile",
    projectId: action.placeId,
    title: action.title ?? titleFrom(action.message),
    generateTitle: !action.title,
    modelSelection,
    runtimeMode: p.runtimeMode,
    interactionMode: p.interactionMode,
    workspaceStrategy: p.workspace === "root" || base === null ? { type: "root" }
      : base === "HEAD" ? { type: "worktree", baseRef: "HEAD" } : { type: "worktree", baseRef: base, startFromOrigin: true },
    initialMessage: { text: action.message, attachments },
  };
}

/** The id of the thread `commandId` starts, when T3 has to be given one: the same command always gives the same. */
function threadFor(commandId: string): string {
  const h = createHash("sha256").update(`switchyard:thread:${commandId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Where T3's server listens when it hasn't said otherwise. */
export const T3_DEFAULT_ORIGIN = "http://127.0.0.1:3773";

const alive = (pid: unknown) => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** The origin T3's server wrote down once it was listening (`userdata/server-runtime.json`), while that server lives. */
function runningOrigin(home: string): string | null {
  try {
    const state = JSON.parse(readFileSync(join(home, "userdata", "server-runtime.json"), "utf8")) as { origin?: unknown; pid?: unknown };
    if (typeof state.origin === "string" && /^https?:$/.test(new URL(state.origin).protocol) && alive(state.pid)) return state.origin;
  } catch { /* none yet, or not T3's */ }
  return null;
}

/**
 * Where this computer's T3 server is: the origin it wrote down when it started, as T3's own CLI finds it. T3 takes the
 * next free port when another program has 3773, so that file is where it is. One left by a server that has stopped
 * counts as none: then T3's default.
 */
export const t3Origin = (home: string = t3Home()): string => runningOrigin(home) ?? T3_DEFAULT_ORIGIN;

/**
 * Whether T3's server is on its way up: it holds SQLite's lock on `userdata/server-owner.sqlite` from its first moments
 * until it ends, however it ends, and writes its origin down only once it's listening (12 s later with a large
 * account). Looked at as T3's own CLI does, reading only. False: nobody holds it, so T3 is closed. Null: can't tell (a
 * T3 from before the lock, or one that's up).
 */
export function t3Starting(home: string = t3Home()): boolean | null {
  if (runningOrigin(home)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath(join(home, "userdata", "server-owner.sqlite")), { readOnly: true, timeout: 0 });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (e) {
    return (e as { errcode?: number }).errcode === 5 ? true : null; // SQLITE_BUSY
  } finally { db?.close(); }
}

/** Whether `origin` is this computer: only here does a refused connection cost nothing and mean T3 isn't listening. */
const loopback = (origin: string) => URL.canParse(origin) && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(origin).hostname);

/** Whether nothing was listening: `fetch` has the socket's own error as its cause. */
const wasRefused = (e: unknown) => (((e as Error).cause ?? e) as NodeJS.ErrnoException).code === "ECONNREFUSED";

/**
 * How long one request waits for T3's threads, from having its session. Each further 40 s has to bring ONCE_BYTES more
 * of them: 5000 threads (6 MB) load at 200 kbit/s, and a T3 that only answers pings doesn't hold the caller.
 */
export const ONCE_MS = 40_000;
/** How long T3 may take over one thread, or to go on from there, before it's asked for its whole list. */
const ONE_MS = 2000;
/** T3s asked for the list at once, by address, and until when: one that refused, or answered otherwise, as long as this process runs. */
const listOnly = new Map<string, number>();
/** One that only took too long may just have been busy, so it's tried again after this. */
const SLOW_MS = 10 * 60_000;
const ONCE_BYTES = 1_000_000;
/** How often one request looks for a T3 that's starting or restarting. */
const ONCE_RETRY_MS = 250;
/** How long it looks for one that seems closed: a T3 just launched needs a moment before it takes its lock (0.2 s to load). */
const CLOSED_GRACE_MS = 1000;
/** How long when nothing says which: it dropped the connection, isn't ready, or is a T3 without the lock. */
const GRACE_MS = 3000;
/** A T3 closed for this many tries, a second apart (5 minutes: longer than a restart), is then looked for every 10 s. */
const REFUSED_TRIES = 300;

type Options = {
  /** T3's address ($T3_URL); without it, where T3 says it is (`t3Origin`), read again at each connect. */
  baseUrl?: string;
  /** T3's folder, where it says its address (`t3Home()`); tests swap in their own. */
  t3Home?: string;
  cli: Cli;
  label: string;
  log: (msg: string) => void;
  /** A project is visible only while its root passes this check. */
  visible?: (root: string, check?: ProjectCheck) => boolean;
  /** Clock for effective snoozes and the recent-write window. */
  now?: () => number;
  /** Where new worktrees start (the policy's `worktreeBase`); "HEAD" when unset. */
  worktreeBase?: string;
  /**
   * The connector's policy, as it applies to T3 Code: the machine's, narrowed by `agents.t3` (its actions, answering,
   * steering a running thread, its ceiling). Unset only in tests that don't need it: Local checks the machine's own.
   */
  policy?: Policy;
  /** T3 refused the connector's session: T3 Code alone stops until the connector restarts; nothing else does. */
  onRevoked?: () => void;
  /** With `onceMs`: the one thread the request reads or writes to, asked for by itself where T3 can (`subscribeOne`). */
  only?: string;
  /** Started for one request (`ONCE_MS`): `start` fails once T3 is closed or this passes, and nothing reconnects after it. */
  onceMs?: number;
  /** With `onceMs`, and only to list or read: with T3 closed, its threads come from its own database (closed.ts). */
  whileClosed?: boolean;
  /** `release`, where there is one, takes the session back at `close` for another call to use (kept.ts), not to be revoked. */
  auth?: { issue(): Promise<T3Session>; revoke(sessionId: string): Promise<void>; release?(sessionId: string): Promise<void> };
  /** The bytes of a file sent with a message (contract.ts `Attachment`). Without it, T3 Code takes none from here. */
  attachment?: (id: string) => Promise<Uint8Array | null>;
  /** Commands that wait: what's held here changed (status.json). */
  onHolds?: (held: HeldSummary[]) => void;
};

/**
 * Tests passed or failed (docs/launch/engine.md §11 stage 3.10; spike/run-receipts): what run `runId` ran of its checks,
 * from its projection's turn items in order: each `command_execution` that's a check (`checksIn`), with its exit, and
 * each `file_change`. T3 gives an exit code for some agents' commands; for others (Claude's) only the item's status,
 * `failed` for a refused command too, and on the wire never the output, only `outputIndicatesFailure` (a non-zero exit
 * code, or output saying "Exit code 1"), so a failure counts only with that. A check piped on (`npm test | tail`) goes by
 * its runner's summary in its output (`verdict`, read with `getTurnItem`). A check whose clean exit only its status tells
 * (`byStatus`) counts once its output has been read and it wasn't left in the background (`verdict` true; false, a
 * failure, when its output says a test failed). Only the kind, the result and the label are kept.
 */
function runSteps(items: any[], runId: string, parse: (input: string) => Ran | null, verdict: (item: any) => boolean | null): Step[] {
  const steps: Step[] = [];
  for (const i of items.filter((i) => i?.runId === runId).sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))) {
    if (i.type === "file_change" && i.status === "completed") steps.push("edit");
    if (i.type !== "command_execution" || typeof i.input !== "string") continue;
    const ran = parse(i.input);
    if (!ran) continue;
    const failed = typeof i.exitCode === "number" ? i.exitCode !== 0 : i.outputIndicatesFailure === true;
    let ok = i.status === "completed" && !failed ? true : i.status === "failed" && failed ? false : null;
    // Its status alone: a pass once its output was read and says it ran in the foreground, a failure if it says one failed.
    if (byStatus(i, ran)) ok = verdict(i);
    steps.push(...stepsOf(ran, ok, verdict(i)));
  }
  return steps;
}

/**
 * A check whose clean exit only its status would tell: `completed`, no exit code, nothing saying it failed, and its
 * line's exit its own (or `cleanPasses`). Claude's commands through T3 have no exit code, and one Claude ran in the
 * background is `completed` the moment it launches, so its output is read first.
 */
const byStatus = (i: any, ran: Ran) => i.status === "completed" && typeof i.exitCode !== "number" && i.outputIndicatesFailure !== true && (ran.exit || ran.cleanPasses);
/** What Claude Code's output says for a command it ran in the background, or moved there at its timeout. */
const BACKGROUND = /^(?:Command running in background with ID|Command did not complete within .{0,40}moved to the background)/i;

/**
 * What a check's output, read once, tells and is kept of it: for one whose clean exit only its status tells
 * (`byStatus`), null if it was left in the background or says no test ran (`noneRan`), false if its output says a test
 * failed, else true; for one whose exit isn't its own, what its output says (`verdictOf`); for one that failed after a
 * command that could have stopped it (`gated`), false too when its output shows it ran (`gateFailed`). The output
 * itself is dropped.
 */
export function outputVerdict(i: any, own: OwnChecks, output: string): boolean | null {
  const ran = checksIn(i.input, own)!;
  const said = verdictOf(output, ran.found[0].kind, ran.several);
  if (!byStatus(i, ran)) return said ?? (ran.gated && i.status === "failed" && gateFailed(ran, output) ? false : null);
  return BACKGROUND.test(output.trimStart()) ? null : said === false ? false : ran.found[0].kind === "test" && noneRan(output) ? null : true;
}

/**
 * The checks in run `runId` whose output `getTurnItem` is asked for (`outputVerdict`): one whose clean exit only its
 * status tells, one whose exit isn't its own, so only its output's summary can tell (not one whose clean exit already
 * says it passed, `npm test && git commit` with an exit code 0, `cleanPasses`), and one that failed after a command that
 * could have stopped it (`gated`: `cd no-such && npm test`), whose failure is its own only as its output tells.
 */
const outputChecks = (items: any[], runId: string, parse: (input: string) => Ran | null) =>
  items.filter((i) => {
    if (i?.runId !== runId || i.type !== "command_execution" || typeof i.input !== "string" || !["completed", "failed"].includes(i.status)) return false;
    const ran = parse(i.input);
    return !!ran && (byStatus(i, ran) || (!ran.exit && !(ran.cleanPasses && i.status === "completed" && !i.outputIndicatesFailure && (i.exitCode ?? 0) === 0))
      || (!!ran.gated && i.status === "failed"));
  });

/** One page of a thread's turn items, and the cursor to the page before it. */
export type Page = { items: any[]; cursor: string | null };
/** How many checks' outputs are asked for at once: each is a round trip, and a long run has dozens. */
const CHECKS_AT_ONCE = 8;
/** How many of T3's history pages (75 items each) a run's receipts read back at most: about 3,000 items. */
export const HISTORY_PAGES = 40;

/**
 * Run `runId`'s turn items, all of them. T3's projection holds only a thread's newest turn items (77), so a long run's
 * earlier checks aren't in it. When the window starts inside the run, or before it, the older items are read a page at a
 * time (`page`: null for the first, T3's own bounded window with its cursor) until an older item that isn't the run's
 * shows its start, what was read meets `known` (the run's items from its start, read whole before: the review of 45ec9eccdf6f,
 * F2, so a run still going is read on from them, and a failure that left the window still counts), T3 has no more, or
 * `HISTORY_PAGES` pages. `whole`: the run's start was reached; `failed`: a page couldn't be read (so it's worth trying
 * again; a run longer than the pages read is neither, and stays as read).
 */
export async function runItems(window: any[], runId: string, page: (cursor: string | null) => Promise<Page | null>, known?: any[]): Promise<{ items: any[]; whole: boolean; failed?: true }> {
  const seen = new Map<string, any>();
  const add = (items: any[]) => { for (const i of items) if (i && typeof i.id === "string" && !seen.has(i.id)) seen.set(i.id, i); };
  add(window);
  const started = () => {
    const sorted = [...seen.values()].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    return sorted.findIndex((i) => i.runId === runId) > 0;
  };
  const ids = new Set((known ?? []).map((i) => i?.id));
  const met = () => [...seen.keys()].some((id) => ids.has(id));
  // What's read now first: an item read again is as it is now.
  const whole = () => (add(known ?? []), { items: [...seen.values()], whole: true });
  if (started() || met()) return whole();
  let cursor: string | null | undefined;
  for (let n = 0; n <= HISTORY_PAGES; n++) {
    const got = await page(n === 0 ? null : cursor!);
    if (!got) return { items: [...seen.values()], whole: false, failed: true };
    add(got.items);
    if (started() || met() || !got.cursor) return whole();
    cursor = got.cursor;
  }
  return { items: [...seen.values()], whole: false };
}
/** What `runSteps`, `outputChecks` and `runItems` read of a turn item: kept of a run read whole, nothing else. */
const keptOf = (i: any) => ({ id: i.id, runId: i.runId, ordinal: i.ordinal, type: i.type, status: i.status, input: i.input, exitCode: i.exitCode, outputIndicatesFailure: i.outputIndicatesFailure });

type SavedRun = { items: ReturnType<typeof keptOf>[]; rules?: string; parsed: Map<string, Ran | null> };
type CheckReader = (own: OwnChecks) => (line: string) => Ran | null;

/** Both output selection and receipts parse the same commands. Reuse just that work, including
 * negative matches. Each snapshot keeps only its own lines. Status, edits, order and verdicts
 * still come from the items. A rule change between passes invalidates the first pass too. */
function readChecks(current: SavedRun, previous?: SavedRun): CheckReader {
  return (own) => {
    const rules = JSON.stringify(own);
    if (current.rules !== rules) {
      current.rules = rules;
      current.parsed.clear();
    }
    const prior = previous?.rules === rules ? previous.parsed : undefined;
    return (line) => {
      const known = current.parsed.get(line);
      if (known !== undefined) return known;
      const old = prior?.get(line);
      const ran = old === undefined ? checksIn(line, own) : old;
      current.parsed.set(line, ran);
      return ran;
    };
  };
}

export class T3Adapter implements Adapter {
  readonly name = "t3";
  /** It reads its threads' test runs (`Report.checks`, stage 3.10). */
  readonly readsChecks = true;
  readonly actions = ["follow_up", "settle", "snooze", "archive", "start_work", "unsnooze", "unsettle", "stop"] as const;
  readonly manages = MANAGES;

  private readonly opts: Options;
  private session: T3Session | null = null;
  private client: RpcClient | null = null;
  private stopStream: (() => void) | null = null;
  private stopSettings?: () => void;
  private retrySettings?: NodeJS.Timeout;
  private groupsEnabled = false;
  private readonly threads = new Map<string, ShellThread>();
  /** A project's newest visible activity and model candidates. Only losing its latest time needs a rescan. */
  private readonly byProject = new Map<string, { threads: Map<string, ShellThread>; live: number; activeAt?: string | null }>();
  /** Only threads with a question or work in progress can have a follow-up refused by T3's policy. */
  private readonly busy = new Set<string>();
  /** Unsettled running subagents, for servers that omit pendingBackgroundTasks. */
  private readonly activeSubagents = new Set<string>();
  /** A child may gain or lose its parentId without an event of its own. */
  private readonly children = new Map<string, Set<string>>();
  /** Only the adapter edits the index. Published arrays and their rows are immutable snapshots. */
  private listed?: {
    items: WorkItem[]; byId: Map<string, WorkItem>; visible: Set<string>; dirty: Set<string>;
    snoozes: Map<string, number>; membership: Map<string, boolean>; iconRoots: Set<string>; at: number;
  };
  private readonly projects = new Map<string, string>();
  /** What T3 shows for each project, by its root. */
  private readonly picks = new Map<string, IconPick>();
  private readonly projectInfo = new Map<string, Project>();
  /** Launches waiting for their thread to reach the shell stream. */
  private readonly arrivals = new Map<string, () => void>();
  private readonly keys = new Map<string, string>();
  /** Stage 3.10: a piped check's verdict from its runner's summary, by turn item (never its output). */
  private readonly verdicts = new Map<string, boolean | null>();
  /**
   * Stage 3.10: a finished run's checks once read, by thread and run: a finished run doesn't change. `unread`: read only
   * in part (longer than the pages read), so it never will be whole.
   */
  private readonly receipted = new Map<string, { checks: Checks | undefined; unread: boolean }>();
  /**
   * A run's items from its start, as last read whole (`keptOf`), by thread and run: a run still going is read on from
   * them (`runItems`), so what left the projection's window still counts (the review of 45ec9eccdf6f, F2).
   */
  private readonly runsRead = new Map<string, SavedRun>();
  /** Each thread's test runs across its runs (`Tested`): T3 Code's connector has no store, so in memory. */
  private readonly tested = new Tested();
  private readonly exposed = new Set<string>();
  private readonly listeners = new Set<(ids: string[], urgent: boolean) => void>();
  private ready: Promise<void>;
  private markReady!: () => void;
  private failReady!: (e: Error) => void;
  /** T3 isn't there now, or not in time: what `start` ends on when the threads don't come first. */
  private readonly absent: Promise<void>;
  private away!: () => void;
  private closed = false;
  /** The first thread list has arrived. */
  private loaded = false;
  private live = false;
  /** The threads are a closed T3's, read from its database (`Options.whileClosed`). */
  private shut = false;
  /** Someone revoked the connector's T3 session: stop, and don't mint a replacement until restart. */
  private revoked = false;
  private authCheck: NodeJS.Timeout | null = null;
  private configCheck: NodeJS.Timeout | null = null;
  /** T3's config as last read, and from it the models each project offers (`offeredModels`). */
  private config: T3Config | null = null;
  private catalogs = new Map<string, CodingModel[]>();
  private readonly choices = new Map<string, CodingModel[]>();
  private readonly placesByProject = new WeakMap<Project, Place>();
  /** Each project's first-listed instance at the last `recatalog`: a thread used on another moves it (`followNewest`). */
  private firsts = new Map<string, string | null>();
  /** A read of T3's config away from a launch failed, and said so in the log; said again once one works. */
  private configFailing = false;
  private retryMs = 1000;
  /** One request's limit (`onceMs`), running until the threads arrive, and since when T3 has shown no sign of starting. */
  private limit?: AbortSignal;
  private deadline?: NodeJS.Timeout;
  private failingAt?: number;
  /** The server tracks visits: its shell rows carry `lastVisitedAt`. */
  private visits = false;
  /** Long threads' finished replies, read whole (`history`), and the run end they were read after. */
  private readonly histories = new Map<string, { key: string; replies: Promise<PastReply[]>; retryAt?: number }>();
  /** A session being issued, which every caller of `token` then waits for. */
  private renewing: Promise<string> | null = null;
  /**
   * Per thread, what a person typed in it (`personWrites`), read for T3's `latestUserAuthoredMessageAt` as it was then
   * (`raw`). Until it's been read, none: a thread is read only when that moves, one at a time.
   */
  private readonly wrote = new Map<string, { raw: string | null; writes: Write[] }>();
  private readonly reading = new Set<string>();
  private reads: Promise<void> = Promise.resolve();
  /** Where T3 is, as of the last connect. */
  private base: string;

  private readonly auth: NonNullable<Options["auth"]>;
  /**
   * Commands that wait (gate.ts): commands of T3's Claude threads held by Claude Code's PreToolUse hook (the Claude
   * adapter's socket hands them here: `claimGate`), by thread; and which T3 thread each Claude session is.
   */
  private readonly gates: Gates;
  private readonly claudeSessions = new Map<string, string>();

  constructor(opts: Options) {
    this.opts = opts;
    this.gates = new Gates({ log: (m) => opts.log(`t3: ${m}`), changed: (id) => {
      this.listed?.dirty.add(id);
      opts.onHolds?.(this.gates.summary());
      this.emit([id], this.gates.has(id));
    } });
    this.base = opts.baseUrl ?? T3_DEFAULT_ORIGIN;
    this.auth = opts.auth ?? {
      issue: () => issueSession({ cli: opts.cli, label: opts.label, ttl: "24h", scopes: CONNECTOR_SCOPES }),
      revoke: (id) => revokeSession(opts.cli, id),
    };
    this.ready = new Promise((resolve, reject) => {
      this.markReady = resolve;
      this.failReady = reject;
    });
    this.ready.catch(() => {}); // start() reports it
    this.absent = new Promise((resolve) => { this.away = resolve; });
  }

  /**
   * Ends once the threads are here or T3 is found not to be, as Codex's does: a host's other agents don't wait for T3 to
   * be opened. It goes on connecting by itself, `isLoaded` false until then, and listeners hear when the threads come.
   * One request has nothing after `start`, so there it waits for a T3 that's starting (`onceMs`).
   */
  async start(): Promise<void> {
    if (this.opts.whileClosed && this.loadClosed()) return;
    const loaded = this.connect().then(() => this.ready);
    if (this.opts.onceMs === undefined) this.deadline = setTimeout(this.away, START_MS);
    try { await (this.opts.onceMs === undefined ? Promise.race([loaded, this.absent]) : loaded); }
    finally { clearTimeout(this.deadline); }
    if (this.closed) return;
    // Revoking a T3 session doesn't close an open socket (spike finding), so check it ourselves.
    this.authCheck = setInterval(() => void this.checkAuth(), 5 * 60_000);
    this.authCheck.unref();
    // What T3 offers changes in its own settings (and as its providers check in), which send nothing down the shell.
    this.configCheck = setInterval(() => void this.refreshConfig(), CONFIG_MS);
    this.configCheck.unref();
  }

  private readonly t3Closed = () => t3Starting(this.opts.t3Home) === false;

  /** Whether T3 is closed on this computer and its threads could be read all the same. */
  private loadClosed(): boolean {
    if (this.opts.baseUrl !== undefined) return false; // that T3's folder may be another
    const snapshot = closedShell(this.opts.t3Home ?? t3Home(), this.t3Closed);
    if (!snapshot) return false;
    this.shut = true;
    this.onShell({ kind: "snapshot", snapshot });
    return true;
  }

  private async checkAuth() {
    const s = this.session;
    if (!s || this.revoked || this.closed) return;
    const res = await fetch(new URL("/api/auth/websocket-ticket", this.base), { method: "POST", headers: { authorization: `Bearer ${s.token}` } }).catch(() => null);
    if (res?.status === 401 && Date.parse(s.expiresAt) > Date.now()) this.onRevoked();
  }

  private onRevoked() {
    if (this.revoked) return;
    this.revoked = true;
    this.session = null;
    this.failReady(new Error("T3 refused the connector's session (revoked or unauthorized)"));
    this.opts.log("t3: the connector's session was revoked; stopping until the connector is restarted");
    this.stopStream?.();
    this.clearSettings();
    const c = this.client;
    this.client = null;
    c?.close();
    this.live = false;
    // Only T3 Code stops: every other work system stays connected, and the view says T3's is down.
    this.emit([], false);
    this.opts.onRevoked?.();
  }

  /** Whether the threads have been read at least once; until then `list` waits. */
  get isLoaded(): boolean {
    return this.loaded;
  }

  connected(): boolean {
    return this.live && this.loaded && this.client !== null && !this.closed && !this.revoked;
  }

  get threadGroups(): GroupCapability {
    return { enabled: this.groupsEnabled, canEdit: false };
  }

  private setGroups(enabled: boolean) {
    if (this.groupsEnabled === enabled) return;
    this.groupsEnabled = enabled;
    this.listed = undefined;
    // Let the link diff the new rows. Touching the ids would also ask for every thread's report.
    if (this.live) this.emit([], false);
  }

  private clearSettings() {
    this.stopSettings?.();
    this.stopSettings = undefined;
    clearTimeout(this.retrySettings);
    this.setGroups(false);
  }

  /** Only this socket's ordered config stream can enable groups. A slow getConfig for models can't undo a toggle. */
  private watchSettings(client: RpcClient) {
    if (this.client !== client || !this.live || this.closed || this.revoked) return;
    this.stopSettings = client.stream(M.subscribeConfig, { omitKeybindings: true }, (event: any) => {
      if (this.client !== client || !this.live) return;
      if (event?.type === "snapshot") this.setGroups(event.config?.settings?.threadGroupsEnabled === true);
      if (event?.type === "settingsUpdated") this.setGroups(event.payload?.settings?.threadGroupsEnabled === true);
    }, () => {
      if (this.client !== client || !this.live || this.closed || this.revoked) return;
      // Older servers can refuse this stream. Keep the shell usable and hide stored memberships.
      const delay = this.groupsEnabled ? 5000 : CONFIG_MS;
      this.setGroups(false);
      this.retrySettings = setTimeout(() => this.watchSettings(client), delay);
      this.retrySettings.unref();
    });
  }

  /** Visible project ids computed once per bulk operation (e.g. `list()`, `refusals()`, `snapshot`), avoiding O(threads) `realpathSync` calls. */
  private visibleProjects(check?: ProjectCheck): Set<string> {
    if (check?.batch) return check.batch((lookup) => this.visibleProjects(lookup));
    const out = new Set<string>();
    for (const id of this.projectInfo.keys()) if (this.projectVisible(id, check)) out.add(id);
    return out;
  }

  /** Index shell state before notifying any listener. Archived threads still participate in T3's choice of model. */
  private index(t: ShellThread) {
    let group = this.byProject.get(t.projectId);
    if (!group) this.byProject.set(t.projectId, group = { threads: new Map(), live: 0, activeAt: null });
    const previous = group.threads.get(t.id);
    group.threads.set(t.id, t);
    const parent = t.lineage?.parentThreadId;
    if (previous?.lineage?.parentThreadId !== parent) {
      if (previous) this.unlinkParent(previous);
      if (parent) {
        let children = this.children.get(parent);
        if (!children) this.children.set(parent, children = new Set());
        children.add(t.id);
      }
    }
    const live = !t.archivedAt && !t.deletedAt;
    if (previous && !previous.archivedAt && !previous.deletedAt) group.live--;
    if (live) group.live++;
    if (group.activeAt !== undefined) {
      if (live && t.updatedAt > (group.activeAt ?? "")) group.activeAt = t.updatedAt;
      else if (previous?.updatedAt === group.activeAt && (!live || t.updatedAt !== group.activeAt)) group.activeAt = undefined;
    }
    const running = live && mapStatus(t) === "running";
    if (running || (live && t.pendingRuntimeRequest)) this.busy.add(t.id);
    else this.busy.delete(t.id);
    if (running && (t.settledAt == null || t.settledOverride === "active") && t.lineage?.relationshipToParent === "subagent" && t.lineage.parentThreadId)
      this.activeSubagents.add(t.id);
    else this.activeSubagents.delete(t.id);
  }

  private unlinkParent(t: ShellThread) {
    const parent = t.lineage?.parentThreadId;
    if (!parent) return;
    const children = this.children.get(parent);
    if (children?.delete(t.id) && !children.size) this.children.delete(parent);
  }

  private unindex(t: ShellThread) {
    this.unlinkParent(t);
    const group = this.byProject.get(t.projectId);
    if (group) {
      group.threads.delete(t.id);
      if (!t.archivedAt && !t.deletedAt) group.live--;
      if (!group.threads.size) this.byProject.delete(t.projectId);
      else if (group.activeAt === t.updatedAt) group.activeAt = undefined;
    }
    this.busy.delete(t.id);
    this.activeSubagents.delete(t.id);
  }

  private activeAt(projectId: string): string | null {
    const group = this.byProject.get(projectId);
    if (!group) return null;
    if (group.activeAt === undefined) {
      group.activeAt = null;
      for (const t of group.threads.values()) {
        if (!t.archivedAt && !t.deletedAt && t.updatedAt > (group.activeAt ?? "")) group.activeAt = t.updatedAt;
      }
    }
    return group.activeAt;
  }

  /** Active unsettled subagent threads grouped by each ancestor thread id, for older T3 servers without `pendingBackgroundTasks`. */
  private runningSubagents(vis?: Set<string>): Map<string, ShellThread[]> {
    const byParent = new Map<string, ShellThread[]>();
    if (this.activeSubagents.size === 0) return byParent;
    for (const id of this.activeSubagents) {
      const c = this.threads.get(id);
      if (!c || !c.lineage?.parentThreadId) continue;
      if (!(vis?.has(c.projectId) ?? this.projectVisible(c.projectId))) continue;
      let cur: ShellThread | undefined = c;
      const seen = new Set<string>([c.id]);
      for (let depth = 0; depth < 20 && cur?.lineage?.relationshipToParent === "subagent" && cur.lineage.parentThreadId; depth++) {
        const pid = cur.lineage.parentThreadId;
        if (seen.has(pid)) break;
        seen.add(pid);
        const list = byParent.get(pid) ?? [];
        list.push(c);
        byParent.set(pid, list);
        cur = this.threads.get(pid);
      }
    }
    return byParent;
  }

  async list(): Promise<WorkItem[]> {
    await this.ready;
    return this.indexedList().items.slice();
  }

  /** The roots used by the visible rows. Most projects have one root however many worktrees. */
  private listedRoots(vis: Set<string>) {
    const roots = new Set<string>();
    for (const id of vis) {
      const group = this.byProject.get(id);
      if (!group?.live) continue;
      const root = this.projectInfo.get(id)?.workspaceRoot;
      if (root != null) { if (root) roots.add(root); continue; }
      for (const t of group.threads.values()) {
        if (!t.archivedAt && !t.deletedAt && t.worktreePath) roots.add(t.worktreePath);
      }
    }
    return roots;
  }

  /** Insert a thread that's visible again just before the next visible shell row. */
  private restoreAt(id: string, items: WorkItem[], byId: Map<string, WorkItem>): number {
    let found = false;
    for (const key of this.threads.keys()) {
      if (!found) { found = key === id; continue; }
      const next = byId.get(key);
      if (next) return items.indexOf(next);
    }
    return items.length;
  }

  /** A question about to be answered must still be the one on the latest visible row. */
  currentItem(id: string): WorkItem | undefined {
    this.indexedList();
    return this.listed!.byId.get(id);
  }

  /** Called after the shell has loaded. Check folders again even with no events: a symlink can have moved. */
  indexedList(check?: ProjectCheck, before?: readonly WorkItem[]): IndexedList {
    const now = this.opts.now?.() ?? Date.now();
    const vis = this.visibleProjects(check);
    const previous = this.listed;
    const same = previous && now >= previous.at && vis.size === previous.visible.size && [...vis].every((id) => previous.visible.has(id));
    const state = same ? previous : {
      items: [] as WorkItem[], byId: new Map<string, WorkItem>(), visible: vis,
      snoozes: new Map<string, number>(), dirty: new Set<string>(), membership: new Map<string, boolean>(), iconRoots: new Set<string>(), at: now,
    };
    // Only the snoozed subset can change on the clock. Report the next expiry without walking every thread.
    let replacements: number[] | undefined;
    const snapshot = (): IndexedList => {
      let nextSnooze = Infinity;
      for (const at of state.snoozes.values()) if (at < nextSnooze) nextSnooze = at;
      return { items: state.items, iconRoots: state.iconRoots, nextSnooze, replacements };
    };
    for (const [id, at] of state.snoozes) if (at <= now) state.dirty.add(id);
    if (same && !state.dirty.size) {
      state.at = now;
      return snapshot();
    }
    const running = this.runningSubagents(vis);
    const item = (t: ShellThread) => {
      const i = toWorkItem(t, this.projects, now, running.has(t.id));
      if (this.groupsEnabled) {
        const group = readThreadGroup(t.group ?? null);
        if (group !== undefined) i.threadGroup = group && Object.freeze(group);
      }
      const gate = this.gates.get(i.id);
      if (gate) Object.assign(i, { status: "waiting", pendingQuestion: true, questionId: gate.id, gate: Object.freeze(gateOf(gate)), snoozedUntil: null });
      if (i.snoozedUntil) state.snoozes.set(i.id, Date.parse(i.snoozedUntil));
      else state.snoozes.delete(i.id);
      if (i.parentId) {
        const parent = this.threads.get(i.parentId);
        if (!parent || !vis.has(parent.projectId)) i.parentId = null;
      }
      return Object.freeze(i);
    };
    const stable = same && !state.membership.size;
    if (stable && before === state.items) replacements = [];
    if (stable && state.dirty.size > 128) {
      // One pass costs less than looking up each position with indexOf. Visibility and
      // membership are unchanged, so the existing order and folder index still hold.
      let items: WorkItem[] | undefined;
      for (let k = 0; k < state.items.length; k++) {
        const id = state.items[k]!.id;
        if (!state.dirty.has(id)) continue;
        items ??= state.items.slice();
        const row = item(this.threads.get(id)!);
        items[k] = row;
        state.byId.set(id, row);
        replacements?.push(k);
      }
      if (items) state.items = items;
    } else if (!same || state.membership.size > 1 || (!stable && state.dirty.size > 32)) {
      // Rebuild in shell order if the set changed along with a large batch of edits.
      const items: WorkItem[] = [], byId = new Map<string, WorkItem>();
      for (const t of this.threads.values()) {
        if (t.archivedAt || t.deletedAt || !vis.has(t.projectId)) continue;
        const old = state.byId.get(t.id);
        const row = old && !state.dirty.has(t.id) ? old : item(t);
        if (!old) this.exposed.add(t.id);
        byId.set(t.id, row);
        items.push(row);
      }
      for (const id of state.membership.keys()) if (!byId.has(id)) state.snoozes.delete(id);
      state.items = items;
      state.byId = byId;
      state.iconRoots = this.listedRoots(vis);
      this.listed = state;
    } else {
      // The usual change is one row. Find its old reference in the array rather than maintaining
      // positions for every row after it when it moves. New threads go last; unarchiving restores order.
      let items: WorkItem[] | undefined;
      for (const id of state.dirty) {
        const old = state.byId.get(id);
        const t = this.threads.get(id);
        if (!t || t.archivedAt || t.deletedAt || !vis.has(t.projectId)) {
          if (!old) continue;
          items ??= state.items.slice();
          replacements = undefined;
          items.splice(items.indexOf(old), 1);
          state.byId.delete(id);
          state.snoozes.delete(id);
          continue;
        }
        items ??= state.items.slice();
        const row = item(t);
        if (state.membership.get(id)) {
          if (old) items.splice(items.indexOf(old), 1);
          items.push(row);
        } else if (old) {
          const index = items.indexOf(old);
          items[index] = row;
          replacements?.push(index);
        } else {
          replacements = undefined;
          items.splice(this.restoreAt(id, items, state.byId), 0, row);
        }
        state.byId.set(id, row);
        if (!old) this.exposed.add(id);
      }
      if (items) state.items = items;
      // Shell arrival order can differ from the order in which rows claim sends.
      if (replacements && replacements.length > 1) replacements.sort((a, b) => a - b);
      if (state.membership.size) state.iconRoots = this.listedRoots(vis);
    }
    state.dirty.clear();
    state.membership.clear();
    state.at = now;
    return snapshot();
  }

  /**
   * Whether a send of 10 & 2's is never taken for a person's message here (the Ledger then drops its row): a follow-up
   * is written with a `driver:` id (`toCommand`), which `personWrote` leaves out, or answers T3's question, which T3
   * relays as its own (`"server"`). New work's first message says neither, so its row stays.
   */
  sendLeftOut(action: Action): boolean { return action.kind === "follow_up"; }
  /** What a person typed in a thread (`personWrites`), as last read: `WorkItem.typed`. */
  personWrites(id: string): Write[] {
    return this.wrote.get(id)?.writes ?? [];
  }

  /** Repository root for project-icon lookup during `Local.list()`, without re-checking policy visibility per thread. */
  iconRoot(id: string): string | null {
    const t = this.threads.get(id);
    if (!t) return null;
    return this.projectInfo.get(t.projectId)?.workspaceRoot ?? t.worktreePath ?? null;
  }

  iconPicks(): ReadonlyMap<string, IconPick> { return this.picks; }

  docContext(id: string, check?: ProjectCheck): ThreadDocContext | null {
    const t = this.threads.get(id);
    if (!t || !this.projectVisible(t.projectId, check)) return null;
    const root = this.projectInfo.get(t.projectId)?.workspaceRoot ?? null;
    const cwd = t.worktreePath ?? root;
    return {
      agent: "t3",
      cwd,
      projectRoot: root,
      worktreeTrusted: Boolean(t.worktreePath),
    };
  }
  /** Where a thread archived since this connected worked, for undoing that. Nothing of it is read by this. */
  archivedRoot(id: string): string | undefined { return this.projectInfo.get(this.archived.get(id) ?? "")?.workspaceRoot; }
  async report(id: string, purpose?: "setup" | "read"): Promise<Report> {
    this.requireVisible(id);
    const p: any = this.shut ? closedThread(this.opts.t3Home ?? t3Home(), this.t3Closed, id) : await this.rpc().request(M.getThreadProjection, { threadId: id });
    if (!p) throw new Error(NOT_CONNECTED); // T3 opened meanwhile
    this.requireVisible(id);
    const said = (p.messages ?? []).filter((m: any) => m.role === "assistant" && !m.streaming && m.text?.trim());
    // A run that is still going has only progress notes so far; the reply is the last message of a finished run.
    const unfinished = new Set((p.runs ?? []).filter((r: any) => !FINISHED.has(r.status)).map((r: any) => r.id));
    const done = said.filter((m: any) => !unfinished.has(m.runId));
    const shell = this.threads.get(id);
    const progress = said.filter((m: any) => unfinished.has(m.runId)).at(-1)?.text
      ?? (shell ? backgroundProgress(shell, this.threads, shell.pendingBackgroundTasks === undefined ? (this.runningSubagents().get(id) ?? []) : []) : null);
    const last = done.at(-1);
    const pending = shell?.pendingRuntimeRequest;
    let question: string | null = null, choices: string[] | null = null;
    if (pending) {
      const item = (p.turnItems ?? []).find((i: any) => i.type === "user_input_request" && i.requestId === pending.id);
      question = item
        ? item.questions
            .map((q: any) => `${q.question}${q.options?.length ? ` Options: ${q.options.map((o: any) => o.label).join(" / ")}.` : ""}`)
            .join(" ")
        : `A ${pending.kind.replace(/_/g, " ")} is waiting.`;
      // Only a question's options are choices; a permission (no request item) has none.
      if (item) choices = choicesOf((item.questions as any[]).map((q) => ({ options: ((q.options ?? []) as any[]).map((o) => String(o.label)) })));
    }
    let text: string = last?.text ?? "";
    let reply = last ? replyRef(last, p.runs ?? [], p.messages ?? []) : null;
    let before = reply ? pastReplies(p) : [];
    // One from before a move has no run to say who asked, and the note its first run here went on with may be before the window.
    const began = reply?.runId && (p.runs ?? []).find((r: any) => r.id === reply!.runId)?.userMessageId;
    // One request's read doesn't say who asked.
    if (reply && isMoved(id) && purpose === undefined && !(began && (p.messages ?? []).some((m: any) => m.id === began))) {
      const known = this.whole(id, p) ? before : await this.history(id).catch(() => before);
      this.requireVisible(id);
      if (known.some((r) => r.messageId === reply!.messageId && r.byAgent)) reply.byAgent = true;
    }
    // A run longer than the window leaves no finished reply in it (18 November: "read me the latest response" got "no
    // finished reply yet" from a thread with 14 runs behind the long one going): then it's read from the whole thread.
    // The window starts after the thread's first run (ordinals start at 1), so there are runs before it to look in. One that
    // moved here has replies from before its first run here.
    if (!last && !this.shut && !this.whole(id, p) && (isMoved(id) || !(p.runs ?? []).some((r: any) => r.ordinal === 1))) {
      const all = purpose === "setup" ? pastReplies(await this.wholeThread(id)) : await this.history(id).catch(() => []);
      this.requireVisible(id);
      const latest = all[0];
      if (latest) {
        text = latest.text;
        reply = { runId: latest.runId, messageId: latest.messageId, at: latest.at, ...(latest.byAgent ? { byAgent: true as const } : {}) };
        before = all;
      }
    }
    // No test receipts or command output are needed just to establish that one reply exists.
    if (purpose === "setup") return { text, question: null };
    // When the replies before it finished: so the brain counts those the user hasn't heard.
    const earlier = earlierThan(reply?.at, before);
    const gate = this.gates.get(id);
    if (gate) return gateReport(gate, { text, progress, reply, ...earlier });
    // A one-shot read gives only these: a long run's checks can take dozens of requests, all for nothing there.
    if (purpose === "read") return { text, progress, question, ...(choices ? { choices } : {}) };
    // Stage 3.10: the checks of the run the reply ended, and of the run still going, so far, each from its start (`run`):
    // read only in part, its failures and never a pass (the review of 45ec9eccdf6f, F2).
    const own = this.opts.policy?.checks ?? {};
    const { checks, unread } = reply?.runId ? await this.checksOf(id, p.turnItems ?? [], reply.runId) : { checks: undefined, unread: false };
    const going = (p.turnItems ?? []).filter((i: any) => i?.runId && unfinished.has(i.runId)).sort((a: any, b: any) => (a.ordinal ?? 0) - (b.ordinal ?? 0)).at(-1)?.runId;
    // The user's latest words in that run, when they were steered into it: what it has run since, as Codex's report says it.
    const steered = going ? (p.turnItems as any[]).filter((i) => i?.type === "user_message" && i.runId === going && i.inputIntent === "steer" && (i.createdBy ?? "user") === "user").at(-1) : undefined;
    let running: Checks | undefined;
    if (going) {
      const { items, whole, parse } = await this.run(id, p.turnItems ?? [], going);
      await this.verdictsFor(id, items, going, parse);
      const steps = (some: any[]) => runSteps(some, going, parse(own), (i) => this.verdicts.get(i.id) ?? null);
      const before = steered ? steps(items.filter((i) => (i.ordinal ?? 0) < steered.ordinal)).length : 0;
      const soFar = this.tested.receipts(id, going, steps(items), before);
      running = whole ? soFar : partOnly(soFar);
    }
    const since = steered?.startedAt ?? (going ? (p.runs ?? []).find((r: any) => r.id === going)?.startedAt : null) ?? null;
    return { text, progress, question, choices, reply, ...earlier, ...(checks ? { checks } : unread ? { checksUnread: true as const } : {}), ...(running ? { running, runningId: going, ...(since ? { runningSince: since } : {}) } : {}) };
  }

  /**
   * Stage 3.10: a finished run's checks, from all its items (`run`, reading back past the projection's window), kept
   * once read (a finished run doesn't change), unless a page or a piped check's output couldn't be read: then `unread`,
   * and only what was read (the report says so when that's none, `checksUnread`, never "no check ran"). Read only in
   * part (a page refused, or longer than the pages read), only its failures, never a pass (`partOnly`; the review of
   * 45ec9eccdf6f, F2).
   */
  private async checksOf(threadId: string, window: any[], runId: string): Promise<{ checks: Checks | undefined; unread: boolean }> {
    const key = `${threadId}\n${runId}`;
    const kept = this.receipted.get(key);
    if (kept) return kept;
    const { items, whole, failed, parse } = await this.run(threadId, window, runId);
    const read = await this.verdictsFor(threadId, items, runId, parse);
    const all = this.tested.receipts(threadId, runId, runSteps(items, runId, parse(this.opts.policy?.checks ?? {}), (i) => this.verdicts.get(i.id) ?? null));
    const got = { checks: whole ? all : partOnly(all), unread: !whole || !read };
    if (!failed && read) {
      this.receipted.set(key, got);
      this.runsRead.delete(key);
      if (this.receipted.size > 500) this.receipted.delete(this.receipted.keys().next().value!);
    }
    return got;
  }

  /**
   * Run `runId`'s items from its start (`runItems`): the window, read on from what was read of it before, and back over
   * T3's history where they don't meet. Kept once read whole, for the next read.
   */
  private async run(threadId: string, window: any[], runId: string): Promise<{ items: any[]; whole: boolean; failed?: true; parse: CheckReader }> {
    const key = `${threadId}\n${runId}`;
    const previous = this.runsRead.get(key);
    const got = await runItems(window, runId, (cursor) => this.page(threadId, cursor), previous?.items);
    const current: SavedRun = { items: [], parsed: new Map() };
    if (got.whole) {
      current.items = got.items.filter((i) => i?.runId === runId).map(keptOf);
      this.runsRead.delete(key);
      this.runsRead.set(key, current);
      if (this.runsRead.size > 50) this.runsRead.delete(this.runsRead.keys().next().value!);
    }
    return { ...got, parse: readChecks(current, previous) };
  }

  /**
   * A check's output read once with `getTurnItem` (T3 leaves outputs out of the projection) and only its verdict kept
   * (`outputVerdict`), by item: a finished item's output doesn't change. False when one couldn't be read (it's tried
   * again next time).
   */
  private async verdictsFor(threadId: string, items: any[], runId: string, parse: CheckReader): Promise<boolean> {
    const own = this.opts.policy?.checks ?? {};
    let all = true;
    const unread = outputChecks(items, runId, parse(own)).filter((i) => !this.verdicts.has(i.id));
    for (let n = 0; n < unread.length; n += CHECKS_AT_ONCE) {
      const some = unread.slice(n, n + CHECKS_AT_ONCE);
      const got = await Promise.all(some.map(async (i) => this.rpc().request<any>(M.getTurnItem, { threadId, itemId: i.id }).catch(() => null)));
      // Kept in the run's order, whichever came first.
      for (const [k, i] of some.entries()) {
        if (!got[k]) continue;
        const output = typeof got[k].item?.output === "string" ? got[k].item.output : "";
        this.verdicts.set(i.id, outputVerdict(i, own, output));
        if (this.verdicts.size > 2000) this.verdicts.delete(this.verdicts.keys().next().value!);
      }
      const missed = got.filter((g) => !g).length;
      if (missed) all = false;
      // A connection lost with more than its last check to read ends the report: those before it are kept for the next.
      if (missed > 1) this.rpc();
    }
    return all;
  }

  /**
   * One page of a thread's turn items over T3's HTTP API (it has no socket method for them): with no cursor, its bounded
   * window, for the cursor to what's older; then each older page (75 items). Read scope; null when T3 refuses or fails.
   */
  private async page(threadId: string, cursor: string | null): Promise<Page | null> {
    try {
      const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/${cursor ? `history?cursor=${encodeURIComponent(cursor)}` : "bounded"}`;
      const res = await fetch(new URL(path, this.base), { headers: { authorization: `Bearer ${await this.token()}`, "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL) }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const j: any = await res.json();
      return cursor
        ? { items: (j.items ?? []).map((r: any) => r?.item), cursor: j.hasMoreHistory ? j.nextCursor ?? null : null }
        : { items: j.projection?.turnItems ?? [], cursor: j.hasMoreHistory ? j.historyCursor ?? null : null };
    } catch {
      return null;
    }
  }

  /**
   * Every finished run's reply, newest first. A long thread's window holds only its latest runs' (none at all while a
   * long run goes), so the older ones come from the whole thread; where that can't be read, the latest are given.
   */
  async replies(id: string): Promise<PastReply[]> {
    this.requireVisible(id);
    const p = await this.rpc().request<any>(M.getThreadProjection, { threadId: id });
    this.requireVisible(id);
    let recent = pastReplies(p);
    if (this.whole(id, p)) return recent;
    const all = await this.history(id).catch(() => []);
    this.requireVisible(id);
    // Who asked, and what, may be before the window.
    const known = new Set(all.map((r) => r.messageId));
    recent = recent.filter((r) => !known.has(r.messageId));
    // The window's are as of now; the whole thread's may be from before a run that has just ended.
    const ids = new Set(recent.map((r) => r.messageId));
    const replies = [...recent, ...all.filter((r) => !ids.has(r.messageId))].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    let bytes = 0;
    const kept = replies.filter((r, i) => (bytes += Buffer.byteLength(JSON.stringify(r))) <= REPLIES_BYTES || i === 0);
    if (kept.length < replies.length) this.opts.log(`t3: thread ${id} has ${replies.length} replies; giving the newest ${kept.length} (${REPLIES_BYTES >> 20} MB)`);
    return kept;
  }

  /**
   * Whether a projection is the whole thread. T3 answers `getThreadProjection` with a recent window of a long thread
   * (75 rows or 1 MB, runs and messages alike, since October) without saying so: it's whole only when it holds every row
   * the shell counts.
   */
  private whole(id: string, p: any): boolean {
    const rows = this.threads.get(id)?.visibleItemCount;
    return typeof rows === "number" && (p.visibleTurnItems ?? []).length >= rows;
  }

  /**
   * A long thread's finished replies, from the whole thread through T3's HTTP API (the snapshot `getThreadProjection`
   * windows), kept until another of its runs ends: what changes them, other than the window's newest.
   */
  private history(id: string): Promise<PastReply[]> {
    const t = this.threads.get(id);
    // What moves when a run starts or ends, and not as it works (updatedAt moves with every row). A server whose shell
    // doesn't name runs falls back to updatedAt.
    const key = t?.latestRunId !== undefined ? `${t.latestRunId}|${t.latestRunCompletedAt ?? ""}|${t.activeRunId ?? ""}` : (t?.updatedAt ?? "");
    const kept = this.histories.get(id);
    this.histories.delete(id);
    if (kept?.key === key && (kept.retryAt === undefined || Date.now() < kept.retryAt)) {
      this.histories.set(id, kept);
      return kept.replies;
    }
    const replies = this.wholeThread(id).then(pastReplies);
    const entry: { key: string; replies: Promise<PastReply[]>; retryAt?: number } = { key, replies };
    this.histories.set(id, entry);
    for (const old of this.histories.keys()) if (this.histories.size > HISTORIES) this.histories.delete(old);
    replies.catch((e) => {
      entry.retryAt = Date.now() + HISTORY_RETRY_MS;
      this.opts.log(`t3: couldn't read the whole of thread ${id} (${describe(e)}); giving its newest replies for now`);
    });
    return replies;
  }

  /** The thread's whole projection, from T3's HTTP API with the connector's own session. */
  private async wholeThread(id: string): Promise<any> {
    const token = await this.token();
    this.requireVisible(id);
    const res = await fetch(new URL(`/api/orchestration/threads/${encodeURIComponent(id)}`, this.base), {
      headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": String(ORCHESTRATION_PROTOCOL) },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snapshot = (await res.json()) as { projection?: unknown; hasMoreHistory?: boolean };
    // Were T3 to window this too, it would say so; the window's replies are already what the caller has.
    if (snapshot.hasMoreHistory) throw new Error("T3 gave only part of the thread");
    return snapshot.projection ?? {};
  }

  /**
   * The user's first message. T3 answers `getThreadProjection` with a recent window of a long thread (about 10 user turns,
   * 75 rows or 1 MB) without saying so, so the read is complete only when it holds every row the shell counts.
   */
  async firstAsk(id: string): Promise<FirstAsk | null> {
    this.requireVisible(id);
    const p = await this.rpc().request<any>(M.getThreadProjection, { threadId: id });
    this.requireVisible(id);
    const first = firstMessage(p);
    return first ? firstAsk(first.text, first.createdAt, this.whole(id, p)) : null;
  }

  async markRead(itemId: string, watermark: string, idempotencyKey: string): Promise<Receipt | "unsupported"> {
    if (!this.itemVisible(itemId)) return { ok: false, error: "That thread is outside 10 & 2's visible projects." };
    // Until a snapshot has come, it isn't known whether this T3 tracks visits: try again later.
    if (!this.loaded || !this.client) return { ok: false, error: NOT_CONNECTED };
    if (!this.visits) return "unsupported";
    // T3 keeps the later of this and what it has, so a retry or a stale watermark never marks a thread unread.
    return this.dispatch({ type: "thread.visit", commandId: idempotencyKey, threadId: itemId, visitedAt: watermark });
  }

  places(check?: ProjectCheck): Place[] {
    if (!this.loaded || (this.opts.policy && !allows(this.opts.policy, "start_work", "t3"))) return [];
    const out: Place[] = [];
    for (const p of this.projectInfo.values()) {
      if (!this.projectVisible(p.id, check)) continue;
      const activeAt = this.activeAt(p.id);
      const models = this.catalogs.get(p.id) ?? NO_MODELS;
      let place = this.placesByProject.get(p);
      if (!place || place.activeAt !== activeAt || place.models !== models) {
        place = Object.freeze({
          id: p.id, name: p.title, activeAt, models,
          // Other names the user may say for it, and what tells two of one name apart (brain/src/places.ts).
          ...(p.workspaceRoot ? { folder: folderOf(p.workspaceRoot) } : {}), ...(p.repositoryIdentity?.name ? { repo: p.repositoryIdentity.name } : {}),
        });
        this.placesByProject.set(p, place);
      }
      out.push(place);
    }
    return out;
  }

  /** The model new work in a project runs on (`newThreadModel`), by T3's settings when they're given. */
  modelFor(projectId: string, settings: T3Settings | null = null): unknown {
    return newThreadModel(projectId, this.projectInfo.get(projectId), this.byProject.get(projectId)?.threads.values() ?? [], settings);
  }

  /**
   * T3's settings and providers (`server.getConfig`), kept as the last good read, with each project's models from them;
   * null when T3 gives no settings. Read at connect, every 10 minutes and at each launch: they change in T3's own
   * settings. Throws when T3 doesn't answer.
   */
  private async readConfig(): Promise<T3Config | null> {
    const c = await this.rpc().request<{ settings?: T3Settings; providers?: T3Provider[]; environment?: { environmentId?: unknown } } | null>(M.getConfig, {}, SETTINGS_MS);
    if (typeof c?.environment?.environmentId === "string") this.computerId = c.environment.environmentId;
    if (!c?.settings || typeof c.settings !== "object") return null;
    this.config = { settings: c.settings, providers: Array.isArray(c.providers) ? c.providers : [] };
    this.recatalog();
    return this.config;
  }

  /** A read of T3's config for the models it offers, away from a launch. A failure keeps the last good one. */
  private async refreshConfig() {
    if (this.closed || this.revoked || !this.client) return;
    try {
      await this.readConfig();
      this.configFailing = false;
    } catch (e) {
      if (!this.configFailing && !this.closed) this.opts.log(`t3: couldn't read T3's settings (${describe(e)}); offering the models it gave last`);
      this.configFailing = true;
    }
  }

  /**
   * Coding-agent token spend (`server.getUsageSummary`, `diagnostics:read`) and/or live provider quota limits
   * (`server.getConfig`'s `providers[].usageLimits` + `subscribeServerConfig`'s `usageLimitSources`, `orchestration:read`).
   * Local paths and credentials are hashed on this machine so none ever leave it.
   */
  async usage(query: UsageQuery): Promise<UsageSnapshot> {
    if (!this.client || this.closed || this.revoked) throw new Error("T3 Code is not connected right now.");
    const timeZone = validZoneOrHost(query.timeZone);
    const today = dayInZone(new Date(), timeZone);
    const sinceDay = isUsageDay(query.sinceDay) ? query.sinceDay : today;
    const untilDay = isUsageDay(query.untilDay) ? query.untilDay : sinceDay;
    const wantTokens = query.kind === "tokens" || query.kind === "all";
    const wantLimits = query.kind === "limits" || query.kind === "all";

    const [tokensRes, limitsRes] = await Promise.all([
      wantTokens
        ? this.rpc()
            .request<unknown>(
              M.getUsageSummary,
              {
                sinceDay,
                untilDay,
                timeZone,
                resolution: "day",
                ...(query.refresh ? { awaitRefresh: true } : { maxStaleMs: 60_000 }),
              },
              20_000,
            )
            .then((raw) => ({ ok: true as const, parsed: parseUsageSummary(raw) }))
            .catch((e) => ({ ok: false as const, error: describe(e) }))
        : Promise.resolve(null),
      wantLimits
        ? (async () => {
            if (query.refresh) {
              await this.rpc().request(M.refreshProviders, { limitsOnly: true, fresh: true }, 15_000).catch(() => {});
            }
            if (query.refresh || !this.config) {
              try {
                await this.readConfig();
              } catch (e) {
                if (!this.config) return { ok: false as const, error: describe(e) };
              }
            }
            const sources = await this.readLimitSources(1500);
            return { ok: true as const, limits: limitsFromConfig(this.config?.providers ?? [], sources) };
          })()
        : Promise.resolve(null),
    ]);

    return {
      readAt: new Date().toISOString(),
      timeZone,
      sinceDay,
      untilDay,
      ...(tokensRes?.ok
        ? {
            buckets: tokensRes.parsed.buckets,
            sources: tokensRes.parsed.sources,
            ...(tokensRes.parsed.accessRequests.length ? { accessRequests: tokensRes.parsed.accessRequests } : {}),
          }
        : tokensRes && !tokensRes.ok
          ? { summaryError: tokensRes.error }
          : {}),
      ...(limitsRes?.ok
        ? { limits: limitsRes.limits }
        : limitsRes && !limitsRes.ok
          ? { limitsError: limitsRes.error }
          : {}),
    };
  }

  /**
   * Reads `usageLimitSources` (CLIProxyAPI / custom HTTP quota hubs) by opening a short-lived `subscribeServerConfig`
   * stream with `usageLimitSources: true`, stopping as soon as the initial `usageLimitSourcesUpdated` frame arrives.
   * Returns `[]` cleanly on older servers or timeouts so direct provider limits still work.
   */
  private readLimitSources(timeoutMs: number): Promise<T3UsageLimitSource[]> {
    const client = this.client;
    if (!client) return Promise.resolve([]);
    return new Promise<T3UsageLimitSource[]>((resolve) => {
      let settled = false;
      let stop = () => {};
      const finish = (sources: T3UsageLimitSource[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stop();
        resolve(sources);
      };
      const timer = setTimeout(() => finish([]), timeoutMs);
      timer.unref?.();
      stop = client.stream(
        M.subscribeConfig,
        { usageLimitSources: true, omitKeybindings: true },
        (ev: any) => {
          if (ev?.type === "usageLimitSourcesUpdated" && Array.isArray(ev.payload?.sources)) {
            finish(ev.payload.sources as T3UsageLimitSource[]);
          }
        },
        () => finish([]),
      );
    });
  }

  private sameProjects(visible: Set<string>): boolean {
    return visible.size === this.firsts.size && [...visible].every((id) => this.firsts.has(id));
  }

  /** Each visible project's models from the last config read; the brain is told to read again when any changed. */
  private recatalog(checkVisibilityOnly = false) {
    const config = this.config;
    if (!config) return;
    const visible = this.visibleProjects();
    if (checkVisibilityOnly && this.sameProjects(visible)) return;
    // Build each choice once for this config and keep the old array on an exact match.
    const previous = new Map([...new Set(this.catalogs.values())].map((models) => [JSON.stringify(models), models]));
    const next = new Map<string, CodingModel[]>();
    this.choices.clear();
    this.firsts.clear();
    // First the instance a start with no model would use, its newest thread's when T3 has no default: of a name on
    // several, that's the one the brain takes when no provider is said.
    for (const id of visible) {
      const plain = this.modelFor(id, config.settings);
      const first = instanceOf(plain);
      this.firsts.set(id, first);
      const choice = catalogChoice(config.settings, id, first);
      let models = this.choices.get(choice);
      if (!models) {
        const fresh = offeredModels(id, config, plain).map((o) => o.model);
        const key = JSON.stringify(fresh);
        models = previous.get(key) ?? freezeModels(fresh);
        previous.set(key, models);
        this.choices.set(choice, models);
      }
      next.set(id, models);
    }
    const changed = next.size !== this.catalogs.size || [...next].some(([id, models]) => this.catalogs.get(id) !== models);
    this.catalogs = next;
    if (changed && this.loaded) for (const l of this.listeners) l([], false);
  }

  private projectVisible(id: string, check?: ProjectCheck): boolean {
    const p = this.projectInfo.get(id);
    return !!p && (!this.opts.visible || (!!p.workspaceRoot && this.opts.visible(p.workspaceRoot, check)));
  }

  private itemVisible(id: string): boolean {
    const t = this.threads.get(id);
    return !!t && this.projectVisible(t.projectId);
  }

  private requireVisible(id: string) {
    if (!this.loaded) throw new Error(NOT_CONNECTED);
    if (!this.itemVisible(id)) throw new Error("That thread is outside 10 & 2's visible projects.");
  }

  async check(action: AnyAction): Promise<string | null> { return this.whyNot(action); }
  /** Why an action can't go, or null. At once, so what's sent in the same tick goes by what's allowed then. */
  private whyNot(action: AnyAction): string | null {
    // No threads yet says nothing of this one: not that it's hidden, or gone.
    if (!this.loaded || isManage(action) && !this.connected()) return NOT_CONNECTED;
    // An archived thread isn't in T3's list; one archived since this connected is still known, by its project.
    const allowed = action.kind === "start_work" ? this.projectVisible(action.placeId)
      : action.kind === "unarchive" ? this.projectVisible(this.threads.get(action.itemId)?.projectId ?? this.archived.get(action.itemId) ?? "") : this.itemVisible(action.itemId);
    if (!allowed) return "That project is outside 10 & 2's visible projects, or is no longer in T3.";
    const row = action.kind === "start_work" ? undefined : this.threads.get(action.itemId);
    if (isManage(action) && (action.kind === "unarchive" ? row?.deletedAt : isGone(row))) return ARCHIVED;
    const away = movedRefusal(action.kind, row?.handoff);
    if (away) return away;
    // A held command: words that would let it run are refused (only the release path can), as is a tap on an earlier
    // one; any other words stop it (`execute`).
    const gate = action.kind === "follow_up" ? this.gates.get(action.itemId) : undefined;
    if (gate && action.kind === "follow_up") return gateRefusal(gate, action) ?? (action.attachments?.length ? NO_FILES_HELD : null);
    const policy = this.opts.policy;
    if (policy) {
      // An organization can turn T3 off while a call waits on it.
      if (policy.t3 === false || !allows(policy, action.kind, "t3")) return "This machine's local policy doesn't allow that action.";
      if (action.kind === "start_work") return withinCeiling(policy, action.profile, "t3") ? null : ceilingRefusal(policy, action.profile, "t3", "T3 Code");
      if (action.kind === "follow_up") return this.followUpRefusal(action.itemId, policy);
      // New words for a waiting message are words to a thread that's running, as a message to it is.
      if ((action.kind === "queue_send_now" || action.kind === "queue_edit" && row && (row.activeRunId || row.pendingRuntimeRequest || mapStatus(row) === "running")) && !steers(policy, "t3")) return NO_STEERING;
    }
    if (action.kind === "queue_send_now") {
      if (!row?.activeRunId || row.activeRunId === action.queuedId) return NOT_RUNNING;
      // T3 may take words sent then as declining what's asked, as for any message (`takesSteer`).
      if (row.pendingRuntimeRequest || this.gates.has(action.itemId)) return "That thread is waiting for an answer. Answer it first. The message is still waiting.";
    }
    if (action.kind === "stop") return this.stoppable(action.itemId) ? null : "That thread isn't running right now.";
    if (action.kind === "set_group" && !this.groupsEnabled) return "Thread groups are off in T3 Code on this computer. Turn them on in its Settings, under Labs.";
    // A copy keeps the thread's access. A move starts its agent there, with as much as the link allows, which isn't known here.
    if ((action.kind === "fork" || action.kind === "move") && policy && !withinCeiling(policy, { runtimeMode: this.runtimeMode(action.itemId) ?? "full-access" }, "t3"))
      return `That thread runs with more access than this computer lets 10 & 2 start work with, so it wasn't ${action.kind === "fork" ? "copied" : "moved"}.`;
    if (action.kind === "set_group" && action.group && this.groupRow(action.group.id) === null) return "That group is of threads outside 10 & 2's visible projects.";
    if (action.kind === "move" && this.stoppable(action.itemId)) return "That thread is running. Stop it or wait for it to finish, then move it.";
    return null;
  }

  /** The access a thread 10 & 2 sees runs with. One T3 doesn't say counts as the most. */
  runtimeMode(id: string): LaunchProfile["runtimeMode"] | undefined {
    const t = this.threads.get(id);
    return t && this.projectVisible(t.projectId) ? (t.runtimeMode ?? "full-access") as LaunchProfile["runtimeMode"] : undefined;
  }

  /** A visible thread in a group, for its name and icon. Null: only threads 10 & 2 can't see are in it. */
  private groupRow(groupId: string): ShellThread | null | undefined {
    const rows = [...this.threads.values()].filter((t) => t.group?.id === groupId && !t.archivedAt && !t.deletedAt);
    return rows.find((t) => this.projectVisible(t.projectId)) ?? (rows.length ? null : undefined);
  }

  private stoppable(id: string): boolean {
    const t = this.threads.get(id);
    if (!t || t.archivedAt || t.deletedAt) return false;
    return Boolean(t.activeRunId || mapStatus(t) === "running" || this.gates.has(id) || this.runningSubagents().has(id));
  }
  /**
   * What T3's own narrowing refuses a follow-up now: answering its question, or one sent to a thread that's running,
   * which joins the run or queues behind it (`steerable`). A permission it's waiting on is refused when it's sent (`execute`).
   */
  private followUpRefusal(id: string, policy: Policy): string | null {
    const t = this.threads.get(id);
    if (!t) return null;
    if (t.pendingRuntimeRequest?.kind === "user_input") return answers(policy, "t3") ? null : NO_ANSWERS;
    if (!t.pendingRuntimeRequest && mapStatus(t) === "running") return steers(policy, "t3") ? null : NO_STEERING;
    return null;
  }
  /** Follow-ups T3's own narrowing would refuse right now, per visible thread; checked again on execute. */
  refusals(check?: ProjectCheck): Record<string, { follow_up?: string }> {
    const policy = this.opts.policy;
    if (!this.loaded || !policy || !allows(policy, "follow_up", "t3")) return {};
    if (answers(policy, "t3") && steers(policy, "t3")) return {};
    const vis = this.visibleProjects(check);
    const out: Record<string, { follow_up?: string }> = {};
    // A snapshot can reorder the set without changing a refusal. Sent compares the serialized map.
    for (const id of [...this.busy].sort()) {
      const t = this.threads.get(id);
      if (!t || !vis.has(t.projectId)) continue;
      const why = this.followUpRefusal(t.id, policy);
      if (why) out[t.id] = { follow_up: why };
    }
    return out;
  }

  async execute(action: AnyAction, idempotencyKey: string): Promise<Receipt> {
    if (this.revoked) return { ok: false, error: "10 & 2's access to T3 was revoked." };
    const reason = this.whyNot(action);
    if (reason) return { ok: false, error: reason };
    if (action.kind === "start_work" || action.kind === "follow_up") {
      const lacking = await this.prepare(action, idempotencyKey);
      if (lacking) return { ok: false, error: lacking };
    }
    // Taken now, before anything else is waited for: a message never goes without the files it was given.
    const files = this.takeUploads(idempotencyKey);
    if (files.length !== (action.kind === "start_work" || action.kind === "follow_up" ? action.attachments?.length ?? 0 : 0)) return { ok: false, error: FILES_LOST };
    if (action.kind === "start_work") return this.launch(action, idempotencyKey, files);
    if (action.kind === "stop") return this.stopThread(action.itemId, idempotencyKey);
    if (action.kind === "move") return this.move(action);
    if (isManage(action)) return this.manage(action, idempotencyKey);
    if (action.kind === "follow_up" && action.replyPrompt !== undefined) {
      const moved = promptRefusal(action, this.currentItem(action.itemId));
      if (moved) return { ok: false, error: moved };
    }
    // A held command's thread: the words stop it, and the agent is told them. Never a T3 command (the hook is Claude Code's).
    if (action.kind === "follow_up" && this.gates.has(action.itemId)) {
      // A hold can replace an input request between Local's check and this dispatch.
      if (action.questionId !== undefined) return { ok: false, error: ANSWERED };
      if (action.attachments?.length) return { ok: false, error: NO_FILES_HELD };
      return this.stopHeld(action.itemId, action.message, idempotencyKey);
    }
    // Looked at first: nothing may come between the checks below and the send.
    // One with files waits for the run to end: they've been tried only that way.
    const steer = action.kind === "follow_up" && !files.length && await this.steerable(action.itemId, action.message);
    // A follow-up queued behind a question would wait for an answer that never comes: it answers the question instead.
    // A retry reuses the key, and T3 never runs a command id twice, whichever command it was.
    const pending = action.kind === "follow_up" ? this.threads.get(action.itemId)?.pendingRuntimeRequest : null;
    // An answer to one question (a tap) answers that request only: T3 may have moved on since Local looked.
    if (action.kind === "follow_up" && action.questionId !== undefined && pending?.id !== action.questionId) return { ok: false, error: ANSWERED };
    if (action.kind === "follow_up" && pending?.kind === "user_input") return this.answer(action, pending.id, idempotencyKey, files);
    // Driver never gives a permission (release.md): a follow-up would only queue behind it, so the user hears where to answer.
    if (action.kind === "follow_up" && pending) return { ok: false, error: "It's waiting for your OK in T3 Code. 10 & 2 doesn't give that; answer it in T3 Code." };
    // What's allowed may have changed while T3 was asked, or a command been held: these words weren't for that.
    if (action.kind === "follow_up" && this.gates.has(action.itemId)) return { ok: false, error: NOW_HELD };
    const changed = this.whyNot(action);
    if (changed) return { ok: false, error: changed };
    return this.dispatch(toCommand(action, idempotencyKey, files, steer));
  }

  /** Projects of threads archived while connected, for undoing that: T3's list leaves them out. */
  private readonly archived = new Map<string, string>();

  /** The thread's queue, model, name, group, pin, a copy, or back from the archive (manage.ts). */
  private async manage(action: ManageAction, key: string): Promise<Receipt> {
    let t = this.threads.get(action.itemId);
    const more: { group?: object; model?: object; activeRunId?: string | null } = {};
    if (action.kind === "queue_send_now") more.activeRunId = t?.activeRunId;
    if (action.kind === "set_model") {
      // T3 takes any model and fails at the next run, so the one asked for is checked against what it offers now.
      const config = await this.readConfig().catch(() => null);
      const changed = this.whyNot(action);
      if (changed) return { ok: false, error: changed };
      t = this.threads.get(action.itemId);
      if (!config || !t) return { ok: false, error: "T3 Code didn't say which models it offers just now. Try again in a moment." };
      const offer = offeredModels(t.projectId, config, null).find((o) => o.model.id === action.model);
      if (!offer) return { ok: false, error: NO_MODEL };
      const modes = config.providers.find((p) => p.instanceId === offer.instanceId)?.supportedRuntimeModes;
      if (Array.isArray(modes) && !modes.includes(t.runtimeMode ?? "full-access")) return { ok: false, error: "In T3 Code that model would ask for your OK at each step, which 10 & 2 can't give. Choose another model." };
      const now = t.modelSelection as { instanceId?: string } | undefined;
      // The one it's on keeps its options.
      if (instanceOf(now) === offer.instanceId && slugOf(now) === offer.slug) return { ok: true };
      more.model = { instanceId: offer.instanceId, model: offer.slug };
    }
    if (action.kind === "set_group" && action.group) {
      // Its own name and icon, from a thread in it: the name here may have been masked, and the icon never leaves.
      more.group = this.groupRow(action.group.id)?.group ?? undefined;
    }
    const command = manageCommand(action, key, more);
    if (!command) return { ok: false, error: "That action isn't supported." };
    const receipt = await this.dispatch(command);
    // T3 says whether it still waits, not a look beforehand: it knows a key it has done, so a retry of one that went is ok.
    // It gives that no as a failure of the kind that may have gone through all the same (0.1.18), which this one can't have.
    if (!receipt.ok) return "queuedId" in action && [`Run ${action.queuedId} is not queued.`, `Queued run ${action.queuedId} is not queued.`].includes(receipt.error) ? { ok: false, error: QUEUE_GONE } : { ...receipt, error: withoutPlaces(receipt.error) };
    if (action.kind === "fork") {
      const itemId = forkId(key);
      await this.seen(itemId);
      return { ok: true, itemId };
    }
    return receipt;
  }

  /** Waits a little for a new thread to reach the shell stream, so it can be named straight away. */
  private async seen(threadId: string): Promise<void> {
    if (this.threads.has(threadId)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => (this.arrivals.delete(threadId), resolve()), LAUNCH_SEEN_MS);
      this.arrivals.set(threadId, () => (clearTimeout(timer), resolve()));
    });
  }

  /** Whether a thread is one 10 & 2 sees, by T3's list as it is now: not by the one from before a lost connection. */
  private seesNow(id: string): boolean {
    if (!this.connected()) throw new Error(NOT_CONNECTED);
    return this.itemVisible(id) && !isGone(this.threads.get(id));
  }

  async queued(id: string): Promise<QueuedMessage[]> {
    if (!this.seesNow(id)) return [];
    // By what T3 says of it with its words, too.
    const sees = (p: any) => this.seesNow(id) && !isGone(p?.thread) && (typeof p?.thread?.projectId !== "string" || this.projectVisible(p.thread.projectId));
    const p = await plainly(this.rpc().request<any>(M.getThreadProjection, { threadId: id }));
    if (!sees(p)) return [];
    // T3 gives every run of a long thread, but not every message (0.1.18): the words of one that waits could be left out.
    if (queueIsWhole(p)) return queueOf(p);
    const all = await plainly(this.wholeThread(id));
    return sees(p) && sees(all) ? queueOf(all) : [];
  }

  async moveTargets(id: string): Promise<MoveTarget[]> {
    if (!this.seesNow(id)) return [];
    try {
      const r = await this.rpc().request<any>(M.handoffOptions, { threadId: id }, TARGETS_MS);
      return this.seesNow(id) ? moveTargetsOf(r) : [];
    } catch (e) { throw new Error(unknownCall(e) ? NO_MOVES : withoutPlaces(e instanceof Error ? e.message : String(e))); }
  }

  /**
   * Moves a thread to a computer T3 Code is linked to. T3 carries the conversation, the branch and what isn't committed,
   * and its agent goes on there at once. T3 owns a move once it has started, so this waits only a while for the outcome;
   * after that the thread's row has it (`WorkItem.moved`). T3 has no key for a move, so one whose outcome isn't known
   * is never sent again (`Local.retrySafe`): the row says what came of it.
   */
  private async move(action: Extract<ManageAction, { kind: "move" }>): Promise<Receipt> {
    const client = this.client;
    if (!client) return { ok: false, error: NOT_CONNECTED };
    const going = (h: Handoff | null | undefined) => goingTo(h, action.to, action.placeId);
    try {
      await client.request(M.handoffStart, { threadId: action.itemId, environmentId: action.to, ...(action.placeId ? { projectId: action.placeId } : {}) }, MOVE_SEEN_MS);
      return { ok: true };
    } catch (e) {
      if (unknownCall(e)) return { ok: false, error: NO_MOVES };
      const lost = e instanceof ConnectionError;
      if (lost && going(this.threads.get(action.itemId)?.handoff) === true) return { ok: true };
      // An error isn't the end of a move: T3 goes on with one whose answer from the other computer was lost, and says no
      // to a second call while the first goes on, before the row says so. So T3 is asked. Undefined: it didn't say.
      const now = await client.request<any>(M.getThreadProjection, { threadId: action.itemId }, SETTINGS_MS).then((p) => (p?.thread?.handoff ?? null) as Handoff | null, () => undefined);
      const there = going(now);
      if (there) return { ok: true };
      // At that computer, but perhaps by another's move, to another project.
      if (there === undefined) return { ok: false, error: "T3 Code says that thread went to that computer, but not to which project there.", unknown: true };
      return { ok: false, error: withoutPlaces(e instanceof Error ? e.message : String(e)), ...(lost || now === undefined || e instanceof RpcError && e.unsure ? { unknown: true as const } : {}) };
    }
  }

  /** T3's own scheduled tasks, in the projects 10 & 2 sees: the first list of its stream. */
  async tasks(): Promise<ThreadTask[]> {
    return (await this.allTasks().catch((e) => { if (unknownCall(e)) return []; throw new Error(withoutPlaces(describe(e))); })).map(({ projectId: _, runtimeMode: __, ...t }) => t);
  }
  private async allTasks() {
    if (!this.connected()) throw new Error(NOT_CONNECTED);
    const client = this.rpc();
    const all = await new Promise<any>((resolve, reject) => {
      let stop = () => {}, newest: unknown;
      const timer = setTimeout(() => { stop(); reject(new Error("T3 didn't give its scheduled tasks in time")); }, SETTINGS_MS);
      stop = client.stream(M.subscribeTasks, {}, (v) => {
        clearTimeout(timer);
        // The newest, where T3 sends several together.
        if (newest === undefined) queueMicrotask(() => { stop(); resolve(newest); });
        newest = v;
      }, (e) => { clearTimeout(timer); reject(e ?? new Error("T3 gave no scheduled tasks")); });
    });
    if (!this.connected()) throw new Error(NOT_CONNECTED);
    return tasksOf(all).filter((t) => t.projectId !== null && this.projectVisible(t.projectId));
  }
  async setTask(id: string, to: "on" | "off" | "run"): Promise<Receipt> {
    const policy = this.opts.policy;
    const refusal = () => !policy ? null : policy.t3 === false || !allows(policy, "set_task", "t3") ? "This machine's local policy doesn't allow that action."
      // Turned on, it starts work later with nobody asking, which an owner allows with `rules`.
      : to === "on" && rulesOf(policy) !== "start" ? "Turned on, that task starts work by itself, which this computer doesn't let 10 & 2 set up. Turn it on in T3 Code, or set `rules` to `start` in this computer's policy file." : null;
    const no = refusal();
    if (no) return { ok: false, error: no };
    // Only read so far: a failure here is known to have changed nothing.
    let task;
    try { task = (await this.allTasks()).find((t) => t.id === id); }
    catch (e) { return { ok: false, error: unknownCall(e) ? "T3 Code on this computer has no scheduled tasks yet. Update T3 Code there, then try again." : withoutPlaces(describe(e)) }; }
    try {
      if (!task) return { ok: false, error: "That scheduled task is no longer in T3 Code." };
      const now = refusal();
      if (now) return { ok: false, error: now };
      if (!this.connected()) return { ok: false, error: NOT_CONNECTED };
      if (!this.projectVisible(task.projectId!)) return { ok: false, error: "That scheduled task is outside 10 & 2's visible projects." };
      if (to !== "off" && policy && !withinCeiling(policy, { runtimeMode: (task.runtimeMode ?? "full-access") as LaunchProfile["runtimeMode"] }, "t3"))
        return { ok: false, error: "That scheduled task runs with more access than this computer lets 10 & 2 start work with." };
      await (to === "run" ? this.rpc().request(M.runTask, { id }) : this.rpc().request(M.setTaskEnabled, { id, enabled: to === "on" }));
      return { ok: true };
    } catch (e) { return { ok: false, error: withoutPlaces(describe(e)), ...(e instanceof ConnectionError || e instanceof RpcError && e.unsure ? { unknown: true as const } : {}) }; }
  }

  /** This computer's id in T3 Code, which a move from another names (`Moved.computerId`). */
  computerId: string | null = null;

  /** Whether a message to a thread at work joins its run. A command waits: T3 before 0.1.12 ran one in place of the turn's task. */
  private async steerable(id: string, message: string): Promise<boolean> {
    const t = this.threads.get(id);
    if (t?.activityRunStatus !== "running" || t.pendingRuntimeRequest || message.trimStart().startsWith("/")) return false;
    return takesSteer(await this.rpc().request<any>(M.getThreadProjection, { threadId: id }).catch(() => null));
  }

  get attaches(): boolean { return !!this.opts.attachment; }
  /** Files with T3 already, for the send (its key) that will name them. T3 drops one no message names after a while. */
  private readonly uploads = new Map<string, Uploaded[]>();
  private takeUploads(key: string): Uploaded[] {
    const files = this.uploads.get(key) ?? [];
    this.uploads.delete(key);
    return files;
  }

  /** Puts a send's files with T3 Code, naming them in no message yet: why it couldn't, with nothing sent, or null. */
  async prepare(action: Action, key: string): Promise<string | null> {
    const files = action.kind === "follow_up" || action.kind === "start_work" ? action.attachments ?? [] : [];
    if (!files.length || this.uploads.has(key)) return null;
    if (!this.opts.attachment) return "T3 Code can't take files from here. Nothing was sent.";
    const client = this.client, base = this.base;
    if (!client) return NOT_CONNECTED;
    const uploaded: Uploaded[] = [];
    for (const f of files) {
      const bytes = await this.opts.attachment(f.id).catch(() => null);
      if (!bytes || bytes.byteLength !== f.size) return `This computer no longer has “${f.name}”. Nothing was sent. Send it again.`;
      const image = T3_IMAGES.has(f.type) && f.size <= T3_IMAGE_MAX;
      const it = { type: image ? "image" as const : "file" as const, name: f.name, mimeType: f.type, sizeBytes: f.size };
      try {
        const { attachmentId, relativeUrl } = await client.request<{ attachmentId: string; relativeUrl: string }>(M.createUploadUrl, it);
        const url = new URL(relativeUrl, base);
        // T3's own server, whatever it answered with.
        if (url.origin !== new URL(base).origin) throw new Error("T3 gave an address that isn't its own");
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Buffer.from(bytes), redirect: "error", signal: AbortSignal.timeout(UPLOAD_MS) });
        await res.body?.cancel().catch(() => {});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        uploaded.push({ ...it, id: attachmentId });
      } catch (e) {
        this.opts.log(`t3: a file couldn't be handed over (${describe(e)})`);
        return "T3 Code couldn't take that file. Nothing was sent. Updating T3 Code may help.";
      }
    }
    this.uploads.set(key, uploaded);
    if (this.uploads.size > UPLOADS) this.uploads.delete(this.uploads.keys().next().value!);
    return null;
  }

  /**
   * Stops a running T3 thread: unblocks any held command on it first, then dispatches `run.interrupt` with `holdQueue`
   * (T3's Stop button semantics: interrupts the active run, holds its queue, and stops delegated tasks under it).
   */
  private async stopThread(threadId: string, commandId: string): Promise<Receipt> {
    if (!this.client || !this.loaded) return { ok: false, error: NOT_CONNECTED };
    let stoppedGate = false;
    if (this.gates.has(threadId)) {
      stoppedGate = await this.gates.stopWith(threadId, "Stopped from 10 & 2.");
    }
    const t = this.threads.get(threadId);
    let runId = t?.activeRunId ?? null;
    if (!runId && t && (ACTIVE.has(t.status) || t.activityRunStatus || t.blockedOnThreadWait || hasAwaitedBackgroundTasks(t) || this.runningSubagents().has(threadId))) {
      const p = await this.rpc().request<any>(M.getThreadProjection, { threadId }).catch(() => null);
      const runs: any[] = Array.isArray(p?.runs) ? p.runs : [];
      const active = [...runs].reverse().find((r) => typeof r?.id === "string" && !FINISHED.has(String(r.status ?? "")));
      runId = active?.id ?? t.latestRunId ?? null;
    }
    if (!runId) return stoppedGate ? { ok: true } : { ok: false, error: "That thread isn't running right now." };
    return this.dispatch({
      type: "run.interrupt",
      commandId,
      threadId,
      runId,
      reason: "Stopped from 10 & 2",
      holdQueue: true,
    });
  }

  /** Stops a held command with the user's words (gate.ts `gateSaid`); the same key again gets the first receipt. */
  private readonly stopped = new Map<string, Receipt>();
  private async stopHeld(threadId: string, words: string, key: string): Promise<Receipt> {
    const earlier = this.stopped.get(key);
    if (earlier) return earlier;
    const receipt: Receipt = (await this.gates.stopWith(threadId, words)) ? { ok: true } : { ok: false, unknown: true, error: "That command may have been answered at the computer already. 10 & 2 won't send it again." };
    this.stopped.set(key, receipt);
    if (this.stopped.size > 100) this.stopped.delete(this.stopped.keys().next().value!);
    return receipt;
  }

  /**
   * Answers a held command from the release path (`answer_hold`): only that hold, while it's held. Let it run only where
   * this computer lets 10 & 2 answer T3 Code (Stop it always: it lets nothing run).
   */
  async answerHold(threadId: string, questionId: string, run: boolean): Promise<Receipt> {
    if (!this.itemVisible(threadId)) return { ok: false, error: "That thread is outside 10 & 2's visible projects." };
    if (run && this.opts.policy && !answers(this.opts.policy, "t3")) return { ok: false, error: NOT_ANSWERING };
    return this.gates.answer(threadId, questionId, run);
  }

  /**
   * Holds a command on this computer's list of a Claude Code session if it's one of T3's Claude threads, in a project
   * 10 & 2 sees (the Claude adapter's `claimGate`): the thread then holds it until the phone's answer or a stop. False
   * when it isn't one: the Claude adapter decides. T3 says which Claude session each thread runs in its projection
   * (`providerThreads[].nativeThreadRef`); only threads with a run going are looked at, since the hook holds one.
   */
  async claimGate(session: string, socket: Socket, command: string, matched: string): Promise<boolean> {
    const threadId = await this.threadOf(session);
    if (!threadId || this.closed) return false;
    // A computer that doesn't let 10 & 2 answer T3 Code: stopped at once, as the Claude adapter stops its own.
    if (this.opts.policy && !answers(this.opts.policy, "t3")) { stopGate(socket, GATE_NOT_ALLOWED); return true; }
    if (!this.gates.hold(threadId, socket, command, matched, this.threads.get(threadId)?.title ?? "")) stopGate(socket, GATE_ONE_AT_A_TIME);
    return true;
  }

  private async threadOf(session: string): Promise<string | null> {
    const known = this.claudeSessions.get(session);
    if (known && this.itemVisible(known)) return known;
    if (!this.client || !this.loaded) return null;
    const working = [...this.threads.values()]
      .filter((t) => !t.archivedAt && !t.deletedAt && this.projectVisible(t.projectId) && (t.activityRunStatus || ACTIVE.has(t.status)))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, 20);
    for (const t of working) {
      const p = await this.rpc().request<any>(M.getThreadProjection, { threadId: t.id }).catch(() => null);
      for (const pt of p?.providerThreads ?? []) {
        const native = pt?.nativeThreadRef?.nativeId;
        if (pt?.driver === "claudeAgent" && typeof native === "string") this.claudeSessions.set(native, t.id);
      }
      if (this.claudeSessions.get(session) === t.id) return t.id;
    }
    return null;
  }

  private async launch(action: Extract<Action, { kind: "start_work" }>, commandId: string, files: Uploaded[]): Promise<Receipt> {
    if (this.revoked) return { ok: false, error: "10 & 2's access to T3 was revoked." };
    if (!this.client || !this.loaded) return { ok: false, error: NOT_CONNECTED };
    if (!this.projectInfo.has(action.placeId)) return { ok: false, error: "That project is no longer in T3." };
    let config: T3Config | null = null;
    try { config = await this.readConfig(); } catch (e) {
      this.opts.log(`t3: couldn't read T3's settings (${describe(e)}); ${action.model === undefined ? "starting new work on the project's own model" : "not starting on a model it may not offer"}`);
    }
    const settings = config?.settings ?? null;
    // T3 may have gone, or dropped the project, while its settings were read (or the worktree's start was found):
    // nothing has been sent yet.
    const gone = (): Receipt | null => {
      const why = this.revoked ? "10 & 2's access to T3 was revoked." : !this.connected() ? NOT_CONNECTED
        : !this.projectInfo.has(action.placeId) ? "That project is no longer in T3." : this.whyNot(action);
      return why ? { ok: false, error: why } : null;
    };
    const stopped = gone();
    if (stopped) return stopped;
    let model = this.modelFor(action.placeId, settings);
    if (action.model !== undefined) {
      // T3 takes any model on a launch and fails later, so the one asked for is checked against what T3 offers now.
      if (!config) return { ok: false, error: "T3 Code didn't say which models it offers just now. Try again in a moment." };
      const offer = offeredModels(action.placeId, config, null).find((o) => o.model.id === action.model);
      if (!offer) return { ok: false, error: "T3 Code doesn't offer that model for this project now." };
      // On a provider without the profile's mode, T3 quietly runs it asking first, and 10 & 2 never gives an OK.
      const modes = config.providers.find((p) => p.instanceId === offer.instanceId)?.supportedRuntimeModes;
      if (Array.isArray(modes) && !modes.includes(action.profile.runtimeMode)) return { ok: false, error: "In T3 Code that model would ask for your OK at each step, which 10 & 2 can't give. Choose another model." };
      // T3's own rule (pickModelSelection): the default again keeps its options; another model starts without any.
      model = instanceOf(model) === offer.instanceId && slugOf(model) === offer.slug ? model : { instanceId: offer.instanceId, model: offer.slug };
    } else if (!model) {
      return { ok: false, error: settings
        ? "T3 has no model to start it with here: no default model, or only one on a provider that's switched off. Choose a default model in T3's settings."
        : "T3 has no model to start it with: the project has no default model and no threads." };
    }
    const root = this.projectInfo.get(action.placeId)!.workspaceRoot;
    const base = action.profile.workspace === "worktree" && root ? await worktreeStart(root, this.opts.worktreeBase ?? "HEAD") : "HEAD";
    const lost = gone();
    if (lost) return lost;
    const client = this.client!;
    let threadId: string;
    try {
      const r = await client.request<{ threadId: string }>(M.launchThread, toLaunch(action, commandId, model, base, files));
      threadId = r.threadId;
    } catch (e) {
      if (e instanceof ConnectionError) return { ok: false, error: e.message, unknown: true };
      return { ok: false, error: e instanceof RpcError ? e.message : String(e), ...(e instanceof RpcError && e.unsure ? { unknown: true as const } : {}) };
    }
    // Started either way; waiting only lets the thread be named at once rather than after the next shell event.
    if (!this.threads.has(threadId)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => (this.arrivals.delete(threadId), resolve()), LAUNCH_SEEN_MS);
        this.arrivals.set(threadId, () => (clearTimeout(timer), resolve()));
      });
    }
    return { ok: true, itemId: threadId };
  }
  private async answer(action: Extract<Action, { kind: "follow_up" }>, requestId: string, commandId: string, files: Uploaded[]): Promise<Receipt> {
    const { itemId: threadId, message } = action;
    let questions: Question[];
    try {
      const p = await this.rpc().request<any>(M.getThreadProjection, { threadId });
      questions = (p.turnItems ?? []).find((i: any) => i.type === "user_input_request" && i.requestId === requestId)?.questions ?? [];
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    // A command may have been held, or the question answered, while it was read.
    if (this.gates.has(threadId)) return { ok: false, error: files.length ? NO_FILES_HELD : ANSWERED };
    if (this.threads.get(threadId)?.pendingRuntimeRequest?.id !== requestId) return { ok: false, error: ANSWERED };
    const changed = this.whyNot(action);
    if (changed) return { ok: false, error: changed };
    const answers = answersFor(questions, message);
    if ("error" in answers) return { ok: false, error: answers.error };
    return this.dispatch({ type: "runtime-request.respond", commandId, threadId, requestId, answers,
      // With the first question, whichever it is: the agent reads all of the answers at once.
      ...(files.length ? { attachmentsByQuestionId: { [questions[0]!.id]: files } } : {}) });
  }

  private async dispatch(command: Record<string, unknown>): Promise<Receipt> {
    if (this.revoked) return { ok: false, error: "10 & 2's access to T3 was revoked." };
    // Not before a new connection's own list: what's seen by the one before may be hidden now.
    if (!this.client || !this.connected()) return { ok: false, error: NOT_CONNECTED };
    try {
      await this.client.request(M.dispatchCommand, command);
      return { ok: true };
    } catch (e) {
      if (e instanceof ConnectionError) return { ok: false, error: e.message, unknown: true };
      return { ok: false, error: e instanceof RpcError ? e.message : String(e), ...(e instanceof RpcError && e.unsure ? { unknown: true as const } : {}) };
    }
  }

  watch(onChange: (ids: string[], urgent: boolean) => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.away();
    this.gates.close();
    if (this.authCheck) clearInterval(this.authCheck);
    if (this.configCheck) clearInterval(this.configCheck);
    this.stopStream?.();
    this.clearSettings();
    this.client?.close();
    if (this.session) await (this.auth.release ?? this.auth.revoke)(this.session.sessionId).catch(() => {});
    this.session = null;
  }

  private rpc(): RpcClient {
    if (!this.client) throw new Error("T3 is not connected");
    return this.client;
  }

  /** The session's token, renewed in its last hour (one request's, issued for less, in its last minute): once for every caller at a time (whole reads come in parallel). */
  private token(): Promise<string> {
    if (this.revoked || this.closed) return Promise.reject(new Error(this.revoked ? "revoked" : "closed"));
    const s = this.session;
    if (s && Date.parse(s.expiresAt) - Date.now() > (this.opts.onceMs === undefined ? 3600_000 : 60_000)) return Promise.resolve(s.token);
    this.renewing ??= (async () => {
      const next = await this.auth.issue();
      if (s) await this.auth.revoke(s.sessionId).catch(() => {});
      // Closed or revoked meanwhile: nothing would revoke it later.
      if (this.closed || this.revoked) {
        await this.auth.revoke(next.sessionId).catch(() => {});
        throw new Error(this.revoked ? "revoked" : "closed");
      }
      this.session = next;
      return next.token;
    })().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  /** `onceMs` from now, and on for as long as each brings enough of the threads. */
  private startLimit(ms: number): AbortSignal {
    const late = new AbortController();
    let from: RpcClient | null = null, had = 0;
    const look = () => {
      const got = this.client?.received ?? 0;
      if (got - (this.client === from ? had : 0) < ONCE_BYTES) return late.abort(new Error(`T3 sent no threads within ${ms / 1000} s`));
      from = this.client;
      had = got;
      this.deadline = setTimeout(look, ms);
    };
    this.deadline = setTimeout(look, ms);
    return late.signal;
  }

  /**
   * Whether one request looks again after a failure before its threads: while T3 is starting, until the limit; else for a
   * moment, as T3 may be between stopping and starting. Nothing is sent before `start` ends, so this repeats no send.
   */
  private again(e: unknown, issued: boolean): boolean {
    this.limit ??= this.startLimit(this.opts.onceMs!);
    if (this.limit.aborted) return false;
    const starting = loopback(this.base) ? t3Starting(this.opts.t3Home) : null;
    // T3's CLI may fail while T3 upgrades its database. One that's missing, hangs or fails otherwise won't get better.
    if (!issued) return starting === true && typeof (e as { code?: unknown }).code === "number";
    if (e instanceof RpcError && e.tag !== "Unavailable") return false;
    const now = Date.now();
    if (starting || this.failingAt === undefined) this.failingAt = now;
    return starting === true || now - this.failingAt < (starting === false && wasRefused(e) ? CLOSED_GRACE_MS : GRACE_MS);
  }

  private async connect(): Promise<void> {
    const once = this.opts.onceMs !== undefined;
    let refused = 0, reissued = false;
    while (!this.closed && !this.revoked) {
      let token: string | undefined;
      try {
        let client: RpcClient;
        try {
          // A T3 that restarted may be on another port: where it is now is read again each time.
          token = await this.token();
          this.base = this.opts.baseUrl ?? t3Origin(this.opts.t3Home);
          // Counted only from here: T3's CLI has its own timeout, and cut short it could leave a session nobody revokes.
          if (once) this.limit ??= this.startLimit(this.opts.onceMs!);
          client = await RpcClient.connect(this.base, token, this.limit);
        } catch (e) {
          // token() renews before expiry, so a 401 here means someone revoked the session.
          if (!(e instanceof RpcError && e.tag === "Unauthorized")) throw e;
          if (!once) return this.onRevoked();
          // One just issued for a single request is another T3's (its CLI doesn't match the server), and is still there.
          // One kept from an earlier call may only be out of date: one more, and nothing has been sent yet.
          const s = this.session!;
          this.session = null;
          await this.auth.revoke(s.sessionId).catch(() => {});
          if (!s.kept || reissued) throw e;
          reissued = true;
          continue;
        }
        this.live = false;
        this.client = client;
        this.retryMs = 1000;
        client.onClose((err) => {
          if (this.closed || this.client !== client) return;
          this.opts.log(`t3: connection lost (${err.message}); reconnecting`);
          this.live = false;
          this.client = null;
          this.clearSettings();
          if (this.loaded) this.emit([], false);
          if (once) {
            if (!this.loaded && this.again(err, true)) setTimeout(() => void this.connect(), ONCE_RETRY_MS);
            else this.failReady(err);
            return;
          }
          this.away();
          setTimeout(() => void this.connect(), this.retryMs);
          this.retryMs = Math.min(this.retryMs * 2, 30_000);
        });
        // A round trip more than the list, so only where that costs next to nothing.
        const { only } = this.opts;
        if (once && only !== undefined && loopback(this.base) && !((listOnly.get(this.base) ?? 0) > Date.now())) void this.subscribeOne(client, only);
        else this.subscribe(client);
        return;
      } catch (e) {
        if (once) {
          const issued = token !== undefined;
          if (!this.again(e, issued)) return this.failReady(e as Error);
          await new Promise((r) => setTimeout(r, issued ? ONCE_RETRY_MS : 1000));
          continue;
        }
        this.away();
        // T3 isn't running here, and asking again is nearly free: look every second, so it's fresh as soon as T3 is back,
        // and less often once it's closed for longer than a restart. Said once, not each time. Anything else (a slow
        // start, another host, its CLI failing) keeps backing off.
        if (this.session && wasRefused(e) && loopback(this.base)) {
          if (!refused) this.opts.log(`t3: connect failed (${describe(e)}); retrying every second, then every 10`);
          await new Promise((r) => setTimeout(r, ++refused < REFUSED_TRIES ? 1000 : 10_000));
          continue;
        }
        refused = 0;
        this.opts.log(`t3: connect failed (${describe(e)}); retrying in ${this.retryMs / 1000}s`);
        await new Promise((r) => setTimeout(r, this.retryMs));
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
      }
    }
  }

  private subscribe(client: RpcClient) {
    this.stopStream = client.stream(M.subscribeShell, {}, (v) => this.onShell(v), (err) => this.shellEnded(client, err));
  }

  private shellEnded(client: RpcClient, err: Error | null) {
    // A stream that ends while the socket stays open would freeze the briefing: reconnect.
    if (this.closed || this.client !== client) return;
    this.opts.log(`t3: shell stream ended${err ? `: ${err.message}` : ""}; reconnecting`);
    this.live = false;
    client.close();
  }

  /**
   * `subscribe` for one request about thread `id`. T3 makes its whole list anew for each subscriber, 0.6 s for 5000
   * threads. This asks for the thread's family (the threads from the same first one, its subagents among them: the same
   * rows, by the same query), then for the list's stream from there on: every project, what has changed since, and a
   * mark that this is all. `onShell` gets it in one go, as a list of the family, so nothing is checked against a row
   * from before the mark. Whatever isn't exactly so is left to the list.
   */
  private async subscribeOne(client: RpcClient, id: string): Promise<void> {
    const current = () => !this.closed && this.client === client;
    const { base } = this;
    const list = (listMs = 0) => {
      if (!current()) return;
      if (listMs) listOnly.set(base, Date.now() + listMs);
      this.subscribe(client);
    };
    let family: { threads?: ShellThread[]; snapshotSequence?: number } | null;
    try { family = await client.request(M.getThreadFamily, { threadId: id }, ONE_MS); } catch (e) { return list(e instanceof RpcError ? Infinity : SLOW_MS); }
    const { threads, snapshotSequence } = family ?? {};
    if (!Array.isArray(threads) || typeof snapshotSequence !== "number") return list(Infinity);
    // Not there: archived, gone, or from before T3 kept families. The list says which.
    const thread = threads.find((t) => t?.id === id);
    if (!thread) return list();
    // Working or not then depends on other threads' rows (`runningSubagents`), or what it waits for is told by one's title.
    if (!Array.isArray(thread.pendingBackgroundTasks)
      || thread.pendingBackgroundTasks.some((b) => b?.childThreadId && !b.description?.trim() && !threads.some((t) => t?.id === b.childThreadId))) return list();
    if (!current()) return;
    const held: any[] = [];
    let waiting = true;
    const stopWaiting = () => { waiting = false; clearTimeout(timer); };
    const giveUp = (listMs: number) => { stopWaiting(); this.stopStream?.(); list(listMs); };
    const timer = setTimeout(giveUp, ONE_MS, SLOW_MS);
    this.stopStream = client.stream(M.subscribeShell, { afterSequence: snapshotSequence, requestCompletionMarker: true }, (v: any) => {
      if (!waiting) return this.onShell(v);
      if (!held.length) {
        const snap = v?.kind === "snapshot" ? v.snapshot : null;
        if (!snap) return giveUp(Infinity);
        // Too much has changed to go on from there, so T3 sent its list after all (only that names its log).
        if (snap.threads?.length || snap.eventLogId !== undefined) { stopWaiting(); return this.onShell(v); }
        return void held.push({ ...v, snapshot: { ...snap, threads } });
      }
      if (v?.kind !== "synchronized") return void held.push(v);
      stopWaiting();
      for (const h of held) this.onShell(h);
    }, (err) => {
      // Refused, rather than cut off with the socket.
      if (waiting && current() && (err === null || err instanceof RpcError)) return giveUp(Infinity);
      stopWaiting();
      this.shellEnded(client, err);
    });
  }

  private membershipChanged(id: string, appended: boolean) {
    const state = this.listed;
    if (!state) return;
    state.membership.set(id, appended || !!state.membership.get(id));
    for (const child of this.children.get(id) ?? []) state.dirty.add(child);
  }

  private onShell(v: any) {
    const now = this.opts.now?.() ?? Date.now();
    if (v?.kind === "snapshot") {
      const snap = v.snapshot;
      let sameDefaults = true;
      // The first of a connection: a project it had before isn't one it has now.
      if (!this.live && Array.isArray(snap.projects)) {
        const has = new Set((snap.projects as Project[]).map((p) => p.id));
        for (const [id, p] of this.projectInfo) if (!has.has(id)) { this.projectInfo.delete(id); if (p.workspaceRoot) this.picks.delete(p.workspaceRoot); }
      }
      for (const p of (snap.projects ?? []) as Project[]) if (this.setProject(p)) sameDefaults = false;
      // Later snapshot frames refresh projects only and carry no threads; only a frame with
      // threads replaces the thread list. The first frame always counts, even empty: a machine
      // with no threads yet is still loaded.
      if ((snap.threads ?? []).length === 0 && this.live) return this.recatalog(sameDefaults);
      this.listed = undefined;
      // What became of these while it wasn't connected isn't known.
      this.archived.clear();
      const connecting = !this.live;
      let regrouped = false;
      const changed: string[] = [];
      const seen = new Set<string>();
      const vis = this.visibleProjects();
      this.activeSubagents.clear();
      this.byProject.clear();
      this.children.clear();
      this.busy.clear();
      for (const t of (snap.threads ?? []) as ShellThread[]) {
        if ("lastVisitedAt" in t) this.visits = true;
        const before = this.threads.get(t.id);
        if (this.groupsEnabled && (before?.group?.id !== t.group?.id || before?.group?.name !== t.group?.name) || !!before?.pinnedAt !== !!t.pinnedAt) regrouped = true;
        seen.add(t.id);
        this.threads.set(t.id, t);
        this.arrived(t.id, vis);
      }
      for (const id of [...this.threads.keys()]) {
        if (!seen.has(id)) {
          this.threads.delete(id);
          this.keys.delete(id);
          this.wrote.delete(id);
          changed.push(id);
        }
      }
      // Map order survives reconnects and breaks ties between equally recent models.
      for (const t of this.threads.values()) this.index(t);
      const running = this.runningSubagents(vis);
      for (const t of (snap.threads ?? []) as ShellThread[]) {
        const key = digestKey(t, now, running.has(t.id));
        if (this.keys.get(t.id) !== key) changed.push(t.id);
        this.keys.set(t.id, key);
      }
      this.loaded = true;
      this.live = true;
      this.markReady();
      if (changed.length) this.emit(changed, changed.some((id) => !!this.threads.get(id)?.pendingRuntimeRequest), vis);
      if (regrouped) this.emit([], false);
      // Once the shell has loaded on a connection, what each project offers (and, until then, what it last did).
      this.recatalog();
      if (connecting) {
        this.emit([], false); // A reconnect can bring the same threads back, or none.
        if (this.client) this.watchSettings(this.client);
        void this.refreshConfig();
      }
      return;
    }
    if (v?.kind === "project.updated" && v.project) {
      const changed = this.setProject(v.project);
      return this.recatalog(!changed);
    }
    if (v?.kind === "project.removed" && v.projectId) {
      this.listed = undefined;
      const root = this.projectInfo.get(v.projectId)?.workspaceRoot;
      if (root) this.picks.delete(root);
      this.projectInfo.delete(v.projectId);
      this.emit([...(this.byProject.get(v.projectId)?.threads.keys() ?? [])], false);
      return;
    }
    if (v?.kind === "thread.removed" && v.threadId) {
      const removed = this.threads.get(v.threadId);
      if (removed && this.threads.delete(v.threadId)) {
        this.archived.set(removed.id, removed.projectId);
        if (this.archived.size > 200) this.archived.delete(this.archived.keys().next().value!);
        this.membershipChanged(removed.id, false);
        this.listed?.dirty.add(removed.id);
        this.unindex(removed);
        this.followNewest(removed.projectId);
        this.keys.delete(v.threadId);
        this.wrote.delete(v.threadId);
        this.tested.forget(v.threadId);
        const affected = [v.threadId, ...this.refreshLegacyAncestors(removed, now)];
        this.emit(affected, false);
      }
      return;
    }
    if (v?.kind === "thread.updated" && v.thread) {
      const raw = v.thread as ShellThread;
      const t = v.location && v.location !== "active" && raw.archivedAt == null ? { ...raw, archivedAt: new Date(now).toISOString() } : raw;
      if ("lastVisitedAt" in t) this.visits = true;
      const before = this.threads.get(t.id);
      // The next delta includes even updatedAt-only frames. Revisit membership on a change
      // to visibility, order or icon root. Ancestors are refreshed below.
      if (!before || before.projectId !== t.projectId || !!(before.archivedAt || before.deletedAt) !== !!(t.archivedAt || t.deletedAt)
        || (before.worktreePath !== t.worktreePath && !this.projectInfo.get(t.projectId)?.workspaceRoot))
        this.membershipChanged(t.id, !before);
      this.listed?.dirty.add(t.id);
      this.threads.set(t.id, t);
      this.archived.delete(t.id);
      if (before && before.projectId !== t.projectId) this.unindex(before);
      this.index(t);
      if (before && before.projectId !== t.projectId) {
        // A move inserts the row at the end of the destination index. Restore shell order for
        // newThreadModel's tie-break between equally recent threads. Moves are rare.
        const group = this.byProject.get(t.projectId)!;
        group.threads.clear();
        for (const row of this.threads.values()) if (row.projectId === t.projectId) group.threads.set(row.id, row);
        this.followNewest(before.projectId);
      }
      this.followNewest(t.projectId, t, before);
      this.arrived(t.id);
      const needsSubagents = t.pendingBackgroundTasks === undefined || t.lineage?.relationshipToParent === "subagent";
      const running = needsSubagents ? this.runningSubagents() : undefined;
      const key = t.archivedAt || t.deletedAt ? "gone" : digestKey(t, now, running ? running.has(t.id) : false);
      if (key === "gone") this.tested.forget(t.id);
      const changed: string[] = [];
      if (this.keys.get(t.id) !== key) {
        this.keys.set(t.id, key);
        changed.push(t.id);
      }
      if (before?.lineage?.parentThreadId !== t.lineage?.parentThreadId || before?.lineage?.relationshipToParent !== t.lineage?.relationshipToParent)
        changed.push(...this.refreshLegacyAncestors(before, now, running));
      changed.push(...this.refreshLegacyAncestors(t, now, running));
      if (!changed.length) {
        if (this.groupsEnabled && (before?.group?.id !== t.group?.id || before?.group?.name !== t.group?.name) || !!before?.pinnedAt !== !!t.pinnedAt) this.emit([], false);
        return;
      }
      this.emit(changed, !!t.pendingRuntimeRequest && t.pendingRuntimeRequest.id !== before?.pendingRuntimeRequest?.id);
    }
  }

  /** Re-keys ancestors without `pendingBackgroundTasks` when a subagent updates or disappears. */
  private refreshLegacyAncestors(t: ShellThread | undefined, now: number, running?: Map<string, ShellThread[]>): string[] {
    if (!t || t.lineage?.relationshipToParent !== "subagent" || !t.lineage.parentThreadId) return [];
    const active = running ?? this.runningSubagents();
    const changed: string[] = [];
    const seen = new Set<string>([t.id]);
    let pid: string | null | undefined = t.lineage.parentThreadId;
    for (let depth = 0; depth < 20 && pid && !seen.has(pid); depth++) {
      seen.add(pid);
      const parent = this.threads.get(pid);
      if (!parent) break;
      if (parent.pendingBackgroundTasks === undefined && !parent.archivedAt && !parent.deletedAt) {
        this.listed?.dirty.add(pid);
        const key = digestKey(parent, now, active.has(parent.id));
        if (this.keys.get(parent.id) !== key) {
          this.keys.set(parent.id, key);
          changed.push(parent.id);
        }
      }
      pid = parent.lineage?.relationshipToParent === "subagent" ? parent.lineage.parentThreadId : null;
    }
    return changed;
  }

  /**
   * With no default in T3's settings a start with no model runs on the project's newest thread's: when a thread used on
   * another instance makes that change, the project's models are listed again, that instance first, so the brain's
   * "Opus" (no provider said) is the one a plain start would use, not one up to 10 minutes old.
   */
  private followNewest(projectId: string, updated?: ShellThread, before?: ShellThread) {
    if (!this.config || !this.firsts.has(projectId)) return;
    const settings = this.config.settings;
    const currentFirst = this.firsts.get(projectId);
    if (updated && before && before.projectId === projectId && updated.updatedAt >= before.updatedAt
      && Boolean(updated.modelSelection) === Boolean(before.modelSelection)
      && instanceOf(updated.modelSelection) === currentFirst && instanceOf(before.modelSelection) === currentFirst
      && (currentFirst === null || instanceOn(settings, projectId, currentFirst))) {
      return;
    }
    const first = instanceOf(this.modelFor(projectId, settings));
    if (first === currentFirst) return;
    // Switching to a catalog this config already produced changes just this project. A change in
    // visibility still needs a complete pass, including any project that has become visible again.
    const models = this.choices.get(catalogChoice(settings, projectId, first));
    if (!models || !this.sameProjects(this.visibleProjects())) return this.recatalog();
    this.firsts.set(projectId, first);
    if (this.catalogs.get(projectId) === models) return;
    this.catalogs.set(projectId, models);
    for (const l of this.listeners) l([], false);
  }

  private arrived(id: string, vis?: Set<string>) {
    this.arrivals.get(id)?.();
    this.arrivals.delete(id);
    this.wroteMoved(id, vis);
  }

  /**
   * T3's last user write moved, or a thread is first seen with one in the last `WROTE_CHECK_MS`: the thread is read, one
   * at a time, for what a person typed (`personWrites`), and reported again once known.
   */
  private wroteMoved(id: string, vis?: Set<string>) {
    const t = this.threads.get(id);
    const raw = t?.latestUserAuthoredMessageAt ?? null;
    const had = this.wrote.get(id);
    if ((had && had.raw === raw) || this.reading.has(id) || !t || !(vis?.has(t.projectId) ?? this.projectVisible(t.projectId))) return;
    if (!raw) return void this.wrote.set(id, { raw, writes: had?.writes ?? [] });
    if (!had && (this.opts.now?.() ?? Date.now()) - Date.parse(raw) > WROTE_CHECK_MS) return void this.wrote.set(id, { raw, writes: [] });
    this.reading.add(id);
    this.reads = this.reads.then(async () => {
      try {
        const p = await this.rpc().request<any>(M.getThreadProjection, { threadId: id });
        if (this.threads.has(id)) {
          this.wrote.set(id, { raw, writes: personWrites(p.messages ?? []) });
          this.listed?.dirty.add(id);
        }
      } catch (e) {
        this.opts.log(`t3: couldn't read who last wrote in a thread (${describe(e)}); trying again at its next change`);
      } finally {
        this.reading.delete(id);
      }
      if (this.wrote.get(id)?.raw === raw) this.emit([id], false);
      // Moved again while it was read.
      if ((this.threads.get(id)?.latestUserAuthoredMessageAt ?? null) !== raw) this.wroteMoved(id);
    });
  }

  /** Whether T3 gave a new project or changed the default model used to order its catalog. */
  private setProject(p: Project): boolean {
    const before = this.projectInfo.get(p.id);
    const modelChanged = !before || JSON.stringify(before.defaultModelSelection) !== JSON.stringify(p.defaultModelSelection ?? null);
    const changed = !before || before.title !== p.title || before.workspaceRoot !== p.workspaceRoot;
    const wasVisible = this.listed?.visible.has(p.id);
    if (changed) this.listed = undefined;
    const pick = iconPick(p);
    const repicked = !!p.workspaceRoot && this.picks.get(p.workspaceRoot) !== pick;
    if (before?.workspaceRoot && before.workspaceRoot !== p.workspaceRoot) this.picks.delete(before.workspaceRoot);
    if (p.workspaceRoot) {
      if (pick) this.picks.set(p.workspaceRoot, pick);
      else this.picks.delete(p.workspaceRoot);
    }
    this.projects.set(p.id, p.title);
    this.projectInfo.set(p.id, { id: p.id, title: p.title, defaultModelSelection: p.defaultModelSelection ?? null, workspaceRoot: p.workspaceRoot, repositoryIdentity: p.repositoryIdentity ?? null });
    if (!this.loaded || !this.opts.visible) return modelChanged;
    // A project-only refresh often repeats every project. Touching every thread would make the
    // next delta a full download. A moved symlink can still hide a whole project, including a hold.
    const shown = this.projectVisible(p.id);
    if (changed || (wasVisible !== undefined && shown !== wasVisible) || (!shown && this.gates.ids().some((id) => this.threads.get(id)?.projectId === p.id))) {
      this.emit([...(this.byProject.get(p.id)?.threads.keys() ?? [])], false, shown ? new Set([p.id]) : new Set());
    } else if (shown && (repicked || before.repositoryIdentity?.name !== p.repositoryIdentity?.name)) {
      for (const l of this.listeners) l([], false);
    }
    return modelChanged;
  }

  private emit(ids: string[], urgent: boolean, vis?: Set<string>) {
    const projectVis = vis ?? (ids.length > 1 ? this.visibleProjects() : undefined);
    const isVis = (id: string) => {
      const t = this.threads.get(id);
      return !!t && (projectVis?.has(t.projectId) ?? this.projectVisible(t.projectId));
    };
    const visible: string[] = [];
    for (const id of ids) {
      const ok = isVis(id);
      // A held command of a thread no longer shown (archived, removed, its project hidden) is stopped: nobody can answer it.
      if (this.gates.has(id) && !ok) this.gates.drop(id, GATE_NOT_SHOWN);
      if (ok) {
        this.exposed.add(id);
        visible.push(id);
      } else if (this.exposed.delete(id)) {
        visible.push(id);
      }
    }
    // An empty input announces a change to the work system itself, including loss of its session.
    if (!ids.length || visible.length) for (const l of this.listeners) l(visible, urgent);
  }
}
