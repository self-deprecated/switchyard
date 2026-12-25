// The real Antigravity CLI through the adapter, against a fake model, in a home of its own with no Google account:
// `npm run test:harness` (skipped without `agy`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AcpAdapter } from "../../src/acp/adapter.ts";
import { AcpClient } from "../../src/acp/rpc.ts";
import { AntigravitySource } from "../../src/antigravity/source.ts";
import { which } from "../../src/command.ts";
import type { Action, LaunchProfile } from "../../src/contract.ts";

const fixtures = resolve(import.meta.dirname, "..", "fixtures");
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await test()) return;
  throw new Error(`timed out waiting for ${what}`);
}

test("Antigravity CLI: start, continue, permissions, failure, and an open conversation refused", { skip: which("agy") ? false : "agy isn't installed", timeout: 120_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-harness-"))), cwd = join(root, "project");
  mkdirSync(cwd); execFileSync("git", ["init", "-q", cwd]);
  const model = spawn(process.execPath, [join(fixtures, "antigravity", "model.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => model.kill());
  const port = await new Promise<string>((r) => model.stdout.once("data", (b) => r(String(b).trim())));
  // No session bus: a signed-in agy keeps its Google account in the keyring, which this must never reach.
  Object.assign(process.env, { HOME: root, GEMINI_API_KEY: "mock", GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" });
  const signIn = new AcpClient(["agy", "acp"], cwd, process.env);
  await signIn.initialize();
  await signIn.request("authenticate", { methodId: "gemini-api-key" });
  await signIn.kill();

  const adapter = new AcpAdapter({ source: new AntigravitySource(), db: join(root, "agy.db"), stateDir: join(root, "state"), log: (m) => t.diagnostic(m),
    entryScript: join(fixtures, "acp", "turn.ts"), policy: { brain: "wss://unused.invalid", projects: [cwd], registeredProjects: [cwd], actions: ["follow_up", "start_work", "stop"], maxRuntimeMode: "full-access",
      claude: false, t3: false, codex: false, opencode: false, pi: false, antigravity: true, steer: true, answer: true, limits: {}, worktreeBase: "HEAD" } as any });
  t.after(() => adapter.close());
  await adapter.start();
  const start = async (key: string, message: string, profile: Partial<LaunchProfile> = {}, model?: string) => {
    const r = await adapter.execute({ kind: "start_work", placeId: adapter.places()[0]!.id, message, profile: { name: "Build", workspace: "root", runtimeMode: "approval-required", interactionMode: "default", ...profile }, ...(model ? { model } : {}) }, key);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.ok ? r.itemId! : "";
  };
  const free = (id: string) => until("its run to end", async () => (await adapter.check({ kind: "follow_up", itemId: id, message: "x" } as Action)) === null);
  const status = async (id: string) => (await adapter.list()).find((i) => i.id === id)?.status;

  const id = await start("k1", "Hello there");
  await until("its reply", async () => (await adapter.report(id)).text === "ACK Hello there");
  await free(id);
  assert.deepEqual(await adapter.execute({ kind: "follow_up", itemId: id, message: "/and again" }, "k2"), { ok: true });
  await until("the second reply", async () => (await adapter.report(id)).text === "ACK /and again");
  await free(id);

  const refused = await start("k3", "TOUCH=refused");
  await until("the refusal", async () => await status(refused) === "cancelled");
  assert.ok(!existsSync(join(cwd, "refused")));
  const full = await start("k4", "TOUCH=made", { runtimeMode: "full-access" });
  await until("its tool to run", async () => (await adapter.report(full)).text === "ACK RESULT");
  assert.ok(existsSync(join(cwd, "made")));
  const failed = await start("k5", "FAIL now");
  await until("the failure", async () => await status(failed) === "failed");

  await until("its models", () => (adapter.places()[0]?.models ?? []).length > 1);
  const other = adapter.places()[0]!.models![1]!;
  const chosen = await start("k6", "Chosen model", {}, other.id);
  await until("its reply", async () => (await adapter.report(chosen)).text === "ACK Chosen model");

  // An editor has it open.
  const editor = new AcpClient(["agy", "acp"], cwd, process.env);
  t.after(() => editor.kill());
  await editor.initialize(); await editor.session(cwd, id);
  const why = async () => await adapter.check({ kind: "follow_up", itemId: id, message: "x" } as Action);
  await until("it to be seen open", async () => /open in Antigravity/.test(await why() ?? ""), 15_000);
  await editor.kill();
  await until("it to be free again", async () => await why() === null, 15_000);
});
