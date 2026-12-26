import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request, RequestError, type Request } from "../src/index.ts";
import { Ledger } from "../src/ledger.ts";
import { inTurn } from "../src/turns.ts";
import { harness } from "./fixtures/pi/helpers.ts";
import { WINDOWS } from "./fixtures/platform.ts";

const lines: Map<string, unknown> = (globalThis as any)[Symbol.for("@self-deprecated/switchyard turns 1")];
/** Long enough for the next call in line to begin. */
const tick = () => new Promise<void>((r) => setImmediate(() => setImmediate(r)));
/** A call that ends when told to, and says when it began. */
function calls() {
  const began: string[] = [], end = new Map<string, (error?: Error) => void>();
  const call = (name: string) => () => new Promise<{ name: string }>((resolve, reject) => {
    began.push(name); end.set(name, (e) => e ? reject(e) : resolve({ name }));
  });
  return { began, call, end: async (name: string, e?: Error) => { end.get(name)!(e); await tick(); } };
}

test("calls for one ledger take turns in order, whatever becomes of the one before; other ledgers don't wait", async () => {
  const c = calls();
  const a = inTurn("x", null, c.call("a")), b = inTurn("x", null, c.call("b")), d = inTurn("x", null, c.call("d"));
  const other = inTurn("y", null, c.call("other"));
  assert.deepEqual(c.began, ["a", "other"], "with nobody before it a call begins in the same tick");
  const failed = assert.rejects(a, /broke/);
  await c.end("a", new Error("broke")); await failed;
  assert.deepEqual(c.began, ["a", "other", "b"]);
  const late = inTurn("x", null, c.call("late"));
  await c.end("b"); await c.end("d"); await c.end("late"); await c.end("other");
  assert.deepEqual(c.began, ["a", "other", "b", "d", "late"]);
  assert.deepEqual((await Promise.all([b, d, late, other])).map((r) => r.name), ["b", "d", "late", "other"]);
  // One that throws before its first await hands on its turn too.
  await assert.rejects(inTurn("x", null, () => { throw new Error("at once"); }), /at once/);
  assert.equal(lines.size, 0, "nothing is kept once the calls have ended");
});

test("a call that never ends fails those behind it and new ones, runs none of them, and frees the ledger if it ends", async (t) => {
  // The queue's own timer doesn't keep a process running, and nothing else here does.
  const awake = setInterval(() => {}, 1000); t.after(() => clearInterval(awake));
  const c = calls();
  const hung = inTurn("x", null, c.call("hung"), 30);
  const behind = [1, 2, 3].map((n) => inTurn("x", null, c.call(`behind ${n}`), 30));
  for (const r of await Promise.allSettled(behind)) assert.match(String((r as PromiseRejectedResult).reason), /database is locked: an earlier request/);
  await assert.rejects(inTurn("x", null, c.call("new"), 30), /database is locked/);
  assert.deepEqual(c.began, ["hung"]);
  await c.end("hung"); await hung;
  assert.equal(lines.size, 0);
  assert.equal(await inTurn("x", null, async () => 1), 1);
});

test("the same read asked again while one waits shares its answer, but never one asked before a send", async () => {
  const c = calls();
  const first = inTurn("x", "list", c.call("first")), waits = inTurn("x", "list", c.call("waits"));
  const shares = inTurn("x", "list", c.call("shares")), read = inTurn("x", "read", c.call("read")), again = inTurn("x", "list", c.call("again"));
  const send = inTurn("x", null, c.call("send")), after = inTurn("x", "list", c.call("after")), same = inTurn("x", null, c.call("same send"));
  for (const name of ["first", "waits", "read", "send", "after", "same send"]) await c.end(name);
  assert.deepEqual(c.began, ["first", "waits", "read", "send", "after", "same send"]);
  const all = await Promise.all([first, waits, shares, read, again, send, after, same]);
  assert.deepEqual(all.map((r) => r.name), ["first", "waits", "waits", "read", "waits", "send", "after", "same send"]);
  assert.notEqual(all[1], all[2], "each caller has its own copy");
  assert.equal(lines.size, 0);
});

