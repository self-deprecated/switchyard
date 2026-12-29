// The OpenCode adapter on OpenCode 2: a synthetic database in its layout and a fake of the one background service its
// terminals share (fixtures/opencode/v2.ts), which 10 & 2 uses with no plugin. No real OpenCode, no network.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OpenCodeAdapter, openCodeCounts } from "../src/opencode/adapter.ts";
import { holdV2, reachV2, rulesOf } from "../src/opencode/rules.ts";
import type { Rule } from "../src/opencode/rules.ts";
import { listModels, modelRef, parseModels, registered } from "../src/opencode/service.ts";
import { usesV2, unfinished } from "../src/opencode/v2.ts";
import type { Policy } from "../src/policy.ts";
import type { Action, LaunchProfile } from "../src/contract.ts";
import { countsEarlier } from "./fixtures/earlier.ts";
import { FakeDb } from "./fixtures/opencode/db.ts";
import { AGENTS_V2, fakeService, V2 } from "./fixtures/opencode/v2.ts";
import { nodeCommand, removeDir, SLOW, WINDOWS } from "./fixtures/platform.ts";

async function until(check: () => unknown, ms = 3000 * SLOW) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return;
  throw new Error("Expected condition did not arrive");
}
/** `service`: false for none running; `upgraded`: 1.x's tables are there too, as an update leaves them. */
async function harness(t: TestContext, o: { service?: boolean; upgraded?: boolean; readModels?: boolean; policy?: Partial<Policy> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "driver-opencode-v2-"))), cwd = join(root, "lap-timer"), file = join(root, "state", "opencode", "service.json");
  for (const d of [join(root, "state", "opencode"), join(root, "data"), join(root, "adapter"), join(root, "config"), join(cwd, ".git")]) mkdirSync(d, { recursive: true });
  const v1 = new FakeDb(join(root, "data", "opencode.db")); v1.project(cwd);
  const db = new V2(v1.db, o), service = await fakeService(db, file, { write: o.service !== false });
  const script = join(root, "fake.json"), log = join(root, "fake.log"), logs: string[] = [];
  const canStart = (yes: boolean) => writeFileSync(script, JSON.stringify({ log, ...(yes ? { start: { file, info: service.info() } } : {}) }));
  canStart(true); writeFileSync(log, "");
  const old = process.env.FAKE_OPENCODE; process.env.FAKE_OPENCODE = script;
  const policy: Policy = { brain: "wss://brain.invalid/connector", projects: [root], actions: ["follow_up", "settle", "snooze", "archive", "start_work"], maxRuntimeMode: "full-access", claude: false, t3: false, codex: false, opencode: true, pi: false, steer: true, answer: true, limits: {}, worktreeBase: "HEAD", ...o.policy };
  const adapter = new OpenCodeAdapter({ policy, dataDir: join(root, "data"), configDir: join(root, "config"), liveDir: join(root, "live"), serviceFile: file, opencodeCommand: nodeCommand(resolve(import.meta.dirname, "fixtures/opencode/fake-v2.ts")),
    db: join(root, "driver.db"), stateDir: join(root, "adapter"), log: (m) => logs.push(m), readCacheMs: 0, scanProcesses: false, readModels: o.readModels ?? false });
  t.after(async () => {
    await adapter.close(); await service.close();
    if (old === undefined) delete process.env.FAKE_OPENCODE; else process.env.FAKE_OPENCODE = old;
    v1.close(); removeDir(root);
  });
  let n = 0;
  const send = (itemId: string, message: string, x: object = {}) => adapter.execute({ kind: "follow_up", itemId, message, ...x } as Action, `k${n++}`);
  const start = (mode: LaunchProfile["runtimeMode"], x: object = {}, interactionMode: LaunchProfile["interactionMode"] = "default") => adapter.execute({ kind: "start_work", placeId: adapter.places()[0]!.id, title: "Laps", message: "Add laps",
    profile: { name: "P", workspace: "root", runtimeMode: mode, interactionMode }, ...x } as Action, `k${n++}`);
  const item = async (id: string) => (await adapter.list()).find((i) => i.id === id);
  const ran = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).args.join(" ") as string);
  /** A session with one finished turn. */
  const finished = (x: Parameters<V2["session"]>[1] = {}) => { const id = db.session(cwd, x); db.user(id, "Add a lap counter", { at: x.at }); db.assistant(id, { text: "Added it.", at: x.at }); return id; };
  const permissions = (id: string) => JSON.parse((db.db.prepare("SELECT permission AS p FROM session_v2 WHERE id = ?").get(id) as { p: string | null }).p ?? "null");
  return { root, cwd, file, v1, db, service, adapter, policy, logs, send, start, item, ran, finished, permissions, canStart };
}
const prompts = (h: { service: { seen: { path: string; body: any }[] } }) => h.service.seen.filter((s) => s.path.endsWith("/prompt")).map((s) => s.body.text);

