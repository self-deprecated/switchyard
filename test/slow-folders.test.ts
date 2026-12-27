// A list or view looks at a project's folder once, however many sessions are in it: on a network or sleeping disk each look
// takes milliseconds and nothing else runs meanwhile. Nothing is kept for the next, and a check before a send looks itself.
// Looks are counted, never timed.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { AcpAdapter, type Found, type Source } from "../src/acp/adapter.ts";
import { ClaudeAdapter } from "../src/claude/adapter.ts";
import { CursorAdapter } from "../src/cursor/adapter.ts";
import { bucketOf, transcriptPaths } from "../src/cursor/paths.ts";
import { Local, type LocalAdapter } from "../src/local.ts";
import { OpenCodeAdapter } from "../src/opencode/adapter.ts";
import { PiAdapter } from "../src/pi/adapter.ts";
import { MARKER } from "../src/pi/extension.ts";
import { viewCheck, visible, type Policy, type ProjectCheck } from "../src/policy.ts";
import { gitRoot, group, isThere } from "../src/work.ts";
import { FakeDb } from "./fixtures/opencode/db.ts";
import { nodeCommand, removeDir } from "./fixtures/platform.ts";

const AGENTS = ["claude", "pi", "opencode", "gemini", "cursor"] as const;
const ago = (s: number) => new Date(Date.now() - 3600_000 + s * 1000).toISOString();
const put = (path: string, ...records: object[]) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, records.map((r) => JSON.stringify(r) + "\n").join("")); };

/** Every look at a folder or in it while `run` runs, as [what was asked, the path]. */
async function looks(folder: string, run: () => unknown): Promise<string[][]> {
  const names = ["statSync", "lstatSync", "existsSync", "readdirSync", "opendirSync", "readlinkSync", "realpathSync"] as const, seen: string[][] = [];
  const real = Object.fromEntries(names.map((n) => [n, fs[n]])), native = fs.realpathSync.native;
  const counted = (name: string, f: any) => (p: any, ...a: any[]) => { if (typeof p === "string" && (p === folder || p.startsWith(folder + sep))) seen.push([name, p]); return f(p, ...a); };
  for (const n of names) (fs as any)[n] = counted(n, real[n]);
  (fs.realpathSync as any).native = counted("realpathSync", native);
  syncBuiltinESMExports();
  try { await run(); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
  return seen;
}

/** `each` finished sessions of five agents, session `n` in folder `at(n)`, all in one Local. */
async function home(t: TestContext, each: number, at: (n: number) => string, projects?: Policy["projects"]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "slow-folders-"))), work = join(root, "work");
  mkdirSync(work);
  const db = new FakeDb(join(root, "opencode.db")), found: Found[] = [];
  // One write to the disk for them all: this runs beside tests that a busy Windows computer already slows.
  db.db.exec("BEGIN");
  put(join(root, "pi", "extensions", "10and2.ts")); writeFileSync(join(root, "pi", "extensions", "10and2.ts"), `${MARKER}\n`);
  for (let n = 0; n < each * AGENTS.length; n++) {
    const cwd = join(work, at(n)), id = randomUUID(); mkdirSync(cwd, { recursive: true });
    const agent = AGENTS[n % AGENTS.length]!;
    if (agent === "claude") {
      const r = { version: "2.1.310", sessionId: id, cwd, entrypoint: "cli", permissionMode: "default" };
      put(join(root, "claude", "projects", "p", `${id}.jsonl`), { ...r, type: "user", uuid: "u", promptId: "p", timestamp: ago(n), message: { content: "Go" } },
        { ...r, type: "assistant", uuid: "a", timestamp: ago(n), message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } });
    } else if (agent === "pi") {
      put(join(root, "pi", "sessions", "--p--", `2026-12-25T10-00-00-000Z_${id}.jsonl`), { type: "session", version: 3, id, cwd, timestamp: ago(n) },
        { type: "message", id: "1", parentId: null, timestamp: ago(n), message: { role: "user", content: "Go" } }, { type: "message", id: "2", parentId: "1", timestamp: ago(n), message: { role: "assistant", stopReason: "stop", content: "Done." } });
    } else if (agent === "opencode") {
      const then = Date.parse(ago(n)), s = db.session({ directory: cwd, title: `Session ${n}`, updated: then, created: then });
      db.assistant(s, db.user(s, "Go", { at: then }), { text: "Done.", at: then });
    } else if (agent === "cursor") {
      put(join(root, "cursor", "chats", bucketOf(cwd), id, "meta.json"), { schemaVersion: 1, createdAtMs: Date.parse(ago(n)), updatedAtMs: Date.parse(ago(n)), hasConversation: true, cwd });
      put(transcriptPaths(join(root, "cursor"), cwd, id)[0]!, { role: "user", message: { content: [{ type: "text", text: "Go" }] } }, { role: "assistant", message: { content: [{ type: "text", text: "Done." }] } }, { type: "turn_ended", status: "success" });
    } else found.push({ id, cwd, title: null, createdAt: ago(n), started: true, question: null, mtimeMs: Date.parse(ago(n)),
      projection: { first: { text: "Go", at: ago(n) }, replies: [{ runId: "r", messageId: "m", text: "Done.", at: ago(n) }], progress: null, status: "completed", updatedAt: ago(n), lastRunAt: ago(n), wroteAt: ago(n), unanswered: false } } as unknown as Found);
  }
  db.db.exec("COMMIT");
  const policy = { brain: "wss://brain.invalid/connector", projects: projects ?? [work], actions: ["follow_up", "start_work", "settle"], maxRuntimeMode: "full-access", steer: true, answer: true, limits: {}, settledDays: "all",
    ...Object.fromEntries(AGENTS.map((a) => [a, true])) } as unknown as Policy;
  const source = { agent: "gemini", name: "Gemini CLI", worktrees: join(".gemini", "worktrees"), sessions: () => found, again: (f: Found) => f, open: () => new Set(), dirs: () => [], find: (id: string) => found.find((f) => f.id === id) ?? null, models: async () => [] } as unknown as Source;
  // Rows are kept for the whole test, unless a test drops them: what's looked at then is the list's own.
  const own = (name: string) => ({ policy, db: join(root, `${name}.db`), stateDir: join(root, name + "-state"), log: () => {}, readModels: false, readCacheMs: 600_000 });
  const adapters = { claude: new ClaudeAdapter({ ...own("claude"), configDir: join(root, "claude"), listenHooks: false, readVersion: false } as any), pi: new PiAdapter({ ...own("pi"), agentDir: join(root, "pi") } as any),
    opencode: new OpenCodeAdapter({ ...own("opencode"), dataDir: root, configDir: join(root, "config"), liveDir: join(root, "live"), scanProcesses: false } as any), gemini: new AcpAdapter({ ...own("gemini"), source }),
    cursor: new CursorAdapter({ ...own("cursor"), configDir: join(root, "cursor"), dataDir: join(root, "cursor"), cursorCommand: nodeCommand("none"), openChats: () => new Set() } as any) } as Record<string, any>;
  t.after(async () => { for (const a of Object.values(adapters)) await a.close(); db.close(); removeDir(root); });
  await Promise.all(Object.values(adapters).map((a) => a.start()));
  const local = new Local(Object.entries(adapters).map(([prefix, adapter]): LocalAdapter => ({ prefix, adapter })), policy);
  return { root, work, policy, local, adapters, scanAll: () => { for (const a of Object.values(adapters)) { a.scannedAt = a.lookedAt = a.liveAt = 0; if (typeof a.held !== "function") a.held = null; } } };
}

