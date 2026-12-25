// 10and2 Cursor hook (installed by `10and2 cursor install`)
// Run by the Cursor editor for its agent chats, by ~/.cursor/hooks.json (https://cursor.com/docs/agent/hooks). It keeps a
// private log of each chat's words, replies and ends for 10 & 2 to read, and once a chat has finished it waits, so words
// sent from 10 & 2 can go in as the chat's next message: Cursor sends a stop hook's `followup_message` as the user's.
// Cursor doesn't wait for it (the chat is already finished, and takes what's typed there as ever), and drops an answer
// that comes after something newer was typed. It never allows, denies or changes anything an agent does.
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Beside this file, wherever Cursor's folder is.
const base = import.meta.dirname;
const chats = join(base, "chats"), waiting = join(base, "waiting");
/** How long a finished chat stays within reach, and how many at once: each waits as a small process. */
const WAIT_MS = 8 * 3600_000, WAITERS = 6;

/** Whatever goes wrong here, Cursor goes on as if there were no hook. */
const leave = (out) => { try { if (out) process.stdout.write(JSON.stringify(out)); } catch { /* gone */ } process.exitCode = 0; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

let text = "";
for await (const chunk of process.stdin) text += chunk;
let h;
try { h = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { h = null; }
const id = h?.conversation_id;
// Cursor's CLI and cloud agents run these hooks too, with a date for a version. The CLI would wait for a stop hook, and
// 10 & 2 reaches its chats another way.
const editor = /^\d{1,2}\.\d/.test(String(h?.cursor_version ?? "")) && h?.cursor_version !== "1.0.0" && h?.is_background_agent !== true;
if (editor && typeof id === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(id)) {
  try { await run(); } catch { leave(); }
} else leave();

function log(event) { appendFileSync(join(chats, `${id}.jsonl`), JSON.stringify({ at: new Date().toISOString(), gen: h.generation_id ?? null, ...event }) + "\n", { mode: 0o600 }); }

async function run() {
  for (const d of [base, chats, waiting]) { mkdirSync(d, { recursive: true, mode: 0o700 }); }
  if (process.platform !== "win32") chmodSync(base, 0o700);
  const mine = join(waiting, `${id}.json`);
  switch (h.hook_event_name) {
    case "beforeSubmitPrompt":
      log({ e: "ask", text: String(h.prompt ?? ""), roots: Array.isArray(h.workspace_roots) ? h.workspace_roots : [] });
      // Something newer owns the chat: what waited for it has nothing to wait for.
      rmSync(mine, { force: true });
      return leave({ continue: true });
    case "afterAgentResponse": log({ e: "said", text: String(h.text ?? "") }); return leave();
    case "sessionEnd": log({ e: "closed" }); rmSync(mine, { force: true }); return leave();
    case "stop": log({ e: "end", status: String(h.status ?? "completed") }); return wait(mine);
    default: return leave();
  }
}

/** Cursor's own process: this one's parent, or the parent of the shell it was run by. */
function cursorPid() {
  const parent = process.ppid;
  if (process.platform === "win32") return parent;
  try {
    const [ppid, name] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(parent)], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/, 2);
    return /(^|\/|-)(ba|z|da|fi|k)?sh$/.test(name) ? Number(ppid) : parent;
  } catch { return parent; }
}

async function wait(mine) {
  // The chats finished longest ago give way.
  const others = readdirSync(waiting).filter((f) => f.endsWith(".json")).map((f) => ({ f: join(waiting, f), w: readJson(join(waiting, f)) }));
  for (const { f, w } of others) if (!w || !alive(w.pid)) rmSync(f, { force: true });
  const live = others.filter(({ f, w }) => f !== mine && w && alive(w.pid)).sort((a, b) => String(a.w.since).localeCompare(String(b.w.since)));
  for (const { f } of live.slice(0, Math.max(0, live.length - (WAITERS - 1)))) rmSync(f, { force: true });

  const name = `10and2-cursor-${randomBytes(12).toString("hex")}`, socket = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  const token = randomBytes(24).toString("hex"), owner = cursorPid();
  await new Promise((done) => {
    let over = false;
    const finish = (out) => {
      if (over) return;
      over = true;
      clearInterval(watch); clearTimeout(limit); server.close();
      if (readJson(mine)?.token === token) rmSync(mine, { force: true });
      if (process.platform !== "win32") rmSync(socket, { force: true });
      leave(out); done();
    };
    const server = createServer((conn) => {
      let buf = "";
      conn.on("error", () => {});
      conn.on("data", (d) => {
        buf += d;
        if (buf.length > 1024 * 1024) return conn.destroy();
        const end = buf.indexOf("\n");
        if (end === -1 || over) return;
        let m;
        try { m = JSON.parse(buf.slice(0, end)); } catch { return conn.destroy(); }
        if (m?.token !== token || m.type !== "user" || typeof m.text !== "string" || !m.text.trim()) return conn.destroy();
        // Superseded a moment ago: this answer would be dropped.
        if (readJson(mine)?.token !== token) { conn.end(JSON.stringify({ id: m.id, type: "error", error: "moved on" }) + "\n"); return finish(); }
        log({ e: "sent", text: m.text });
        conn.end(JSON.stringify({ id: m.id, type: "ack" }) + "\n", () => { conn.destroy(); finish({ followup_message: m.text }); });
      });
    });
    server.on("error", () => finish());
    const watch = setInterval(() => { if (readJson(mine)?.token !== token || !alive(owner)) finish(); }, 1000);
    const limit = setTimeout(() => finish(), WAIT_MS);
    server.listen(socket, () => {
      if (process.platform !== "win32") chmodSync(socket, 0o600);
      const part = `${mine}.${process.pid}`;
      writeFileSync(part, JSON.stringify({ pid: process.pid, socket, token, gen: h.generation_id ?? null, since: new Date().toISOString() }), { mode: 0o600 });
      renameSync(part, mine);
    });
  });
  // Old chats' logs go once nothing has been said in them for a month.
  for (const f of readdirSync(chats)) try { if (Date.now() - statSync(join(chats, f)).mtimeMs > 30 * 86_400_000) rmSync(join(chats, f)); } catch { /* another's just done it */ }
}
