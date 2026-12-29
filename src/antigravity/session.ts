// An Antigravity CLI conversation's transcript (measured on 1.6.3 and 1.6.4): `<base>/brain/<id>/.system_generated/logs/
// transcript.jsonl`, one step a line: `{step_index, source, type, status, created_at, content, tool_calls?}`. The user's
// words are a USER_INPUT step from USER_EXPLICIT, inside `<USER_REQUEST>` beside context Antigravity adds; the agent's are
// a PLANNER_RESPONSE, which ends the turn when it calls no tool; a tool's result is a GENERIC step. A refused permission
// ends the turn with a CANCELED step and no reply. A turn that failed or was cancelled before the agent said anything
// leaves nothing after the user's words: the conversation's own count of steps tells a failure (source.ts).
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { iso, JsonLines, project, type Msg, type Projection } from "../acp/session.ts";
import { checksIn, fold, stepsOf, type OwnChecks, type Places, type Step as Check } from "../checks.ts";
import type { Checks } from "../contract.ts";
import type { Question } from "../pi/bridge.ts";

type Step = { step_index: number; source?: unknown; type?: unknown; status?: unknown; created_at?: unknown; content?: unknown; error?: unknown; tool_calls?: unknown; exit_code?: unknown };

/** Where the transcript leaves out the middle of a content over about 4,000 characters (1.6.4), the closing tag with it at times. */
const CUT = /\n<truncated \d+ bytes>\n/;
function requestIn(content: unknown): string {
  if (typeof content !== "string") return "";
  const whole = /^\s*<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content)?.[1];
  if (whole !== undefined) return whole;
  const cut = CUT.exec(content), open = /^\s*<USER_REQUEST>\n?/.exec(content);
  return cut && open ? content.slice(open[0].length, cut.index + cut[0].length) : content;
}
/** A terminal in plan mode puts this before whatever's typed, and nothing else marks the mode (1.6.4). */
export const PLAN = "/plan ";
/** The user's own words in a USER_INPUT step. */
export function userWords(content: unknown): string {
  const words = requestIn(content);
  return (words.startsWith(PLAN) ? words.slice(PLAN.length) : words).trim();
}

/**
 * What a conversation waits on the user for: the step that asks (`id`, `step`) and how many calls that made, and `ask`, a
 * question that one line of words answers.
 */
export type Waiting = { id: string; step: number; calls: number; kind: "input" | "approval"; ask: Question | null; text: string };
/** Its tools that change files. */
const EDITS = ["write_file", "edit_file"];

const calls = (s: Step): { name: string; args: Record<string, unknown> }[] => Array.isArray(s.tool_calls)
  ? s.tool_calls.filter((c: any) => typeof c?.name === "string").map((c: any) => ({ name: c.name, args: c.args && typeof c.args === "object" ? c.args : {} })) : [];
/** A tool's argument: the transcript writes each as JSON in a string. */
const arg = (v: unknown): unknown => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };

export class AntigravitySession {
  readonly path: string;
  private readonly lines: JsonLines;
  /** In order: each step's number is above the one before. */
  private steps: Step[] = [];
  private cached: { msgs: Msg[]; projection: Projection; ran?: Map<string, Checks> } | null = null;
  private readonly own: OwnChecks;
  private readonly folder: string | null;
  private failed = false;
  mtimeMs = 0;
  /** Whether the last read got all there was: not when the system refused a file for a moment, which the next one tries again. */
  whole = false;
  /** `own`: the policy's own checks. `folder`: where its commands run unless they say otherwise. */
  constructor(path: string, own: OwnChecks = {}, folder: string | null = null) { this.path = path; this.own = own; this.folder = folder; this.lines = new JsonLines(path); }

  /** `failed`: Antigravity recorded a step after the last one here, with nothing running: the turn ended in an error. */
  read(failed: (lastStep: number) => boolean = () => false): void {
    this.whole = false;
    let size: number;
    try { const st = statSync(this.path); size = st.size; this.mtimeMs = st.mtimeMs; } catch { return; }
    const { records, reset } = this.lines.read();
    if (reset) this.steps = [];
    for (const r of records) {
      if (!Number.isInteger(r?.step_index)) continue;
      // A step written again replaces it, and one from before the last takes back what followed (an undone turn).
      while (this.last && this.last.step_index >= r.step_index) this.steps.pop();
      this.steps.push(r);
    }
    const now = this.last !== null && failed(this.last.step_index);
    if (records.length || reset || now !== this.failed) this.cached = null;
    this.failed = now; this.whole = this.lines.offset === size;
  }
  private get last(): Step | null { return this.steps.at(-1) ?? null; }

