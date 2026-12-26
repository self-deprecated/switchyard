// A send rests on what runs on this computer. Where a command lists that (listing.ts), the listing takes a while and
// everything else goes on meanwhile, so: each check of a send has one begun after it did, one that failed or came late
// tells nothing, and nothing goes out if the session changed during the wait. Listings here are the test's own.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AcpAdapter } from "../src/acp/adapter.ts";
import { sharedProcesses } from "../src/acp/processes.ts";
import { listing, parseTasklist, pidsAsked, pidState, windowsImageListing, pidListing, procStart } from "../src/claude/registry.ts";
import { GeminiSource, isGemini } from "../src/gemini/source.ts";
import { Listing, MOVED, Proof } from "../src/listing.ts";
import type { Action, Receipt } from "../src/contract.ts";
import type { Policy } from "../src/policy.ts";
import { harness } from "./fixtures/claude/helpers.ts";
import { nodeCommand, removeDir } from "./fixtures/platform.ts";

const turn = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 6; i++) await turn(); };
const follow = (itemId: string, message = "Go on."): Action => ({ kind: "follow_up", itemId, message });
/** Listings that say what was so as they began, and end when told to, well or not. */
function held<T>(see: () => T) {
  const under: { saw: T; end: (rows: T | null) => void }[] = [];
  let most = 0, begun = 0;
  return { see, make: () => new Promise<T | null>((r) => { begun++; under.push({ saw: see(), end: r }); most = Math.max(most, under.length); }),
    get under() { return under.length; }, get most() { return most; }, get begun() { return begun; },
    async end(ok = true) { const l = under.shift(); l?.end(ok ? l.saw : null); await settle(); } };
}

test("a listing begins after it's asked for, however many are asked for meanwhile, and never beside another", async () => {
  let world = "then", clock = 0;
  const h = held(() => world), l = new Listing("ps", h.make, 60_000, () => clock);
  const read = l.run(); assert.equal(l.run(), read, "a read takes the one under way");
  world = "now"; const before = l.count; let done = 0;
  const checks = [l.begin(), l.begin()].map((p) => p.then(() => done++));
  await h.end(); assert.equal(l.last!.rows, "then"); assert.equal(l.since(before), false, "the one under way had begun before"); assert.equal(done, 0);
  assert.equal(h.under, 1); await h.end(); await Promise.all(checks);
  assert.equal(l.last!.rows, "now"); assert.equal(l.since(before), true); assert.deepEqual([h.begun, h.most], [2, 1], "one for both, one at a time");
  // Made at once while another is under way: what that one says is older.
  const slow = l.run(); world = "later"; assert.equal(l.atOnce(() => world), "later"); await h.end(); await slow; assert.equal(l.last!.rows, "later");
});

test("a send's proof fails for a listing that failed, came late or wasn't asked for, and for a session that changed", async () => {
  let clock = 0;
  const h = held(() => "rows"), l = new Listing("ps", h.make, 60_000, () => clock), other = new Listing("ps", h.make, 60_000, () => clock);
  const proof = async (ok: boolean, took: number) => { const p = new Proof({ needs: [l], mark: "as it was" }); clock += took; await h.end(ok); await p.done; return p; };
  assert.equal((await proof(true, 0)).refusal({ needs: [l], mark: "as it was" }), null);
  assert.equal((await proof(false, 0)).refusal({ needs: [l], mark: "as it was" }), l.unsure);
  assert.equal((await proof(true, 15_000)).refusal({ needs: [l], mark: "as it was" }), l.unsure);
  const good = await proof(true, 0);
  assert.equal(good.refusal({ needs: [l], mark: "written since" }), MOVED); assert.equal(good.refusal({ needs: [l, other], mark: "as it was" }), MOVED); assert.equal(good.refusal({ needs: [], mark: "as it was" }), null);
  clock += 15_000; assert.equal(good.refusal({ needs: [l], mark: "as it was" }), l.unsure, "nor is it good for long");
});