test("100 sessions in one folder: a list or view looks there no more than for 5", async (t) => {
  const count = async (each: number) => {
    const h = await home(t, each, () => "app"), folder = join(h.work, "app"), out: Record<string, number> = {};
    mkdirSync(join(folder, ".git"));
    const all = async (how: string) => {
      // Its icon is looked for once and kept (icon.ts).
      h.scanAll(); assert.equal((await h.local.view()).items.length, each * AGENTS.length); assert.equal((await h.local.list()).length, each * AGENTS.length);
      for (const [name, run] of [["list", () => h.local.list()], ["view", () => h.local.view()], ["refusals", () => h.local.refusals()], ["places", () => h.local.places()]] as const) out[`${name}, ${how}`] = (await looks(folder, run)).length;
      for (const name of ["list", "view"] as const) { h.scanAll(); out[`${name} and scan, ${how}`] = (await looks(folder, () => h.local[name]())).length; }
    };
    await all("some projects"); h.policy.projects = "*"; await all("every project");
    // An organization's ceiling on projects has each row's folder checked as it's listed.
    h.local.setCeiling({ projects: [folder] }); await all("a ceiling");
    return out;
  };
  const few = await count(1), many = await count(20);
  assert.deepEqual(many, few);
  // Whether it can be seen, its .git, and for a view whether it's there: a few, by how each system resolves a path.
  for (const how of ["some projects", "every project", "a ceiling"]) assert.ok(many[`list, ${how}`]! <= 10 && many[`view, ${how}`]! <= 12 && many[`refusals, ${how}`]! <= 5, JSON.stringify(many));
});

