import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeCodex } from "./fixtures/codex/fake-daemon.ts";
import { WINDOWS, removeDir } from "./fixtures/platform.ts";
import { request as review } from "../src/index.ts";
import { envelope } from "../src/claude/inbox.ts";

test("review messages identify their source in an open Claude inbox", () => {
  const text = envelope("Make it shorter.", "prompting", undefined, "Slipway");
  assert.match(text, /from-name="Slipway"/);
  assert.doesNotMatch(text, /confirmed|voice assistant/);
});

// FakeCodex exposes a Unix socket. On Windows the adapter needs an installed Codex proxy.
test("a local review uses the same visible session and a durable receipt across invocations", { skip: WINDOWS }, async (t) => {
  const fake = await FakeCodex.start();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fake.home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await fake.stop();
    removeDir(fake.home);
  });
  const dir = join(fake.home, "repo"), file = join(fake.home, "policy.json"), state = join(fake.home, "state");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const visible = fake.thread(dir), hidden = fake.thread(fake.home);
  const policy = { actions: ["follow_up"], projects: [dir], agents: { codex: true } };
  writeFileSync(file, JSON.stringify(policy));
  const list = await review({ version: 1, action: "list", agent: "codex" }, file, state);
  assert.ok("sessions" in list && list.sessions);
  assert.deepEqual(list.sessions.map((i) => i.id), ["codex:" + visible.id]);
  const read = { version: 1, action: "read", agent: "codex", id: "codex:" + visible.id } as const;
  const result = await review(read, file, state);
  assert.ok("report" in result && typeof result.report.text === "string");
  assert.deepEqual(await review({ ...read, id: "codex:" + hidden.id }, file, state), { ok: false, code: "unavailable" });
  const send = { version: 1, action: "send", agent: "codex", id: "codex:" + visible.id, message: "Review\nfeedback", key: "round1" } as const;
  assert.equal((await review({ ...send, id: "codex:" + hidden.id }, file, state)).ok, false);
  await assert.rejects(review({ ...send, id: "claude:" + visible.id }, file, state));
  writeFileSync(file, JSON.stringify({ ...policy, actions: [] }));
  assert.equal((await review(send, file, state)).ok, false);
  assert.equal(fake.count("turn/start"), 0);
  writeFileSync(file, JSON.stringify(policy));
  const held = fake.thread(dir, { status: { type: "idle" } });
  fake.begin(held.id, "Pending operation");
  fake.ask(held.id, "item/commandExecution/requestApproval", { kind: "command", command: "example" });
  const blocked = await review({ ...send, id: "codex:" + held.id, key: "blocked" }, file, state);
  assert.equal(blocked.ok, false);
  assert.equal(fake.answers.length, 0);
  assert.equal((await review(send, file, state)).ok, true);
  assert.equal((await review(send, file, state)).ok, true);
  assert.equal((await review({ ...send, message: "different" }, file, state)).ok, false);
  assert.equal(fake.count("turn/start"), 1);
  assert.equal(fake.last("turn/start").input[0].text, send.message);
  assert.equal(fake.count("turn/steer"), 0);
});

test("a Codex question read by one call is answered by the next, each on a connection of its own", { skip: WINDOWS }, async (t) => {
  const fake = await FakeCodex.start(), previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = fake.home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await fake.stop(); removeDir(fake.home);
  });
  const dir = join(fake.home, "repo"), file = join(fake.home, "policy.json"), state = join(fake.home, "state");
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(file, JSON.stringify({ actions: ["follow_up"], projects: [dir], agents: { codex: true }, answer: true }));
  const { id } = fake.thread(dir, { status: { type: "idle" } }), session = { version: 1, agent: "codex", id: `codex:${id}` } as const;
  fake.begin(id, "Set it up");
  fake.ask(id, "item/tool/requestUserInput", { itemId: "call-1", questions: [{ id: "db", question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }] });
  const read = await review({ ...session, action: "read" }, file, state);
  assert.ok("report" in read && read.report.questionId, JSON.stringify(read));
  assert.deepEqual([read.report.question, read.report.choices], ["Which database? Options: Postgres / SQLite.", ["Postgres", "SQLite"]]);
  const answer = { ...session, action: "answer", questionId: read.report.questionId, message: "SQLite", key: "a1" } as const;
  assert.deepEqual(await review(answer, file, state), { ok: true });
  assert.deepEqual(await review(answer, file, state), { ok: true });
  assert.equal(fake.answers.length, 1);
  assert.match(JSON.stringify(fake.answers[0]), /SQLite/);
  assert.equal(fake.count("turn/start") + fake.count("turn/steer"), 0);
});
