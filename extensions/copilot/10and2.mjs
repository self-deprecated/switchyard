// 10and2 Copilot extension (installed by `10and2 copilot install`)
/**
 * Lets 10 & 2's connector reach this Copilot (measured on Copilot CLI 1.0.112 and 1.0.129). Copilot starts it in every
 * Copilot it runs, as a child joined to that Copilot's session (`joinSession`), once extensions are on
 * (`"enabledFeatureFlags": { "EXTENSIONS": true }` in its settings.json) and, in newer ones, the user allows it. It listens on a private local socket and keeps a registry file saying where:
 *   <COPILOT_HOME or ~/.copilot>/10and2/<pid>.sock  (on Windows a named pipe, \\.\pipe\10and2-copilot-<random uuid>)
 *   <COPILOT_HOME or ~/.copilot>/10and2/<pid>.json  { sessionId, cwd, pid, status, questions, socket, updatedAt }
 *
 * Wire protocol: newline-delimited JSON, one object per line, both directions (the same as 10 & 2's Pi extension).
 *   → {"type":"user","text":"…","id":"x"}   the user's words: idle, they start a turn; busy, they go into the turn
 *                                            running now (Copilot's "immediate")
 *   ← {"type":"ack","id":"x"}  or  {"type":"error","id":"x","error":"…"}
 *   → {"type":"answer","id":"x","questionId":"…","value":"Beta"}   an answer to the question Copilot is showing
 *   ← {"type":"ack","id":"x"}  or  {"type":"error","id":"x","error":"answered"} when the terminal answered first
 *   ← {"type":"error","id":"x","error":"waiting"} to words while Copilot waits on the user: they'd be kept until after
 *   Words and answers carry `most`, the most access a turn may run with on this computer (0: asks for approval, 2:
 *   approves by itself what it judges safe, 3: full access); ← {…,"error":"exceeds"} when this Copilot runs with more
 * status: "idle" | "busy" | "waiting" (on the user: a question, or with none in `questions`, something only the terminal
 * answers). Permission prompts and plans aren't answerable from here at all, nor an MCP server's form, which can be either.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { joinSession } from "@github/copilot-sdk/extension";

const WINDOWS = process.platform === "win32";
const dir = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"), "10and2");
const regPath = path.join(dir, `${process.pid}.json`);
const sockPath = WINDOWS ? `\\\\.\\pipe\\10and2-copilot-${randomUUID()}` : path.join(dir, `${process.pid}.sock`);

let status = "idle";
/** questionId → { title, options, kind: "elicitation" (its form's `field`, and each option's value) | "input" }. */
const questions = new Map();
/** What else Copilot waits on the user for, by request. */
const others = new Set();

const session = await joinSession({});