test("100 sessions in 100 folders: each is looked at once, and the checkout they're all in once, not 100 times", async (t) => {
  const h = await home(t, 20, (n) => join("mono", `part-${n}`)), mono = join(h.work, "mono"), git = join(mono, ".git");
  mkdirSync(git);
  h.scanAll(); await h.local.view(); await h.local.list();
  for (const [name, run, most] of [["list", () => h.local.list(), 1], ["view", () => h.local.view(), 1], ["scan", () => { h.scanAll(); return h.local.list(); }, 1 + AGENTS.length]] as [string, () => Promise<unknown>, number][]) {
    const seen = await looks(mono, run), times = new Map<string, number>();
    for (const look of seen) times.set(look.join(" "), (times.get(look.join(" ")) ?? 0) + 1);
    assert.ok(times.get(`existsSync ${git}`)! <= most, `${name}: the checkout's .git, ${times.get(`existsSync ${git}`)} times`);
    if (name !== "scan") assert.deepEqual([...times].filter(([look, n]) => n > 1 && look.includes("part-")), [], `${name}: nothing of a folder is asked twice`);
    for (let n = 0; n < 100; n++) {
      const own = times.get(`existsSync ${join(mono, `part-${n}`, ".git")}`);
      assert.ok(own! >= 1 && own! <= (name === "scan" ? 2 : 1), `${name}: folder ${n}, ${own} times`);
    }
  }
});

test("nothing is kept for the next list or view: a folder that goes, comes back, moves out of the policy or gets a .git is seen", async (t) => {
  const h = await home(t, 2, (n) => n < 5 ? "link" : "app", "*"), link = join(h.work, "link"), away = join(h.root, "away"), app = join(h.work, "app"), GONE = /isn't on this computer anymore/;
  mkdirSync(join(app, ".git"));
  const refused = async () => Object.values((await h.local.view()).refusals).filter((r) => GONE.test(r.follow_up ?? "")).length;
  h.scanAll(); assert.equal((await h.local.view()).items.length, 10); assert.equal(await refused(), 0);
  // Pi, Gemini and Cursor say so before a send.
  renameSync(app, app + "-moved"); assert.equal(await refused(), 3); assert.equal(Object.values(h.local.refusals()).filter((r) => GONE.test(r.follow_up ?? "")).length, 3);
  renameSync(app + "-moved", app); assert.equal(await refused(), 0);
  // The org's ceiling leaves rows out as they're listed, whatever the adapters still have.
  h.local.setCeiling({ projects: [h.work] }); assert.equal((await h.local.list()).length, 10);
  mkdirSync(away); rmSync(link, { recursive: true }); symlinkSync(away, link, "junction");
  assert.equal((await h.local.list()).length, 5, "the link leaves the policy's folder"); assert.equal((await h.local.view()).items.length, 5);
  rmSync(link, { recursive: true, force: true }); mkdirSync(link); assert.equal((await h.local.list()).length, 10);
  h.local.setCeiling({ projects: [app] }); assert.equal((await h.local.list()).length, 5, "another policy");
  // Its checkout: from its own folder to the one above.
  const id = (await h.local.list()).find((i) => i.id.startsWith("claude:"))!.id.slice(7), rootNow = () => { const seen: (string | null)[] = []; const a = h.adapters.claude, was = a.docContext;
    a.docContext = (i: string, c: ProjectCheck) => { const ctx = was.call(a, i, c); if (i === id) seen.push(ctx?.projectRoot ?? null); return ctx; }; return h.local.list().then(() => { delete a.docContext; return new Set(seen); }); };
  assert.deepEqual(await rootNow(), new Set([app]));
  rmSync(join(app, ".git"), { recursive: true }); mkdirSync(join(h.work, ".git")); assert.deepEqual(await rootNow(), new Set([h.work]));
});

test("settling a session, and reading a few of OpenCode's, look at a folder no more for 100 sessions than for 5, and look anew each time", async (t) => {
  const count = async (each: number) => {
    const h = await home(t, each, () => "app"), folder = join(h.work, "app"), out: Record<string, number> = {}; mkdirSync(join(folder, ".git")); h.scanAll(); await h.local.list();
    for (const [name, a] of Object.entries(h.adapters)) {
      const [id] = [...a.rows.keys()], settle = async () => { assert.deepEqual(await a.execute({ kind: "settle", itemId: id }, `s-${randomUUID()}`), { ok: true }, name); };
      out[name] = (await looks(folder, settle)).length; assert.ok(out[name]! > 0); clearTimeout(a.debounce); a.debounce = null;
    }
    const open = h.adapters.opencode, ids = [...open.rows.keys()]; for (const id of ids) open.cache.delete(id);
    out["a few"] = (await looks(folder, () => open.scanOnce(false, { ids, written: false }))).length; assert.ok(out["a few"]! > 0); assert.equal(open.rows.size, each);
    // Out of the policy's folders since: the very next look at one session says so.
    const away = join(h.root, "away"); renameSync(folder, away); symlinkSync(away, folder, "junction");
    for (const [name, a] of Object.entries(h.adapters)) for (const id of [...a.rows.keys()].slice(0, 1)) assert.match(await a.check({ kind: "settle", itemId: id }) ?? "", /visible/, name);
    return out;
  };
  assert.deepEqual(await count(20), await count(1));
});

