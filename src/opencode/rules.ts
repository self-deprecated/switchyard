// OpenCode's permissions, as far as Driver needs them: what a session may do unasked, and what new work runs with.
// OpenCode decides a tool call by the last rule that matches it in the agent's ruleset followed by the session's own
// (measured on 1.19.5: a session's rules override its agent's, and OPENCODE_PERMISSION is merged into every agent's).
import { RUNTIME_MODES } from "../policy.ts";
import type { RuntimeMode } from "../policy.ts";

export type Rule = { permission: string; pattern: string; action: "allow" | "ask" | "deny" };

/**
 * OpenCode's wildcard: `*` any run, `?` one character, and a trailing " *" also matches nothing ("ls *" matches "ls").
 * Like OpenCode's own (core/src/util/wildcard.ts, 1.19.6), "\" counts as "/" in both, and on Windows case is ignored,
 * so a rule for `C:\*` covers `c:/users/...` there as OpenCode decides it.
 */
export function wildcard(value: string, pattern: string, platform: NodeJS.Platform = process.platform): boolean {
  let re = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (re.endsWith(" .*")) re = re.slice(0, -3) + "( .*)?";
  return new RegExp(`^${re}$`, platform === "win32" ? "si" : "s").test(value.replaceAll("\\", "/"));
}

export function evaluate(rules: readonly Rule[], permission: string, pattern: string, platform: NodeJS.Platform = process.platform): Rule["action"] {
  return rules.findLast((r) => wildcard(permission, r.permission, platform) && wildcard(pattern, r.pattern, platform))?.action ?? "ask";
}

export const isRules = (v: unknown): v is Rule[] => Array.isArray(v) && v.every((r) =>
  r && typeof r.permission === "string" && typeof r.pattern === "string" && ["allow", "ask", "deny"].includes(r.action));

/**
 * The runtime mode a ruleset amounts to: files outside the project unasked is full access; any command unasked is
 * auto; edits unasked is auto-accept-edits; else approval required. On Windows a folder outside is also one on the
 * system drive (`C:\...`), which a rule such as `C:/*` allows without allowing `/...`.
 */
export function reach(rules: readonly Rule[], platform: NodeJS.Platform = process.platform): RuntimeMode {
  const outside = ["/10and2-probe/outside/file", ...platform === "win32" ? [`${process.env.SystemDrive || "C:"}\\10and2-probe\\outside\\file`] : []];
  if (outside.some((p) => evaluate(rules, "external_directory", p, platform) === "allow")) return "full-access";
  if (evaluate(rules, "bash", "10and2-probe --any command", platform) === "allow") return "auto";
  if (evaluate(rules, "edit", "10and2-probe.txt", platform) === "allow") return "auto-accept-edits";
  return "approval-required";
}
export const atMost = (mode: RuntimeMode, ceiling: RuntimeMode) => RUNTIME_MODES.indexOf(mode) <= RUNTIME_MODES.indexOf(ceiling);

/** What each mode leaves to the user to allow. */
const ASKS: Record<Exclude<RuntimeMode, "full-access">, string[]> = {
  "approval-required": ["edit", "bash", "task", "webfetch", "websearch", "external_directory", "doom_loop"],
  "auto-accept-edits": ["bash", "task", "webfetch", "websearch", "external_directory", "doom_loop"],
  auto: ["external_directory", "doom_loop"],
};

/**
 * A new session's own rules for a mode. They only ever ask, never allow (full access aside), so an agent or a config
 * that's stricter stays so; OpenCode's own folders outside the project (its tool output, its plans) stay allowed as
 * the agent had them. A plan in full access keeps the plan agent's rules as they are.
 */
export function sessionRules(mode: RuntimeMode, agentRules: readonly Rule[], plan: boolean): Rule[] {
  if (mode === "full-access") return plan ? [] : [{ permission: "*", pattern: "*", action: "allow" }];
  const own = agentRules.filter((r) => r.permission === "external_directory" && r.action === "allow" && r.pattern !== "*");
  return [...ASKS[mode].map((permission): Rule => ({ permission, pattern: "*", action: "ask" })), ...own];
}

