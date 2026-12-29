#!/usr/bin/env node
// A stand-in for Grok Build's CLI (2.0.31), without Grok or a model:
//   --version    Grok Build's; $FAKE_GROK_VERSION for another
//   models       its list
//   -p … --session-id <id> | --resume <id>   reads the words on stdin and keeps "ACK <words>" as a finished turn. A session
//                another window has open ($FAKE_GROK_OPEN) is refused, as Grok does, with nothing on stdout
// Every run's arguments and words are appended to $FAKE_GROK_LOG as JSON lines.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { grokSession } from "./store.mjs";

const args = process.argv.slice(2), home = process.env.GROK_HOME || join(homedir(), ".grok");
if (args[0] === "--version") console.log(process.env.FAKE_GROK_VERSION ?? "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]");
else if (args[0] === "models") console.log("Model 'mock' is using its own API key.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - composer-2.5-fast - Composer 2.5 Fast\n");
else if (args[0] === "-p") {
  let words = "";
  for await (const chunk of process.stdin) words += chunk;
  const resume = args.includes("--resume"), id = args[args.indexOf(resume ? "--resume" : "--session-id") + 1];
  if (process.env.FAKE_GROK_LOG) appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify({ args, cwd: process.cwd(), words }) + "\n");
  if (process.env.FAKE_GROK_OPEN) { console.error(`Error: Couldn't create session: session '${id}' is open in another grok process (pid 1).`); process.exit(1); }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: id }));
  const kept = join(home, "agent-host", "kept", `${id}.json`);
  let turns = [];
  try { turns = JSON.parse(readFileSync(kept, "utf8")); } catch { /* the first */ }
  const at = Date.now();
  grokSession(join(home, "agent-host"), id, process.cwd(), [...turns, { id: `u${turns.length + 1}`, ask: words, at, says: `ACK ${words.trim()}`, run: "completed", ended: at + 1 }]);
} else process.exit(64);
