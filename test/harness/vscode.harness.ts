// The real VS Code through the adapter, with a fake model registered as the user's own endpoint, so no GitHub account:
// `npm run test:harness`, with VS Code's user data folder (one made for this, its window or `code agent host` running) in
// SWITCHYARD_VSCODE_DATA. Skipped without it: it must never be the user's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VSCodeAdapter } from "../../src/vscode/adapter.ts";
import { entryDirs, Host, readEntries, ROOT } from "../../src/vscode/host.ts";
import type { Action, LaunchProfile } from "../../src/contract.ts";

const data = process.env.SWITCHYARD_VSCODE_DATA;
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
}

test("Copilot in VS Code: start, follow up, steer, answer, permission, stop, checks, fork, worktree", { skip: data ? false : "SWITCHYARD_VSCODE_DATA isn't set", timeout: 120_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vscode-harness-"))), cwd = join(root, "project"), dirs = entryDirs([data!]);
  mkdirSync(cwd); execFileSync("git", ["init", "-q", cwd]);
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "start"]);
  const model = spawn(process.execPath, [resolve(import.meta.dirname, "..", "fixtures", "mock-model.mjs"), "0"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => model.kill());
  const port = await new Promise<string>((r) => model.stdout.once("data", (b) => r(String(b).trim())));
  const [entry] = readEntries(dirs);
  assert.ok(entry, "VS Code isn't running on that folder");
  t.diagnostic(`${entry.type} host, by ${entry.endpoint.type}`);
  // The window's part: its user's own model endpoint, kept while this connection is.
  const window = await Host.connect(entry, { name: "harness", version: "1" });
  t.after(() => window.close());
  assert.deepEqual(await window.dispatch(ROOT, { type: "root/modelSourceRegisterRequested", modelSourceId: "vscode.byok/copilotcli/harness/harness", provider: "copilotcli", displayName: "Harness",
    registration: { format: "code.visualstudio.com/byok-endpoints@1", definition: { requiresCredential: false, models: [{ id: "mock", name: "Mock", endpoint: { type: "openai", baseUrl: `http://127.0.0.1:${port}/v1` }, toolCalling: true, maxInputTokens: 100_000, maxOutputTokens: 8000 }] } } }), { ok: true });

  const adapter = new VSCodeAdapter({ dirs, db: join(root, "vscode.db"), log: (m) => t.diagnostic(m), policy: { brain: "wss://unused.invalid", projects: [cwd], registeredProjects: [cwd], actions: ["follow_up", "start_work", "stop"], maxRuntimeMode: "full-access",
    claude: false, t3: false, codex: false, opencode: false, pi: false, vscode: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" } });
  t.after(() => adapter.close());
  await adapter.start();
  await until("the model", () => (adapter.places()[0]?.models ?? []).some((m) => m.name === "Mock"));
  const mock = adapter.places()[0]!.models!.find((m) => m.name === "Mock")!.id;
  let n = 0;
  const start = async (message: string, profile: Partial<LaunchProfile> = {}) => {
    const r = await adapter.execute({ kind: "start_work", placeId: adapter.places()[0]!.id, title: `Harness ${n}`, message, model: mock, profile: { name: "Build", workspace: "root", runtimeMode: "approval-required", interactionMode: "default", ...profile } }, `s${n++}`);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.ok ? r.itemId! : "";
  };
  const say = async (itemId: string, message: string) => assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId, message } as Action, `f${n++}`), { ok: true });
  const item = async (id: string) => (await adapter.list()).find((i) => i.id === id);
  const reads = (id: string, text: string | RegExp) => until(`"${text}"`, async () => !!(await item(id)) && (typeof text === "string" ? (await adapter.report(id)).text === text : text.test((await adapter.report(id)).text)));

  const id = await start("Hello there");
  await reads(id, "ACK Hello there");
  assert.equal((await item(id))?.title, "Harness 0"); assert.equal((await item(id))?.group, "project");
  await say(id, "And again"); await reads(id, "ACK And again");
  assert.equal((await adapter.replies(id)).length, 2);

  await say(id, "SLOW3 one two three four five");
  await until("it to run", async () => (await item(id))?.status === "running");
  await say(id, "Steered words"); await reads(id, "ACK Steered words");

  await say(id, "CPASKQ now");
  await until("its question", async () => (await item(id))?.questionKind === "input");
  assert.equal((await adapter.report(id)).question, "Which one? Options: Alpha / Beta.");
  await say(id, "Beta"); await reads(id, /ACK RESULT[\s\S]*Beta/);

  await say(id, "RUNCMD[git push origin nowhere]");
  await until("the permission", async () => (await item(id))?.questionKind === "approval");
  assert.match(await adapter.check({ kind: "follow_up", itemId: id, message: "yes" }) ?? "", /Answer it there/);
  assert.deepEqual(await adapter.execute({ kind: "stop", itemId: id }, "stop"), { ok: true });
  await until("it to stop", async () => (await item(id))?.status === "cancelled");

  const full = await start("TOUCH=made please", { runtimeMode: "full-access" });
  await reads(full, /ACK RESULT/);
  assert.ok(existsSync(join(cwd, "made")));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "exit 3" } }));
  await say(full, "RUNCMD[npm test]");
  await until("its tests to have failed", async () => (await adapter.report(full)).checks?.tests?.ok === false);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
  await say(full, "Now RUNCMD[npm test]");
  await until("its tests to have passed", async () => (await adapter.report(full)).checks?.tests?.ok === true);
  await until("what the user wrote", () => adapter.personWrites(full).length === 3);

  // A fork of it, as its window makes one: a session of its own here.
  const fork = randomUUID(), of = (await window.request("listSessions", { channel: ROOT })).items.find((s: any) => s.resource === `ahp-session:/${full}`);
  const turns = (await window.request("subscribe", { channel: of.defaultChat, view: { turns: 1 } })).snapshot.state.turns;
  const chat = { channel: of.resource, chat: `ahp-chat:/${fork}`, title: "Forked" };
  // 1.151.1 itself can't fork one that's on a user's own model ("no longer registered"; 1.152 can): an added chat then.
  await window.request("createChat", { ...chat, source: { kind: "fork", chat: of.defaultChat, turnId: turns.at(-1).id } }).catch((e) => { t.diagnostic(`no fork: ${e.message}`); return window.request("createChat", { ...chat, initialMessage: { text: "Added", origin: { kind: "user" }, model: { id: mock } } }); });
  await until("the fork", async () => (await item(fork))?.title === "Forked");
  await say(fork, "Only here"); await reads(fork, "ACK Only here");
  assert.match((await adapter.report(full)).text, /ACK RESULT/);
  const tree = await start("In a worktree", { workspace: "worktree" });
  await reads(tree, "ACK In a worktree");
  assert.equal((await item(tree))?.group, "project");
  assert.equal(readdirSync(`${cwd}.worktrees`).length, 1);
  assert.equal(adapter.places().length, 1, "the worktree isn't a project of its own");
});