test("other work gets the thread between two turns", async () => {
  let beats = 0, beat = setImmediate(function next() { beats++; beat = setImmediate(next); });
  const at = await Promise.all([1, 2, 3, 4].map(() => inTurn("x", null, async () => beats)));
  clearImmediate(beat);
  assert.equal(new Set(at).size, 4, `each call began on its own turn of the event loop (${at})`);
});

test("a second copy of the module stands in the same line", async () => {
  const copy: typeof import("../src/turns.ts") = await import(new URL("../src/turns.ts?copy", import.meta.url).href);
  assert.notEqual(copy.inTurn, inTurn);
  const c = calls(), one = inTurn("x", null, c.call("one")), two = copy.inTurn("x", null, c.call("two"));
  assert.deepEqual(c.began, ["one"]);
  await c.end("one"); await c.end("two");
  await Promise.all([one, two]);
});

/** Requests to a synthetic Pi, which are answered without starting a program. */
function pi(t: TestContext) {
  const h = harness(t), file = join(h.root, "agents.json"), state = join(h.root, "requests");
  const allow = (agents: object = { pi: true }) => writeFileSync(file, JSON.stringify({ agents, projects: [h.cwd], actions: ["follow_up"], maxRuntimeMode: "full-access" }));
  allow();
  const list = { version: 1, agent: "pi", action: "list" } as const;
  return { h, file, state, allow, list, ask: (input: Request, at = state) => request(input, file, at) };
}

test("overlapping requests for one agent all succeed, a send among them goes once and a later read sees it", async (t) => {
  const { h, ask, list } = pi(t), s = h.completed(), id = `pi:${s.id}`;
  const got = await h.live(s.id, "idle", {}, { onUser: (m) => { s.user(m.text); s.assistant("Answer to the send."); } });
  const read = { version: 1, agent: "pi", action: "read", id } as const, send = { version: 1, agent: "pi", action: "send", id, key: "one", message: "Go on." } as const;
  const [first, before, sent, repeated, after, ...lists] = await Promise.all([ask(read), ask(read), ask(send), ask(send), ask(read), ...Array.from({ length: 100 }, () => ask(list))]);
  const text = (r: typeof first) => r && "report" in r ? r.report.text : r;
  assert.deepEqual([text(first), text(before), text(after)], ["Synthetic answer.", "Synthetic answer.", "Answer to the send."]);
  assert.deepEqual([sent, repeated], [{ ok: true }, { ok: true }]);
  assert.equal(got.filter((m) => m.type === "user").length, 1);
  assert.equal(lists.length, 100);
  for (const r of lists) assert.deepEqual("sessions" in r && r.sessions.map((x) => x.id), [id]);
  assert.equal(lines.size, 0);
});

test("one state folder reached by two names is one ledger", async (t) => {
  const { h, ask, list, state } = pi(t), link = join(h.root, "link");
  mkdirSync(state); symlinkSync(state, link, "junction");
  const names = [state, link, join(h.root, "x", "..", "requests"), ...(WINDOWS ? [state.toUpperCase()] : [])];
  for (const r of await Promise.all(names.map((at) => ask(list, at)))) assert.equal(r.ok, true);
});

test("invalid and disabled requests are answered without waiting, and a waiting one follows the policy as it is at its turn", async (t) => {
  const { ask, list, allow, file, state } = pi(t), held = new Ledger(join(state, "sessions", "pi"));
  const running = ask(list), waiting = ask({ ...list, action: "read", id: "pi:none" });
  await assert.rejects(ask({ version: 1, agent: "pi", action: "read", id: "claude:x" }), /^Error: Invalid session: /);
  writeFileSync(file, "{"); await assert.rejects(ask(list), (e) => e instanceof RequestError && e.cause instanceof SyntaxError);
  allow({}); assert.deepEqual(await ask(list), { ok: false, code: "disabled" });
  assert.equal(lines.size, 1, "both are still under way");
  await held.close();
  assert.equal((await running).ok, true);
  assert.deepEqual(await waiting, { ok: false, code: "disabled" });
});

test("a ledger held elsewhere is waited for without stopping the thread", async (t) => {
  const { ask, list, state } = pi(t), held = new Ledger(join(state, "sessions", "pi"));
  // Only this thread lets go, as another process might meanwhile: a wait that stopped the thread would never see it.
  const wait = ask(list);
  setTimeout(() => void held.close(), 60);
  assert.equal((await wait).ok, true);
});