test("OpenCode 2: the user's own sessions are listed and read, less subagents, side threads and archived ones", async (t) => {
  const h = await harness(t), id = h.finished({ title: "Mine" });
  h.db.session(h.cwd, { parentId: id }); h.db.session(h.cwd, { metadata: { $opencode_experimental_side: true } });
  h.db.db.prepare("UPDATE session_v2 SET time_archived = 1 WHERE id = ?").run(h.finished());
  h.finished({ at: Date.now() - 15 * 86_400_000 });
  await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => [i.id, i.title, i.status, i.group]), [[id, "Mine", "completed", "lap-timer"]]);
  assert.equal((await h.adapter.report(id)).text, "Added it.");
  assert.equal((await h.adapter.firstAsk(id))?.text, "Add a lap counter");
  assert.equal((await h.adapter.report(id, "setup")).text, "Added it.");
  assert.equal(openCodeCounts(join(h.root, "data"), join(h.root, "live")).sessions, 2);
  for (const n of [1, 2, 3]) { h.db.user(id, `Ask ${n}`, { at: Date.now() + n * 1234 }); h.db.assistant(id, { text: `Reply ${n}`, at: Date.now() + n * 1234 }); }
  await countsEarlier(h.adapter, id, 3);
});

test("a database updated from 1.x is read as the version last used there: its old tables stay behind", async (t) => {
  const h = await harness(t, { upgraded: true }), at = Date.now() - 5000;
  const old = h.v1.finished(h.cwd, "Hi", "From 1.x.", { title: "One", at }), copy = h.finished({ title: "One, copied", at });
  h.v1.db.prepare("UPDATE session SET time_updated = (SELECT time_updated FROM session_v2 WHERE id = ?)").run(copy);
  assert.equal(usesV2(h.v1.db), true, "just updated, each session is in both with one time");
  await h.adapter.start();
  assert.deepEqual((await h.adapter.list()).map((i) => i.id), [copy]);
  h.v1.db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(Date.now() + 1000, old);
  assert.deepEqual((await h.adapter.list()).map((i) => i.id), [old], "back on 1.x");
});

