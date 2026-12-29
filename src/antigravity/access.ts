// How much an open Antigravity conversation does without asking, and how words from here are held to less (server.ts;
// UNDOCUMENTED, measured on 1.6.4). Every message the user types carries the permissions it runs with, and one that
// carries none runs with nearly none: a file is written unasked in a terminal that asks. So words from here carry those of
// the last message, and rules that ask for whatever the policy's `maxRuntimeMode` doesn't cover. Those rules hold in a
// terminal that approves edits itself (its accept-edits and auto modes, whichever it's in by then), over the user's own
// rules that allow, and in subagents. They don't in one that skips permissions, nor for words that join a turn already
// running, which goes on with its own.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RUNTIME_MODES } from "../policy.ts";

const level = (mode: (typeof RUNTIME_MODES)[number]) => RUNTIME_MODES.indexOf(mode);
const ASKS = 0, EDITS = level("auto-accept-edits"), AUTO = level("auto");
export const FULL = level("full-access");
const RUNS = ["command(*)", "mcp(*)", "execute_url(*)"], WRITES = "write_file(*)";
/** What has to be asked for at most this much access. Antigravity's own asking mode runs some commands without. */
const rulesFor = (most: number): string[] => most >= AUTO ? [] : most >= EDITS ? RUNS : [WRITES, ...RUNS];
const POLICY = "CASCADE_COMMANDS_AUTO_EXECUTION_";

/** The part of a message's `CascadeConfig` that's read here; all of it is passed on. */
type Config = { plannerConfig: { toolConfig: { permissionConfig: { effectiveGrants?: { allow?: string[]; ask?: string[] } }; runCommand: { autoCommandConfig: { autoExecutionPolicy: string } } } } };
/** `bare`: the message carried no permissions, so its turn runs with none. `config`: those last typed. */
export type Recorded = { config: Config; bare: boolean };

const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((s) => typeof s === "string"));
function readable(c: any): c is Config {
  const t = c?.plannerConfig?.toolConfig, g = t?.permissionConfig?.effectiveGrants;
  return !!t?.permissionConfig && typeof t.permissionConfig === "object" && strings(g?.allow) && strings(g?.ask) && ["OFF", "AUTO", "EAGER"].some((p) => t.runCommand?.autoCommandConfig?.autoExecutionPolicy === POLICY + p);
}
/** What a user's message (`CortexStepUserInput`) says it runs with; null when it can't be read. */
export function recorded(input: any): Recorded | null {
  if (readable(input?.userConfig)) return { config: input.userConfig, bare: false };
  return readable(input?.lastUserConfig) ? { config: input.lastUserConfig, bare: true } : null;
}

const grants = ({ config }: Recorded) => config.plannerConfig.toolConfig.permissionConfig.effectiveGrants ?? {};
const policyOf = ({ config }: Recorded) => config.plannerConfig.toolConfig.runCommand.autoCommandConfig.autoExecutionPolicy.slice(POLICY.length);
/** Set to do everything unasked (`--dangerously-skip-permissions`, or the `always-proceed` setting), which no rule narrows. */
const skips = (r: Recorded) => policyOf(r) === "EAGER" || [WRITES, ...RUNS].some((rule) => grants(r).allow?.includes(rule));
/** Whether its turn asks for all that `most` doesn't cover, by its own rules. */
const holds = (r: Recorded, most: number) => !r.bare && !skips(r) && rulesFor(most).every((rule) => grants(r).ask?.includes(rule));

/** Whether words may join a turn that's running with this, instead of waiting for one of their own. */
export const joins = (r: Recorded, most: number) => most >= FULL || holds(r, most);
/** What words run with at `most`: as the last ones typed, asking for all beyond it. Null when nothing holds it to that. */
export function heldTo(r: Recorded, most: number): Config | null {
  if (most >= FULL) return r.config;
  if (skips(r)) return null;
  const config = structuredClone(r.config), tools = config.plannerConfig.toolConfig, was = grants(r);
  tools.permissionConfig.effectiveGrants = { ...was, ask: [...new Set([...was.ask ?? [], ...rulesFor(most)])] };
  if (most < AUTO) tools.runCommand.autoCommandConfig.autoExecutionPolicy = `${POLICY}OFF`;
  return config;
}
/**
 * The access of the turn a message started, as an index into RUNTIME_MODES. Its asking and accept-edits modes are
 * recorded alike, so `terminal` (`accessOf`) tells those apart where it can.
 */
export function levelOf(r: Recorded, terminal: number): number {
  if (r.bare || skips(r) || terminal >= FULL) return FULL;
  for (const most of [ASKS, EDITS]) if (holds(r, most)) return most;
  return policyOf(r) === "AUTO" ? AUTO : terminal >= EDITS ? EDITS : ASKS;
}

const says = (text: string) => /["']?toolPermission["']?\s*:\s*["']?always-proceed/.test(text) ? FULL : /["']?agentMode["']?\s*:\s*["']?accept-edits/.test(text) ? EDITS : ASKS;
/** What Antigravity's own settings file gives a terminal that says nothing else. */
export function accessIn(path: string): number { try { return says(readFileSync(path, "utf8")); } catch { return ASKS; } }
/** What an `agy` was started with: its flags, and settings for that session alone, which are JSON or a file of it. */
export function accessOf(args: string[], cwd: string | null): number {
  const line = args.join(" "), file = /(?:^| )--?settings[= ](?!\s*["']?\{)(\S+)/.exec(line)?.[1];
  return Math.max(/(?:^| )--?dangerously-skip-permissions(?!=(?:false|0))(?:[= ]|$)/.test(line) ? FULL : / --?mode[= ]accept-edits(?: |$)/.test(line) ? EDITS : ASKS,
    / --?settings[= ]/.test(line) ? says(line) : ASKS, file ? accessIn(resolve(cwd ?? "/", file)) : ASKS);
}