/**
 * OPENCODE_PERMISSION for Driver's own `opencode serve`: this machine's ceiling, merged into every agent's rules there,
 * so a session continued there runs within it. Null for full access.
 */
export function serveCeiling(ceiling: RuntimeMode): string | null {
  if (ceiling === "full-access") return null;
  return JSON.stringify(Object.fromEntries(ASKS[ceiling].map((p) => [p, "ask"])));
}

// --- OpenCode 2 -------------------------------------------------------------------------------------------------------
// The same rules by other names ({action, resource, effect}; `bash` is `shell`), decided the same way: the last that
// matches in the agent's followed by the session's own. Two things differ (2.6.7). Its agents may do everything unless
// the user's settings say otherwise, files outside the project included. And what the user chose to always allow in a
// project is kept (`saved`) and settles what the rules would ask.

/** 2.x's rules as this file's, or null when they aren't rules. */
export function rulesOf(v: unknown): Rule[] | null {
  if (!Array.isArray(v)) return null;
  const rules = v.map((r) => ({ permission: r?.action, pattern: r?.resource, action: r?.effect }));
  return isRules(rules) ? rules : null;
}
export const toV2 = (rules: readonly Rule[]) => rules.map((r) => ({ action: r.permission, resource: r.pattern, effect: r.action }));

/** What reaches past the session and its folder: other files, OpenCode's own API, other sessions (whose rules may allow more), other machines. */
const BEYOND = ["external_directory", "opencode_api", "opencode_session_create", "opencode_session_prompt", "machine_forward"];
const COMMANDS = ["shell", "execute"];
const ASKS_V2: Record<Exclude<RuntimeMode, "full-access">, string[]> = {
  "approval-required": ["edit", ...COMMANDS, "subagent", "webfetch", "websearch", ...BEYOND],
  "auto-accept-edits": [...COMMANDS, "subagent", "webfetch", "websearch", ...BEYOND],
  auto: BEYOND,
};
const probes = (permission: string, platform: NodeJS.Platform) => permission !== "external_directory" ? ["10and2-probe --any command"]
  : ["/10and2-probe/outside/file", ...platform === "win32" ? [`${process.env.SystemDrive || "C:"}/10and2-probe/outside/file`] : []];

/** As `reach`, for 2.x: `saved` is what the user always allows in the project. */
export function reachV2(rules: readonly Rule[], saved: readonly Rule[] = [], platform: NodeJS.Platform = process.platform): RuntimeMode {
  const allowed = (permission: string) => probes(permission, platform).some((p) => {
    const said = evaluate(rules, permission, p, platform);
    return said === "allow" || (said === "ask" && evaluate(saved, permission, p, platform) === "allow");
  });
  return BEYOND.some(allowed) ? "full-access" : COMMANDS.some(allowed) ? "auto" : allowed("edit") ? "auto-accept-edits" : "approval-required";
}

/**
 * The rules that, added after a session's others, hold it to a mode: each thing the mode leaves to the user is asked if
 * it's allowed now, and what was denied of it stays so. They never allow anything. A session's subagents get its rules too.
 */
export function holdV2(rules: readonly Rule[], mode: RuntimeMode, platform: NodeJS.Platform = process.platform): Rule[] {
  if (mode === "full-access") return [];
  return ASKS_V2[mode].filter((permission) => probes(permission, platform).some((p) => evaluate(rules, permission, p, platform) === "allow"))
    .flatMap((permission): Rule[] => [{ permission, pattern: "*", action: "ask" },
      ...rules.filter((r) => r.action === "deny" && r.pattern !== "*" && wildcard(permission, r.permission, platform)).map((r) => ({ ...r, permission }))]);
}