test("a message to a session, open in a terminal or not, goes once to the service all terminals share; at work, it's queued there", async (t) => {
  const h = await harness(t), id = h.finished();
  await h.adapter.start();
  const action: Action = { kind: "follow_up", itemId: id, message: "And laps per hour" };
  assert.deepEqual(await h.adapter.execute(action, "same"), { ok: true }); assert.deepEqual(await h.adapter.execute(action, "same"), { ok: true });
  assert.deepEqual(prompts(h), ["And laps per hour"]);
  assert.equal((await h.adapter.report(id)).text, "ACK And laps per hour");
  h.service.state.active.add(id); h.db.user(id, "Go"); h.db.assistant(id, { going: true, text: "Looking" });
  assert.equal((await h.item(id))?.status, "running"); assert.equal((await h.adapter.report(id)).progress, "Looking");
  assert.deepEqual(await h.send(id, "Also in miles"), { ok: true }); assert.equal(h.service.inbox.length, 1);
  assert.deepEqual(await h.adapter.execute({ kind: "stop", itemId: id }, "stop"), { ok: true });
  assert.equal((await h.item(id))?.status, "cancelled"); assert.match(await h.adapter.check({ kind: "stop", itemId: id }) ?? "", /isn't running/);
  assert.ok(!h.ran().length, "nothing was started"); assert.ok(!h.logs.some((l) => /plugin/.test(l)), h.logs.join("\n"));
  assert.ok(!JSON.stringify(h.logs).includes(h.service.password));
});

test("a stop reaches a busy subagent, and the turn its report starts", async (t) => {
  const h = await harness(t), id = h.finished(), child = h.db.session(h.cwd, { parentId: id, title: "Helper" });
  h.service.state.active.add(child); await h.adapter.start();
  assert.equal((await h.item(id))?.status, "running"); assert.match((await h.adapter.report(id)).progress ?? "", /Helper/);
  assert.deepEqual(await h.adapter.execute({ kind: "stop", itemId: id }, "stop"), { ok: true });
  assert.deepEqual(h.service.writes().map((w) => w.path), [child, id, id].map((s) => `/api/session/${s}/interrupt`));
  assert.equal(h.service.state.active.size, 0);
});

test("a message whose answer was lost is looked for by its id: found it's sent, else unknown, and never sent again", async (t) => {
  const h = await harness(t), id = h.finished();
  await h.adapter.start();
  h.service.state.accept = "kept"; assert.deepEqual(await h.send(id, "one"), { ok: true });
  h.service.state.active.add(id); assert.deepEqual(await h.send(id, "waiting its turn"), { ok: true }); h.service.state.active.clear();
  h.service.state.accept = "lost"; const lost = await h.send(id, "two"); assert.equal(lost.ok, false); assert.equal((lost as any).unknown, true);
  h.service.state.accept = 404; const refused = await h.send(id, "three"); assert.equal(refused.ok, false); assert.ok(!(refused as any).unknown);
  assert.deepEqual(prompts(h), ["one", "waiting its turn", "two", "three"]);
});

test("its question is answered under its own keys, once; a permission or another form is never answered", async (t) => {
  const h = await harness(t), id = h.finished(), child = h.db.session(h.cwd, { parentId: id, title: "Helper" }), s = h.service.state;
  s.active.add(id);
  const field = (key: string, type: string, x = {}) => ({ key, type, title: "Pick", description: `Which ${key}?`, options: [{ value: "Alpha", label: "Alpha" }, { value: "Beta", label: "Beta" }], ...x });
  s.forms = [{ id: "frm_1", sessionID: id, title: "Questions", metadata: { kind: "question" }, fields: [field("q0", "string"), field("q1", "multiselect")] }];
  await h.adapter.start();
  const i = await h.item(id); assert.deepEqual([i?.status, i?.questionKind, i?.questionId], ["waiting", "input", "frm_1"]);
  assert.match((await h.adapter.report(id)).question ?? "", /Which q0\? Options: Alpha \/ Beta\./);
  assert.match((await h.send(id, "Beta", { questionId: "frm_0" }) as any).error, /./);
  assert.deepEqual(await h.send(id, "Beta"), { ok: true });
  assert.deepEqual(h.service.writes().map((w) => [w.path.split("/").slice(-3).join("/"), w.body]), [["form/frm_1/reply", { answer: { q0: "Beta", q1: ["Beta"] } }]]);
  s.forms = [{ id: "frm_2", sessionID: id, title: "Allow the server?", metadata: {}, fields: [field("ok", "boolean")] }];
  assert.match((await h.send(id, "yes") as any).error, /Answer it in OpenCode/);
  s.forms = []; s.active.add(child); s.permissions = [{ id: "per_1", sessionID: child, action: "shell", resources: ["rm -rf build"] }];
  assert.deepEqual([(await h.item(id))?.questionKind, (await h.adapter.report(id)).question], ["approval", "OpenCode wants to run rm -rf build."]);
  assert.match((await h.send(id, "yes, go on") as any).error, /waiting for your OK in OpenCode to run rm -rf build/);
  assert.equal(h.service.writes().length, 1);
});

test("news from the service is told at once, by its events", async (t) => {
  const h = await harness(t), id = h.finished(); let told = 0;
  await h.adapter.start(); h.adapter.watch(() => told++);
  await until(() => h.service.streams.size === 1);
  assert.match(h.service.seen.find((s) => s.path === "/api/event")!.query, /types=form\.created/);
  h.service.state.active.add(id); h.service.say("session.execution.started", { sessionID: id });
  await until(() => told > 0); assert.equal((await h.item(id))?.status, "running");
});

test("with no service running it's started as OpenCode does; never over unfinished work, or when the user turned it off", async (t) => {
  const h = await harness(t, { service: false }), id = h.finished(), other = h.finished();
  await h.adapter.start(); assert.equal((await h.item(id))?.status, "completed");
  h.db.db.prepare("UPDATE session_v2 SET doorbell = 1 WHERE id = ?").run(other); assert.equal(unfinished(h.db.db), true);
  assert.match((await h.send(id, "hi") as any).error, /unfinished work/);
  h.db.db.prepare("UPDATE session_v2 SET doorbell = 0").run();
  writeFileSync(join(h.root, "config", "service.json"), JSON.stringify({ disabled: true }));
  assert.match((await h.send(id, "hi") as any).error, /turned off/); assert.deepEqual(h.ran(), []);
  writeFileSync(join(h.root, "config", "service.json"), "{}"); h.canStart(false);
  assert.match((await h.send(id, "hi") as any).error, /couldn't start OpenCode/); assert.deepEqual(h.ran(), ["service start"]);
  h.canStart(true); assert.deepEqual(await h.send(id, "hi"), { ok: true }); assert.deepEqual(prompts(h), ["hi"]);
});

test("a turn a private server is running is never joined; a service that doesn't answer, or not as itself, is sent nothing", async (t) => {
  const h = await harness(t), busy = h.finished({ claimed: true }), id = h.finished();
  h.db.user(busy, "Go"); h.db.assistant(busy, { going: true });
  await h.adapter.start(); assert.equal((await h.item(busy))?.status, "running");
  assert.match((await h.send(busy, "hi") as any).error, /can't reach/); assert.match(await h.adapter.check({ kind: "stop", itemId: busy }) ?? "", /can't reach/);
  h.service.state.silent = true; assert.match((await h.send(id, "hi") as any).error, /isn't answering/); h.service.state.silent = false;
  h.service.write({ password: "changed" }); assert.match((await h.send(id, "hi") as any).error, /isn't answering/);
  h.service.state.pid = 1; h.service.write({ id: "two", pid: process.ppid }); assert.match((await h.send(id, "hi") as any).error, /isn't answering/);
  assert.deepEqual(h.service.writes(), []);
});

test("service.json is trusted only as this user's own private file, for a live process on this computer", async (t) => {
  const h = await harness(t);
  assert.ok(registered(h.file));
  for (const url of ["http://192.0.2.1:4000", "https://127.0.0.1:4000", "http://127.0.0.1.example.com:80", "http://user@127.0.0.1:80"]) { h.service.write({ url }); assert.equal(registered(h.file), null, url); }
  h.service.write({ pid: 2 ** 30 }); assert.equal(registered(h.file), null, "gone");
  h.service.write({ password: "" }); assert.equal(registered(h.file), null);
  const port = new URL(h.service.info().url).port;
  h.service.write({ url: `http://0.0.0.0:${port}` }); assert.equal(registered(h.file)?.url, `http://127.0.0.1:${port}`);
  if (process.platform === "linux") { h.service.write({ url: "http://127.0.0.1:1" }); assert.equal(registered(h.file), null, "nothing of this user's listens there"); }
  if (!WINDOWS) { h.service.write(); chmodSync(h.file, 0o644); assert.equal(registered(h.file), null, "others can read it"); }
});

test("a session that may do more than the ceiling is first made to ask for the rest, and nothing else of it changes", async (t) => {
  const h = await harness(t, { policy: { maxRuntimeMode: "auto" } }), own = [{ action: "external_directory", resource: "/secret/*", effect: "deny" }], id = h.finished({ permissions: own });
  await h.adapter.start();
  h.service.state.accept = 400; assert.equal((await h.send(id, "no")).ok, false); assert.deepEqual(h.permissions(id), own, "taken back: nothing was sent");
  h.service.state.accept = true; assert.deepEqual(await h.send(id, "hi"), { ok: true });
  const held = h.permissions(id), rules = [...rulesOf(AGENTS_V2()[0]!.permissions)!, ...rulesOf(held)!];
  assert.deepEqual(held.slice(0, 3), [...own, { action: "external_directory", resource: "*", effect: "ask" }, ...own]);
  assert.ok(held.slice(1).every((r: any) => r.effect !== "allow")); assert.equal(reachV2(rules), "auto");
  assert.deepEqual(await h.send(id, "again"), { ok: true }); assert.deepEqual(h.permissions(id), held, "once is enough");
  // What the user always allows settles what's asked, so it can't be held.
  h.service.state.saved = [{ action: "external_directory", resource: "*" }]; assert.match((await h.send(id, "third") as any).error, /more than/);
  h.service.state.saved = []; h.service.state.agents = []; assert.match((await h.send(id, "fourth") as any).error, /can't tell/);
  h.service.state.agents = AGENTS_V2();
  const odd = [{ action: "shell", resource: "*", effect: "someday" }], other = h.finished({ permissions: odd });
  assert.match((await h.send(other, "fifth") as any).error, /can't tell/); assert.deepEqual(h.permissions(other), odd, "rules it can't read stay");
  assert.deepEqual(prompts(h), ["no", "hi", "again"]);
});

test("with steering off, a session at work is sent nothing", async (t) => {
  const h = await harness(t, { policy: { steer: false } }), id = h.finished();
  await h.adapter.start(); h.service.state.active.add(id);
  assert.match((await h.send(id, "hi") as any).error, /doesn't let 10 & 2 send to open sessions/); assert.deepEqual(prompts(h), []);
});

test("new work starts in the service under the profile's rules, as a plan or on a chosen model", async (t) => {
  const h = await harness(t, { readModels: true, policy: { maxRuntimeMode: "auto" } }), seen = h.service.seen;
  h.finished(); await h.adapter.start(); await until(() => h.adapter.places()[0]?.models?.length);
  assert.deepEqual(h.adapter.places()[0]!.models, [{ id: "mock/mock-model", name: "Mock Model", provider: "Mock" }, { id: "mock/org/other", name: "Other", provider: "Mock" }]);
  const made = () => seen.filter((s) => s.method === "POST" && s.path === "/api/session").at(-1)!.body;
  h.service.state.cold = 3; // A folder it hasn't looked at yet: waited for.
  const r = await h.start("approval-required", { model: "mock/org/other" }); assert.equal(r.ok, true);
  assert.deepEqual([made().agent, made().model, made().location.directory, made().title], ["build", { providerID: "mock", id: "org/other" }, h.cwd, "Laps"]);
  assert.equal(reachV2([...rulesOf(AGENTS_V2()[0]!.permissions)!, ...rulesOf(made().permissions)!]), "approval-required");
  assert.equal((await h.adapter.report((r as any).itemId)).text, "ACK Add laps");
  assert.equal((await h.start("auto", {}, "plan")).ok, true); assert.equal(made().agent, "plan");
  assert.ok(!made().permissions.some((p: any) => p.action === "edit"), "a plan's edits stay denied, not asked");
  const count = seen.length;
  assert.match((await h.start("full-access") as any).error, /more access/); assert.match((await h.start("auto", { model: "mock/off" }) as any).error, /doesn't offer that model/);
  h.service.state.saved = [{ action: "opencode_api", resource: "*" }]; assert.match((await h.start("auto") as any).error, /allow more than that profile/); h.service.state.saved = [];
  assert.ok(seen.slice(count).every((s) => s.method === "GET"));
  h.service.state.accept = 400; const n = (await h.adapter.list()).length; assert.equal((await h.start("auto")).ok, false); assert.equal((await h.adapter.list()).length, n, "a session that got no words is removed");
});

test("OpenCode 2's rules: what they amount to, and holding them only ever asks", () => {
  const all: Rule[] = [{ permission: "*", pattern: "*", action: "allow" }], ask = (permission: string): Rule => ({ permission, pattern: "*", action: "ask" });
  assert.equal(reachV2(all), "full-access"); assert.equal(reachV2([]), "approval-required");
  for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) { const held = holdV2(all, mode); assert.equal(reachV2([...all, ...held]), mode); assert.ok(held.every((r) => r.action === "ask")); assert.deepEqual(holdV2([...all, ...held], mode), []); }
  assert.deepEqual(holdV2(all, "full-access"), []);
  assert.equal(reachV2([...all, ...holdV2(all, "auto")], [{ permission: "external_directory", pattern: "*", action: "allow" }]), "full-access");
  assert.equal(reachV2([...all, ask("*")], [{ permission: "shell", pattern: "npm test *", action: "allow" }]), "approval-required");
  const strict: Rule[] = [...all, { permission: "shell", pattern: "git push*", action: "deny" }];
  assert.deepEqual(holdV2(strict, "auto-accept-edits").filter((r) => r.permission === "shell"), [ask("shell"), strict[1]]);
  assert.equal(rulesOf([{ action: "a", resource: "*", effect: "maybe" }]), null); assert.equal(rulesOf(null), null);
});

test("receipts: OpenCode 2's shell runs and edits, of the turn that made them only", async (t) => {
  const h = await harness(t), id = h.finished();
  const shell = (command: string, exit: number) => ({ name: "shell", state: { status: "completed", input: { command }, content: [{ type: "text", text: exit ? "1 failed" : "3 passed" }], metadata: { exit } } });
  const checks = async () => (await h.adapter.report(id)).checks;
  h.db.user(id, "Test it"); h.db.assistant(id, { tools: [shell("npm test", 0)] }); h.db.assistant(id, { text: "Passed." });
  await h.adapter.start();
  assert.deepEqual(await checks(), { tests: { ok: true, runs: 1, failed: 0, label: "npm test" } });
  const at = Date.now() + 10;
  h.db.user(id, "Now break it", { at }); h.db.assistant(id, { at, tools: [shell("npm test", 1), { name: "edit", state: { status: "completed", input: {}, content: [] } }], text: "Broken." });
  assert.deepEqual(await checks(), { tests: { ok: false, runs: 1, failed: 1, label: "npm test", stale: true } });
});

test("models: 1.x's list has names, 2.x's ids alone, and neither starts its service", async (t) => {
  const h = await harness(t, { service: false, readModels: true });
  await h.adapter.start(); await until(() => h.adapter.places()[0]?.models?.length);
  assert.deepEqual(h.adapter.places()[0]!.models, [{ id: "mock/mock-model", name: "mock-model", provider: "mock" }, { id: "mock/org/other", name: "org/other", provider: "mock" }]);
  assert.deepEqual(h.ran(), ["models --standalone"]); assert.ok(!existsSync(h.file));
  // Updated, but not run yet: the database is still 1.x's.
  assert.equal((await listModels(nodeCommand(resolve(import.meta.dirname, "fixtures/opencode/fake-v2.ts")), false)).length, 2);
  assert.deepEqual(parseModels('a/b\n{\n  "id": "b",\n  "name": "Bee",\n  "api": { "url": "x/y" }\n}\na/c/d\n{\n  "name": "Cee"\n}\n'), [{ id: "a/b", name: "Bee", provider: "a" }, { id: "a/c/d", name: "Cee", provider: "a" }]);
  assert.deepEqual(modelRef("a/c/d"), { providerID: "a", id: "c/d" });
});
