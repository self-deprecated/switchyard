#!/usr/bin/env node
// A stand-in for Gemini's API, for the real Antigravity CLI: "ACK <words>" to a prompt, a command that makes a file for one
// with TOUCH=<name>, a refusal for FAIL. Prints its port.
import http from "node:http";
const reply = (...parts) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } });
http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => body += d);
  req.on("end", () => {
    const j = JSON.parse(body || "{}"), last = j.contents?.at(-1)?.parts ?? [], raw = last.map((p) => p.text ?? "").join(" ");
    // A resumed conversation has a notice of Antigravity's after the user's words, so the newest request is looked for.
    const asked = (j.contents ?? []).flatMap((c) => c.parts ?? []).map((p) => /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(p.text ?? "")?.[1]).filter(Boolean);
    const words = asked.at(-1) ?? raw;
    let out;
    if (!(j.tools ?? []).some((t) => t.functionDeclarations?.length)) out = reply({ text: "A title" });
    else if (last.some((p) => p.functionResponse)) out = reply({ text: "ACK RESULT" });
    else if (/FAIL/.test(words)) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { code: 400, message: "no", status: "INVALID_ARGUMENT" } })); }
    else if (/TOUCH=/.test(words)) out = reply({ text: "Working." }, { functionCall: { name: "run_command", args: { CommandLine: `echo made > ${/TOUCH=(\S+)/.exec(words)[1]}`, WaitMsBeforeAsync: 3000, toolSummary: "Make a file" } } });
    else out = reply({ text: `ACK ${words}` });
    const stream = req.url.includes("stream");
    res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
    res.end(stream ? `data: ${JSON.stringify(out)}\n\n` : JSON.stringify(out));
  });
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