test("a check before a send, start or stop is given no view's memory: it looks itself", async (t) => {
  const h = await home(t, 2, () => "app"), app = join(h.work, "app"), given: unknown[] = [];
  mkdirSync(join(app, ".git")); h.scanAll(); await h.local.view(); h.local.setCeiling({ projects: [app] });
  for (const a of Object.values(h.adapters)) for (const name of ["docContext", "places", "followUpRefusal"]) { const was = a[name]; a[name] = (...args: any[]) => { given.push(...args.filter((x) => typeof x === "function"), null); return was.apply(a, args); }; }
  given.length = 0;
  const { items, places } = await h.local.view(), profile = { id: "p", name: "Full", runtimeMode: "full-access", interactionMode: "default", workspace: "checkout" };
  assert.ok(given.some((c: any) => c?.roots), "a view hands its own down"); given.length = 0;
  const actions = [...items.flatMap((i) => [{ kind: "follow_up", itemId: i.id, message: "Go" }, { kind: "stop", itemId: i.id }]), ...places.map((p) => ({ kind: "start_work", placeId: p.id, prompt: "Go", profile }))] as any[];
  for (const a of actions) { const seen = await looks(app, () => h.local.check(a)); assert.ok(seen.length > 0, `${a.kind} looks`); }
  assert.ok(given.length > 0);
  for (const c of given) assert.ok(typeof c !== "function" || c === visible, "nothing remembered");
  // Out of the policy right after a view, before any scan: refused.
  const away = join(h.root, "away"); await h.local.view(); renameSync(app, away); symlinkSync(away, app, "junction");
  for (const a of actions.filter((a) => a.itemId)) assert.match(await h.local.check(a) ?? "", /organization|visible/, a.kind);
});

test("random folders: a shared look says what looking each time does", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "slow-folders-random-"))); t.after(() => removeDir(root));
  let seed = 7; const rnd = (n: number) => { seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0; return (seed >>> 0) % n; };
  const parts = ["a", "b", "Team", "gone", join(".claude", "worktrees", "w1"), join(".codex", "worktrees", "w2"), join("workspaces", "acme", "one")], folders = [root];
  for (let n = 0; n < 60; n++) {
    const at = join(folders[rnd(folders.length)]!, parts[rnd(parts.length)]!); if (at.length > root.length + 90 || existsSync(at)) continue;
    if (rnd(6) === 0) { mkdirSync(dirname(at), { recursive: true }); symlinkSync(rnd(2) ? folders[rnd(folders.length)]! : join(root, "dangling" + n), at, "junction"); }
    else { mkdirSync(at, { recursive: true }); folders.push(at); if (rnd(4) === 0) mkdirSync(join(at, rnd(3) ? ".git" : ".jj"), { recursive: true }); }
  }
  // As it was, for each folder by itself.
  const before = (cwd: string): string | null => {
    const inner = /^(.*?)[/\\]\.(?:claude|codex|opencode|pi|gemini|copilot|cursor|antigravity)[/\\]worktrees[/\\][^/\\]+(?:[/\\]|$)/.exec(resolve(cwd));
    if (inner?.[1]) return before(inner[1]);
    for (let p = resolve(cwd);; p = dirname(p)) { if (existsSync(join(p, ".git")) || existsSync(join(p, ".jj"))) return p; if (dirname(p) === p) return null; }
  };
  const spell = (p: string) => [p, p + sep, join(p, "missing", "deeper"), p.toUpperCase(), join(p, "..", basename(p)), ""][rnd(6)]!;
  for (const platform of ["linux", "win32"] as const) for (const projects of ["*", [folders[1]!, folders[2]!.toUpperCase()], [root]] as Policy["projects"][]) {
    const policy = { projects } as Policy, check = viewCheck(policy, platform);
    for (let n = 0; n < 400; n++) {
      const cwd = spell(join(folders[rnd(folders.length)]!, rnd(3) ? "" : parts[rnd(parts.length)]!));
      assert.equal(check(policy, cwd), visible(policy, cwd, platform), `${platform} ${projects} ${cwd}`);
      assert.equal(gitRoot(cwd, check), before(cwd), cwd); assert.equal(gitRoot(cwd), before(cwd), cwd);
      assert.equal(group(cwd, check), group(cwd), cwd); assert.equal(isThere(cwd, check), existsSync(cwd), cwd);
    }
  }
});
