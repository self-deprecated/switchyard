import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { Ledger } from "../src/ledger.ts";
import { redactOutbound } from "../src/redact.ts";
import { Sent } from "../src/view.ts";
import { Local } from "../src/local.ts";
import { allows, applyCeiling, ORG_REFUSAL, parsePolicy, visible } from "../src/policy.ts";
import { pastReplies, T3Adapter, toWorkItem, type ShellThread } from "../src/t3/adapter.ts";
import { forkId, manageCommand, movedOf, movedRefusal, moveTargetsOf, NO_MOVES, pullRequestsOf, queueOf, tasksOf } from "../src/t3/manage.ts";
import type { AnyAction } from "../src/contract.ts";

const row = (id: string, over: Partial<ShellThread> = {}): ShellThread => ({ id, projectId: "p1", title: `Thread ${id}`, status: "completed", updatedAt: "2026-12-30T08:00:00Z", runtimeMode: "full-access", modelSelection: { instanceId: "codex", model: "gpt-x" }, ...over });
const policy = (actions: string[], more = {}) => parsePolicy(JSON.stringify({ brain: "wss://x.example/connector", projects: "*", actions, maxRuntimeMode: "full-access", claude: false, ...more }));

/** What a stream sends in one go, and a failure T3 itself isn't sure of. */
class Several { readonly values: unknown[]; constructor(values: unknown[]) { this.values = values; } }
class Unsure extends Error {}
/** A T3 whose session comes from a stand-in CLI; `answer` gives a call's value, or an error to refuse it with. */
async function t3(t: { after(f: () => unknown): void }, threads: ShellThread[], answer: (tag: string, payload: any) => unknown, groups = true, projects = [{ id: "p1", title: "lap", workspaceRoot: "/tmp/lap" }], noTasks: boolean | string = false) {
  const calls: { tag: string; payload: any }[] = []; let shell: { ws: WebSocket; id: number } | undefined, holding = false, waiting = false;
  const http = createServer((req, res) => { res.shouldKeepAlive = false; if (req.url!.startsWith("/api/orchestration/threads/")) { res.end(JSON.stringify({ projection: answer("whole", req.url) })); return; } res.writeHead(req.url === "/api/auth/websocket-ticket" ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ ticket: "tk" })); });
  const wss = new WebSocketServer({ server: http });
  const held: { until: Promise<void> | null } = { until: null };
  wss.on("connection", (ws) => ws.on("message", async (d) => {
    const f = JSON.parse(String(d)); if (f._tag !== "Request") return;
    const chunk = (v: unknown) => ws.send(JSON.stringify({ _tag: "Chunk", requestId: f.id, values: [v] }));
    const done = (exit: object) => ws.send(JSON.stringify({ _tag: "Exit", requestId: f.id, exit }));
    if (f.tag === "orchestration.subscribeShell") { shell = { ws, id: f.id }; if (holding) { waiting = true; return; } return chunk({ kind: "snapshot", snapshot: { projects, threads } }); }
    if (f.tag === "subscribeServerConfig") return chunk({ type: "snapshot", config: { settings: { threadGroupsEnabled: groups } } });
    if (held.until) { calls.push({ tag: "held", payload: f.tag }); await held.until; calls.splice(calls.findIndex((c) => c.tag === "held"), 1); }
    if (f.tag === "server.getConfig") return done({ _tag: "Success", value: { environment: { environmentId: "env-here" }, settings: {}, providers: [{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready", auth: { status: "authenticated" }, models: [{ slug: "gpt-x", name: "X" }, { slug: "gpt-y", name: "Y" }] },
      { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, installed: true, status: "ready", auth: { status: "authenticated" }, supportedRuntimeModes: ["approval-required"], models: [{ slug: "gpt-z", name: "Z" }] }] } });
    if (f.tag === "scheduledTasks.subscribe" && noTasks) return done({ _tag: "Failure", cause: [{ _tag: "Die", defect: { message: typeof noTasks === "string" ? noTasks : "Unknown request tag: scheduledTasks.subscribe" } }] });
    if (f.tag === "scheduledTasks.subscribe") { const v = answer(f.tag, f.payload); return v instanceof Several ? void ws.send(JSON.stringify({ _tag: "Chunk", requestId: f.id, values: v.values })) : chunk(v); }
    calls.push({ tag: f.tag, payload: f.payload });
    const v = answer(f.tag, f.payload);
    if (v === undefined) return; // it never answers
    done(v instanceof Error ? { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: v instanceof Unsure ? "OrchestratorDispatchError" : "T3Error", message: v.message } }] } : { _tag: "Success", value: v });
  }));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); http.close(); });
  return { base: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, calls, held, hold: () => { holding = true; }, waiting: () => waiting, drop: () => { for (const c of wss.clients) c.terminate(); },
    push: (...rows: ShellThread[]) => { for (const thread of rows) { const i = threads.findIndex((x) => x.id === thread.id); if (i >= 0) threads[i] = thread; shell!.ws.send(JSON.stringify({ _tag: "Chunk", requestId: shell!.id, values: [{ kind: "thread.updated", thread }] })); } }, remove: (threadId: string) => { threads.splice(threads.findIndex((x) => x.id === threadId), 1); shell!.ws.send(JSON.stringify({ _tag: "Chunk", requestId: shell!.id, values: [{ kind: "thread.removed", threadId }] })); } };
}
async function connect(t: { after(f: () => unknown): void }, base: string, p = policy(["follow_up", "settle", "archive", "start_work"], { move: true }), sees: (root: string) => boolean = () => true) {
  const adapter = new T3Adapter({ baseUrl: base, cli: ["t3"], auth: { issue: async () => ({ token: "good", sessionId: "s1", expiresAt: "" }), revoke: async () => {} }, label: "test", log: () => {}, policy: p, visible: sees } as any);
  t.after(() => adapter.close());
  await adapter.start();
  for (let i = 0; i < 100 && (!adapter.computerId || !adapter.threadGroups.enabled && i < 20); i++) await new Promise((r) => setTimeout(r, 20));
  return { adapter, local: new Local([{ prefix: "", adapter: adapter as any, retrySafe: true }], p) };
}

test("a move is only for a policy that names it; everything else goes with the action it's like", () => {
  const usual = policy(["follow_up", "settle", "snooze", "archive", "start_work"]);
  assert.equal(allows(usual, "move"), false, "no install moves threads until its owner says so");
  assert.equal(allows(policy([], { move: true }), "move"), true);
  assert.throws(() => policy(["move"]), /actions must be/, "not one of the actions, which older hosts know");
  assert.throws(() => policy([], { move: "yes" }), /move must be/);
  for (const [kind, of] of [["queue_resume", "follow_up"], ["queue_cancel", "follow_up"], ["queue_edit", "follow_up"], ["queue_send_now", "follow_up"], ["set_model", "follow_up"], ["rename", "settle"], ["pin", "settle"], ["set_group", "settle"], ["unarchive", "archive"], ["fork", "start_work"]] as const) {
    assert.equal(allows(policy([of]), kind), true, kind);
    assert.equal(allows(policy([of === "settle" ? "archive" : "settle"]), kind), false, kind);
  }
  // An organization that lists what's allowed, from before these, allows none of them.
  const { policy: under } = applyCeiling({ ...usual, move: true }, { actions: ["follow_up", "settle", "stop"] } as any);
  assert.equal(allows(under, "stop"), true);
  for (const kind of ["queue_cancel", "set_model", "rename", "move", "fork"] as const) assert.equal(allows(under, kind), false, kind);
  assert.equal(allows(applyCeiling({ ...usual, move: true }, { actions: ["follow_up", "move"] } as any).policy, "move"), true);
});