  /**
   * What the last step asks of the user, while nothing has followed it: its question, or the tool it needs permission
   * for (`waiting`, which Antigravity records apart: a tool that's simply running looks the same here).
   */
  waiting(waits: () => boolean): Waiting | null {
    const last = this.last, made = last?.type === "PLANNER_RESPONSE" ? calls(last) : [], call = made.at(-1);
    if (!last || !call || !waits()) return null;
    const at = { id: String(last.step_index), step: last.step_index, calls: made.length };
    if (call.name === "ask_question") {
      const asked = arg(call.args.questions);
      const questions = (Array.isArray(asked) ? asked : []).filter((q: any) => typeof q?.question === "string").map((q: any) => ({ title: q.question as string, several: q.is_multi_select === true,
        options: (Array.isArray(q.options) ? q.options : []).map((o: any) => typeof o === "string" ? o : String(o?.label ?? "")).filter(Boolean) as string[] }));
      const [q] = questions, one = made.length === 1 && questions.length === 1 && q && !q.several;
      return { ...at, kind: "input", ask: one ? { questionId: at.id, title: q.title, options: q.options } : null, text: questions.map((q) => `${q.title}${q.options.length ? ` Options: ${q.options.join(" / ")}.` : ""}`).join(" ") || "It has a question for you." };
    }
    const what = arg(call.args.toolSummary);
    return { ...at, kind: "approval", ask: null, text: `It needs your permission${typeof what === "string" && what.trim() ? `: ${what.trim()}` : " to use a tool"}.` };
  }

  /** Whether the terminal was in plan mode for the user's latest words, or they asked for a plan themselves. */
  get planning(): boolean {
    const words = this.steps.findLast((s) => s.type === "USER_INPUT" && s.source === "USER_EXPLICIT");
    return !!words && requestIn(words.content).startsWith(PLAN);
  }

  /**
   * What a turn ran of its checks, and the files it changed, in order. A step's calls are the steps right after it, one
   * each (every one of 390 commands here). A command left running in the background has no exit code there, so it says
   * nothing. A long output is cut in its middle, never at its end.
   */
  private checksIn(turn: Step[]): Check[] {
    const out: Check[] = [], byIndex = new Map(turn.map((s) => [s.step_index, s]));
    for (const s of turn) calls(s).forEach((call, k) => {
      const result = byIndex.get(s.step_index + 1 + k);
      if (EDITS.includes(call.name) && result?.status === "DONE") out.push("edit");
      const command = arg(call.args.CommandLine), cwd = arg(call.args.Cwd);
      if (call.name !== "run_command" || typeof command !== "string" || typeof result?.exit_code !== "number") return;
      const output = /\nCommand output:\n([\s\S]*)/.exec(String(result.content))?.[1] ?? "";
      out.push(...stepsOf(checksIn(command, this.own), result.exit_code === 0, output, typeof cwd === "string" && cwd ? resolve(this.folder ?? "/", cwd) : this.folder));
    });
    return out;
  }
  /** What the run a message started ran of its checks, counted from where the runs before it left them. */
  checksOf(run: string | null): Checks | undefined {
    const view = this.view();
    if (!view.ran) {
      view.ran = new Map();
      let before: Places = {};
      const from = this.steps.flatMap((s, i) => s.type === "USER_INPUT" && s.source === "USER_EXPLICIT" ? [i] : []);
      for (const [n, i] of from.entries()) {
        const { checks, after } = fold(this.checksIn(this.steps.slice(i + 1, from[n + 1])), before);
        if (checks) view.ran.set(String(this.steps[i]!.step_index), checks);
        before = after;
      }
    }
    return run ? view.ran.get(run) : undefined;
  }
  /** The run going or last, by the message that started it, and when that was. */
  get latest(): { id: string; at: string | null } | null { const m = this.view().msgs.findLast((m) => m.k === "u"); return m ? { id: m.id, at: m.at } : null; }

  private msgs(): Msg[] {
    const out: Msg[] = [];
    for (const s of this.steps) {
      const id = String(s.step_index), at = iso(s.created_at);
      if (s.type === "USER_INPUT") {
        const text = s.source === "USER_EXPLICIT" ? userWords(s.content) : "";
        if (text) out.push({ id, at, k: "u", text });
      } else if (s.type === "PLANNER_RESPONSE") {
        const tools = calls(s).length > 0;
        out.push({ id, at, k: "a", text: typeof s.content === "string" ? s.content : "", final: !tools });
      } else if (s.status === "CANCELED" || (s.status === "ERROR" && /user denied permission/.test(String(s.error)))) out.push({ id, at, k: "e", cancelled: true });
      else if (s.source === "MODEL") out.push({ id, at, k: "t" });
    }
    if (this.failed) out.push({ id: "failed", at: new Date(this.mtimeMs).toISOString(), k: "e" });
    return out;
  }
  private view(): NonNullable<typeof this.cached> { return this.cached ??= (() => { const msgs = this.msgs(); return { msgs, projection: project(msgs) }; })(); }
  get projection(): Projection { return this.view().projection; }
  private get asks(): string[] { return this.view().msgs.flatMap((m) => m.k === "u" ? [m.text] : []); }
  get startedAt(): string | null { return this.view().msgs[0]?.at ?? null; }
  get userCount(): number { return this.asks.length; }
  says(words: string, after = 0): boolean {
    // Cut by bytes, so a character at either edge can be broken.
    const said = words.trim();
    return this.asks.slice(after).some((ask) => {
      if (ask === said) return true;
      const cut = CUT.exec(`${ask}\n`);
      return !!cut && said.length > ask.length - cut[0].length && said.startsWith(ask.slice(0, cut.index).replace(/\uFFFD+$/, "")) && said.endsWith(ask.slice(cut.index + cut[0].length).replace(/^\uFFFD+/, ""));
    });
  }
}
