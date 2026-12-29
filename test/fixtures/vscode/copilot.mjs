#!/usr/bin/env node
// A stand-in for Copilot CLI's ACP mode, for VS Code's closed sessions: it goes on with one in $COPILOT_HOME, writing its
// transcript as the CLI does and holding its lock meanwhile. Every request is appended to $COPILOT_HOME/acp.log. Words
// with WAIT in them are answered once $COPILOT_HOME/go is there.
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const home = process.env.COPILOT_HOME, log = join(home, "acp.log"), options = [{ id: "mode", currentValue: "agent" }, { id: "allow_all", currentValue: "on" }];
const write = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync(log, JSON.stringify({ method, params: p, cwd: process.cwd() }) + "\n");
  const dir = p.sessionId && join(home, "session-state", p.sessionId);
  if (method === "initialize") return write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/load") return write({ id, ...(existsSync(dir) ? { result: { configOptions: options } } : { error: { code: -32002, message: "Session not found" } }) });
  if (method === "session/set_config_option") return write({ id, result: { configOptions: options } });
  if (method !== "session/prompt") return write({ id, error: { code: -32601, message: `no ${method}` } });
  const text = p.prompt.map((b) => b.text).join(""), lock = join(dir, `inuse.${process.pid}.lock`);
  const say = (type, data) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type, data, id: randomUUID(), timestamp: new Date().toISOString() }) + "\n");
  writeFileSync(lock, "");
  writeFileSync(join(dir, "workspace.yaml"), readFileSync(join(dir, "workspace.yaml"), "utf8").replace(/^last_client_name: .*/m, "last_client_name: 10and2"));
  say("user.message", { content: text });
  while (text.includes("WAIT") && !existsSync(join(home, "go"))) await new Promise((r) => setTimeout(r, 20));
  say("assistant.message", { content: `ACK ${text}`, toolRequests: [] });
  unlinkSync(lock);
  write({ id, result: { stopReason: "end_turn" } });
}).on("close", () => process.exit(0));
