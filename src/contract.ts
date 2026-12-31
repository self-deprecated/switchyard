// The generic contract between the brain and a work system (T3 Code is the first).
// Nothing above this file knows about threads, projects or T3's wire format.

export type ItemStatus = "running" | "waiting" | "completed" | "failed" | "cancelled" | "idle";

/** A user-named collection of threads. Its id spans projects and machines, within one account. */
export type ThreadGroup = { id: string; name: string; redacted?: true };
export type GroupCapability = { enabled: boolean; canEdit: boolean };

/** Project only these fields from an untrusted shell row, connector view or saved snapshot. */
export function readThreadGroup(value: unknown): ThreadGroup | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { id, name, redacted } = value as Partial<ThreadGroup>;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
      typeof name !== "string" || !name.trim() || name.length > 80 || /\p{Cc}/u.test(name)) return undefined;
  return { id, name, ...(redacted === true ? { redacted } : {}) };
}

export type WorkItem = {
  id: string;
  title: string;
  /** What the item belongs to, spoken as-is ("nix", "screen-gate"). */
  group: string;
  /** Separate from the project. Null means known ungrouped. Absent when unavailable or disabled. */
  threadGroup?: ThreadGroup | null;
  /**
   * On a computer that isn't the brain's own, `group` says which ("expo, on Studio"): the project alone ("expo") and
   * the computer as it's said ("Studio"). Unset otherwise: the group is the project.
   */
  project?: string;
  machine?: string;
  status: ItemStatus;
  updatedAt: string;
  settled: boolean;
  /** When it was settled, for a connector choosing which settled threads to list. Never sent to the brain. */
  settledAt?: string | null;
  /** Set only while the snooze is in effect. */
  snoozedUntil: string | null;
  /** The item this one was spawned by (a subagent's parent), or null for top-level work. */
  parentId: string | null;
  /** The system itself says it is blocked on the user. */
  pendingQuestion: boolean;
  /** When the item's latest run finished, if the system says. */
  lastRunAt?: string | null;
  /** Which question it's waiting on, when it is, so the same question isn't news twice. */
  questionId?: string | null;
  /**
   * What it's waiting on, when the work system says: a question the user answers ("input"), or a permission or
   * approval ("approval"), which 10 & 2 never gives, so it's answered at the computer. Unset when it can't tell, or
   * from a connector before it said (docs/launch/engine.md, stage 2).
   */
  questionKind?: "input" | "approval";
  /** When the user last opened it in the system itself: a watermark of its `updatedAt`, if the system tracks visits. */
  visitedAt?: string | null;
  /** When the user last wrote in it, if the system says. */
  wroteAt?: string | null;
  /**
   * When you last wrote in it yourself, as its work system records it (docs/launch/engine.md §11 stage 3.9; connectors
   * from this change on): `at`, the last message you typed in the agent's own app on a computer or in T3 Code's phone
   * app; `desk`, the last known to be typed on a computer (not OpenCode's or Pi's, whose plugins and extensions write the
   * user's message too, nor a Claude Code turn relayed from Slack or an email). Never one of 10 & 2's own sends, nor
   * anything an agent, a script, a schedule or the work system wrote as yours (a usage limit's resume, a notice, a
   * relayed answer, a headless run's prompt): what it can't say a person typed isn't counted. Null for none it has read. Absent from an older connector:
   * nothing its messages say is taken as you writing.
   */
  typed?: { at: string | null; desk: string | null };
  /** When the item was started, if the system says (connectors 0.10.0 on). */
  createdAt?: string | null;
  /**
   * Whether the connector reads this thread's test runs (`Report.checks`, docs/launch/engine.md §11 stage 3.10): true
   * where it does, false where its work system isn't covered (Cursor). Absent from an older connector, which doesn't say:
   * never read as "no test ran" or as a pass.
   */
  testRuns?: boolean;
  /**
   * It holds a command on its computer's list until the user lets it run from the phone, or it's stopped (Commands that
   * wait, docs/launch/engine.md §11 stage 4; Fable's 4-H2): `pendingQuestion` is true and `questionId` is the hold's own
   * (`g-…`, new each hold). Never answered by a follow-up: only `answerHold` lets it run. Absent from an older connector.
   */
  gate?: Gate;
  /** Content-hash key into the adapter's project `icons` map (what its work system shows for the project, else the
   *  repository's own favicon). Absent when none found. */
  icon?: string;
  /** It's moving, or has moved, to another computer its work system is linked to: the copy here only reads once moved. */
  moved?: Moved;
  /** The pull requests its work system links to it, as it last saw them. */
  pullRequests?: LinkedPullRequest[];
  /** Pinned in its work system. */
  pinned?: true;
};

