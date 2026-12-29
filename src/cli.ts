#!/usr/bin/env node
// Local one-request interface. No network listener, connector account, hooks or provider credentials to configure here.
import { isAbsolute } from "node:path";
import { runAcpTurn } from "./acp/turn.ts";
import { runCodexTurn } from "./codex/turn.ts";
import { runGrokTurn } from "./cursor/turn.ts";
import { runPiTurn } from "./pi/turn.ts";
import { extensionCommand } from "./extensions.ts";
import { request, RequestError } from "./request.ts";
import { endSessions } from "./t3/kept.ts";
import { VERSION } from "./version.ts";

const USAGE = "usage: switchyard <absolute policy file> <absolute state directory> < request.json";
const HELP = `${USAGE}

Reads one JSON request on stdin and writes one JSON result on stdout.

  {"version":1,"agent":"codex","action":"list"}
  {"version":1,"agent":"codex","action":"read","id":"codex:..."}
  {"version":1,"agent":"codex","action":"send","id":"codex:...","message":"...","key":"a-new-key"}
  {"version":1,"agent":"codex","action":"answer","id":"codex:...","questionId":"...","message":"...","key":"a-new-key"}

Some agents need an extension before an open session can be reached (copilot, cursor, opencode, pi):

  switchyard install <agent>...     add it, or update it
  switchyard uninstall <agent>...   remove it
  switchyard status                 say which are installed

  -h, --help     show this
  -v, --version  show the version

The policy file and results: https://github.com/self-deprecated/switchyard/blob/main/docs/reference.md`;

async function main() {
  // A resumed Pi, Codex or ACP turn outlives the short-lived caller.
  if (process.argv[2] === "pi-turn") return runPiTurn();
  if (process.argv[2] === "acp-turn") return runAcpTurn();
  if (process.argv[2] === "codex-turn") return runCodexTurn();
  if (process.argv[2] === "grok-turn") return runGrokTurn();
  const code = await extensionCommand(process.argv.slice(2), console.log, console.error);
  if (code !== null) return code;
  const [policyFile, state] = process.argv.slice(2);
  if (policyFile === "--help" || policyFile === "-h") { console.log(HELP); return 0; }
  if (policyFile === "--version" || policyFile === "-v") { console.log(VERSION); return 0; }
  if (!policyFile || !state || !isAbsolute(policyFile) || !isAbsolute(state)) {
    console.error(`${USAGE}\nBoth paths must be absolute. See switchyard --help.`);
    return 2;
  }
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1024 * 1024) throw new RequestError("The request is larger than 1 MB.");
  }
  let payload;
  try { payload = JSON.parse(input); } catch { throw new RequestError("The request on stdin isn't valid JSON."); }
  const result = await request(payload, policyFile, state);
  // Before the answer: whoever reads it may end this process at once.
  await endSessions();
  await new Promise<void>((done) => process.stdout.write(JSON.stringify(result) + "\n", () => done()));
  return 0;
}

main().then((code) => process.exit(code), (e) => {
  // Provider exceptions can contain paths, transcripts or credentials: only our own words are printed.
  console.error(e instanceof RequestError ? e.message
    : /database is locked/.test(e?.message) ? "Another request for this agent is using the state directory. Try again when it's done."
    : "Could not run Switchyard. Check that the state directory can be written to.");
  process.exit(1);
});
