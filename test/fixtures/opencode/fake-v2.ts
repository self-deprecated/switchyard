// The subset of OpenCode 2.6.4's server and history used to start and interrupt a turn.
import { createServer } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { endWith } from "../over.mjs";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const { db, log } = JSON.parse(readFileSync(process.env.FAKE_OPENCODE!, "utf8"));
endWith(dirname(process.env.FAKE_OPENCODE!));
const history = new DatabaseSync(db);
const auth = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
let running = false;
const id = "ses_test";
createServer(async (req, res) => {
  const send = (body: unknown, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); };
  if (req.headers.authorization !== auth) return send({}, 401);
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw && JSON.parse(raw);
  const at = Date.now();
  appendFileSync(log, JSON.stringify({ path: req.url, body }) + "\n");
  if (req.url === "/api/session/active") return send({ data: running ? { [id]: { type: "running" } } : {} });
  if (req.method !== "POST") return send({}, 404);
  if (req.url === "/api/session") {
    history.prepare("INSERT INTO session_v2 VALUES (?, 'p', ?, ?, ?, ?, ?, '2.6.4', NULL, NULL)").run(id, body.location.directory, body.title, body.agent, at, at);
    return send({ data: { id, ...body } });
  }
  if (req.url === `/api/session/${id}/prompt`) {
    running = true;
    const insert = history.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
    insert.run("msg_u", id, "user", 1, at, at, JSON.stringify({ text: body.text }));
    insert.run("msg_a", id, "assistant", 2, at, at, "{}");
    history.prepare("INSERT INTO session_part VALUES (?, 'msg_a', 0, 'text', ?, ?)").run(id, at, JSON.stringify({ text: "partial" }));
    return send({ data: { type: "user", sessionID: id, payload: { text: body.text } } });
  }
  if (req.url === `/api/session/${id}/interrupt`) {
    const interrupted = running;
    running = false;
    history.prepare("UPDATE session_message SET time_updated=?, data=? WHERE id='msg_a'").run(at, JSON.stringify({ time: { completed: at }, finish: "error", error: { type: "aborted" } }));
    return send({ interrupted });
  }
  send({}, 404);
}).listen(port, "127.0.0.1", () => console.log(`server listening on http://127.0.0.1:${port}`));
