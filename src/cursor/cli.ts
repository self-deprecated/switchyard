// Running Cursor's CLI: a new chat's id (`create-chat`, local only), a turn's arguments, the models it offers, and how
// a chat last ran (its `store.db`'s own settings, read only).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CodingModel } from "../contract.ts";
import type { RuntimeMode } from "../policy.ts";
import { execFileCommand, spawnCommand } from "../command.ts";
import { sessionId } from "../claude/registry.ts";
import { replaceFile } from "../util.ts";

const run = (command: string[], args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv, timeout: number) => new Promise<string>((resolve, reject) => {
  const [bin, ...prefix] = command as [string, ...string[]];
  const child = execFileCommand(bin, [...prefix, ...args], { cwd, env, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || err.message).trim().split("\n").at(-1) || "it failed"));
    else resolve(stdout);
  });
  if (!child) reject(new Error("it isn't installed"));
});

/**
 * A new empty chat in `cwd`, made by Cursor itself without calling a model; its id. Cursor is ended once it has said it:
 * 2026.12.23 goes on running after that.
 */
export function createChat(command: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const [bin, ...prefix] = command as [string, ...string[]];
  return new Promise((resolve, reject) => {
    const child = spawnCommand(bin, [...prefix, "create-chat"], { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
    let said = "";
    const timer = setTimeout(() => child.kill(), 30_000);
    const named = () => said.split(/\s+/).slice(0, -1).find(sessionId);
    child.stdout!.on("data", (d) => { said += d; if (named()) child.kill(); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => { clearTimeout(timer); said += "\n"; const id = named(); if (id) resolve(id); else reject(new Error("Cursor didn't name the new chat")); });
  });
}

/**
 * The release of `cursor-agent`, or null when it isn't Cursor's own CLI, which names its releases by date. Since 30 November 2026 Cursor is Grok
 * Build, and once someone switches (`cursor-agent update --channel grok`) or installs that, the same command can be its
 * program ("grok 2.0.31 (…) [unified]"): it keeps its chats elsewhere, and takes `create-chat` for a prompt.
 */
export async function cursorRelease(command: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return /^\d{4}\.\d{2}\.\d{2}/m.exec(await run(command, ["--version"], undefined, env, 15_000))?.[0] ?? null;
}
/** The oldest release `refusingPlugin` was seen to refuse everything on: one that didn't load its hook would run edits unasked. */
export const REFUSES = "2026.12.23";

/** Tools that only look: all a run that may change nothing has. What Cursor calls the rest, new ones too, is refused. */
const LOOKS = ["Read", "Grep", "Glob", "LS", "SemanticSearch", "ReadLints"];
const REFUSE = `let text = "", tool;
for await (const chunk of process.stdin) text += chunk;
try { tool = JSON.parse(text).tool_name; } catch {}
process.stdout.write(JSON.stringify(${JSON.stringify(LOOKS)}.includes(tool) ? {} : { permission: "deny",
  user_message: "Refused: this needs approval, which nobody is there to give.",
  agent_message: "Refused: this needs the user's approval, and they aren't at the computer. Don't try another way; say what you'd do and leave it to them." }));
`;
/**
 * A plugin for one run (`--plugin-dir`, nothing installed) whose hook refuses every tool that needs approval: print mode
 * runs edits without asking, and has no way to ask. It fails closed, a hook that can't run included. On 2026.12.23 edits,
 * deletions, commands and subagents were all refused, and the turn went on. Returns its folder. Throws where Cursor is set
 * to run on a model of the user's own without signing in: it leaves `--plugin-dir` out then, saying nothing (read in its code).
 */
export function refusingPlugin(stateDir: string, node = process.execPath, env: NodeJS.ProcessEnv = process.env): string {
  if (Object.keys(env).some((k) => /^CURSOR_(?:LOCAL_AGENT_|ENABLE_(?:AUTHLESS|BEDROCK|LOCAL_BEDROCK)$)/i.test(k) && env[k])) throw new Error("Cursor would leave the plugin out");
  const dir = join(stateDir, "refuse"), script = join(dir, "hooks", "refuse.mjs");
  // Whole or not at all: another run may be reading them, and half a hooks.json would refuse nothing.
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try { if (readFileSync(path, "utf8") === text) return; } catch { /* new */ }
    const part = `${path}.${randomUUID()}`;
    writeFileSync(part, text, { mode: 0o600 });
    replaceFile(part, path);
  };
  put(script, REFUSE);
  put(join(dir, "hooks", "hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: `"${node}" "${script}"`, failClosed: true, timeout: 30 }] } }));
  put(join(dir, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "10and2-refuse", version: "1.0.0", hooks: "hooks/hooks.json" }));
  return dir;
}

/**
 * One turn of chat `id`, the words on stdin: print mode, trusted (it's a folder the user works in and 10 & 2 may see),
 * with the permission flags for its mode, in plan mode or on a model when asked.
 */
export function runArgs(o: { id: string; flags: string[]; plan?: boolean; model?: string }): string[] {
  return ["-p", "--output-format", "stream-json", "--trust", "--resume", o.id, ...o.flags, ...(o.plan ? ["--plan"] : []), ...(o.model ? ["--model", o.model] : [])];
}

/** `cursor-agent models`' list: `<id> - <name>` lines (285 on 21 November), the default marked "(default)". */
export function parseModels(text: string): CodingModel[] {
  const out: CodingModel[] = [];
  // eslint-disable-next-line no-control-regex
  for (const raw of text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n")) {
    const m = /^\s*([A-Za-z0-9][\w.:/\-[\]=,]*)\s+-\s+(.+?)\s*(?:\((?:current|default)[^)]*\))?\s*$/.exec(raw);
    if (!m || m[1]!.length > 200 || out.some((o) => o.id === m[1])) continue;
    // Some names carry zero-width spaces and doubled spaces ("Grok 4.7  Low Fast\u200b\u200b").
    out.push({ id: m[1]!, name: m[2]!.replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim() });
  }
  return out;
}
export async function listModels(command: string[], env: NodeJS.ProcessEnv): Promise<CodingModel[]> {
  return parseModels(await run(command, ["models"], undefined, env, 60_000));
}

/** How a chat last ran, from its own settings (`meta` key "0": its metadata, JSON as hex): its permission mode and Cursor mode. */
export function chatSettings(chatDir: string): { runtimeMode: RuntimeMode | null; mode: string | null } {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(join(chatDir, "store.db"), { readOnly: true });
    const row = db.prepare("SELECT value FROM meta WHERE key = '0'").get() as { value?: string } | undefined;
    if (!row?.value) return { runtimeMode: null, mode: null };
    const m = JSON.parse(Buffer.from(row.value, "hex").toString("utf8"));
    const runtimeMode: RuntimeMode = m.isRunEverything === true || m.approvalMode === "unrestricted" ? "full-access" : m.approvalMode === "auto-review" ? "auto" : "auto-accept-edits";
    return { runtimeMode, mode: typeof m.mode === "string" ? m.mode : null };
  } catch { return { runtimeMode: null, mode: null }; }
  finally { try { db?.close(); } catch { /* closed */ } }
}
