// A GitHub Copilot CLI session (measured on 1.0.112): one folder per session, `<COPILOT_HOME or ~/.copilot>/session-
// state/<id>/`, with `workspace.yaml` (`id`, `cwd`, `name`: its title, `created_at`, `updated_at`, …) and `events.jsonl`,
// one event a line, `{type, data, id, timestamp, parentId}`: `user.message` (`content`, the words as typed),
// `assistant.message` (`content`, `toolRequests`: none in the reply that ends a turn), `tool.execution_start` /
// `tool.execution_complete`, `assistant.turn_end`, `abort`, `session.error`. While a Copilot has the session open (a
// terminal, or an editor through ACP) the folder holds `inuse.<pid>.lock`, removed when it closes. A question Copilot asks
// the user is its `ask_user` tool, written as a `tool.execution_start` and completed once answered; a permission it asks
// for is a `permission.requested`, until the `permission.completed` with its `requestId`. A shell command's exit code is
// its completion's `shellExecution.exitCode`. A message typed in Copilot's terminal has a bare UUID as its
// `clientTurnId` (1.0.129; nothing has one in 1.0.112). ACP's begin with `acp-`, and one from `-p`, an extension or its
// local server has none, unless that program gave one.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { iso, JsonLines, project, type Msg, type Projection } from "../acp/session.ts";
import { checksIn, fold, stepsOf, type OwnChecks, type Places, type Ran, type Step } from "../checks.ts";
import type { Checks } from "../contract.ts";
import type { Question } from "../pi/bridge.ts";
import { digestOf, newest, type Write } from "../typed.ts";

/** `workspace.yaml`'s top-level `key: value` lines (Copilot writes nothing nested there), unquoted. */
export function parseWorkspace(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
    else if (/^'.*'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    out[m[1]!] = v;
  }
  return out;
}

/** The `clientTurnId` Copilot's own terminal gives what's typed in it. */
const TYPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What one field of a form offers: what's shown, and the value that picks it. */
const offered = (p: any): { label: string; value: string }[] =>
  (Array.isArray(p?.enum) ? p.enum.map((v: unknown) => ({ label: v, value: v })) : Array.isArray(p?.oneOf) ? p.oneOf.map((o: any) => ({ label: o?.title ?? o?.const, value: o?.const })) : [])
    .filter((o: any) => typeof o.label === "string" && typeof o.value === "string");

/**
 * A form that one line of words answers: a single field that takes words, or one of a list. Null for any other (several
 * fields, a yes or no, several choices at once), which is answered in Copilot.
 */
export function formOf(schema: any): { field: string; options: { label: string; value: string }[] } | null {
  const fields = Object.entries(schema?.properties ?? {}) as [string, any][];
  return fields.length === 1 && (fields[0]![1]?.type ?? "string") === "string" ? { field: fields[0]![0], options: offered(fields[0]![1]) } : null;
}

/** The question an `ask_user` call puts, with the choices its schema offers: "Which colour? Options: red / blue." */
export function askText(args: any): string {
  const message = typeof args?.message === "string" ? args.message.trim() : typeof args?.question === "string" ? args.question.trim() : "";
  const props = args?.requestedSchema?.properties && typeof args.requestedSchema.properties === "object" ? Object.values(args.requestedSchema.properties) as any[] : [];
  const choices = props.flatMap((p) => offered(p).map((o) => o.label));
  return `${message || "Copilot is asking you something."}${choices.length ? ` Options: ${choices.join(" / ")}.` : ""}`;
}

/** What a session waits on the user for: a question, or a permission or a plan to approve, which 10 & 2 never gives. */
export type Waiting = { id: string; kind: "input" | "approval"; text: string; /** One that a line of words answers. */ ask: Question | null };

/** Copilot's tools that change files: a check run before one of them is stale. */
const EDITS = ["create", "edit", "apply_patch", "str_replace_editor"];
/** Its shell tools, a command each (`powershell` on Windows). */
const SHELLS = ["bash", "powershell", "local_shell"];

