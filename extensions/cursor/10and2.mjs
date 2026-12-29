// 10and2 Cursor hook (installed by `10and2 cursor install`)
// Run by the Cursor editor and by Cursor's CLI in a terminal for their agent chats, by ~/.cursor/hooks.json
// (https://docs.grok.com/build/agents-window/hooks). It keeps a private log of each chat's words, replies and ends for
// 10 & 2 to read, and once a chat has finished it waits, so words sent from 10 & 2 can go in as the chat's next message:
// Cursor sends a stop hook's `followup_message` as the user's. Words left for a chat that's working go in as it finishes.
// The editor doesn't wait for it (the chat is already finished, and takes what's typed there as ever), and drops an answer
// that comes after something newer was typed. The CLI does wait, but shows the chat as finished, and runs what's typed as
// soon as this ends, which `beforeSubmitPrompt` makes it do at once (measured on 2026.12.23; `terminal` below has the
// rest). It never allows, denies or changes anything an agent does.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Beside this file, wherever Cursor's folder is.
const base = import.meta.dirname;
const chats = join(base, "chats"), waiting = join(base, "waiting"), outbox = join(base, "outbox");
/** How long a finished chat stays within reach, and how many at once: each waits as a small process. */
const WAIT_MS = 8 * 3600_000, WAITERS = 6;

const SHELL = /(^|\/|-)(ba|z|da|fi|k)?sh$/;

/** Whatever goes wrong here, Cursor goes on as if there were no hook. */
const leave = (out) => { try { if (out) process.stdout.write(JSON.stringify(out)); } catch { /* gone */ } process.exitCode = 0; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

let text = "";
for await (const chunk of process.stdin) text += chunk;
let h;
try { h = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { h = null; }
const id = h?.conversation_id;
// The CLI has a date for a version, and runs a stop hook only in a terminal, never for `-p` or ACP. Cloud agents run these
// hooks too, and are left alone.
const version = String(h?.cursor_version ?? ""), cli = /^\d{4}\.\d{2}\.\d{2}/.test(version);
const known = (cli || /^\d{1,2}\.\d/.test(version)) && version !== "1.0.0" && h?.is_background_agent !== true;
if (known && typeof id === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(id)) {
  try { await run(); } catch { leave(); }
} else leave();

function log(event) { appendFileSync(join(chats, `${id}.jsonl`), JSON.stringify({ at: new Date().toISOString(), gen: h.generation_id ?? null, ...(cli ? { cli } : {}), ...event }) + "\n", { mode: 0o600 }); }

async function run() {
  for (const d of [base, chats, waiting, outbox]) { mkdirSync(d, { recursive: true, mode: 0o700 }); }
  if (process.platform !== "win32") chmodSync(base, 0o700);
  const mine = join(waiting, `${id}.json`);
  switch (h.hook_event_name) {
    case "beforeSubmitPrompt":
      log({ e: "ask", text: String(h.prompt ?? ""), roots: Array.isArray(h.workspace_roots) ? h.workspace_roots : [] });
      // Something newer owns the chat: what waited for it has nothing to wait for.
      rmSync(mine, { force: true });
      return leave({ continue: true });
    case "afterAgentResponse": log({ e: "said", text: String(h.text ?? "") }); return leave();
    // A `-p` run ends here too, having told of nothing else.
    case "sessionEnd": if (!cli || existsSync(join(chats, `${id}.jsonl`))) log({ e: "closed" }); rmSync(mine, { force: true }); return leave();
    case "stop": {
      const status = String(h.status ?? "completed"), term = cli ? terminal() : null;
      log({ e: "end", status });
      // The CLI takes no words from the hook of a turn that failed or was stopped.
      if (term && (status !== "completed" || !term.shown())) return leave();
      if (term?.busy()) {
        const text = left();
        if (text === null) return leave();
        log({ e: "sent", text });
        return leave({ followup_message: text });
      }
      return wait(mine, term);
    }
    default: return leave();
  }
}

/** Cursor's own process: this one's parent, or the parent of the shell it was run by. */
function cursorPid() {
  const parent = process.ppid;
  if (process.platform === "win32") return parent;
  try {
    const [ppid, name] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(parent)], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/, 2);
    return SHELL.test(name) ? Number(ppid) : parent;
  } catch { return parent; }
}

