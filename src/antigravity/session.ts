// An Antigravity CLI conversation's transcript (measured on 1.6.3): `<base>/brain/<id>/.system_generated/logs/
// transcript.jsonl`, one step a line: `{step_index, source, type, status, created_at, content, tool_calls?}`. The user's
// words are a USER_INPUT step from USER_EXPLICIT, inside `<USER_REQUEST>` beside context Antigravity adds; the agent's are
// a PLANNER_RESPONSE, which ends the turn when it calls no tool; a tool's result is a GENERIC step. A refused permission
// ends the turn with a CANCELED step and no reply. A turn that failed or was cancelled before the agent said anything
// leaves nothing after the user's words: the conversation's own count of steps tells a failure (source.ts).
import { statSync } from "node:fs";
import { iso, JsonLines, project, type Msg, type Projection } from "../acp/session.ts";

type Step = { step_index: number; source?: unknown; type?: unknown; status?: unknown; created_at?: unknown; content?: unknown; error?: unknown; tool_calls?: unknown };

/** The user's own words in a USER_INPUT step. */
export function userWords(content: unknown): string {
  if (typeof content !== "string") return "";
  return (/^\s*<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
}

const calls = (s: Step): { name: string; args: Record<string, unknown> }[] => Array.isArray(s.tool_calls)
  ? s.tool_calls.filter((c: any) => typeof c?.name === "string").map((c: any) => ({ name: c.name, args: c.args && typeof c.args === "object" ? c.args : {} })) : [];
/** A tool's argument: the transcript writes each as JSON in a string. */
const arg = (v: unknown): unknown => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };

export class AntigravitySession {
  readonly path: string;
  private readonly lines: JsonLines;
  /** In order: each step's number is above the one before. */
  private steps: Step[] = [];
  private cached: { msgs: Msg[]; projection: Projection } | null = null;
  private failed = false;
  mtimeMs = 0;
  /** Whether the last read got all there was: not when the system refused a file for a moment, which the next one tries again. */
  whole = false;
  constructor(path: string) { this.path = path; this.lines = new JsonLines(path); }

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
  pending(waiting: () => boolean): string | null {
    const last = this.last, call = last?.type === "PLANNER_RESPONSE" ? calls(last).at(-1) : undefined;
    if (!call || !waiting()) return null;
    if (call.name === "ask_question") {
      const questions = arg(call.args.questions);
      return (Array.isArray(questions) ? questions : []).filter((q: any) => typeof q?.question === "string")
        .map((q: any) => `${q.question}${Array.isArray(q.options) && q.options.length ? ` Options: ${q.options.map((o: any) => typeof o === "string" ? o : String(o?.label ?? "")).filter(Boolean).join(" / ")}.` : ""}`).join(" ")
        || "It has a question for you.";
    }
    const what = arg(call.args.toolSummary);
    return `It needs your permission${typeof what === "string" && what.trim() ? `: ${what.trim()}` : " to use a tool"}.`;
  }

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
  private view() { return this.cached ??= (() => { const msgs = this.msgs(); return { msgs, projection: project(msgs) }; })(); }
  get projection(): Projection { return this.view().projection; }
  private get asks(): string[] { return this.view().msgs.flatMap((m) => m.k === "u" ? [m.text] : []); }
  get startedAt(): string | null { return this.view().msgs[0]?.at ?? null; }
  get userCount(): number { return this.asks.length; }
  says(words: string, after = 0): boolean { return this.asks.slice(after).includes(words.trim()); }
}