/**
 * `to`: the other computer as the work system calls it, and `computerId` its id there (`Adapter.computerId` is a
 * computer's own). `itemId`: the thread's new id on it, which isn't one here.
 */
export type Moved = { state: "moving" | "moved" | "failed"; to: string; computerId: string; itemId?: string; why?: string };
/** `state`, `checks`, `review` and `merge` are the work system's own words, in lower case; absent when it hasn't seen them. */
export type LinkedPullRequest = { number: number; repo: string; url: string; title?: string; state?: string; draft?: true; checks?: string; review?: string; merge?: string };
/** A message waiting for a thread's run to end. `held`: kept back by a stop, until released or the next message. */
export type QueuedMessage = { id: string; text: string; at?: string; held?: true; files?: number };
/** Where a thread can move. `why`: why it can't go there now. `places`: more than one project fits, so one is named (`move`'s `placeId`). */
export type MoveTarget = { id: string; name: string; why?: string; places?: { id: string; name: string }[] };
/** One of the work system's own scheduled tasks. */
export type ThreadTask = { id: string; title: string; enabled: boolean; when: { at: string; weekdays?: number[] } | { everyMs: number } | { once: string } | { webhook: true }; nextAt: string | null; lastAt: string | null; last: string };

/**
 * Which settled threads a computer leaves out of its list: those with no activity for `days` (null: none for that
 * reason). `left`: how many top-level threads aren't listed, for any reason.
 */
export type Older = { days: number | null; left: number };
/** The top-level threads a computer lists, open (Later's too) and settled, and what it leaves out. */
export type ListedThreads = Older & { open: number; settled: number };

/**
 * A command a computer holds (Commands that wait; connector/src/gate.ts): the whole Bash call as the phone shows it
 * (credentials masked, spaces collapsed, at most 120 characters), the command on the list it ran (`matched`, "terraform
 * apply -auto-approve", which names it), and since when (ISO).
 */
export type Gate = { command: string; matched: string; since: string };

// Opaque provider IDs can include both a runtime request and a tool call ID. Never
// truncate one or treat an invalid assertion as permission to send a plain reply.
export const MAX_QUESTION_ID = 4096;
export const isQuestionId = (id: unknown): id is string =>
  typeof id === "string" && id.length <= MAX_QUESTION_ID && id.trim().length > 0;

/** What a follow-up would answer (or stop) in the work system. Null means there was no prompt.
 * A missing snapshot on an older draft carries no such assertion. Never store the question text. */
export type ReplyPrompt = { kind: "input" | "approval" | "held" | "unknown"; id: string | null } | null;
export const replyPromptOf = (item: WorkItem): ReplyPrompt => item.pendingQuestion || item.gate
  ? { kind: item.gate ? "held" : item.questionKind ?? "unknown", id: item.questionId ?? null }
  : null;
export const sameReplyPrompt = (a: ReplyPrompt | undefined, b: ReplyPrompt | undefined) =>
  a === b || (!!a && !!b && a.kind === b.kind && a.id === b.id);

/** Preserve an explicit "no question" across storage and the link. Don't forward any other fields. */
export function readReplyPrompt(value: unknown): ReplyPrompt | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { kind, id } = value as Partial<NonNullable<ReplyPrompt>>;
  if (kind !== "input" && kind !== "approval" && kind !== "held" && kind !== "unknown") return undefined;
  return id === null || typeof id === "string" ? { kind, id } : undefined;
}

/**
 * One kind of check a run ran on the computer (its tests, a build or a lint), from the commands' exit codes or their
 * runner's own summary read there, never the agent's words (docs/launch/engine.md §11 stage 3.10; spike/run-receipts).
 * `ok`: its last run of that kind passed; `runs` and `failed`: how many of that kind it ran and how many failed;
 * `label`: which runner, in at most two words from a fixed table or the machine's own policy ("pnpm test"), never the
 * command or its output; `stale`: it changed files after that last run; `edited`: it changed files before it, in the
 * same run.
 */
