#!/usr/bin/env node
// Local one-request interface. No network listener, connector account, hooks or provider credentials to configure here.
import { isAbsolute } from "node:path";
import { runAcpTurn } from "./acp/turn.ts";
import { runPiTurn } from "./pi/turn.ts";
import { request } from "./request.ts";
import { endSessions } from "./t3/kept.ts";

async function main() {
  // A resumed Pi or ACP turn outlives the short-lived caller.
  if (process.argv[2] === "pi-turn") return runPiTurn();
  if (process.argv[2] === "acp-turn") return runAcpTurn();
  const [policyFile, state] = process.argv.slice(2);
  if (!policyFile || !state || !isAbsolute(policyFile) || !isAbsolute(state)) {
    console.error("usage: switchyard <absolute policy file> <absolute state directory> < request.json");
    return 2;
  }
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1024 * 1024) throw new Error("Request too large");
  }
  const payload = JSON.parse(input);
  const result = await request(payload, policyFile, state);
  // Before the answer: whoever reads it may end this process at once.
  await endSessions();
  await new Promise<void>((done) => process.stdout.write(JSON.stringify(result) + "\n", () => done()));
  return 0;
}

main().then((code) => process.exit(code), () => {
  // Provider exceptions can contain paths, transcripts or credentials.
  console.error("Could not run Switchyard. Check the local policy and state directory.");
  process.exit(1);
});