test("pids: made ahead for a read, asking finds it there; one unknown to it is listed again, and a failed one waits a minute", async () => {
  let clock = 0, stopped = 0, rows = '"claude.exe","101"\r\n';
  const h = held(() => rows), pids = listing(() => { stopped++; return rows; }, parseTasklist, 2000, () => clock, h.make);
  const both = Promise.all([pids.ready([101]), pids.ready([101])]); await h.end(); await both;
  assert.equal(pids(101), "claude.exe"); assert.equal(pids.ready([101]), undefined, "kept a while"); assert.equal(h.begun, 1);
  const joined = (clock = 2000, pids.ready([101])); rows += '"claude.exe","102"\r\n';
  const since = pids.ready([102]); await h.end(); await h.end(); await Promise.all([joined, since]);
  assert.equal(pids(102), "claude.exe"); assert.equal(stopped, 0, "nothing had to stop for one");
  rows += '"claude.exe","103"\r\n'; assert.equal(pids.peek(103), undefined); assert.equal(stopped, 0);
  assert.equal(pids(103), "claude.exe"); assert.equal(stopped, 1); assert.equal(pids(999), null); assert.equal(stopped, 2);
  clock = 4000; const failing = pids.ready([101]); await h.end(false); await failing;
  assert.equal(pids(101), undefined); clock = 60_000; assert.equal(pids.ready([101]), undefined); assert.equal(stopped, 2);
  // For a send it's listed all the same.
  const n = pids.count, asked = pids.begin(); await h.end(); await asked; assert.ok(pids.since(n));
  assert.deepEqual(pidsAsked((images) => { pidState(process.pid, null, "win32", undefined, images); pidState(2 ** 30, null, "win32", undefined, images); }), [process.pid], "a pid nothing has needs none");
  assert.equal(pidListing(windowsImageListing(), "linux"), null);
});

test("this process, as this system lists it in the background: running, and started when it did", async () => {
  const pids = pidListing(windowsImageListing()); if (!pids) return;
  await pids.begin();
  const start = procStart(process.pid, process.platform, pids as any, pids as any);
  if (process.platform === "win32") assert.match(start ?? "", /^win32:\S+\.exe$/);
  else assert.ok(Math.abs(Number(start?.slice(7)) - (Date.now() - process.uptime() * 1000)) < 5000, start ?? "none");
});

