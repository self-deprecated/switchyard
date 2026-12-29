// What Copilot's runtime ran in a turn, as test, build and lint results (checks.ts), from the tool calls VS Code's agent
// host shows (`Turn.responseParts`) or, with VS Code closed, those in the runtime's own transcript (measured on VS Code
// 1.151.1 and 1.152 Insiders, whose runtimes are 1.0.125 and later). Only the kind, the result and the label are kept.
import type { Checks } from "../contract.ts";
import { checksIn, fold, stepsOf, type OwnChecks, type Places, type Step } from "../checks.ts";

const SHELLS = ["bash", "powershell"];
const EDITS = ["edit", "create", "str_replace", "insert", "str_replace_editor", "apply_patch", "git_apply_patch"];
/** What the runtime writes after a command's output once it has exited: the last thing in it. */
const EXITED = /(?:^|\n)<shellId: [^>\r\n]+ completed with exit code (-?\d+)>\s*$/;

/** One finished tool call. `exit`: null where the runtime didn't say, as for a command left in the background. */
export type Ran = { tool: string; command: unknown; exit: number | null; output: string; edited?: boolean };
/** The exit code a shell call's text ends with, and the text before it. */
export function exited(text: string): { exit: number | null; output: string } {
  const m = EXITED.exec(text);
  return m ? { exit: Number(m[1]), output: text.slice(0, m.index) } : { exit: null, output: text };
}
export function steps(calls: Ran[], own?: OwnChecks): Step[] {
  return calls.flatMap((c): Step[] => {
    if (c.edited || EDITS.includes(c.tool)) return ["edit"];
    if (!SHELLS.includes(c.tool) || typeof c.command !== "string" || c.exit === null) return [];
    return stepsOf(checksIn(c.command, own), c.exit === 0, c.output);
  });
}

/** A turn's finished tool calls, in order. */
export function callsOf(parts: any[] = []): Ran[] {
  return parts.flatMap((p): Ran[] => {
    const c = p?.kind === "toolCall" ? p.toolCall : null;
    if (c?.status !== "completed") return [];
    const content: any[] = Array.isArray(c.content) ? c.content : [];
    const shell = content.find((b) => b?.type === "terminal")?.result, said = exited(content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n"));
    // Its arguments as JSON, or for some shells the bare command. A long one is only referred to, and says nothing here.
    let command: unknown = c.toolInput;
    try { command = JSON.parse(c.toolInput)?.command; } catch { /* the command itself */ }
    return [{ tool: String(c.toolName), command, exit: typeof shell?.exitCode === "number" ? shell.exitCode : said.exit, output: typeof shell?.preview === "string" ? shell.preview : said.output,
      edited: c.success === true && content.some((b) => b?.type === "fileEdit") }];
  });
}

/** Turn `id`'s checks, its session's test runs in the turns before it counted (`fold`): `turns` in order, oldest first. */
export function checksOf(turns: { id: string; calls: Ran[] }[], id: string, own?: OwnChecks): Checks | undefined {
  let before: Places = {};
  for (const t of turns) {
    const { checks, after } = fold(steps(t.calls, own), before);
    if (t.id === id) return checks;
    before = after;
  }
  return undefined;
}