function waitingFor(id: string, tool: string, args: any): Waiting | null {
  if (tool === "exit_plan_mode") return { id, kind: "approval", text: "Copilot wants you to approve its plan.", ask: null };
  if (tool !== "ask_user") return null;
  const form = formOf(args?.requestedSchema), title = typeof args?.message === "string" ? args.message.trim() : "";
  return { id, kind: "input", text: askText(args), ask: form && title ? { questionId: id, title, options: form.options.map((o) => o.label) } : null };
}

export class CopilotSession {
  readonly dir: string;
  private readonly lines: JsonLines;
  private events: Msg[] = [];
  private calls = new Map<string, { waiting: Waiting | null; ran: Ran | null; edits: boolean }>();
  /** Permissions asked for and not decided, by request. */
  private permissions = new Map<string, Waiting>();
  private readonly own: OwnChecks;
  /** The run going or last: the message that started it, what it ran of its checks, and where the tests stood before it. */
  private run: string | null = null;
  private steps: Step[] = [];
  private tested: Places = {};
  private readonly ran = new Map<string, Checks>();
  private typed: Write[] = [];
  private workspace: Record<string, string> = {};
  /** `workspace.yaml`'s time and size when last read. */
  private workspaceStamp = "";
  private cached: Projection | null = null;
  mtimeMs = 0;
  /** Whether the last read got all there was: not when the system refused a file for a moment, which the next one tries again. */
  whole = false;

  constructor(dir: string, own: OwnChecks = {}) { this.dir = dir; this.own = own; this.lines = new JsonLines(join(dir, "events.jsonl")); }

  get id(): string | null { return this.workspace.id || null; }
  get cwd(): string | null { return this.workspace.cwd || null; }
  /** What last ran it. VS Code's agent host keeps its Copilot sessions here too: one it made stays its own when something else goes on with it. */
  get client(): string | null { const { client_name: made, last_client_name: last } = this.workspace; return made === "vscode-agent-host" ? made : last || made || null; }
  /** Its title when the user named it; otherwise Copilot's is only its first words, which Driver says its own way. */
  get name(): string | null { return this.workspace.user_named === "false" ? null : this.workspace.name?.trim() || null; }
  get createdAt(): string | null { return iso(this.workspace.created_at); }

  read(): void {
    this.whole = false;
    let size = 0;
    try {
      const st = statSync(join(this.dir, "workspace.yaml"));
      // Its size too: Linux takes a file's time from a coarse clock (a tick, 1-4 ms), so a rename Copilot writes within a
      // tick of the last read keeps the time it had (CI, 21 November).
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (stamp !== this.workspaceStamp) { this.workspace = parseWorkspace(readFileSync(join(this.dir, "workspace.yaml"), "utf8")); this.workspaceStamp = stamp; }
      this.mtimeMs = Math.max(st.mtimeMs, (() => { try { const e = statSync(this.lines.path); size = e.size; return e.mtimeMs; } catch { return 0; } })());
    } catch { return; }
    const { records, reset } = this.lines.read();
    if (reset) { this.events = []; this.settled(); this.run = null; this.steps = []; this.tested = {}; this.ran.clear(); this.typed = []; }
    if (records.length || reset) this.cached = null;
    for (const e of records) this.apply(e);
    this.whole = this.lines.offset === size;
  }

  /** Nothing it asked before is still open: its turn was stopped, or its Copilot closed. */
  private settled() { this.calls.clear(); this.permissions.clear(); }
  private step(...steps: Step[]) {
    if (!steps.length || !this.run) return;
    this.steps.push(...steps);
    const checks = fold(this.steps, this.tested).checks;
    if (checks) this.ran.set(this.run, checks); else this.ran.delete(this.run);
  }