export type CheckRun = { ok: boolean; runs: number; failed: number; label: string; stale?: true; edited?: true };
/** A run's checks, by kind: absent when it ran none the connector recognised. */
export type Checks = { tests?: CheckRun; build?: CheckRun; lint?: CheckRun };

/**
 * The first thing the user asked an item, and when (the message's own time). `complete`: the system read the item from
 * its start, so this is truly the first; false when only a recent window was read (a long T3 thread), so this is the
 * oldest ask that window holds.
 */
export type FirstAsk = { text: string; at: string; complete: boolean };

/**
 * Which reply a report's text is: the run it ended, the message, and when that run finished. A later run that ends
 * without a reply (a failure, a cancel) moves `lastRunAt` but not this, so it never makes an old reply look new.
 * `byAgent`: the agent started that run itself, as T3 does when a background task it left running finishes, so the reply
 * goes on from the one before it rather than answering the user.
 */
export type ReplyRef = { runId: string | null; messageId: string; at: string; byAgent?: true };

/**
 * One of an item's replies, from any finished run: its text, and the user's message that started that run (none for a
 * run the agent started itself).
 */
export type PastReply = ReplyRef & { text: string; prompt: string | null };

/**
 * Metadata for a prose document linked by a thread's reply (connectors after 0.12.0, opt-in): never carries a file
 * path. `id` is opaque and bound to its thread on the connector; `contentHash` changes whenever the file's text does.
 */
export type DocSummary = {
  id: string;
  name: string;
  chars: number;
  words: number;
  minutes: number;
  headings: string[];
  contentHash: string;
  reason: "review_wait" | "primary_link" | "session_plan" | "secondary_link";
  offer: "primary" | "secondary";
};

/** The redacted text of a linked document fetched through `read_document`. */
export type DocumentText = { id: string; name: string; text: string; contentHash: string };

/** Query parameters for `read_usage` (coding-agent token spend and/or live provider quota limits). */
export type UsageQuery = {
  kind: "tokens" | "limits" | "all";
  /** Inclusive start day ("YYYY-MM-DD") for token/cost summary; defaults to today in `timeZone`. */
  sinceDay?: string;
  /** Inclusive end day ("YYYY-MM-DD") for token/cost summary; defaults to `sinceDay`. */
  untilDay?: string;
  /** IANA time zone for day bucketing; defaults to the machine's own time zone. */
  timeZone?: string;
  /** Force a fresh probe of live provider quota limits before reading. */
  refresh?: boolean;
};

/** One timed or spend-based quota window reported by a provider or quota hub. */
export type UsageWindow = {
  id: string;
  kind: "session" | "weekly" | "monthly" | "other";
  label: string;
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
};

/** Live quota / rate-limit state for one provider instance or external quota-hub account. */
export type UsageLimitAccount = {
  provider: string;
  driver?: string;
  source?: string;
  plan?: string;
  /** Opaque hashed credential identity for cross-machine deduplication (never raw credentials). */
  accountKey?: string;
  checkedAt?: string;
  windows: UsageWindow[];
  zeroSpendCap?: boolean;
  resetCredits?: { availableCount: number; nextExpiresAt?: string };
  needsUsageAccess?: boolean;
  unavailable?: { reason: string; message?: string };
};

/** One day × provider × model token/cost rollup from local coding-agent transcripts. */
export type UsageTokenBucket = {
  day: string;
  provider: string;
  model: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
  sessions: number;
};

/** Opaque per-source dedupe metadata (paths are hashed on the machine and never leave it). */
export type UsageDedupeSource = {
  key: string;
  provider: string;
  status: "ok" | "missing" | "partial" | "failed";
  distinctSessions: number;
  refreshing?: boolean;
};

/** One machine's coding-agent usage snapshot (token spend and/or live quota limits). */
export type UsageSnapshot = {
  machine?: string;
  readAt: string;
  timeZone: string;
  sinceDay: string;
  untilDay: string;
  buckets?: UsageTokenBucket[];
  sources?: UsageDedupeSource[];
  accessRequests?: string[];
  summaryError?: string;
  limits?: UsageLimitAccount[];
  limitsError?: string;
};