test("a row says where its thread moved, and its pull requests as T3 last saw them", () => {
  const h = { state: "departed", handoffId: "h", environmentId: "e2", label: "desk", threadId: "thread:import:1" };
  assert.deepEqual(movedOf(h), { state: "moved", computerId: "e2", to: "desk", itemId: "thread:import:1" });
  assert.equal(movedOf({ ...h, state: "departing" })!.state, "moving");
  assert.deepEqual(movedOf({ state: "failed", environmentId: "e2", label: "desk", lastError: "No." }), { state: "failed", computerId: "e2", to: "desk", why: "No." });
  assert.equal(movedOf({ ...h, state: "teleporting" }), undefined, "a state it doesn't know says nothing");
  assert.match(movedRefusal("follow_up", h)!, /moved to desk/);
  assert.equal(movedRefusal("settle", h), null);
  assert.equal(movedRefusal("follow_up", { ...h, state: "failed" }), null);
  const pr = { host: "github.com", repository: "a/b", number: 7, url: "https://github.com/a/b/pull/7", snapshot: { title: "Fix", state: "open", isDraft: false, checksState: "failing", reviewDecision: null } };
  assert.deepEqual(pullRequestsOf([pr]), [{ number: 7, repo: "a/b", url: pr.url, title: "Fix", state: "open", checks: "failing" }]);
  assert.equal(pullRequestsOf([{ ...pr, url: "javascript:alert(1)" }]), undefined);
  const plain = toWorkItem(row("a"), new Map([["p1", "lap"]]), 0);
  assert.ok(!("moved" in plain) && !("pullRequests" in plain) && !("pinned" in plain), "a thread with none is as it was");
});

test("the queue is read in the order it goes, and says what a stop holds", () => {
  const p = { messages: [{ id: "m1", text: "one" }, { id: "m2", text: "two" }], runs: [{ id: "r0", status: "completed", userMessageId: "m0" }, { id: "r2", status: "queued", queuePosition: 2, userMessageId: "m2" }, { id: "r1", status: "queued", queuePosition: 1, userMessageId: "m1", queueHeld: true }] };
  assert.deepEqual(queueOf(p), [{ id: "r1", text: "one", held: true }, { id: "r2", text: "two" }]);
  assert.deepEqual(queueOf(null), []);
});

test("a thread that moved here keeps the replies from before, which come with no runs", () => {
  const m = (id: string, role: string, text: string, n: number, over = {}) => ({ id, role, text, streaming: false, createdBy: role === "user" ? "user" : "agent", createdAt: `2026-12-30T08:0${n}:00Z`, runId: null, ...over });
  const messages = [m("1", "user", "Fix it", 1), m("2", "assistant", "Looking", 2), m("3", "assistant", "Fixed", 3), m("4", "user", "And test", 4), m("5", "assistant", "Tested", 5), m("6", "user", "This thread was just moved", 6, { runId: "r1", createdBy: "agent" }), m("7", "assistant", "Carrying on", 7, { runId: "r1" })];
  const runs = [{ id: "r1", ordinal: 1, status: "completed", userMessageId: "6", completedAt: "2026-12-30T08:08:00Z" }];
  assert.deepEqual(pastReplies({ thread: { id: "thread:import:x" }, runs, messages }).map((r) => [r.text, r.prompt, r.byAgent]), [["Carrying on", null, true], ["Tested", "And test", undefined], ["Fixed", "Fix it", undefined]]);
  const note = [m("1", "user", "A note", 1, { createdBy: "agent" }), m("2", "assistant", "Read", 2)];
  assert.deepEqual(pastReplies({ thread: { id: "thread:import:x" }, runs: [], messages: note }).map((r) => [r.prompt, r.byAgent]), [[null, true]]);
  assert.equal(pastReplies({ thread: { id: "thread:project:x" }, runs, messages }).length, 1, "only one that moved has any without a run");
});

test("each command names the thread and nothing the user didn't choose", () => {
  assert.deepEqual(manageCommand({ kind: "queue_cancel", itemId: "t", queuedId: "r" }, "k"), { type: "queued-run.cancel", commandId: "k", threadId: "t", runId: "r" });
  assert.deepEqual(manageCommand({ kind: "set_group", itemId: "t", group: null }, "k"), { type: "thread.group.set", commandId: "k", threadId: "t", group: null });
  const fork = manageCommand({ kind: "fork", itemId: "t" }, "a:b c") as any;
  assert.match(fork.targetThreadId, /^thread:10and2:[0-9a-f]{32}$/);
  assert.notEqual(forkId("R-1:a"), forkId("R-1_a"), "a key of its own, whatever is in it");
  assert.equal(forkId("k"), forkId("k"));
  assert.equal(manageCommand({ kind: "move", itemId: "t", to: "e" }, "k"), null, "a move isn't a thread command");
  assert.deepEqual(moveTargetsOf({ options: [{ environmentId: "e", label: "den", projectId: null, reason: "Several.", projectChoices: [{ id: "p", title: "lap", workspaceRoot: "/home/x/lap" }] }] }), [{ id: "e", name: "den", why: "Several.", places: [{ id: "p", name: "lap" }] }], "no path leaves");
  assert.deepEqual(tasksOf({ tasks: [{ id: "s", title: "Nightly", prompt: "secret words", enabled: true, projectId: "p1", schedule: { type: "fixed_time", timeOfDay: "03:00" }, nextRunAt: "n", lastRunStatus: "succeeded" }] }), [{ id: "s", title: "Nightly", enabled: true, projectId: "p1", when: { at: "03:00" }, nextAt: "n", lastAt: null, last: "succeeded" }]);
});

