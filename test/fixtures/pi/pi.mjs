#!/usr/bin/env node
// Synthetic `pi --mode rpc`: it never calls a model or reads the user's Pi configuration. It keeps sessions the way Pi
// 1.5.1 does (<agentDir>/sessions/--<cwd>--/<ts>_<id>.jsonl) under $PI_CODING_AGENT_DIR, and records each call, title
// (`set_session_name`) and prompt in calls.jsonl there. FAKE_PI_NEVER_ECHO=1: takes the prompt but writes nothing.
// FAKE_PI_HOLD_MS: how long a turn takes. FAKE_PI_NO_LIMIT=1: the extension never says it holds the run to its limit.
// With `--no-session` it keeps nothing and lists two models.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { endWith } from "../over.mjs";

const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const agent = process.env.PI_CODING_AGENT_DIR;
if (!agent || value("--mode") !== "rpc") process.exit(2);
endWith(agent);
appendFileSync(join(agent, "calls.jsonl"), JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, headless: process.env.TENANDTWO_PI_HEADLESS ?? null, limit: process.env.TENANDTWO_PI_LIMIT ?? null }) + "\n");

const hex = () => randomBytes(4).toString("hex");
const now = () => new Date().toISOString();
let file = value("--session"), last = null;
if (file) {
  const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  last = lines.at(-1)?.id ?? null;
} else if (!args.includes("--no-session")) {
  const id = value("--session-id"), cwd = process.cwd();
  const folder = join(agent, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  mkdirSync(folder, { recursive: true });
  file = (existsSync(folder) && readdirSync(folder).map((f) => join(folder, f)).find((f) => f.endsWith(`_${id}.jsonl`))) || join(folder, `${now().replace(/[:.]/g, "-")}_${id}.jsonl`);
  if (!existsSync(file)) {
    process.stderr.write(`Warning: No project session found with id '${id}'; creating a new session with that id.\n`);
    appendFileSync(file, JSON.stringify({ type: "session", version: 3, id, timestamp: now(), cwd }) + "\n");
  }
}
const entry = (e) => { const id = hex(); appendFileSync(file, JSON.stringify({ ...e, id, parentId: last, timestamp: now() }) + "\n"); last = id; };
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

let buf = "", running = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
    const cmd = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const says = (data) => out({ id: cmd.id, type: "response", command: cmd.type, success: true, data });
    if (cmd.type === "get_commands") says({ commands: [{ name: "10and2-limit-x", source: "prompt" }, ...(process.env.FAKE_PI_NO_LIMIT ? [] : [{ name: `10and2-limit-${process.env.TENANDTWO_PI_LIMIT}`, source: "extension" }])] });
    if (cmd.type === "get_state") says({ model: { provider: "acme", id: "two:b" } });
    if (cmd.type === "get_available_models") says({ models: [{ provider: "acme", id: "one", name: "One" }, { provider: "acme", id: "one-2026", name: "One" }, { provider: "acme", id: "two:b", name: "Two" }] });
    if (cmd.type === "set_session_name") {
      appendFileSync(join(agent, "calls.jsonl"), JSON.stringify({ name: cmd.name, pid: process.pid }) + "\n");
      entry({ type: "session_info", name: cmd.name.trim() });
      out({ id: cmd.id, type: "response", command: "set_session_name", success: true });
    }
    if (cmd.type !== "prompt") continue;
    appendFileSync(join(agent, "calls.jsonl"), JSON.stringify({ prompt: cmd.message, pid: process.pid }) + "\n");
    out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
    running = running.then(async () => {
      out({ type: "agent_start" });
      if (process.env.FAKE_PI_NEVER_ECHO !== "1") entry({ type: "message", message: { role: "user", content: [{ type: "text", text: cmd.message }], timestamp: Date.now() } });
      await new Promise((r) => setTimeout(r, Number(process.env.FAKE_PI_HOLD_MS ?? 10)));
      if (process.env.FAKE_PI_NEVER_ECHO !== "1") entry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `ACK ${cmd.message}` }], stopReason: "stop", timestamp: Date.now() } });
      out({ type: "agent_settled", aborted: false });
    });
  }
});
process.stdin.on("end", () => running.then(() => process.exit(0)));