export type Report = {
  /** The agent's last reply from a finished run, untrimmed. */
  text: string;
  /** While a run is going: the latest note from that run, which is progress, not a result. */
  progress?: string | null;
  /** The open question, when the system tracks one explicitly. */
  question: string | null;
  /**
   * The open question's own options, exactly as the work system lists them, when it asks one question with two or more
   * and holds it open for 10 & 2 to answer: a follow-up that is one of them, word for word, selects it. Null otherwise
   * (several questions at once, one with no options, a permission or a plan to approve, a question only the terminal
   * can answer); absent from a connector before it said (docs/launch/engine.md, stage 2).
   */
  choices?: string[] | null;
  /** Which reply `text` is, when the system says. */
  reply?: ReplyRef | null;
  /**
   * When the replies before it finished, newest first (at most nine), when the system says: what counts how many the user
   * hasn't heard without fetching them. Each is the `at` that `replies` gives for that reply. Empty: there are none.
   */
  earlier?: string[];
  /**
   * What the run `reply` ends ran of its checks (stage 3.10), when the connector reads test runs for this thread
   * (`WorkItem.testRuns`) and it ran any it recognised.
   */
  checks?: Checks;
  /**
   * The run `reply` ends had its checks, but they couldn't be read this time (its work system's record locked or
   * refused): `checks` absent then isn't "no check ran" (the review's finding on 3.10). Absent from older connectors.
   */
  checksUnread?: true;
  /** While a run is going: what it has run of its checks so far, as far as its newest work shows. */
  running?: Checks;
  /**
   * When the run still going took the user's latest words (its start, or a message steered into it): a run a follow-up
   * is queued behind isn't taken for the follow-up's.
   */
  runningSince?: string;
  /**
   * The run still going's id, as its reply will carry it (`ReplyRef.runId`), when the connector says (the review of
   * 45ec9eccdf6f, F6): a mid-run pass told later is told by that run's own end, never another run's.
   */
  runningId?: string;
  /** A held command (Commands that wait; `WorkItem.gate`): `question` is "wants to run <command>", with no `choices`. */
  gate?: Gate;
  /** Prose documents linked by the reply (when the machine's connector opted into document reading). */
  docs?: DocSummary[];
  /** Additive state declared by the agent through `10and2 done` (docs/launch/agent-cli.md); expires on next run. */
  declared?: DeclaredHint;
};

/** Setup checks only the last finished reply. No question, progress text or other metadata can substitute.
 * Only a connector checking the source locally can confirm this. */
export type SetupResult = "read" | "empty" | "failed";
export function checkReport(report: unknown): SetupResult {
  if (!report || typeof report !== "object" || Object.hasOwn(report, "error")) return "failed";
  const { text, question } = report as Partial<Report>;
  if (typeof text !== "string" || (question !== null && typeof question !== "string")) return "failed";
  return text.trim() ? "read" : "empty";
}

/** Additive hints declared by an agent through `10and2 done`; never lowers a failure or overrides receipts. */
export type DeclaredHint = {
  summary?: string;
  yours?: string;
  held?: string;
  docId?: string;
  runId?: string | null;
  at: string;
};

/**
 * A model a new thread's coding agent can start on, as its coding app offers it in one place: never the model 10 & 2
 * itself runs on (brain/src/models.ts). `id`: the connector's own, sent back as start_work's `model` and never said;
 * `name`: what the user says and hears ("Claude Opus 5.5"); `provider`: what serves it, as the coding app names it,
 * where it has more than one (T3 Code's provider instances: "Claude", "Claude Proxy", "Codex"), from connectors after
 * 0.10.0. One per name and provider in a place, the one a start with none would use first.
 */
export type CodingModel = { id: string; name: string; provider?: string };

/**
 * Where new work can start. `folder`: the end of its checkout's path ("mono/nix"), and `repo`: its repository's name
 * ("mono-nix"), from connectors 0.7.0 on: other names the user may say for it, and how two places with one name are told
 * apart (places.ts). `models`: what a new thread there can be started on (docs/launch/thread-model.md), from connectors
 * after 0.10.0 on; empty where its coding app offers no choice through 10 & 2, absent from an older connector.
 */
export type Place = { id: string; name: string; /** When an item there was last active, if any. */ activeAt: string | null; folder?: string; repo?: string; models?: CodingModel[] };

/**
 * A place as `tenandtwo://work` carries it: its `models` named by `catalog`, a key into the view's `catalogs`, since
 * most places share one list. A connector packs them; the brain's RemoteAdapter unpacks them into `Place.models`.
 */
