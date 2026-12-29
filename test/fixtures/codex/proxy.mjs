// Stands in for `codex app-server proxy` (and `daemon start`) in the Codex adapter's tests: relays stdin and stdout to
// the fake daemon (fake-daemon.ts) at $CODEX_HOME/app-server-control/app-server-control.sock, or on Windows, where the
// fake can't make a socket file Node opens, at the pipe that file names.
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// `codex app-server daemon start`: says the daemon runs (the test brings the fake back), and notes that it was asked
// (its pid, a line each time). While the test leaves `daemon-installing` there, it's a first start, which installs the
// daemon (minutes): it takes until that file goes.
if (process.argv.includes("daemon")) {
  appendFileSync(join(process.env.CODEX_HOME, "daemon-starts"), `${process.pid}\n`);
  while (existsSync(join(process.env.CODEX_HOME, "daemon-installing"))) await new Promise((r) => setTimeout(r, 20));
  process.stdout.write(JSON.stringify({ status: "alreadyRunning" }) + "\n");
  process.exit(0);
}

const at = (path) => process.platform === "win32" ? readFileSync(path, "utf8").trim() : path;
// `codex app-server` alone: an app-server over stdin and stdout, a frame a line, which ends with its input. The fake
// answers it at `own.sock`, where a test has it listen there; else it can't run.
if (process.argv.at(-1) === "app-server") {
  const own = join(process.env.CODEX_HOME, "own.sock");
  if (!existsSync(own)) process.exit(1);
  appendFileSync(join(process.env.CODEX_HOME, "own-starts"), `${process.pid}\n`);
  const ws = new WebSocket("ws://codex/", { createConnection: () => connect(at(own)) }), early = [];
  ws.on("open", () => { for (const l of early) ws.send(l); });
  ws.on("message", (d) => process.stdout.write(`${d}\n`));
  ws.on("close", () => process.exit(0)); ws.on("error", () => process.exit(1));
  await new Promise((done) => createInterface({ input: process.stdin }).on("line", (l) => { if (ws.readyState === 1) ws.send(l); else early.push(l); }).on("close", done));
  process.exit(0);
}

const sock = join(process.env.CODEX_HOME, "app-server-control", "app-server-control.sock");
const c = connect(at(sock));
let connected = false;
c.on("connect", () => { connected = true; });
c.on("error", (e) => { process.stderr.write(`proxy: ${e.message}\n`); if (!connected) process.exit(1); });
// Like Codex's own, it keeps running, and its output open, when the daemon goes away; it stops when it's stopped.
process.stdin.pipe(c);
c.pipe(process.stdout, { end: false });
