// A fake `opencode` command for the adapter's own server, run by Node (platform.ts nodeCommand): `fake-opencode.ts serve
// --hostname H --port P` serves the fake (server.ts) with OpenCode's Basic auth from OPENCODE_SERVER_PASSWORD, and
// prints OpenCode's "listening" line. $FAKE_OPENCODE names a JSON file it rereads as it runs ({db, log, accept, status,
// questions, permissions, say}: a new `say` is an event it tells); each request and its start (with OPENCODE_PERMISSION and the mark 10 & 2 gave it) are
// appended to `log`, with only whether the password was given and right. With `busyMs`, the first one started answers
// nothing for that long once it's listening, as OpenCode installing what its plugins need on its first look.
// With `quits`, each start prints the next of them and exits with 1, as OpenCode does when it can't start, until none is left.
// With `silent`, it starts and never listens.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { endWith } from "../over.mjs";
import { fakeOpenCode } from "./server.ts";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.19.5"); process.exit(0); }
if (args.join(" ") === "models --verbose") { console.log('mock/mock-model\n{\n  "name": "Mock Model"\n}\nmock/gone\n{\n  "name": "Gone"\n}'); process.exit(0); }
if (args[0] !== "serve") { console.error("fake opencode: only serve"); process.exit(2); }
const port = Number(args[args.indexOf("--port") + 1]);
const configPath = process.env.FAKE_OPENCODE!;
endWith(dirname(configPath));
const config = () => JSON.parse(readFileSync(configPath, "utf8"));
const c = config();
const password = process.env.OPENCODE_SERVER_PASSWORD;
const fake = fakeOpenCode(c.db, { auth: password ? "Basic " + Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${password}`).toString("base64") : null });
const sync = () => {
  try {
    const { accept, status, questions, permissions, say } = config(), told = say !== undefined && say !== said;
    Object.assign(fake.state, { accept: accept ?? true, status: status ?? {}, questions: questions ?? [], permissions: permissions ?? [] });
    if (told) { said = say; fake.say(say); }
  } catch { /* being written */ }
};
let said: string | undefined;
sync(); setInterval(sync, 25);
fake.seen.push = (...items) => { for (const i of items) appendFileSync(c.log, JSON.stringify({ ...i, auth: i.auth !== null && i.auth === fake.state.auth }) + "\n"); return Array.prototype.push.apply(fake.seen, items); };
appendFileSync(c.log, JSON.stringify({ start: true, pid: process.pid, permission: process.env.OPENCODE_PERMISSION ?? null, password: !!password, user: process.env.OPENCODE_SERVER_USERNAME ?? null, mark: process.env.TENANDTWO_OPENCODE_SERVE ?? null }) + "\n");
const quit = c.quits?.[readFileSync(c.log, "utf8").split("\n").filter((l) => l.startsWith('{"start"')).length - 1];
if (quit) { console.error(quit); process.exit(1); }
if (c.silent) await new Promise(() => {});
await fake.listen(port);
console.log(`opencode server listening on http://127.0.0.1:${port}`);
if (c.busyMs && !existsSync(`${c.log}.busy`)) {
  writeFileSync(`${c.log}.busy`, "");
  for (const end = Date.now() + c.busyMs; Date.now() < end; ) { /* answering nothing */ }
}