type World = {
  adapter: { check(a: Action): Promise<string | null>; execute(a: Action, key: string): Promise<Receipt>; list(): Promise<unknown>; close(): Promise<void> };
  a: any; policy: Policy; ids: string[]; lists: ReturnType<typeof held>;
  /** A terminal opens it (known to a listing begun from then on), says something in it, closes it. */
  open(id: string): void; write(id: string): void; shut(id: string): void;
  /** Claude's only: its process goes and another program has its pid, and its registry entry stays. */
  crash?(id: string): void;
  /** Claude's only: its process ends, and its registry entry stays. */
  kill?(id: string): void;
  /** Claude's only: a process of 10 & 2's own runs it, with no registry entry. */
  run?(id: string): number;
  isOpen(id: string): boolean;
  /** What went out: resumed here as if nothing had it open, or said to the process that has it. */
  sent: { id: string; key: string; how: "resumed" | "said" }[];
  /** Called as each goes out. */
  onSend: (s: World["sent"][number]) => void;
  reopen(): Promise<void>;
};
const POLICY: Policy = { brain: "wss://brain.invalid/connector", projects: [], actions: ["follow_up", "settle"], maxRuntimeMode: "full-access", claude: false, t3: false, codex: false, opencode: false, pi: false, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" };

const WORLDS: Record<"gemini" | "claude", (t: TestContext, limitMs?: number) => Promise<World>> = {
  async gemini(t, limitMs = 60_000) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "listing-"))), dir = join(root, ".gemini"), cwd = join(root, "project"), chats = join(dir, "tmp", "project", "chats");
    mkdirSync(join(cwd, ".git"), { recursive: true }); mkdirSync(chats, { recursive: true }); writeFileSync(join(dir, "tmp", "project", ".project_root"), cwd);
    const files = new Map<string, string>(), running = new Map<string, number>(), policy: Policy = { ...POLICY, projects: [cwd], gemini: true }; let n = 0;
    const line = (id: string, o: object) => appendFileSync(files.get(id)!, JSON.stringify(o) + "\n"), at = () => new Date().toISOString();
    for (let i = 0; i < 3; i++) { const id = randomUUID(); files.set(id, join(chats, `session-2026-12-01T00-00-${id.slice(0, 8)}.jsonl`));
      line(id, { sessionId: id, projectHash: "h", startTime: at(), lastUpdated: at(), kind: "main" }); line(id, { id: "u", timestamp: at(), type: "user", content: "Ask" }); line(id, { id: "g", timestamp: at(), type: "gemini", content: "Reply" }); }
    // Each names its session, and started too late to be any other's.
    const lists = held(() => [...running].map(([id, pid]) => ({ pid, args: ["gemini", "--resume", id], startMs: Date.now() + 3_600_000 })));
    const make = () => new AcpAdapter({ policy, db: join(root, "g.db"), stateDir: join(root, "state"), log: () => {}, readCacheMs: 0, readModels: false,
      source: new GeminiSource({ dir, command: nodeCommand("none"), processes: sharedProcesses([isGemini], "win32", 10_000, () => Date.now(), async () => { const rows = await lists.make(); if (!rows) throw new Error("failed"); return rows; }, limitMs) }) });
    const w: World = { policy, ids: [...files.keys()], lists, sent: [], onSend() {}, isOpen: (id: string) => running.has(id), open: (id: string) => { running.set(id, 900_000 + ++n); }, shut: (id: string) => { running.delete(id); },
      write: (id: string) => line(id, { id: `t${++n}`, timestamp: at(), type: "user", content: `Typed ${n}` }) } as unknown as World;
    w.reopen = async () => {
      w.adapter = w.a = make(); clearInterval(w.a.rescan);
      w.a.launch = async (action: any, key: string, id: string) => { const s = { id, key, how: "resumed" as const }; w.sent.push(s); w.onSend(s); w.a.store.ended(id); return w.a.store.finish(key, { ok: true }); };
      const up = w.a.start(); await settle(); while (lists.under) await lists.end(); await up; clearInterval(w.a.rescan);
    };
    await w.reopen(); t.after(async () => { await w.adapter.close(); removeDir(root); });
    return w;
  },
  async claude(t, limitMs = 60_000) {
    // As on Windows: a pid is Claude Code's by its image in a tasklist. Nothing here starts a process.
    const h = harness(t), alive = new Map<number, string | null>(), kill = process.kill.bind(process), platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    let n = 0;
    t.mock.method(process, "kill", (pid: number, signal?: string | number) => { if (signal !== 0 || pid < 900_000) return kill(pid, signal); if (!alive.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); return true; });
    const lists = held(() => [...alive].map(([pid, id]) => `"${id ? "claude" : "notepad"}.exe","${pid}"`).join("\r\n") + '\r\n"notepad.exe","4"'), files = new Map([0, 1, 2].map(() => { const f = h.completed(); return [f.id, f]; }));
    const entry = (pid: number) => join(h.config, "sessions", `${pid}.json`), of = (id: string) => [...alive].find(([, s]) => s === id)?.[0];
    Object.defineProperty(process, "platform", { value: "win32" }); t.after(() => Object.defineProperty(process, "platform", platform));
    h.policy.maxRuntimeMode = "full-access";
    const w: World = { policy: h.policy, ids: [...files.keys()], lists, sent: [], onSend() {}, isOpen: (id: string) => of(id) !== undefined,
      // A pid another program had, as often as not: Windows hands them out again quickly.
      open: (id: string) => { const was = [...alive].find(([, s]) => s === null)?.[0], pid = was !== undefined && n % 2 ? was : 900_000 + ++n; alive.set(pid, id); writeFileSync(entry(pid), JSON.stringify({ pid, sessionId: id, cwd: h.cwd, procStartFt: `${++n}`, version: "2.1.310", kind: "interactive", entrypoint: "cli", status: "idle", statusUpdatedAt: Date.now(), startedAt: Date.now(), messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${pid}` })); },
      shut: (id: string) => { const pid = of(id); if (pid !== undefined) { alive.delete(pid); rmSync(entry(pid)); } },
      kill: (id: string) => { alive.delete(of(id)!); }, run: (id: string) => { alive.set(900_000 + ++n, id); return 900_000 + n; },
      crash: (id: string) => { const pid = of(id); if (pid !== undefined) alive.set(pid, null); },
      write: (id: string) => { files.get(id as any)!.append({ type: "user", uuid: `t${++n}`, promptId: `p${n}`, message: { content: `Typed ${n}` } }); } } as unknown as World;
    w.reopen = async () => {
      w.adapter = w.a = h.reopen(); Object.assign(w.a.opts, { listenHooks: false, readModels: false, readVersion: false });
      // A terminal opened during a wait is one no listing has: it's looked for on the spot.
      w.a.images = listing(lists.see, parseTasklist, 2000, () => Date.now(), lists.make, "tasklist", limitMs);
      const out = (how: "resumed" | "said") => (action: any, key: string, x: string) => { const s = { id: action.itemId, key, how }; if (how === "resumed") assert.equal(x, action.itemId); else { w.a.reserve(key, x); if (!w.isOpen(action.itemId)) return Promise.resolve(w.a.store.finish(key, { ok: false, error: "10 & 2 couldn't reach that session. Is it still open?" })); } w.sent.push(s); w.onSend(s); w.a.store.ended(action.itemId); return Promise.resolve(w.a.store.finish(key, { ok: true })); };
      w.a.launch = w.a.launchBackground = out("resumed"); w.a.message = out("said");
      const up = w.a.start(); await settle(); while (lists.under) await lists.end(); await up; clearInterval(w.a.rescan);
    };
    await w.reopen();
    return w;
  },
};
/** Ends listings as they come until `p` is done. */
async function through<T>(w: World, p: Promise<T>, ok = true): Promise<T> { let done = false; void p.finally(() => { done = true; }).catch(() => {}); await settle(); while (!done) { await w.lists.end(ok); await turn(); } return p; }

for (const agent of ["gemini", "claude"] as const) {
  test(`${agent}: when a listing never comes, a read waits for it once, up to its limit, and has what was last known`, async (t) => {
    const w = await WORLDS[agent](t, 150), [one, two] = w.ids as [string, string], real = Date.now; let ahead = 0; t.mock.method(Date, "now", () => real() + ahead);
    const why = (): any => w.a.refusals()[one]?.follow_up, reads = () => Promise.all([w.adapter.list(), w.a.report(one), w.a.replies(one), w.a.firstAsk(two)]);
    w.open(one); ahead += 11_000; await through(w, reads()); const known = why(); if (agent === "gemini") assert.match(known, /open in Gemini CLI/); else assert.ok(w.a.rows.get(one).live[0].verified);
    // Every command from here on hangs, and can't be ended.
    ahead += 11_000; const begun = w.lists.begun, from = performance.now(); assert.equal(((await reads())[0] as unknown[]).length, 3); const took = performance.now() - from;
    assert.ok(took >= 100, `waited ${took} ms`); assert.equal(w.lists.begun, begun + 1); assert.equal(why(), known, "as last known");
    if (agent === "gemini") assert.equal(w.a.refusals()[two].follow_up, w.a.source.listing.unsure, "and for the others that there's no telling"); else assert.equal(w.a.rows.get(one).live[0].verified, false);
    // Later ones don't wait, or start another beside it. Nor does an event, a check, or another start.
    for (let i = 0; i < 3; i++) { ahead += 61_000; let turns = 0, on = true; const count = () => { turns++; if (on) setImmediate(count); }; setImmediate(count); assert.equal(((await reads())[0] as unknown[]).length, 3); on = false; assert.ok(turns < 50, `${turns} turns`); }
    w.a.schedule(); while (w.a.debounce) await new Promise((r) => setTimeout(r, 20));
    if (agent === "gemini") assert.equal(await w.adapter.check(follow(two)), w.a.source.listing.unsure); else assert.equal(await w.adapter.check(follow(two)), null, "nobody has it open, which its files say");
    assert.deepEqual([w.lists.begun, w.lists.most], [begun + 1, 1]);
    // It ends after all: the next is made behind a read, and the one after that has it.
    w.shut(one); await w.lists.end(); ahead += 61_000; await reads(); if (agent === "gemini") { assert.equal(w.lists.under, 1); await w.lists.end(); await reads(); }
    assert.equal(why(), undefined);
  });

  test(`${agent}: a check of a send has a listing begun after it, whatever was listed or under way before`, async (t) => {
    const w = await WORLDS[agent](t), [one, two] = w.ids as [string, string];
    // A read's listing is under way as a terminal opens the session. The check starts then.
    w.open(two); const read = w.a.ready() as Promise<unknown> | undefined; await settle();
    w.open(one); const check = w.adapter.check(follow(one)); await settle(); const begun = w.lists.begun;
    if (agent === "gemini") { assert.match(await through(w, check) ?? "", /open in Gemini CLI/); assert.ok(w.lists.begun >= begun); }
    else { assert.equal(await through(w, check), null, "said to the terminal"); assert.ok(w.a.rows.get(one).live[0].verified); }
    await read; w.shut(one);
    // Closed just after a listing that has it open, recent as that is.
    if (agent === "gemini") assert.equal(await through(w, w.adapter.check(follow(one))), null);
    const before = w.lists.begun, sent = through(w, w.adapter.execute(follow(one), "k")); assert.deepEqual(await sent, { ok: true });
    assert.deepEqual(w.sent, [{ id: one, key: "k", how: "resumed" }]); if (agent === "gemini") assert.ok(w.lists.begun > before, "an execute makes its own");
    assert.equal(w.lists.most, 1);
  });

  test(`${agent}: a listing that failed or came late refuses the send, or has it go only where that proves itself`, async (t) => {
    const w = await WORLDS[agent](t), [one, two] = w.ids as [string, string], UNSURE = w.a.source?.listing.unsure;
    if (agent === "claude") {
      // An open session's own inbox takes the words or doesn't. One whose process is gone isn't taken for closed until a listing says so.
      w.open(one); w.open(two); w.crash!(two);
      assert.deepEqual(await through(w, w.adapter.execute(follow(one), "k1"), false), { ok: true }); assert.deepEqual(w.sent, [{ id: one, key: "k1", how: "said" }]);
      assert.match(JSON.stringify(await through(w, w.adapter.execute(follow(two), "k2"), false)), /couldn't reach/); assert.equal(w.sent.length, 1);
      // `ready` keeps a failed one a minute; a send doesn't.
      assert.deepEqual(await through(w, w.adapter.execute(follow(two), "k3")), { ok: true }); assert.deepEqual(w.sent[1], { id: two, key: "k3", how: "resumed" });
      return;
    }
    assert.match(UNSURE, /PowerShell didn't list/);
    assert.deepEqual(await through(w, w.adapter.execute(follow(one), "k1"), false), { ok: false, error: UNSURE }); assert.equal(await through(w, w.adapter.check(follow(one)), false), UNSURE);
    const now = Date.now, late = w.adapter.execute(follow(one), "k2"); await settle(); t.mock.method(Date, "now", () => now() + 15_000);
    assert.deepEqual(await through(w, late), { ok: false, error: UNSURE }); assert.deepEqual(w.sent, []);
    assert.deepEqual(await through(w, w.adapter.execute(follow(one), "k2")), { ok: true }); assert.equal(w.sent.length, 1);
  });

  test(`${agent}: nothing goes out when the session, the policy or the adapter changed during the wait`, async (t) => {
    const w = await WORLDS[agent](t), [one, two, three] = w.ids as [string, string, string]; if (agent === "claude") w.open(two);
    const during = async (id: string, key: string, change: () => void) => { const p = w.adapter.execute(follow(id), key); await settle(); assert.equal(w.lists.under, 1); change(); return through(w, p); };
    // The first look at it again finds it changed once more.
    if (agent === "gemini") {
      const p = w.adapter.execute(follow(one), "w"); await settle(); w.write(one); await w.lists.end(); w.write(one); assert.deepEqual(await through(w, p), { ok: false, error: MOVED });
      assert.deepEqual(await during(one, "o", () => w.open(one)), { ok: true }, "opened after its listing began, and nothing said in it yet: no listing could know"); w.sent.length = 0;
      const r = await during(one, "o2", () => w.write(one)); assert.equal(r.ok, false); assert.match((r as any).error, /open in Gemini CLI/, "typed in: listed again, and found open");
    } else {
      const p = w.adapter.execute(follow(two), "w"); await settle(); w.shut(two); assert.deepEqual(await through(w, p), { ok: true }); assert.deepEqual(w.sent, [{ id: two, key: "w", how: "resumed" }], "closed meanwhile: not said to a process that's gone"); w.sent.length = 0; w.open(two);
      // Another terminal has it at each look.
      const q = w.adapter.execute(follow(two), "w2"); let done = false; void q.then(() => { done = true; }); while (!done) { await settle(); if (w.lists.under) { w.shut(two); w.open(two); await w.lists.end(); } } assert.deepEqual(await q, { ok: false, error: MOVED });
    }
    const target = agent === "gemini" ? three : two;
    assert.deepEqual(await during(target, "p", () => { w.policy.steer = false; w.policy.maxRuntimeMode = "auto-accept-edits"; }).then((r) => r.ok), false);
    Object.assign(w.policy, { steer: true, maxRuntimeMode: "full-access" });
    assert.equal((await during(target, "a", () => { w.policy.actions = []; })).ok, false); w.policy.actions = ["follow_up", "settle"];
    // Closing, and not closed yet: another send is still under way.
    const closing: Promise<void>[] = []; let done!: (r: Receipt) => void; w.a.writes.add(new Promise<Receipt>((r) => { done = r; }));
    assert.equal((await during(target, "c", () => { closing.push(w.adapter.close()); })).ok, false); assert.equal(w.a.closed, false); done({ ok: true }); await Promise.all(closing);
    assert.deepEqual(w.sent, []);
  });

  test(`${agent}: an action that sends nothing, and an early look, go by a recent listing, waited for as a read does, and never stop everything for one`, async (t) => {
    const w = await WORLDS[agent](t), [one, two, three] = w.ids as [string, string, string], real = Date.now; let ahead = 0; t.mock.method(Date, "now", () => real() + ahead);
    /** Listings made on the spot, holding everything up. */
    const stopped = () => (agent === "claude" ? w.a.images.count : w.a.source.listing.count) - w.lists.begun, before = stopped();
    w.open(two); ahead += 11_000; await through(w, w.adapter.list()); const begun = w.lists.begun;
    assert.deepEqual(await w.adapter.execute({ kind: "settle", itemId: one }, "s1"), { ok: true }); assert.equal(w.lists.begun, begun, "a recent one does");
    // One is due, and what was typed meanwhile is read as it's got ready.
    ahead += 11_000; w.write(one); let done = false; const act = w.adapter.execute({ kind: "unsettle", itemId: one }, "s2").finally(() => { done = true; });
    await settle(); assert.deepEqual([w.lists.under, done], [1, false]); assert.deepEqual(await through(w, act), { ok: true }); assert.equal(w.lists.begun, begun + 1, "and none of its own, begun after it");
    const row = JSON.stringify(w.a.rows.get(one).item); w.a.scan(); assert.equal(JSON.stringify(w.a.rows.get(one).item), row);
    // One that fails leaves what was known. Nothing is sent, so nothing rests on it.
    ahead += 11_000; assert.deepEqual(await through(w, w.adapter.execute({ kind: "settle", itemId: three }, "s3"), false), { ok: true }); assert.deepEqual(w.sent, []);
    // One run of 10 & 2's own ends as another goes on and one is due: that's waited for, by the early look and the one after.
    ahead += 61_000; const { store } = w.a, pid = w.run?.(three) ?? process.pid, start = w.run ? "win32:claude.exe" : null, other = w.run?.(one);
    assert.ok(store.begin("r", "h", three)); store.started(three, pid, start); if (other) { assert.ok(store.begin("r2", "h", one)); store.started(one, other, start); }
    // (The one after a failure is made behind the read.)
    for (let i = 0; i < 2; i++) { await through(w, w.adapter.list()); while (w.a.debounce || w.lists.under) { await w.lists.end(); await new Promise((r) => setTimeout(r, 10)); } } assert.equal(w.a.rows.get(three).item.status, "running");
    let early = 0; const name = agent === "claude" ? "refresh" : "one", look = w.a[name].bind(w.a); w.a[name] = (...a: unknown[]) => { if (a.length > 1) early++; return look(...a); };
    ahead += 11_000; if (agent === "claude") w.a.over(three, pid); else w.a.over(three, () => store.ended(three, pid));
    for (const end = performance.now() + 30_000; !w.lists.under;) { assert.ok(performance.now() < end); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(early, 0, "not before it's made"); while (w.a.debounce) { await w.lists.end(); await new Promise((r) => setTimeout(r, 10)); }
    assert.equal(early, 1); assert.notEqual(w.a.rows.get(three).item.status, "running");
    assert.equal(stopped(), before); assert.equal(w.lists.most, 1);
  });

  test(`${agent}: a run of 10 & 2's own that begins as a listing is due shows once that's made, and nothing is sent to its session meanwhile`, async (t) => {
    const w = await WORLDS[agent](t), [one, two] = w.ids as [string, string], real = Date.now; let ahead = 0; t.mock.method(Date, "now", () => real() + ahead);
    // Known to no listing: the last one was made before, and this one begins before it too.
    if (agent === "claude") { w.open(two); await through(w, w.adapter.list()); } ahead += 11_000; const listing = w.a.ready() as Promise<unknown> | undefined; await settle(); assert.equal(w.lists.under, 1);
    const { store } = w.a, pid = w.run?.(one) ?? process.pid; assert.ok(store.begin("r", "h", one)); store.started(one, pid, w.run ? "win32:claude.exe" : null);
    const read = w.adapter.list(), sent = w.adapter.execute(follow(one), "k"); await settle(); assert.equal(w.a.rows.get(one).item.status, "completed", "no look yet");
    assert.match(JSON.stringify(await through(w, sent)), /already running/); await through(w, read); await listing; assert.deepEqual(w.sent, []); assert.equal(store.run(one).pid, pid); assert.equal(w.a.rows.get(one).item.status, "running");
  });

  test(`${agent}: listings, events, typing, sends, policies and closes in any order never let a send out that shouldn't go`, async (t) => {
    const w = await WORLDS[agent](t); let seed = Number(process.env.LISTING_SEED ?? 7), key = 0, broke = "";
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; }, pick = <T>(of: T[]) => of[rnd(of.length)]!;
    /** Each session's terminal, since which step, and when it was last typed in; each send's session, and since when and under which policy each attempt at it goes. */
    const opened = new Map<string, number>(), typed = new Map<string, number>(), asked = new Map<string, { id: string; tries: { at: number; policy: string }[] }>(), out = { resumed: 0, said: 0 }, going = new Set<Promise<unknown>>();
    let step = 0, closing = false, refused = 0;
    w.onSend = ({ id, key: k, how }) => {
      // One that's asked for again goes by whichever attempt it fits.
      const since = opened.get(id), tries = asked.get(k)!.tries.filter((x) => x.policy === JSON.stringify(w.policy)); out[how]++;
      const no = (why: string) => { broke ||= `step ${step}: ${how} ${k}: ${why}`; };
      if (w.sent.filter((x) => x.key === k).length > 1) no("twice");
      if (closing) no("after closing");
      if (!w.policy.actions.includes("follow_up") || !tries.length) no("the policy changed");
      if (how === "resumed" && since !== undefined && (agent === "claude" || tries.every((x) => since < x.at))) no("open in a terminal");
      // Typing in one it hadn't found open is only seen once: by the check that then lists again.
      if (how === "resumed" && since !== undefined && (typed.get(id) ?? -1) > since) no("typed in");
      if (how === "said" && since === undefined) no("said to a process that's gone");
    };
    const track = (p: Promise<unknown>) => { going.add(p); void p.finally(() => going.delete(p)); };
    const send = (id = pick(w.ids), k = `k${++key}`) => {
      const one = { at: ++step, policy: JSON.stringify(w.policy) }, s = asked.get(k) ?? { id, tries: [] }; asked.set(k, s); s.tries.push(one);
      track(w.adapter.execute(follow(id, `Words ${k}`), k).then((r) => { if (!r.ok) refused++; s.tries.splice(s.tries.indexOf(one), 1); }));
    };
    const changes: (() => unknown)[] = [
      () => w.lists.end(), () => w.lists.end(), () => w.lists.end(), () => w.lists.end(false), () => send(), () => send(), () => send(),
      () => { const [k, s] = pick([...asked, ["", null] as any]); if (s) send(s.id, k); },
      () => { const id = pick(w.ids); if (!w.isOpen(id)) { w.open(id); opened.set(id, step); } }, () => { const id = pick(w.ids); w.shut(id); opened.delete(id); }, () => { const id = pick(w.ids); if (w.crash && w.isOpen(id)) { w.crash(id); opened.delete(id); } },
      () => { const id = pick([...opened.keys(), ""]); if (id) { step++; w.write(id); typed.set(id, step); } },
      () => { w.a.waits.soon(() => w.a.safeScan(true)); }, () => track(w.adapter.list().catch(() => {})), () => track(w.adapter.execute({ kind: pick(["settle", "unsettle"] as const), itemId: pick(w.ids) }, `q${++key}`)),
      () => { step++; w.policy.actions = w.policy.actions.length ? [] : ["follow_up", "settle"]; },
      async () => { if (rnd(8)) return; closing = true; const done = w.adapter.close(); await settle(); while (w.lists.under) await w.lists.end(); await done; await Promise.all(going); step++; closing = false; w.policy.actions = ["follow_up", "settle"]; await w.reopen(); },
    ];
    for (let i = 0; i < 3000 && !broke; i++) { step++; await pick(changes)(); if (rnd(3)) await settle(); if (!w.policy.actions.length && !rnd(4)) { step++; w.policy.actions = ["follow_up", "settle"]; } }
    while (going.size) { await w.lists.end(); await turn(); }
    assert.equal(broke, ""); assert.equal(w.lists.most, 1, "one listing at a time");
    assert.ok(out.resumed > 50 && refused > 50 && (agent === "gemini" || out.said > 15), JSON.stringify({ out, refused }));
  });
}

test("claude: a session killed as a listing is due is told of once that's made, though the last one had it", async (t) => {
  const w = await WORLDS.claude(t), [one, two] = w.ids as [string, string], real = Date.now; let ahead = 0; t.mock.method(Date, "now", () => real() + ahead);
  w.a.watchPaths = () => {}; w.open(one); w.open(two); ahead += 3000; await through(w, w.adapter.list()); while (w.a.debounce) await new Promise((r) => setTimeout(r, 10));
  const heard: string[][] = []; w.a.watch((ids: string[]) => heard.push(ids)); const stopped = w.a.images.count - w.lists.begun; ahead += 3000; w.kill!(one);
  for (const end = performance.now() + 30_000; !w.lists.under;) { assert.ok(performance.now() < end, "no look"); await new Promise((r) => setTimeout(r, 20)); }
  assert.deepEqual(heard, []); await w.lists.end(); assert.deepEqual(w.a.rows.get(one).live, []); assert.equal(w.a.rows.get(two).live.length, 1); assert.equal(w.a.images.count - w.lists.begun, stopped);
});

test("claude: the wait for a hook's question has listings made in the background too, and ends when nobody has the session", async (t) => {
  const w = await WORLDS.claude(t), [one, two] = w.ids as [string, string], real = Date.now; let ahead = 0; t.mock.method(Date, "now", () => real() + ahead);
  // Closed as Claude asked, which its transcript says for good; another is open, and its process is what's listed.
  appendFileSync(w.a.rows.get(one).transcript.path, JSON.stringify({ version: "2.1.332", cwd: w.a.rows.get(one).cwd, type: "assistant", uuid: "q", message: { content: [{ type: "tool_use", id: "ask", name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } }] } }) + "\n");
  w.open(two); w.a.hookable = true; ahead += 3000; await through(w, w.adapter.list()); assert.ok(w.a.rows.get(one).transcript.tool); const stopped = w.a.images.count - w.lists.begun;
  // Everything was looked at a moment ago, so only who has it open is asked.
  w.a.opts.readCacheMs = 1e9; ahead += 3000; const from = performance.now(), sent = w.adapter.execute(follow(one), "k"); await settle(); assert.equal(w.lists.under, 1); assert.deepEqual(await through(w, sent), { ok: true });
  assert.ok(performance.now() - from < 4000); assert.equal(w.a.images.count - w.lists.begun, stopped); assert.deepEqual(w.sent, [{ id: one, key: "k", how: "resumed" }]);
});