  private apply(e: any) {
    const d = e?.data ?? {}, at = iso(e?.timestamp), id = typeof e?.id === "string" ? e.id : `${this.events.length}`;
    switch (e?.type) {
      case "user.message": {
        // Only the user's own words: not autopilot's own continuations, nor a message from a skill or to or from another agent.
        if (d.isAutopilotContinuation || e.agentId || (typeof d.source === "string" && d.source !== "user")) return;
        const text = typeof d.content === "string" ? d.content.trim() : "";
        if (!text) return;
        const first = !this.started;
        this.events.push({ id, at, k: "u", text });
        this.tested = fold(this.steps, this.tested).after; this.steps = []; this.run = id;
        // A program can give a UUID too, so it's not known to be typed at a computer (`desk`).
        if (at && typeof d.clientTurnId === "string" && TYPED.test(d.clientTurnId) && !d.agentAuthored) this.typed = newest([...this.typed, { at, digest: digestOf(text), desk: false, ...(first ? { first } : {}) }]);
        return;
      }
      case "assistant.message": {
        const calls = Array.isArray(d.toolRequests) && d.toolRequests.length > 0;
        // A subagent's messages belong to the tool call that started it.
        if (d.parentToolCallId || e.agentId) return;
        this.events.push({ id, at, k: "a", text: typeof d.content === "string" ? d.content : "", final: !calls });
        if (calls) this.events.push({ id: `${id}:tools`, at, k: "t" });
        return;
      }
      case "tool.execution_start": {
        if (typeof d.toolCallId !== "string") return;
        const command = SHELLS.includes(d.toolName) && typeof d.arguments?.command === "string" ? d.arguments.command : null;
        this.calls.set(d.toolCallId, { waiting: waitingFor(d.toolCallId, d.toolName, d.arguments), ran: command === null ? null : checksIn(command, this.own), edits: EDITS.includes(d.toolName) });
        return;
      }
      case "tool.execution_complete": {
        const call = this.calls.get(d.toolCallId), exit = d.shellExecution?.exitCode;
        this.calls.delete(d.toolCallId);
        if (call?.edits && d.success) this.step("edit");
        // No exit code: refused, cut short or left running, which says nothing.
        if (call?.ran && Number.isInteger(exit)) this.step(...stepsOf(call.ran, exit === 0, typeof d.result?.content === "string" ? d.result.content : "", this.cwd));
        return;
      }
      case "permission.requested": {
        if (typeof d.requestId !== "string" || d.resolvedByHook) return;
        const what = [d.permissionRequest?.intention, d.permissionRequest?.fullCommandText].find((w) => typeof w === "string" && w.trim());
        this.permissions.set(d.requestId, { id: d.requestId, kind: "approval", text: `Copilot is asking for permission${what ? `: ${what.trim().slice(0, 300)}` : "."}`, ask: null });
        return;
      }
      case "permission.completed": this.permissions.delete(d.requestId); return;
      case "session.resume": case "session.shutdown": this.settled(); return;
      case "abort": this.events.push({ id, at, k: "e", cancelled: true }); this.settled(); return;
      case "session.error": this.events.push({ id, at, k: "e" }); return;
    }
  }

  get projection(): Projection { return this.cached ??= project(this.events); }
  get started(): boolean { return this.events.some((m) => m.k === "u"); }
  get userCount(): number { return this.events.filter((m) => m.k === "u").length; }
  says(words: string, after = 0): boolean { return this.events.filter((m) => m.k === "u").slice(after).some((m) => m.k === "u" && m.text === words.trim()); }
  /** What Copilot waits on the user for; a permission first, as nothing goes to a session that waits on one. */
  get waiting(): Waiting | null {
    for (const p of this.permissions.values()) return p;
    for (const c of this.calls.values()) if (c.waiting) return c.waiting;
    return null;
  }
  get writes(): Write[] { return this.typed; }
  /** What the run a message started ran of its checks. */
  checksOf(run: string | null): Checks | undefined { return run ? this.ran.get(run) : undefined; }
  /** The run going or last, by the message that started it, and when that was. */
  get latest(): { id: string; at: string | null } | null { return this.run ? { id: this.run, at: this.projection.wroteAt } : null; }

  /** The pids that hold it open now (`inuse.<pid>.lock`), whether or not they still run. */
  holders(): number[] {
    try { return readdirSync(this.dir).map((f) => /^inuse\.(\d+)\.lock$/.exec(f)?.[1]).filter((p): p is string => !!p).map(Number); }
    catch { return []; }
  }
}
