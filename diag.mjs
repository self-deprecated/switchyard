// Throwaway: what the command does while another holds its ledger, many times over.
import { spawn } from "node:child_process"; import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join, resolve } from "node:path"; import { Ledger } from "./src/ledger.ts";
const root = mkdtempSync(join(tmpdir(), "diag-")), state = join(root, "state"), good = join(root, "good.json"); writeFileSync(good, '{"agents":{"pi":true}}');
const src = readFileSync("src/cli.ts", "utf8").replaceAll("\r\n", "\n"), at = "  console.error(e instanceof RequestError", end = "  process.exit(1);\n});";
if (!src.includes(at) || !src.includes(end)) throw new Error("cli.ts changed");
// The same, but it ends only once its words are written.
writeFileSync("src/cli-after.ts", src.replace(at, "  const said = (e instanceof RequestError").replace(end, "  process.stderr.write(said + \"\\n\", () => process.exit(1));\n});"));
writeFileSync("plain.mjs", 'console.error("said"); process.exit(1);');
const held = new Ledger(join(state, "sessions", "pi")), env = { ...process.env, NODE_NO_WARNINGS: "1" }; delete env.TENANDTWO_MANAGED_CONFIG;
const run = (args, input) => new Promise((done) => { const c = spawn(process.execPath, args, { env }); let out = "", err = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; }); c.on("error", (e) => done({ code: "spawn " + e.code, out, err })); c.on("close", (code, signal) => done({ code, signal, out: out.trim(), err: err.trim() })); c.stdin.on("error", () => {}); c.stdin.end(input); });
const list = '{"version":1,"agent":"pi","action":"list"}', kinds = { now: [[resolve("src/cli.ts"), good, state], list], after: [[resolve("src/cli-after.ts"), good, state], list], bad: [[resolve("src/cli.ts"), good, state], "{"], plain: [[resolve("plain.mjs")], ""] };
const seen = {}, N = +process.argv[2], jobs = Array.from({ length: N }, () => Object.keys(kinds)).flat();
const until = Date.now() + 240e3; await Promise.all(Array.from({ length: 12 }, async () => { for (let k; Date.now() < until && (k = jobs.shift()); ) { const r = await run(...kinds[k]), key = `${k} ${JSON.stringify(r)}`; seen[key] = (seen[key] ?? 0) + 1; } }));
console.log(process.version, process.platform); for (const [k, n] of Object.entries(seen).sort()) console.log(n, k.replaceAll(root, "ROOT").slice(0, 700)); await held.close(); process.exit(0);