export type WirePlace = Omit<Place, "models"> & { catalog?: string };

/**
 * What new work runs with. Voice only ever names a profile; this is the most it can ask for. `workspace`: a fresh
 * worktree (starting where that machine's connector settings say), or the project's own checkout.
 */
export type LaunchProfile = {
  name: string;
  workspace: "worktree" | "root";
  runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  interactionMode: "default" | "plan";
};

/**
 * A file that goes with a message. `id`: the SHA-256 of its bytes, in lower-case hex; the host keeps the bytes and gives
 * them by it (`AdapterOptions.attachment`), so an action never carries a path. `type`: its MIME type; `size`, in bytes.
 */
export type Attachment = { id: string; name: string; type: string; size: number };
/** Only to a work system that takes them (`LocalAdapter.adapter.attaches`); any other refuses the whole message. */
type Attached = { attachments?: Attachment[] };

export type Action =
  /**
   * `questionId`: an answer to that question only (a tap or a reply to a known input prompt). The computer sends it only while the
   * thread asks that question by the work system's latest view, so an answer to one question never answers the next.
   */
  | { kind: "follow_up"; itemId: string; message: string; questionId?: string; /** Checked again on the computer after permissions. */ replyPrompt?: ReplyPrompt } & Attached
  | { kind: "settle"; itemId: string }
  | { kind: "snooze"; itemId: string; until: string }
  /** Undoing a snooze or a settle: only from a tap on the phone, never by voice. */
  | { kind: "unsnooze"; itemId: string }
  | { kind: "unsettle"; itemId: string }
  | { kind: "archive"; itemId: string }
  /** Stops a running thread or session (interrupts its active run). */
  | { kind: "stop"; itemId: string }
  /**
   * `title`: the brain's, made from the prompt (titles.ts). None: the work system names the thread (T3 Code's
   * `generateTitle`; Claude Code by itself). `model`: one of the place's `models` by its `id`, only to a connector whose
   * start_work schema lists it; none: the coding app's own default, as before.
   */
  | { kind: "start_work"; placeId: string; title?: string; message: string; profile: LaunchProfile; model?: string } & Attached;

/** What a work system can do with a thread beyond talking to it and tidying it: only T3 Code, so the others' adapters never see one. */
export type ManageAction =
  /** Lets the messages a stop held go. The next message to the thread does too. */
  | { kind: "queue_resume"; itemId: string }
  /** One waiting message (`QueuedMessage.id`): dropped, its words replaced, or put to the run going on now. */
  | { kind: "queue_cancel"; itemId: string; queuedId: string }
  | { kind: "queue_edit"; itemId: string; queuedId: string; message: string }
  | { kind: "queue_send_now"; itemId: string; queuedId: string }
  /** From its next run on. `model`: one of its place's `models`, by its `id`. */
  | { kind: "set_model"; itemId: string; model: string }
  | { kind: "rename"; itemId: string; title: string }
  | { kind: "pin"; itemId: string }
  | { kind: "unpin"; itemId: string }
  /** Null takes it out of its group. */
  | { kind: "set_group"; itemId: string; group: { id: string; name: string } | null }
  /** Undoing an archive. */
  | { kind: "unarchive"; itemId: string }
  /** A copy of the thread to try something else in, up to its last finished run; it runs nothing until it's sent a message. */
  | { kind: "fork"; itemId: string; title?: string }
  /**
   * Moves it to another computer (`MoveTarget.id`), with its conversation, branch and uncommitted files, where its agent
   * goes on at once. Sends code off this computer, so a policy has to turn it on (`move`). Ok means it started: `WorkItem.moved` says
   * how it went, and what came of one whose outcome is `unknown`, which isn't sent again.
   */
  | { kind: "move"; itemId: string; to: string; placeId?: string };

export type AnyAction = Action | ManageAction;
export type ActionKind = Action["kind"];
export type ManageKind = ManageAction["kind"];
/** Everything a policy or an organization may allow. `set_task`: changing or running one of T3 Code's scheduled tasks (`setTask`). */
export type AnyKind = ActionKind | ManageKind | "set_task";

/**
 * A short name for a new thread from its first prompt, for whatever needs one when the brain has made no title (a
 * connector before 0.6.0, demo mode): its first line of the user's own words (not the line saying it was dictated, nor a
 * quoted one), cut at a word to about 50 characters. connector/src/t3/adapter.ts has the same, for T3's seed title.
 */