test("a move starts once, is refused where the policy doesn't name it, and the copy left behind takes no message", async (t) => {
  const gone = { state: "departed", environmentId: "e2", label: "desk", threadId: "thread:import:1" };
  const srv = await t3(t, [row("a"), row("busy", { status: "running", activeRunId: "r" })], (tag) => tag === "threadHandoff.options" ? { options: [{ environmentId: "e2", label: "desk", projectId: "p", reason: null }] } : tag === "threadHandoff.start" ? gone : {});
  const { local, adapter } = await connect(t, srv.base);
  assert.equal(adapter.computerId, "env-here");
  assert.deepEqual(await local.moveTargets("a"), [{ id: "e2", name: "desk" }]);
  const move: AnyAction = { kind: "move", itemId: "a", to: "e2" };
  assert.match((await local.check({ ...move, itemId: "busy" }))!, /is running/);
  assert.deepEqual(await local.execute(move, "k1"), { ok: true });
  srv.push(row("a", { handoff: gone }));
  for (let i = 0; i < 50 && !(await adapter.list())[0].moved; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match((await local.execute(move, "k2") as any).error, /moved to desk/, "gone already");
  assert.match((await local.execute({ ...move, placeId: "elsewhere" }, "k3") as any).error, /moved to desk/, "nor to another project there");
  assert.equal(srv.calls.filter((c) => c.tag === "threadHandoff.start").length, 1);
  assert.match((await local.check({ ...move, to: "e3" }))!, /moved to desk/);
  assert.match((await local.check({ kind: "follow_up", itemId: "a", message: "hi" }))!, /Continue it there/);
  assert.equal(await local.check({ kind: "settle", itemId: "a" }), null);
  const no = await connect(t, srv.base, policy(["follow_up", "settle"]));
  assert.match((await no.local.check({ ...move, itemId: "busy" }))!, /isn't allowed to move/);
  assert.deepEqual(await no.local.moveTargets("a"), [], "nor said where it could go");
});

test("a T3 from before moves says to update", async (t) => {
  const old = await connect(t, (await t3(t, [row("a")], (tag) => new Error(`Unknown request tag: ${tag}`))).base);
  await assert.rejects(old.local.moveTargets("a"), new RegExp(NO_MOVES.slice(0, 40)));
  assert.deepEqual(await old.local.execute({ kind: "move", itemId: "a", to: "e2" }, "k"), { ok: false, error: NO_MOVES });
  const far = await connect(t, (await t3(t, [row("a")], () => new Error("No answer at http://100.64.0.7:3773."))).base);
  await assert.rejects(far.local.moveTargets("a"), /^Error: No answer at its address\.$/);
  const none = await connect(t, (await t3(t, [row("a")], () => { throw new Error("not asked"); }, true, undefined, true)).base);
  assert.deepEqual(await none.local.tasks(), []);
  assert.match((await none.local.setTask("t", "run") as any).error, /Update T3 Code/);
});

test("a queue message that went is said so, a model is one T3 offers, and a group keeps its icon", async (t) => {
  const icon = { kind: "lucide", name: "rocket", color: "teal" };
  const srv = await t3(t, [row("a"), row("b", { group: { id: "g1", name: "Launch", icon } })], (_, p) => p.type === "queued-run.cancel" ? new Error("Run r is not queued.") : { sequence: 1 });
  const { local } = await connect(t, srv.base), sent = () => srv.calls.at(-1)!.payload;
  assert.match((await local.execute({ kind: "queue_cancel", itemId: "a", queuedId: "r" }, "k1") as any).error, /isn't waiting any more/);
  assert.match((await local.execute({ kind: "queue_send_now", itemId: "a", queuedId: "r" }, "k2") as any).error, /isn't running/);
  const before = srv.calls.length;
  assert.match((await local.execute({ kind: "set_model", itemId: "a", model: "codex:nonsense" }, "k3") as any).error, /doesn't offer/);
  assert.deepEqual(await local.execute({ kind: "set_model", itemId: "a", model: "codex:gpt-x" }, "k4"), { ok: true });
  assert.equal(srv.calls.length, before, "nothing sent for one it doesn't offer, nor for the one it's on");
  assert.deepEqual(await local.execute({ kind: "set_model", itemId: "a", model: "codex:gpt-y" }, "k5"), { ok: true });
  assert.deepEqual(sent().modelSelection, { instanceId: "codex", model: "gpt-y" });
  assert.deepEqual(await local.execute({ kind: "set_group", itemId: "a", group: { id: "g1", name: "masked" } }, "k6"), { ok: true });
  assert.deepEqual(sent().group, { id: "g1", name: "Launch", icon });
});

test("an archive can be undone while it's known, and a copy isn't made past this computer's limit", async (t) => {
  const srv = await t3(t, [row("a"), row("b")], () => ({ sequence: 1 }));
  const { local, adapter } = await connect(t, srv.base, policy(["archive", "start_work"], { maxRuntimeMode: "auto" }));
  assert.match((await local.check({ kind: "fork", itemId: "b" }))!, /more access/);
  srv.remove("a");
  for (let i = 0; i < 50 && (await adapter.list()).length > 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await local.execute({ kind: "unarchive", itemId: "a" }, "k"), { ok: true });
  assert.match((await local.check({ kind: "unarchive", itemId: "never" }))!, /no longer in T3/);
});

test("a move T3 goes on with isn't said to have failed, and one that did is", async (t) => {
  const at = (state: string) => ({ state, environmentId: "e2", label: "desk" });
  let error = "The connection to the linked environment dropped before its reply arrived.", now: unknown = at("departing");
  const srv = await t3(t, [row("a")], (tag) => tag === "threadHandoff.start" ? new Error(error) : now instanceof Error ? now : { thread: { id: "a", handoff: now } });
  const { local } = await connect(t, srv.base), move: AnyAction = { kind: "move", itemId: "a", to: "e2" };
  assert.deepEqual(await local.execute(move, "k1"), { ok: true }, "the answer from there was lost: T3 tries again by itself");
  error = "Failed to dispatch orchestration command thread.handoff.update (x:departing).";
  assert.deepEqual(await local.execute(move, "k1"), { ok: true }, "again before the row says it's going");
  now = { ...at("departing"), environmentId: "e3" };
  assert.deepEqual(await local.execute(move, "k2"), { ok: false, error }, "going somewhere else isn't this move");
  const placed = { ...move, placeId: "p2" }; now = { ...at("departing"), projectId: "p2" };
  assert.deepEqual(await local.execute(placed, "p1"), { ok: true });
  now = { ...at("departing"), projectId: "p3" }; assert.deepEqual(await local.execute(placed, "p2"), { ok: false, error }, "another's, to another project");
  now = at("departed"); assert.equal((await local.execute(placed, "p3") as any).unknown, true, "nor claimed when T3 doesn't say which");
  now = at("failed"); error = "desk did not answer at http://100.64.0.7:3773. It may be offline.";
  assert.deepEqual(await local.execute(move, "k3"), { ok: false, error: "desk did not answer at its address. It may be offline." });
  now = undefined; // T3 has no move on it
  assert.deepEqual(await local.execute(move, "k4"), { ok: false, error: "desk did not answer at its address. It may be offline." });
  now = new Error("The thread couldn't be read.");
  assert.equal((await local.execute(move, "k5") as any).unknown, true, "T3 didn't say, so nobody knows");
});

test("what T3 says of a move leaves out addresses and folders", () => {
  const why = (s: string) => movedOf({ state: "failed", environmentId: "e", label: "den", lastError: s })!.why;
  assert.equal(why("Couldn't read /home/x/secret plan.txt, or ~/work/lap."), "Couldn't read a folder plan.txt, or a folder.");
  assert.equal(why("In C:\\Users\\x\\lap: no commit (wss://den.example.ts.net/ws)."), "In a folder: no commit (its address).");
  assert.equal(why("The unpushed work is 241 MiB, over the 50 MiB a handoff carries. Push the branch and/or try again."), "The unpushed work is 241 MiB, over the 50 MiB a handoff carries. Push the branch and/or try again.");
  assert.equal(why("connect ECONNREFUSED 100.64.0.7:3773, or [fd7a::1]:3773"), "connect ECONNREFUSED its address, or its address");
  assert.equal(why("connect ECONNREFUSED ::1:1, fd7a:115c:a1e0::7:3773 or http://[fd7a::1]:3773/x, http://[fd7a::1]."), "connect ECONNREFUSED its address, its address or its address, its address.");
  for (const at of ["[::]:3773", "[fd7a::]:3773", "2001:db8::", "::", "[::ffff:100.64.0.7]:3773", "::ffff:100.64.0.7", "[fe80::1%eth-0]:3773", "fe80::1%eth0", "1:2:3:4:5:6:7:8:3773", "100.64.0.7"])
    assert.equal(why(`No answer: ${at} (at ${at}: refused), or ${at}.`), "No answer: its address (at its address: refused), or its address.", at);
  for (const plain of ["bad::move, add::item and ::abort() failed", "MAC aa:bb:cc:dd:ee:ff at a:b:c", "T3 0.1.18 needs 0.1.19."]) assert.equal(why(plain), plain);
  assert.equal(why("altnames: IP Address:100.64.0.1, IP Address:FD7A:0:0:0:0:0:0:1, IP Address:::1, DNS:other"), "altnames: IP Address:its address, IP Address:its address, IP Address:its address, DNS:its address");
  assert.equal(why('{"url":"http://[bad","next":"ok]"}'), '{"url":"its address","next":"ok]"}');
  assert.equal(why("getaddrinfo ENOTFOUND den, or EAI_AGAIN den.lan. Host: den.example.ts.net:3773 on T3 0.1.18"), "getaddrinfo ENOTFOUND its address, or EAI_AGAIN its address. Host: its address on T3 0.1.18");
  assert.equal(why("ENOENT: no such file, open '/home/al/My Projects/private/repo/.git/index' (\"C:\\My work\\x\")"), "ENOENT: no such file, open 'a folder' (\"a folder\")");
  assert.equal(why("open /Users/al/Code/website.dev/secret-project/file, or \"/home/al/Al's work/x\" at den.example.dev"), "open a folder, or \"a folder\" at its address");
  assert.equal(why("[see fd7a::1]"), "[see its address]");
  const t0 = performance.now(); for (const s of ["a.", "a-", "1.", "a@", "::", "[a:", ":1", "a+", "x://", 'x://["']) movedOf({ state: "failed", environmentId: "e", label: "den", lastError: s.repeat(20_000) });
  assert.ok(performance.now() - t0 < 1000, "long text takes no time to speak of");
  assert.equal(why("At 12:34:56 on 2026-12-30T08:00:00Z [12:34] std::move failed."), "At 12:34:56 on 2026-12-30T08:00:00Z [12:34] std::move failed.");
  assert.equal(why("ssh://al@100.64.0.7/home/al/repo and file:///Users/al/repo and git@host.example:al/repo.git on T3 0.1.18"), "its address and its address and its address on T3 0.1.18");
  assert.equal(moveTargetsOf({ options: [{ environmentId: "e", label: "den", reason: "No answer at https://den.example.ts.net." }] })[0]!.why, "No answer at its address.");
});

test("a waiting message goes into a run only where messages to one may, and a copy keeps an organization's limit", async (t) => {
  const srv = await t3(t, [row("a", { status: "running", activeRunId: "r" }), row("b"), row("c", { runtimeMode: undefined })], () => ({ sequence: 1 }));
  const send: AnyAction = { kind: "queue_send_now", itemId: "a", queuedId: "q" }, usual = ["follow_up", "start_work"];
  assert.match((await (await connect(t, srv.base, policy(usual, { steer: false }))).local.execute(send, "k1") as any).error, /still running/);
  assert.match((await (await connect(t, srv.base, policy(usual, { agents: { t3: { steer: false } } }))).local.execute(send, "k2") as any).error, /still running/);
  const { local } = await connect(t, srv.base, policy(usual));
  srv.push(row("a", { status: "running", activeRunId: "r", pendingRuntimeRequest: { id: "x", kind: "command" } } as any));
  for (let i = 0; i < 50 && await local.check(send) === null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match((await local.check(send))!, /waiting for an answer/, "T3 may take words sent then as a no");
  srv.push(row("a", { status: "running", activeRunId: "r" }));
  for (let i = 0; i < 50 && await local.check(send) !== null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await local.check(send), null);
  assert.equal(await local.check({ kind: "fork", itemId: "b" }), null);
  local.setCeiling({ steer: false, maxRuntimeMode: "auto" });
  assert.equal(await local.check(send), ORG_REFUSAL);
  assert.equal(await local.check({ kind: "queue_cancel", itemId: "a", queuedId: "q" }), null, "dropping one isn't steering");
  assert.match((await local.check({ kind: "queue_edit", itemId: "a", queuedId: "q", message: "other words" }))!, /still running/, "new words to one that runs are");
  const asks = (await connect(t, (await t3(t, [row("a", { status: "running", activeRunId: "r", pendingRuntimeRequest: { id: "x", kind: "user_input" } } as any)], () => ({}))).base, policy(usual, { steer: false, answer: false }))).local;
  assert.match((await asks.check({ kind: "queue_edit", itemId: "a", queuedId: "q", message: "other words" }))!, /still running/, "nor while it asks something");
  assert.equal(await local.check({ kind: "queue_edit", itemId: "b", queuedId: "q", message: "other words" }), null);
  for (const itemId of ["b", "c"]) assert.equal(await local.check({ kind: "fork", itemId }), ORG_REFUSAL, itemId);
  const own = (await connect(t, srv.base, policy(usual, { move: true, maxRuntimeMode: "auto" }))).local, org = (await connect(t, srv.base, policy(usual, { move: true }))).local;
  org.setCeiling({ maxRuntimeMode: "auto" });
  for (const itemId of ["b", "c"]) { const move: AnyAction = { kind: "move", itemId, to: "e2" }; assert.match((await own.check(move))!, /more access.*wasn't moved/); assert.equal(await org.check(move), ORG_REFUSAL, "its agent starts there"); }
  assert.match((await local.check({ kind: "fork", itemId: "gone" }))!, /no longer in T3/, "not known here, so not the organization's doing");
  assert.equal(srv.calls.length, 0, "nothing was sent");
});

const soon = async (f: () => unknown) => { for (let i = 0; i < 100 && !await f(); i++) await new Promise((r) => setTimeout(r, 10)); };

/** An action as the connector sends it: through the ledger, by its rule for retries. */
const through = (ledger: Ledger, local: Local) => (action: AnyAction, key: string) => ledger.execute(action, key, { retrySafe: local.retrySafe(action),
  refuse: async () => { const error = await local.check(action); return error ? { ok: false, error } : null; }, execute: () => local.dispatch(action, key) }) as Promise<any>;
function books(t: { after(f: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), "sy-manage-")); let ledger: Ledger | undefined;
  t.after(async () => { await ledger?.close(); rmSync(dir, { recursive: true, force: true }); });
  return async () => { await ledger?.close(); return (ledger = new Ledger(dir)); };
}

test("a send now or a move whose outcome was lost is never sent again, after a restart too", async (t) => {
  const srv = await t3(t, [row("a"), row("m")], (_, p) => { if (p.type !== "queued-run.cancel") srv.drop(); }), open = books(t);
  let local = (await connect(t, srv.base)).local, go = through(await open(), local);
  const send: AnyAction = { kind: "queue_send_now", itemId: "a", queuedId: "q" }, move: AnyAction = { kind: "move", itemId: "m", to: "e2" }, drop: AnyAction = { kind: "queue_cancel", itemId: "a", queuedId: "q" };
  assert.match((await go(send, "k")).error, /isn't running/);
  srv.push(row("a", { status: "running", activeRunId: "r1" })); await soon(async () => await local.check(send) === null);
  assert.equal((await go(send, "k")).unknown, true, "refused while idle, its key wasn't used up");
  await soon(() => (local as any).installed[0].adapter.connected());
  assert.equal((await go(move, "m")).unknown, true);
  const sent = srv.calls.length;
  srv.push(row("a", { status: "running", activeRunId: "r2" }), row("m", { handoff: { state: "failed", environmentId: "e2", label: "desk" } }));
  local = (await connect(t, srv.base)).local; go = through(await open(), local);
  await soon(async () => await local.check(send) === null);
  assert.equal((await go(send, "k")).unknown, true, "it would join another run now");
  assert.equal((await go(move, "m")).unknown, true, "it would take what changed since");
  assert.equal(srv.calls.length, sent);
  assert.equal(local.retrySafe(drop), true, "T3 knows the others by their key");
});

test("what's allowed when it's sent is what counts, and not by a list from before a lost connection", async (t) => {
  const srv = await t3(t, [row("a")], (tag) => tag === "orchestration.getThreadProjection" ? { thread: { id: "a", projectId: "p2" }, messages: [{ id: "m", text: "hidden words" }], runs: [{ id: "q", status: "queued", userMessageId: "m" }] } : {}, true, [{ id: "p1", title: "lap", workspaceRoot: "/tmp/lap" }, { id: "p2", title: "hid", workspaceRoot: "/tmp/hid" }]);
  const { local, adapter } = await connect(t, srv.base, undefined, (root) => root === "/tmp/lap"), move: AnyAction = { kind: "move", itemId: "a", to: "e2" };
  assert.deepEqual(await local.queued("a"), [], "in a hidden project by now, as T3 says with it");
  const starts = () => srv.calls.filter((c) => c.tag === "threadHandoff.start").length, n = starts();
  srv.hold(); srv.drop(); await soon(() => srv.waiting());
  assert.equal(adapter.connected(), false);
  assert.match((await local.execute(move, "k2") as any).error, /not connected/); assert.equal(starts(), n);
  for (const read of [() => local.queued("a"), () => local.moveTargets("a"), () => local.tasks()]) await assert.rejects(read, /not connected/);
});

test("a move is sent only while it's allowed, whatever was looked at before", async (t) => {
  const { local, adapter } = await connect(t, (await t3(t, [row("a")], () => ({}))).base), client = (adapter as any).client, request = client.request.bind(client);
  const allowed: boolean[] = []; client.request = (tag: string, ...rest: unknown[]) => { if (tag === "threadHandoff.start") allowed.push(local.manages.includes("move")); return request(tag, ...rest); };
  const asked = local.dispatch({ kind: "move", itemId: "a", to: "e2" }, "k"); local.setCeiling({ actions: [] });
  await asked; assert.ok(!allowed.includes(false), "not one tick after an organization said no");
});

test("a thread whose last move failed isn't moved while it runs", async (t) => {
  const srv = await t3(t, [row("a", { status: "running", activeRunId: "r", handoff: { state: "failed", environmentId: "e2", label: "desk" } })], () => ({}));
  assert.match((await (await connect(t, srv.base)).local.check({ kind: "move", itemId: "a", to: "e2" }))!, /is running/);
});

test("a group only hidden threads are in isn't named", async (t) => {
  const srv = await t3(t, [row("a"), row("s", { projectId: "p2", group: { id: "g-s", name: "Secret" } })], () => ({ sequence: 1 }), true, [{ id: "p1", title: "lap", workspaceRoot: "/tmp/lap" }, { id: "p2", title: "hid", workspaceRoot: "/tmp/hid" }]);
  const { local } = await connect(t, srv.base, undefined, (root) => root === "/tmp/lap");
  assert.match((await local.execute({ kind: "set_group", itemId: "a", group: { id: "g-s", name: "probe" } }, "k") as any).error, /outside/);
  assert.equal(srv.calls.length, 0);
  local.setCeiling({ maxRuntimeMode: "auto" });
  assert.equal(await local.check({ kind: "fork", itemId: "s" }), await local.check({ kind: "fork", itemId: "nope" }), "nor is a hidden thread told from none");
  local.setCeiling({});
  assert.deepEqual(await local.execute({ kind: "set_group", itemId: "a", group: { id: "new", name: "New" } }, "k2"), { ok: true });
});

test("T3's scheduled tasks keep to what the owner and an organization allow", async (t) => {
  const task = (id: string, over = {}) => ({ id, title: id, enabled: false, projectId: "p1", runtimeMode: "full-access", schedule: { type: "fixed_time", timeOfDay: "03:00" }, ...over });
  const tasks = [task("t"), task("low", { runtimeMode: "auto" }), task("odd", { schedule: { type: "lunar" } })];
  const srv = await t3(t, [row("a")], (tag) => tag === "scheduledTasks.subscribe" ? { tasks } : {});
  const { local } = await connect(t, srv.base, policy(["start_work"]));
  const open = (await connect(t, srv.base, policy(["start_work"], { rules: "start" }))).local;
  assert.deepEqual(await open.setTask("t", "on"), { ok: true });
  assert.deepEqual((await local.tasks()).map((x) => [x.id, "runtimeMode" in x]), [["t", false], ["low", false]], "a schedule it doesn't know isn't called something else");
  assert.equal(local.computerId, "env-here");
  assert.deepEqual(await local.setTask("t", "run"), { ok: true });
  assert.match((await local.setTask("t", "on") as any).error, /by itself/, "only where its owner lets work start unasked");
  const sent = srv.calls.length, no = async (id: string, to: "on" | "off" | "run", why: RegExp | string) => { const r = await local.setTask(id, to) as any; typeof why === "string" ? assert.equal(r.error, why) : assert.match(r.error, why); };
  local.setCeiling({ actions: ["start_work"] }); await no("t", "run", ORG_REFUSAL);
  assert.ok(local.orgRestrictions.includes("set_task"));
  local.setCeiling({ agents: ["claude"] }); await assert.rejects(local.setTask("t", "run"), new RegExp(ORG_REFUSAL)); assert.deepEqual(await local.tasks(), []);
  local.setCeiling({ maxRuntimeMode: "auto" }); await no("t", "run", /more access/);
  open.setCeiling({ maxRuntimeMode: "auto" }); assert.match((await open.setTask("t", "on") as any).error, /more access/);
  open.setCeiling({ rules: "send" }); assert.equal((await open.setTask("low", "on") as any).error, ORG_REFUSAL);
  assert.equal(srv.calls.length, sent, "nothing was sent for any of them");
  assert.deepEqual(await local.setTask("t", "off"), { ok: true }, "one can always be paused");
  const p = policy(["start_work"], { rules: "start", agents: { claude: true } }), other = new Local([{ prefix: "claude", adapter: { name: "claude", actions: [] } as any }], p);
  other.setCeiling({ actions: ["start_work"], rules: "send" });
  for (const to of ["run", "on"] as const) assert.deepEqual(await other.setTask("claude:t", to), { ok: false, error: "This work system has no scheduled tasks." });
  const now = [task("s", { runtimeMode: "auto" })], next = [task("s", { projectId: "p9" })];
  const both = await t3(t, [row("a")], (tag) => tag === "scheduledTasks.subscribe" ? new Several([{ tasks: now }, { tasks: next }]) : {}), late = (await connect(t, both.base, policy(["start_work"], { maxRuntimeMode: "auto" }), (root) => root === "/tmp/lap")).local;
  assert.deepEqual(await late.tasks(), [], "the newest list T3 sent"); assert.match((await late.setTask("s", "run") as any).error, /no longer/); assert.equal(both.calls.length, 0);
  for (const [mine, theirs, to] of [[policy(["start_work", "follow_up"], { rules: "start", agents: { t3: { actions: ["follow_up"] } } }), { actions: ["start_work"] }, "run"], [policy(["follow_up"], { rules: "start" }), { rules: "send" }, "on"], [policy(["start_work"]), { rules: "off" }, "on"]] as const) {
    const l = (await connect(t, srv.base, mine)).local; l.setCeiling(theirs as any);
    const r = await l.setTask("t", to) as any; assert.ok(!r.ok && r.error !== ORG_REFUSAL && !r.unknown, "its owner's doing, not the organization's");
  }
});

test("an archive can be undone in a project an organization allows, and only there", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sy-manage-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roots = ["yes", "no"].map((n) => join(dir, n)); for (const r of roots) mkdirSync(r);
  const srv = await t3(t, [row("a"), row("b", { projectId: "p2" }), row("c")], () => ({ sequence: 1 }), true, roots.map((workspaceRoot, i) => ({ id: `p${i + 1}`, title: `P${i}`, workspaceRoot })));
  const { local, adapter } = await connect(t, srv.base, policy(["archive"]));
  local.setCeiling({ projects: [roots[0]!] });
  srv.remove("a"); srv.remove("b"); await soon(() => (adapter as any).threads.size === 1);
  assert.equal(await local.check({ kind: "unarchive", itemId: "a" }), null);
  assert.equal(await local.check({ kind: "unarchive", itemId: "b" }), ORG_REFUSAL);
  srv.push(row("a", { projectId: "p2" })); await soon(() => (adapter as any).threads.has("a"));
  assert.equal((adapter as any).archived.has("a"), false, "back, and in another project");
  srv.remove("c"); await soon(() => (adapter as any).archived.has("c")); srv.drop(); await soon(() => !adapter.connected()); await soon(() => adapter.connected());
  assert.match((await local.check({ kind: "unarchive", itemId: "c" }))!, /./, "nor is one known from before a lost connection");
});

test("a pin is told, and what a row carries keeps no secret or address", async (t) => {
  const srv = await t3(t, [row("a")], () => ({}));
  const { local, adapter } = await connect(t, srv.base), sent = new Sent(); sent.read(await local.view(), null);
  let told = 0; adapter.watch(() => told++);
  srv.push(row("a", { pinnedAt: "2026-12-30T09:00:00Z" })); await soon(() => told);
  assert.equal(told, 1); assert.equal(sent.changed(await local.view()).any, true);
  const link = { repository: "a/b", number: 7, url: "https://github.com/a/b/pull/7" }; let n = told;
  for (const isDraft of [true, false]) { srv.push(row("a", { pinnedAt: "2026-12-30T09:00:00Z", pullRequests: [{ ...link, snapshot: { state: "open", isDraft } }] })); await soon(() => told > n); assert.ok(told > n++, "a draft, then ready"); n = told; }
  const [pr] = pullRequestsOf([{ repository: "a/b", number: 7, url: "https://user:pass@git.example.com/a/b/pull/7?token=x#y" }])!;
  assert.equal(pr!.url, "https://git.example.com/a/b/pull/7");
  assert.equal(pullRequestsOf({} as any), undefined, "not a list");
  assert.doesNotMatch(JSON.stringify(redactOutbound({ moved: { to: "box ghp_" + "a1B2".repeat(9), state: "moved" } })), /ghp_/);
});

test("only what an agent's own list allows is offered", async (t) => {
  const { local } = await connect(t, (await t3(t, [row("a")], () => ({}))).base, policy(["follow_up", "settle"], { agents: { t3: { actions: ["settle"] } } }));
  assert.ok(local.manages.includes("pin") && !local.manages.includes("queue_cancel") && !local.manages.includes("move"));
  const steer = (await connect(t, (await t3(t, [row("a")], () => ({}))).base, policy(["follow_up"]))).local;
  assert.ok(steer.manages.includes("queue_send_now")); steer.setCeiling({ steer: false });
  assert.ok(!steer.manages.includes("queue_send_now") && steer.manages.includes("queue_edit") && steer.orgRestrictions.includes("queue_send_now"));
  const own = (await connect(t, (await t3(t, [row("a")], () => ({}))).base, policy(["follow_up"], { agents: { t3: { steer: false } } }))).local;
  own.setCeiling({ steer: false }); assert.ok(!own.orgRestrictions.includes("queue_send_now"), "off here already");
});

test("a moved thread still says its last reply while its first run here is long", async (t) => {
  const id = "thread:import:1", words = [["1", "user", "Fix it"], ["2", "assistant", "Fixed"]].map(([id, role, text], i) => ({ id, role, text, streaming: false, createdBy: role === "user" ? "user" : "agent", createdAt: `2026-12-30T08:0${i}:00Z`, runId: null }));
  const p = (messages: unknown[]) => ({ thread: { id }, runs: [{ id: "r1", ordinal: 1, status: "running" }], messages, turnItems: [] });
  const srv = await t3(t, [row(id, { status: "running", activeRunId: "r1", visibleItemCount: 200 })], (tag) => p(tag === "whole" ? words : []));
  assert.equal((await (await connect(t, srv.base)).local.report(id, "read")).text, "Fixed");
});

test("a model that would ask at each step isn't chosen, nor for a thread whose access T3 doesn't say", async (t) => {
  const srv = await t3(t, [row("a"), row("b", { runtimeMode: undefined }), row("c", { runtimeMode: "approval-required" })], () => ({ sequence: 1 }));
  const { local } = await connect(t, srv.base), set = (itemId: string) => local.execute({ kind: "set_model", itemId, model: "claudeAgent:gpt-z" }, "k-" + itemId) as any;
  for (const id of ["a", "b"]) assert.match((await set(id)).error, /ask for your OK/, id);
  assert.deepEqual(await set("c"), { ok: true });
});

test("what changes while T3 is being asked counts: a limit, a hidden project, another model", async (t) => {
  let shown = true;
  const srv = await t3(t, [row("a")], (tag) => tag === "scheduledTasks.subscribe" ? { tasks: [{ id: "t", title: "t", projectId: "p1", schedule: { type: "webhook" } }] }
    : tag === "threadHandoff.options" ? { options: [{ environmentId: "e2", label: "desk" }] } : tag === "orchestration.getThreadProjection" ? { runs: [{ id: "q", status: "queued", userMessageId: "m" }], messages: [{ id: "m", text: "x" }] } : {});
  const { local } = await connect(t, srv.base, undefined, () => shown);
  const during = async <T>(ask: () => Promise<T>, change: () => unknown): Promise<T> => {
    let go!: () => void; srv.held.until = new Promise((r) => (go = r));
    const asked = ask(); await soon(() => srv.calls.some((c) => c.tag === "held")); await change(); srv.held.until = null; go(); return asked;
  };
  const sent = () => srv.calls.filter((c) => c.payload?.type === "thread.model-selection.set").length, set = (model: string, key: string) => () => local.execute({ kind: "set_model", itemId: "a", model }, key);
  const off = () => local.setCeiling({ agents: ["claude"] }), on = () => { local.setCeiling({}); shown = true; }, hide = () => { shown = false; };
  assert.equal((await during(set("codex:gpt-y", "k1"), off)).ok, false); assert.equal(sent(), 0); on();
  assert.equal((await local.tasks()).length, 1); assert.deepEqual(await during(() => local.tasks(), off), []); on();
  assert.equal((await local.queued("a")).length, 1); assert.deepEqual(await during(() => local.queued("a"), hide), []); on();
  assert.equal((await local.moveTargets("a")).length, 1); assert.deepEqual(await during(() => local.moveTargets("a"), hide), []); on();
  assert.deepEqual(await during(set("codex:gpt-x", "k2"), async () => { srv.push(row("a", { modelSelection: { instanceId: "codex", model: "gpt-y" } })); await soon(() => (local as any).installed[0].adapter.threads.get("a").modelSelection.model === "gpt-y"); }), { ok: true });
  assert.equal(sent(), 1, "it was on another model by then");
});

test("a queue longer than T3's window is read whole, and only what T3 isn't sure of is unknown", async (t) => {
  const p = (messages: unknown[]) => ({ thread: { id: "a", projectId: "p1" }, runs: [{ id: "q", status: "queued", userMessageId: "m" }], messages, visibleTurnItems: [] });
  const srv = await t3(t, [row("a", { visibleItemCount: 200 })], (tag, x) => x?.type === "queued-run.cancel" ? new Unsure("Run q is not queued.") : x?.type ? new Unsure(`Run ${x.runId} is not queued for a refresh.`) : p(tag === "whole" ? [{ id: "m", text: "the words" }] : []));
  const { local } = await connect(t, srv.base);
  assert.deepEqual(await local.queued("a"), [{ id: "q", text: "the words" }]);
  // As T3 0.1.18 gives it: the kind of failure that may have gone through, which this can't have.
  const gone = await local.execute({ kind: "queue_cancel", itemId: "a", queuedId: "q" }, "k") as any;
  assert.match(gone.error, /isn't waiting any more/); assert.equal(gone.unknown, undefined);
  assert.equal((await local.execute({ kind: "queue_edit", itemId: "a", queuedId: "q", message: "x" }, "k2") as any).unknown, true, "not T3's no");
  const two = [{ id: "p1", title: "lap", workspaceRoot: "/tmp/lap" }, { id: "p2", title: "hid", workspaceRoot: "/tmp/hid" }];
  const ask = async (first: unknown, whole: unknown) => { const srv = await t3(t, [row("a", { visibleItemCount: 200 })], (tag) => tag === "whole" ? whole : first, true, two); return { srv, queued: (await connect(t, srv.base, undefined, (root) => root === "/tmp/lap")).local.queued("a") }; };
  const { thread: _, ...words } = p([{ id: "m", text: "the words" }]), hidden = await ask({ ...p([]), thread: { id: "a", projectId: "p2" } }, words);
  assert.deepEqual(await hidden.queued, [], "in a hidden project, though the whole of it doesn't say");
  assert.deepEqual(await (await ask(p([{ id: "m" }]), words)).queued, [{ id: "q", text: "the words" }], "a message without its words is one missing");
  let seen = true; const late = await t3(t, [row("a", { visibleItemCount: 200 })], (tag) => { if (tag !== "whole") return { ...p([]), thread: { id: "a", projectId: "p2" } }; seen = false; return words; }, true, two);
  assert.deepEqual(await (await connect(t, late.base, undefined, (root) => seen || root === "/tmp/lap")).local.queued("a"), [], "its project was hidden while the whole of it was read");
  await assert.rejects((await ask(new Error("open '/home/al/x y' at 100.64.0.7"), {})).queued, /^Error: open 'a folder' at its address$/);
});

test("a scheduled task is one of a project seen when it's run, and T3 still has", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sy-manage-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projects = [{ id: "p1", title: "lap", workspaceRoot: dir }], tasks = [{ id: "t", title: "t", projectId: "p1", schedule: { type: "webhook" } }];
  const srv = await t3(t, [], (tag) => tag === "scheduledTasks.subscribe" ? { tasks } : {}, true, projects);
  const p = policy(["start_work"]), { local, adapter } = await connect(t, srv.base, p, (root) => visible(p, root));
  // The limit comes in the tick after the list is read, before anything else is.
  const real = (adapter as any).allTasks.bind(adapter), late = () => { (adapter as any).allTasks = async () => { (adapter as any).allTasks = real; const all = await real(); local.setCeiling({ projects: [] }); return all; }; };
  assert.equal((await local.tasks()).length, 1);
  late(); assert.match((await local.setTask("t", "run") as any).error, /outside/); assert.equal(srv.calls.length, 0);
  local.setCeiling({});
  const client = (adapter as any).client; (adapter as any).allTasks = async () => { const all = await real(); (adapter as any).allTasks = real; (adapter as any).live = false; return all; };
  assert.match((await local.setTask("t", "run") as any).error, /not connected/); assert.equal(srv.calls.length, 0); (adapter as any).live = true; assert.equal((adapter as any).client, client);
  late(); assert.deepEqual(await local.tasks(), []);
  local.setCeiling({}); assert.equal((await local.tasks()).length, 1);
  // The same folder again, as another project: its icon is the new one's.
  projects[0] = { ...projects[0]!, id: "p2", faviconPath: "new.png" } as any; tasks[0]!.projectId = "p2"; srv.drop(); await soon(() => !adapter.connected()); await soon(() => adapter.connected());
  assert.equal((await local.tasks()).length, 1); assert.equal(adapter.iconPicks().get(dir), "new.png", "kept, though the old project went");
  projects.length = 0; srv.drop(); await soon(() => !adapter.connected()); await soon(() => adapter.connected());
  assert.deepEqual(await local.tasks(), [], "a project gone while it wasn't connected"); assert.match((await local.setTask("t", "run") as any).error, /no longer/);
  const bad = (await connect(t, (await t3(t, [], () => ({}), true, undefined, "open '/home/al/x y' at 100.64.0.7")).base)).local;
  await assert.rejects(bad.tasks(), /^Error: open 'a folder' at its address$/);
});

test("a reply from before a move says when it was the agent's own note that asked", async (t) => {
  const id = "thread:import:1", m = (id: string, role: string, n: number) => ({ id, role, text: `w${n}`, streaming: false, createdBy: "agent", createdAt: `2026-12-30T08:0${n}:00Z`, runId: null });
  const all = [m("1", "user", 1), m("2", "assistant", 2)], p = (messages: unknown[]) => ({ thread: { id }, runs: [], messages, turnItems: [] });
  const read = async (seen: unknown[]) => (await connect(t, (await t3(t, [row(id, { visibleItemCount: 200 })], (tag) => p(tag === "whole" ? all : seen))).base)).local;
  assert.equal((await (await read(all)).report(id)).reply?.byAgent, true);
  assert.equal((await (await read(all.slice(1))).report(id)).reply?.byAgent, true, "in what's read out too");
  assert.deepEqual((await (await read(all.slice(1))).replies(id)).map((r) => [r.messageId, r.byAgent]), [["2", true]], "though the note is before T3's window");
});

test("an archived or deleted thread isn't managed or read, by T3's list or by what it says with the queue", async (t) => {
  const p = (over = {}) => ({ thread: { id: "a", projectId: "p1", ...over }, runs: [{ id: "q", status: "queued", userMessageId: "m" }], messages: [{ id: "m", text: "x" }] });
  let said = p();
  const srv = await t3(t, [row("a"), row("b", { archivedAt: "2026-12-30T09:00:00Z" }), row("c", { deletedAt: "2026-12-30T09:00:00Z" })], (tag) => tag === "threadHandoff.options" ? { options: [{ environmentId: "e2", label: "desk" }] } : tag === "orchestration.getThreadProjection" ? said : { sequence: 1 });
  const { local } = await connect(t, srv.base);
  for (const id of ["b", "c"]) {
    assert.deepEqual(await local.queued(id), []); assert.deepEqual(await local.moveTargets(id), []);
    for (const a of [{ kind: "move", itemId: id, to: "e2" }, { kind: "queue_cancel", itemId: id, queuedId: "q" }, { kind: "fork", itemId: id }] as AnyAction[]) assert.match((await local.execute(a, id + a.kind) as any).error, /archived or deleted/);
  }
  assert.equal(srv.calls.length, 0);
  assert.equal(await local.check({ kind: "unarchive", itemId: "b" }), null); assert.match((await local.check({ kind: "unarchive", itemId: "c" }))!, /deleted/);
  assert.equal((await local.queued("a")).length, 1);
  said = p({ archivedAt: "2026-12-30T09:00:00Z" }); assert.deepEqual(await local.queued("a"), []);
});

test("a thread that's gone keeps no document readable, though its archiving can be undone", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sy-manage-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "plan.md"), `# Plan\n${"words ".repeat(30)}\n`);
  const at = "2026-12-30T08:00:00Z";
  const srv = await t3(t, [row("a")], () => ({ thread: { id: "a", projectId: "p1" }, runs: [{ id: "r", status: "completed", ordinal: 1, completedAt: at }], messages: [{ id: "m", role: "assistant", runId: "r", text: `See [the plan](${join(dir, "plan.md")}).`, updatedAt: at }], turnItems: [] }), true, [{ id: "p1", title: "lap", workspaceRoot: dir }]);
  const { local, adapter } = await connect(t, srv.base, policy(["archive"], { documents: "project" }));
  const [doc] = (await local.report("a")).docs!;
  assert.match((await local.readDocument("a", doc!.id)).text, /words/);
  srv.remove("a"); await soon(() => (adapter as any).archived.has("a"));
  await assert.rejects(local.readDocument("a", doc!.id));
  assert.equal(await local.check({ kind: "unarchive", itemId: "a" }), null);
});

test("a message, an answer and new work go by what's allowed once T3 has answered, and by this connection's list", async (t) => {
  const srv = await t3(t, [row("a", { status: "running", activeRunId: "r", activityRunStatus: "running" } as any), row("w", { status: "waiting", pendingRuntimeRequest: { id: "ask", kind: "user_input" } } as any)],
    (tag) => tag === "orchestration.getThreadProjection" ? { runs: [], messages: [], turnItems: [{ type: "user_input_request", requestId: "ask", questions: [{ id: "one" }] }] } : tag === "orchestration.launchThread" ? { threadId: "a" } : { sequence: 1 });
  const { local, adapter } = await connect(t, srv.base);
  const during = async (a: AnyAction, key: string, ceiling: any) => {
    let go!: () => void; srv.held.until = new Promise((r) => (go = r));
    const asked = local.execute(a, key); await soon(() => srv.calls.some((c) => c.tag === "held")); local.setCeiling(ceiling); srv.held.until = null; go(); const r = await asked; local.setCeiling({}); return r;
  };
  const start = { kind: "start_work", placeId: "p1", message: "go", profile: { name: "x", runtimeMode: "full-access", workspace: "root" } } as unknown as AnyAction;
  const sent = () => srv.calls.filter((c) => c.tag === "orchestration.dispatchCommand" || c.tag === "orchestration.launchThread").length;
  assert.equal((await during({ kind: "follow_up", itemId: "a", message: "x" }, "k1", { actions: [] })).ok, false);
  assert.equal((await during({ kind: "follow_up", itemId: "w", message: "x" }, "k2", { answer: false })).ok, false);
  // A command held meanwhile: words meant for the run aren't put to it, whatever is allowed.
  let go!: () => void; srv.held.until = new Promise((r) => (go = r));
  const asked = local.execute({ kind: "follow_up", itemId: "a", message: "x" }, "k0"); await soon(() => srv.calls.some((c) => c.tag === "held"));
  (adapter as any).gates.hold("a", new Socket(), "rm x", "rm", "A"); local.setCeiling({ actions: [] }); srv.held.until = null; go();
  assert.match((await asked as any).error, /just held a command/); local.setCeiling({}); await (adapter as any).gates.stopWith("a", "no");
  assert.equal((await during(start, "k3", { maxRuntimeMode: "approval-required" })).ok, false);
  assert.equal(sent(), 0);
  assert.equal((await local.execute({ kind: "follow_up", itemId: "a", message: "x" }, "k4")).ok, true); assert.equal((await local.execute(start, "k5")).ok, true); assert.equal(sent(), 2);
  // Connected again, and T3's list isn't here yet.
  srv.hold(); srv.drop(); await soon(() => srv.waiting() && !!(adapter as any).client);
  assert.match((await local.execute({ kind: "follow_up", itemId: "a", message: "x" }, "k6") as any).error, /not connected/); assert.match((await local.execute(start, "k7") as any).error, /not connected/);
  assert.equal(sent(), 2);
});

test("a limit set as a queue comes back reads it again, and a waiting thread's queue is edited only where one may steer", async (t) => {
  const srv = await t3(t, [row("a"), row("w", { status: "waiting", pendingRuntimeRequest: { id: "ask", kind: "user_input" } } as any)], (tag) => tag === "orchestration.getThreadProjection" ? { runs: [{ id: "q", status: "queued", userMessageId: "m" }], messages: [{ id: "m", text: "x" }] } : { sequence: 1 });
  const { local, adapter } = await connect(t, srv.base);
  const real = adapter.queued.bind(adapter); let reads = 0;
  adapter.queued = async (id) => { const q = await real(id); if (reads++) return []; local.setCeiling({ maxRuntimeMode: "auto" }); return q; };
  assert.deepEqual(await local.queued("a"), []); assert.equal(reads, 2);
  const edit = { kind: "queue_edit", itemId: "w", queuedId: "q", message: "y" } as const;
  assert.equal(await local.check(edit), null);
  assert.match((await (await connect(t, srv.base, policy(["follow_up"], { steer: false }))).local.check(edit))!, /./);
});

test("a move T3 isn't sure of is unknown while its row says nothing", async (t) => {
  const srv = await t3(t, [row("a")], (tag) => tag === "threadHandoff.start" ? new Unsure("It broke.") : { thread: { id: "a", projectId: "p1", handoff: null } });
  assert.equal((await (await connect(t, srv.base)).local.execute({ kind: "move", itemId: "a", to: "e2" }, "k") as any).unknown, true);
});

test("a moved thread's first run here says the agent's own note began it, though that's before T3's window", async (t) => {
  const id = "thread:import:1", at = (n: number) => `2026-12-30T08:0${n}:00Z`;
  const note = { id: "n", role: "user", text: "Go on.", createdBy: "agent", createdAt: at(1), runId: "r" }, said = { id: "s", role: "assistant", text: "Done.", streaming: false, updatedAt: at(2), runId: "r" };
  const p = (messages: unknown[]) => ({ thread: { id }, runs: [{ id: "r", status: "completed", ordinal: 1, userMessageId: "n", completedAt: at(3) }], messages, turnItems: [] });
  const { local } = await connect(t, (await t3(t, [row(id, { visibleItemCount: 200 })], (tag) => p(tag === "whole" ? [note, said] : [said]))).base);
  assert.equal((await local.report(id)).reply?.byAgent, true);
  assert.deepEqual((await local.replies(id)).map((r) => [r.messageId, r.byAgent]), [["s", true]]);
  // Your words put into that run later didn't begin it, and one request's read, which doesn't say who did, reads no more.
  const steer = { ...note, id: "u", text: "And this.", createdBy: "user", createdAt: at(2) }; let whole = 0;
  const { local: other } = await connect(t, (await t3(t, [row(id, { visibleItemCount: 200 })], (tag) => (tag === "whole" && whole++, p(tag === "whole" ? [note, steer, said] : [steer, said])))).base);
  assert.equal((await other.report(id, "read")).text, "Done."); assert.equal(whole, 0);
  assert.equal((await other.report(id)).reply?.byAgent, true);
});

test("a folder with an apostrophe, and any name with a port, stay here too", () => {
  const why = (s: string) => movedOf({ state: "failed", environmentId: "e", label: "den", lastError: s })!.why;
  assert.equal(why("ENOENT: no such file or directory, open '/home/al/O'Brien/project/.git/index'"), "ENOENT: no such file or directory, open 'a folder'");
  assert.equal(why("open '/Users/al/James' Mac/secret'"), "open 'a folder'");
  assert.equal(why(`open '/home/${"x y/".repeat(500)}secret'`), "open 'a folder'");
  assert.equal(why("The root '/' is invalid. Can't access 'repo'."), "The root '/' is invalid. Can't access 'repo'.");
  assert.equal(why("cp '/home/al/x y' to '/srv/b c'."), "cp 'a folder' to 'a folder'.");
  assert.equal(why("getaddrinfo EAI_NONAME den; ssh: Could not resolve hostname den.example: no. Host:den, DNS:den.home.arpa, DNS:b"), "getaddrinfo EAI_NONAME its address; ssh: Could not resolve hostname its address: no. Host:its address, DNS:its address, DNS:its address");
  assert.equal(why("at </home/al/lap> or {/home/al/lap}; localhost: refused, the host is off"), "at <a folder> or {a folder; localhost: refused, the host is off");
  assert.equal(why("connect ECONNREFUSED build.example.co.uk:3773."), "connect ECONNREFUSED its address.");
  const t0 = performance.now(); for (const s of ["'/a'a", "a.b", "a.b:1", "'/"]) why(s.repeat(5_000)); assert.ok(performance.now() - t0 < 2000);
});
