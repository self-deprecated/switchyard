// OpenCode 2's command line, as far as the adapter runs it: `service start`, which writes the service.json it's told to
// (a fakeService in the test's process, v2.ts), and `models`, ids alone. Each run is logged.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const { log, start } = JSON.parse(readFileSync(process.env.FAKE_OPENCODE!, "utf8"));
appendFileSync(log, JSON.stringify({ args }) + "\n");
if (args.join(" ") === "service start") {
  if (!start) { console.error("it can't"); process.exit(1); }
  writeFileSync(start.file, JSON.stringify(start.info), { mode: 0o600 });
} else if (args.join(" ") === "models --standalone") console.log("mock/mock-model\nmock/org/other");
else process.exit(2);
