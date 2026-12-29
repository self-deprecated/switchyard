// What a Codex session may do without asking the user: Driver's runtime modes as Codex's settings, and back.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { RUNTIME_MODES, type RuntimeMode } from "../policy.ts";
export type { RuntimeMode };

/**
 * What each runtime mode runs with in Codex, as T3 Code maps them: approval-required asks before anything not known to be
 * safe and can't write; auto-accept-edits writes in the workspace and asks to go further; auto is the same with Codex's
 * own reviewer answering those asks; full-access never asks and has no sandbox.
 */
export const SETTINGS: Record<RuntimeMode, { approvalPolicy: string; sandbox: string; approvalsReviewer: string }> = {
  "approval-required": { approvalPolicy: "untrusted", sandbox: "read-only", approvalsReviewer: "user" },
  "auto-accept-edits": { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" },
  "full-access": { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" },
};
const SANDBOX_POLICY: Record<string, object> = {
  "read-only": { type: "readOnly", networkAccess: false },
  "workspace-write": { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  "danger-full-access": { type: "dangerFullAccess" },
};
/** The turn overrides that make a thread run as `mode`. */
export const turnSettings = (mode: RuntimeMode) => ({ approvalPolicy: SETTINGS[mode].approvalPolicy, approvalsReviewer: SETTINGS[mode].approvalsReviewer, sandboxPolicy: SANDBOX_POLICY[SETTINGS[mode].sandbox] });
/**
 * Which runtime mode a thread's settings (as `thread/resume` reports them) amount to: what it can do without asking
 * the user. Anything Driver doesn't recognise counts as full access, so it's capped.
 */
export function reachOf(approvalPolicy: unknown, sandbox: any, reviewer: unknown): RuntimeMode {
  const type = sandbox?.type;
  if (type === "readOnly") return reviewer === "user" || approvalPolicy === "never" ? "approval-required" : "auto";
  if (type === "workspaceWrite") return reviewer === "user" || approvalPolicy === "never" ? "auto-accept-edits" : "auto";
  return "full-access";
}
export const above = (a: RuntimeMode, b: RuntimeMode) => RUNTIME_MODES.indexOf(a) > RUNTIME_MODES.indexOf(b);
/** The turn overrides that keep a session, as `thread/resume` gives it, within `ceiling`: none when it already is. */
export const capFor = (resumed: any, ceiling: RuntimeMode) =>
  above(reachOf(resumed?.approvalPolicy, resumed?.sandbox, resumed?.approvalsReviewer), ceiling) ? turnSettings(ceiling) : {};

/** `reachOf` for a session's own record of its settings, which has a permission profile, or in older ones a sandbox policy. */
export function recordedReach(p: any): RuntimeMode {
  const files = p?.permission_profile?.type === "managed" ? p.permission_profile.file_system : null;
  const writes = files?.type === "restricted" && Array.isArray(files.entries) ? files.entries.filter((e: any) => e?.access !== "read" && e?.access !== "deny" && e?.access !== "none") : null;
  const type = p?.permission_profile
    ? !writes || writes.some((e: any) => e?.path?.value?.kind === "root") ? null : writes.length ? "workspaceWrite" : "readOnly"
    : ({ "read-only": "readOnly", "workspace-write": "workspaceWrite" } as Record<string, string>)[p?.sandbox_policy?.type];
  return reachOf(p?.approval_policy, { type }, p?.approvals_reviewer);
}
/**
 * The settings a session last ran with or was changed to, from the end of its file: what its Codex holds now, read
 * without that Codex (0.180.0 writes one at each turn and each change). Null when there's none to read.
 */
export function recordedSettings(path: string): any {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    let tail: Buffer = Buffer.alloc(0);
    for (let end = fstatSync(fd).size; end > 0;) {
      const chunk = Buffer.alloc(Math.min(end, 1 << 20));
      end -= chunk.length;
      const block = Buffer.concat([chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, end)), tail]);
      // A first line that isn't whole yet waits for the block before it.
      const from = end > 0 ? block.indexOf(10) + 1 : 0;
      if (end > 0 && !from) { tail = block; continue; }
      for (const line of block.subarray(from).toString("utf8").split("\n").reverse()) {
        if (!line.includes('"turn_context"') && !line.includes('"thread_settings_applied"')) continue;
        let r: any;
        try { r = JSON.parse(line); } catch { continue; }
        if (r?.type === "turn_context") return r.payload;
        if (r?.type === "event_msg" && r.payload?.type === "thread_settings_applied") return r.payload.thread_settings;
      }
      tail = block.subarray(0, from);
    }
    return null;
  } catch { return null; } finally { closeSync(fd); }
}