export function titleFrom(message: string): string {
  const line = message.split("\n").map((l) => l.trim()).find((l) => l && !/^\(.*\)$/.test(l) && !l.startsWith(">")) ?? "";
  const words = line.replace(/\s+/g, " ");
  if (words.length <= 50) return words.replace(/[\s.,;:]+$/, "") || "New thread";
  const cut = words.slice(0, 50);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 25)).replace(/[\s.,;:]+$/, "")}…`;
}

/** What an action is about: the item it changes, or the place new work starts in. */
export const targetOf = (a: Action) => (a.kind === "start_work" ? a.placeId : a.itemId);

/**
 * The computer holding a thread, as a host that spans computers that can drop knows it (the cloud's links): its name as
 * it's said ("Studio"), when it was last heard from (a frame, a ping, its link opening or closing), and whether its link
 * is up now (heard from within the link's staleness, 75 s). docs/launch/engine.md §11 item 7.
 */
export type Link = { machine: string; heardAt: number; linked: boolean };

/** `unknown`: the request may have been applied (a dropped connection); retry with the same key. `itemId`: the item it made. */
export type Receipt = { ok: true; itemId?: string } | { ok: false; error: string; unknown?: boolean };

/**
 * A send or a start set up for later, as the brain hands it to the computer it targets (docs/launch/contracts.md §2,
 * "Sends and starts for later"; the connector's `connector/src/schedules.ts`): its ids are that computer's own.
 */
export type Schedule = {
  v: 1;
  /** "R-<rule>-<n>:<itemId>" or "R-<rule>-<n>:start": also the computer's Ledger key when it fires. */
  id: string;
  action: Action;
  when: { at: string } | { after: { itemId: string; lastRunAt: string | null }; notBefore?: string };
  until: string;
  guard: { agreedAt: string; running: boolean; lastRunAt: string | null; questionId: string | null };
  said: string;
  zone: string;
};

/**
 * What a computer holds for later, as its view and `set_schedules` report it. `code`: the short reason the brain picks
 * its line by (Fable's 4-G: `asleep`, `unreached`, `busy`, `app`, `wrote`, `ran`, `asking`, `gone`, `settled`, `policy`,
 * `ceiling`, `place`, `refused`, and a set's `time`, `full`, `invalid`, `conflict`, `version`), beside its words in `why`.
 */
export type Held = {
  id: string;
  state: "waiting" | "firing" | "sent" | "not_sent" | "missed" | "cancelled" | "unknown" | "refused";
  code?: string; why?: string; app?: string;
  at?: string; firedAt?: string; receipt?: Receipt;
  after?: { lastRunAt: string | null; questionId: string | null };
};

/**
 * What handing a computer its set came to: what it holds, a refusal of the whole set (a `seq` it has seen, its clock off
 * by `minutes`), or `lost`: the set timed out or failed on the wire, which closed it, so the reconnect's first set decides.
 */
export type SetAnswer = { held: Held[] } | { refused: "stale" | "clock"; error: string; minutes?: number } | { lost: true };

/** What a computer lets sends and starts set up for later do there (its policy's `rules`, `10and2 agents`). */
export type LaterRules = "off" | "send" | "start";

/** Coarse, privacy-safe reason a CLI `--call` didn't ring (docs/launch/agent-cli.md §3). */
export type SignalReason = "outside_hours" | "not_allowed" | "in_call" | "no_push";

/** One local agent/script CLI signal (`10and2 ask|tell|done`, docs/launch/agent-cli.md). */
export type CliSignal = {
  id: string;
  verb: "ask" | "tell" | "done";
  /** Bound thread id on this machine, if bound; absent for standalone scripts (`--source`). */
  threadId?: string;
  /** Validated slug for standalone scripts (`^[a-z0-9][a-z0-9-]{0,31}$`). */
  source?: string;
  /** Headline or question (redacted, length-capped). */
  text: string;
  /** Up to 3 choice labels for `ask` (indexed 0..2). */
  choices?: string[];
  /** True when `ask --confirm` was used (Yes/No; No exits 1). */
  confirm?: true;
  yours?: string;
  held?: string;
  docId?: string;
  detail?: string;
  wantsCall?: true;
  /** Whether the owning thread can receive an async `follow_up` answer after the CLI exits. */
  steerable: boolean;
  /** State of the signal on the connector: open/pending, handed off to thread, answered, or cancelled/expired. */
  state: "open" | "handed_off" | "answered" | "cancelled" | "expired";
  createdAt: string;
  expiresAt: string;
};

/** Brain → connector delivery receipt for one CLI signal (`ack_signal`). */
export type SignalAck = {
  id: string;
  status: "delivered" | "pending" | "cancelled";
  channel: "call" | "ring" | "notification" | "kept";
  quiet?: boolean;
  rang: boolean;
  downgraded?: boolean;
  reason?: SignalReason;
  note?: string;
};

/** Brain → connector user answer for one CLI `ask` signal (`answer_signal`). */
export type SignalAnswer = {
  id: string;
  questionId: string;
  answer: string;
  choiceIndex?: number;
  by: "tap" | "reply" | "voice" | "cancel";
};

/** In increasing order. The computer can restrict requests, never grant permission to ring. */
export const REACH_MODES = ["off", "notify", "ask", "call"] as const;
export type ReachAccess = (typeof REACH_MODES)[number];

/** One computer's signal channel, as an adapter spanning machines exposes it to the brain. */
export type SignalLink = {
  /** Authenticated device id (used for authorization & state keys, never display label). */
  deviceId: string;
  machine: string;
  prefix: string;
  tool: boolean;
  /** Last reported local setting, including organization limits. Missing means unknown. */
  reach?: ReachAccess;
  signals: CliSignal[];
  signalsRev: number;
  linked(): boolean;
  ackSignal(ack: SignalAck): Promise<Receipt>;
  answerSignal(ans: SignalAnswer): Promise<Receipt>;
};

/**
 * A computer that can be handed sends and starts for later (stage 4b), as the adapter spanning it knows it: its name as
 * it's said ("Studio"), what its ids carry before their own ("Studio|", none for the brain's own machine),
 * whether its 10and2 lists `set_schedules` (`tool`: false for one too old), what its policy lets them do (`rules`: null
 * from a connector without them), the most a launch may run with there, what it holds as last seen, and whether its
 * link is up with its handshake done. `allows`: the computer's own saved word on an action (its tool list, its ceiling,
 * its refusals), with no round trip and whether or not it's connected; null when it would take it.
 */
export type LaterLink = {
  machine: string;
  prefix: string;
  tool: boolean;
  rules: LaterRules | null;
  ceiling: LaunchProfile["runtimeMode"];
  held: Held[];
  linked(): boolean;
  /** A restriction imposed by the organization, which local settings cannot lift. */
  orgRefusal?(action: Action): string | null;
  allows(action: Action): string | null;
  set(seq: number, schedules: Schedule[], now: number): Promise<SetAnswer>;
};

export interface Adapter {
  readonly name: string;
  readonly actions: readonly ActionKind[];
  /** Those of `ManageAction` it has: a list of its own, so `actions` stays what every host knows. */
  readonly manages?: readonly ManageKind[];
  /** What the machine holding `itemId` can do, when this adapter spans machines that may differ (an older connector). */
  actionsFor?(itemId: string): readonly ActionKind[];
  /** Why a missing action on this thread or place is disabled by the organization, if it is. */
  orgRefusalFor?(target: string, kind: ActionKind): string | null;
  /** Whether the current connection has loaded live data, for one item or the local adapter. */
  connected(itemId?: string): boolean;
  /** The work system holding `itemId` by its own name ("T3 Code"), as its machine last said, or null when it hasn't. */
  appOf?(itemId: string): string | null;
  /** Composite adapters identify local items for local health checks. Single adapters are local. */
  isLocal?(itemId: string): boolean;
  connectionStatus?(): { name: string; connected: boolean; threads?: ListedThreads }[];
  /**
   * The computer holding `itemId` and whether it's reporting (`Link`), or null when this adapter can't tell (the brain's
   * own threads): `list()` keeps a silent computer's last view, so its threads read as they were then.
   */
  link?(itemId: string): Link | null;
  /** Every live (not archived or deleted) item. */
  list(): Promise<WorkItem[]>;
  /** The latest membership, including edits that don't wake the briefing or change a reply. */
  threadGroupOf?(itemId: string): WorkItem["threadGroup"];
  /** Where `start_work` can start something, as far as the system has said; none while it's unreachable. */
  places?(): Place[];
  /** Discovered project icons keyed by `WorkItem.icon` hash (small verified raster data URIs, or `text:` and an emoji or monogram). */
  icons?(): Record<string, string>;
  report(id: string): Promise<Report>;
  /** Every finished run's reply, newest first, when the system keeps them. */
  replies?(id: string): Promise<PastReply[]>;
  /** The user's first message to the item (not a note the agent wrote itself), or null when it has none yet. */
  firstAsk?(id: string): Promise<FirstAsk | null>;
  /** A linked document's redacted text, by thread and opaque doc id, or null when unsupported or unavailable. */
  readDocument?(itemId: string, docId: string): Promise<DocumentText | null>;
  /**
   * The documents `query` names ("the mechanics file"), among those any of the thread's replies link and the files in its
   * workspace; `readDocument` reads one. Null when unsupported (a connector before 0.17.0) or turned off there.
   */
  findDocuments?(itemId: string, query: string): Promise<DocSummary[] | null>;
  /** The messages waiting in the item's queue, in order; absent where the work system keeps none. */
  queued?(id: string): Promise<QueuedMessage[]>;
  /** The computers the item can move to; empty when its work system is linked to none. */
  moveTargets?(id: string): Promise<MoveTarget[]>;
  /** The work system's own scheduled tasks, in projects 10 & 2 sees. */
  tasks?(): Promise<ThreadTask[]>;
  /** Pauses or resumes one, or runs it once now. It has no key: when the outcome is `unknown`, look at `tasks` rather than ask again. */
  setTask?(id: string, to: "on" | "off" | "run"): Promise<Receipt>;
  /** This computer's id among those its work system is linked to (`Moved.computerId`), once known. */
  readonly computerId?: string | null;
  /** Coding-agent token spend and/or live provider quota limits across connected machines, or null when unsupported. */
  readUsage?(query: UsageQuery): Promise<UsageSnapshot[] | null>;
  /**
   * The time zone (IANA, "Europe/Copenhagen") of the computer holding `itemId`, as it reports it (connectors 0.10.0 on),
   * or null when unknown: what "yesterday at 8 AM" is said in.
   */
  timeZone?(itemId: string): string | null;
  /**
   * Performs one action. The same key must never perform it twice, so a retry after a dropped
   * connection is safe.
   */
  /** Why this action cannot be done right now, in words for the voice model, or null. */
  check?(action: Action): Promise<string | null>;
  execute(action: Action, idempotencyKey: string): Promise<Receipt>;
  /**
   * Tells the system the user has seen the item as it was at `watermark` (its `updatedAt` when the reply was read), so
   * it shows as read there too. Changes nothing in the item, and the system can mark it unread again. The same key never
   * counts twice. "unsupported": the system (or this machine's version of it) doesn't track visits.
   */
  markRead?(itemId: string, watermark: string, idempotencyKey: string): Promise<Receipt | "unsupported">;
  /** Calls back with the ids that changed in a way that matters; urgent when a question appeared. */
  watch(onChange: (ids: string[], urgent: boolean) => void): () => void;
  /**
   * Answers a held command (Commands that wait; Fable's 4-H2): `run` lets it run (back to the agent's own permission
   * mode), else it's stopped. Only for the hold `questionId` while it's held; the same answer again gets its first
   * receipt. Absent, or `"unsupported"`: the computer's 10and2 holds no commands.
   */
  answerHold?(itemId: string, questionId: string, run: boolean): Promise<Receipt | "unsupported">;
  /** The computers that can be handed sends and starts for later (stage 4b); none from an adapter without them. */
  laterLinks?(): LaterLink[];
  /**
   * Calls back when one of them links (its handshake done: its first set is due now, even an empty one) and whenever it
   * reports (a refusal is sent again then, and what it holds is read).
   */
  watchLater?(l: (link: LaterLink, why: "linked" | "report") => void): () => void;
  /** Computers advertising CLI signals (`ack_signal` / `answer_signal`); none from older connectors. */
  signalLinks?(): SignalLink[];
  /** Calls back when a computer's CLI signals revision changes or it links. */
  watchSignals?(l: (link: SignalLink, why: "linked" | "signals") => void): () => void;
  /** Paired devices (`deviceId` + spoken `name`), when known by the adapter. */
  devices?(): { deviceId: string; name: string }[];
  close(): Promise<void>;
}