function writeRegistry() {
  const entry = {
    sessionId: session.sessionId, cwd: process.cwd(), pid: process.pid, status: questions.size || others.size ? "waiting" : status,
    questions: [...questions].map(([questionId, q]) => ({ questionId, title: q.title, options: q.options })),
    socket: sockPath, updatedAt: new Date().toISOString(),
  };
  const tmp = `${regPath}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 }); fs.renameSync(tmp, regPath); } catch { /* the next change writes it again */ }
}

session.on((event) => {
  const d = event?.data ?? {};
  switch (event?.type) {
    case "user.message": case "assistant.turn_start": if (status !== "busy") { status = "busy"; writeRegistry(); } return;
    case "session.idle": status = "idle"; questions.clear(); others.clear(); writeRegistry(); return;
    case "elicitation.requested": {
      // ask_user's form, when a line of words answers it: one field, taking words or one of the choices it offers
      // (the same rule as copilot/session.ts `formOf`).
      const fields = Object.entries(d.requestedSchema?.properties ?? {}), [field, prop] = fields[0] ?? [];
      if (d.elicitationSource || fields.length !== 1 || (prop?.type ?? "string") !== "string") { others.add(d.requestId); writeRegistry(); return; }
      const offered = (Array.isArray(prop?.enum) ? prop.enum.map((v) => [v, v]) : Array.isArray(prop?.oneOf) ? prop.oneOf.map((o) => [o?.title ?? o?.const, o?.const]) : [])
        .filter(([label, value]) => typeof label === "string" && typeof value === "string");
      questions.set(d.requestId, { title: String(d.message ?? ""), options: offered.map(([label]) => label), kind: "elicitation", field, values: new Map(offered) });
      writeRegistry(); return;
    }
    case "user_input.requested":
      questions.set(d.requestId, { title: String(d.question ?? ""), options: Array.isArray(d.choices) ? d.choices.filter((o) => typeof o === "string") : [], kind: "input" });
      writeRegistry(); return;
    case "exit_plan_mode.requested": others.add(d.requestId); writeRegistry(); return;
    case "elicitation.completed": case "user_input.completed": case "exit_plan_mode.completed":
      if (questions.delete(d.requestId) || others.delete(d.requestId)) writeRegistry(); return;
  }
});

/** Why words or an answer can't go in now. Asked each time: Copilot tells an extension of no permission it asks for. */
async function refusal(m) {
  const { permissions, mode } = session.rpc;
  if (m.type === "user" && (questions.size || others.size || (await permissions.pendingRequests()).items.length)) return "waiting";
  if (typeof m.most !== "number" || m.most >= 3) return null;
  const access = (await permissions.getMode()).mode;
  return (await mode.get()) === "autopilot" || !(access === "manual" || (access === "assisted" && m.most >= 2)) ? "exceeds" : null;
}

async function handle(m) {
  if (m?.type === "user" || m?.type === "answer") { const error = await refusal(m); if (error) return { type: "error", id: m.id, error }; }
  if (m?.type === "user" && typeof m.text === "string") {
    await session.send({ prompt: m.text, ...(status === "busy" ? { mode: "immediate" } : {}) });
    return { type: "ack", id: m.id };
  }
  if (m?.type === "answer" && typeof m.value === "string") {
    const q = questions.get(m.questionId);
    if (!q) return { type: "error", id: m.id, error: "answered" };
    const r = q.kind === "elicitation"
      ? await session.rpc.ui.handlePendingElicitation({ requestId: m.questionId, result: { action: "accept", content: { [q.field]: q.values.get(m.value) ?? m.value } } })
      : await session.rpc.ui.handlePendingUserInput({ requestId: m.questionId, response: { answer: m.value, wasFreeform: !q.options.includes(m.value) } });
    if (r && r.success === false) return { type: "error", id: m.id, error: "answered" };
    questions.delete(m.questionId); writeRegistry();
    return { type: "ack", id: m.id };
  }
  if (m?.type === "abort") {
    if (status === "idle" && !questions.size && !others.size) return { type: "error", id: m.id, error: "idle" };
    if (typeof session.abort !== "function") return { type: "error", id: m.id, error: "unsupported" };
    await session.abort();
    return { type: "ack", id: m.id };
  }
  return { type: "error", id: m?.id, error: "unknown request" };
}

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (!WINDOWS) { try { fs.rmSync(sockPath, { force: true }); } catch { /* none */ } }
const server = net.createServer((conn) => {
  let buf = "";
  conn.on("error", () => {});
  conn.on("data", async (chunk) => {
    buf += chunk.toString();
    if (buf.length > 1024 * 1024) { conn.destroy(); return; }
    for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      let reply;
      try { reply = await handle(m); } catch (e) { reply = { type: "error", id: m?.id, error: String(e?.message ?? e).slice(0, 500) }; }
      try { conn.write(JSON.stringify(reply) + "\n"); } catch { /* gone */ }
    }
  });
});
server.listen(sockPath, () => { if (!WINDOWS) { try { fs.chmodSync(sockPath, 0o600); } catch { /* still private: the folder is 0700 */ } } writeRegistry(); });

const cleanup = () => { try { fs.rmSync(regPath, { force: true }); if (!WINDOWS) fs.rmSync(sockPath, { force: true }); } catch { /* gone */ } };
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { cleanup(); process.exit(0); });