/**
 * What waiting in a terminal needs to know. The CLI puts a hook's words in whatever chat its window shows by then, and
 * runs no hook when the user moves to another (`/new-chat`, `/resume`): a waiting hook's words went into the new one. But
 * it closes the chat it leaves, and SQLite removes that chat's `store.db-wal` (within 300 ms), so nothing is given once
 * that's gone. It also holds back turns of its own until the hook ends: after one for a background command's end, those for
 * the next. So `held` tells when one of the commands running now has ended, and there's no waiting at all (`busy`) for a
 * goal's next step or a background subagent, which can't be watched.
 */
function terminal() {
  const root = Array.isArray(h.workspace_roots) && typeof h.workspace_roots[0] === "string" ? h.workspace_roots[0] : process.cwd();
  const folder = createHash("md5").update(resolve(root)).digest("hex"), { CURSOR_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
  const config = CURSOR_CONFIG_DIR?.trim() || (XDG_CONFIG_HOME?.trim() ? join(XDG_CONFIG_HOME, "cursor") : join(homedir(), ".cursor"));
  const open = [config, dirname(base)].map((d) => join(d, "chats", folder, id, "store.db-wal")).find((p) => existsSync(p));
  // Its commands run in shells of its own, beside spare ones that run nothing yet. Looked for once the wait is 5 s old: by
  // then a command whose end the last turn was about is gone, and so are the shells of other hooks of the turn's end.
  const began = Date.now();
  let shells = null;
  const running = () => {
    if (process.platform === "win32") return [];
    try {
      const cursor = cursorPid(), all = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 2000, maxBuffer: 16 * 1024 * 1024 })
        .split("\n").map((l) => l.trim().split(/\s+/, 3)).map(([pid, ppid, name = ""]) => ({ pid: Number(pid), ppid: Number(ppid), name }));
      return all.filter((p) => p.ppid === cursor && p.pid !== process.ppid && SHELL.test(p.name) && all.some((c) => c.ppid === p.pid)).map((p) => p.pid);
    } catch { return []; }
  };
  return {
    shown: () => open !== undefined && existsSync(open),
    held() {
      if (shells === null && Date.now() - began > 5000) shells = running();
      return shells?.some((pid) => !alive(pid)) ?? false;
    },
    busy() {
      let said;
      // Without its transcript, whether anything goes on is anyone's guess.
      try { said = readFileSync(h.transcript_path, "utf8"); } catch { return true; }
      return /"name":"[A-Za-z]*Goal"|<user_query>\s*\/goal\b|"run_in_background":true/.test(said) || (process.platform === "win32" && /"block_until_ms":0\b/.test(said));
    },
  };
}

/** Words left for this chat while it worked (editor.ts `leave`), taken once: whoever renames the file has them. */
function left() {
  const at = join(outbox, `${id}.json`), taken = `${at}.${process.pid}`;
  try { renameSync(at, taken); } catch { return null; }
  const m = readJson(taken);
  rmSync(taken, { force: true });
  // Past its time, its sender has gone without taking it back.
  return typeof m?.text === "string" && m.text.trim() && m.until > Date.now() ? m.text : null;
}

async function wait(mine, term) {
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
        if (readJson(mine)?.token !== token || (term && !term.shown())) { conn.end(JSON.stringify({ id: m.id, type: "error", error: "moved on" }) + "\n"); return finish(); }
        log({ e: "sent", text: m.text });
        conn.end(JSON.stringify({ id: m.id, type: "ack" }) + "\n", () => { conn.destroy(); finish({ followup_message: m.text }); });
      });
    });
    server.on("error", () => finish());
    const give = () => {
      const text = term && !term.shown() ? null : left();
      if (text === null) return false;
      log({ e: "sent", text });
      finish({ followup_message: text });
      return true;
    };
    const watch = setInterval(() => { if (readJson(mine)?.token !== token || !alive(owner) || (term && (!term.shown() || term.held()))) finish(); else give(); }, 1000);
    const limit = setTimeout(() => finish(), WAIT_MS);
    server.listen(socket, () => {
      if (process.platform !== "win32") chmodSync(socket, 0o600);
      const part = `${mine}.${process.pid}`;
      writeFileSync(part, JSON.stringify({ pid: process.pid, socket, token, gen: h.generation_id ?? null, since: new Date().toISOString() }), { mode: 0o600 });
      renameSync(part, mine);
      give();
    });
  });
  // Old chats' logs go once nothing has been said in them for a month.
  for (const f of readdirSync(chats)) try { if (Date.now() - statSync(join(chats, f)).mtimeMs > 30 * 86_400_000) rmSync(join(chats, f)); } catch { /* another's just done it */ }
}
