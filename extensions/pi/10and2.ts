// 10and2 Pi extension (installed by `10and2 pi install`)
/**
 * Lets 10 & 2's connector see and reach this Pi (measured on Pi 1.5.1). Inside every interactive (TUI) or RPC Pi
 * process it listens on a private local socket and keeps a registry file saying where:
 *   <agentDir>/10and2/<sessionId>.sock  (on Windows a named pipe, \\.\pipe\10and2-pi-<random uuid>, new each time)
 *   <agentDir>/10and2/<sessionId>.json  { sessionId, sessionFile, cwd, name, pid, mode, status, prompt, questions, socket, piVersion, updatedAt }
 * Print and JSON runs belong to whoever started them, so they get neither.
 *
 * Wire protocol: newline-delimited JSON, one object per line, both directions.
 *   → {"type":"user","text":"…","id":"x","deliverAs":"steer"|"followUp"}   the user's words, as if typed
 *       idle: starts a turn; busy: "steer" (default) lands after the current model response and its tool calls,
 *       "followUp" once the agent has nothing left to do
 *   ← {"type":"ack","id":"x","delivered":"prompt"|"steer"|"followUp"}  or  {"type":"error","id":"x","error":"…"}
 *   → {"type":"status"}       ← {"type":"status", …registry}
 *   → {"type":"subscribe"}    keeps the connection; pushes {"type":"status",…} on every change,
 *       {"type":"settled","aborted","stopReason","text","errorMessage"?}, {"type":"question","questionId","title","options"},
 *       {"type":"question_closed","questionId"}
 *   → {"type":"answer","questionId":"…","value":"SQLite"}   ← {"type":"ack","delivered":"answer"}  (first answer wins)
 * In a headless run of 10 & 2's own that names a limit ($TENANDTWO_PI_LIMIT), it also stops the tools that go past it.
 * status: "idle" | "busy" | "waiting" (Pi is blocked on any extension's dialog; `prompt` says which, and since when).
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { getAgentDir, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Status = "idle" | "busy" | "waiting";
type Question = { title: string; options: string[]; answer: (value: string) => void };

// Node's local sockets on Windows are named pipes. A pipe isn't a file: it can't be chmod-ed, removed or checked for
// without connecting to it, and it goes when its Pi does. Its default security lets other accounts only read it, which
// gets them nothing here; its random name can't be taken first by one of them.
const WINDOWS = process.platform === "win32";
const PIPE = /^\\\\\.\\pipe\\10and2-pi-[0-9a-f-]{36}$/i;

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

// The file in `cwd` a tool may change, by its real path, or null: not one outside it, by a link either, one with another
// name elsewhere, nor one that Git or Pi would run something from. Paths Pi may read in its own way (~, @, spaces that
// aren't plain ones) are left out rather than guessed at.
function ownFile(cwd: string, given: unknown): string | null {
	if (typeof given !== "string" || !given || /^[~@]|^file:|[\u00a0\u2000-\u200a\u202f\u205f\u3000]/i.test(given)) return null;
	try {
		const root = fs.realpathSync.native(cwd), missing: string[] = [];
		let at = path.resolve(cwd, given);
		while (!fs.lstatSync(at, { throwIfNoEntry: false })) {
			missing.unshift(path.basename(at));
			at = path.dirname(at);
		}
		// Nothing goes under a file. Windows says only that such a path isn't there.
		if (missing.length && !fs.statSync(at).isDirectory()) return null;
		const file = path.join(fs.realpathSync.native(at), ...missing), parts = path.relative(root, file).split(path.sep);
		if (path.isAbsolute(parts.join(path.sep)) || !parts[0] || parts[0] === "..") return null;
		// Windows has other names for a file: a stream (`a:b`), a short name (`GIT~1`), dots and spaces at the end.
		if (parts.some((p) => /^\.(?:git|pi|agents)$/i.test(p) || (WINDOWS && /[:~]|[. ]$/.test(p)))) return null;
		const there = fs.statSync(file, { throwIfNoEntry: false });
		return there && (!there.isFile() || there.nlink > 1) ? null : file;
	} catch {
		return null;
	}
}

/**
 * Holds a run to `limit`: Pi's own tools that read, and unless each edit needs approval, its own that edit, in the folder.
 * Any other call is refused, since nobody is there to approve it. Not `--tools`: Pi writes a shorter tool list into the
 * session, which then stays without them when the user opens it again (measured on 1.11.0). The approach is T3 Code's.
 */
function holdTo(pi: ExtensionAPI, limit: string) {
	pi.on("tool_call", (event, c) => {
		const own = pi.getAllTools().some((t) => t.name === event.toolName && t.sourceInfo?.source === "builtin");
		if (own && ["read", "grep", "find", "ls"].includes(event.toolName)) return;
		if (own && limit !== "approval-required" && ["edit", "write"].includes(event.toolName)) {
			const input = event.input as { path?: unknown }, file = ownFile(c.cwd, input.path);
			if (file) {
				input.path = file;
				return;
			}
		}
		return { block: true, reason: "This computer's settings don't allow that in a session 10 & 2 runs. The user can do it in Pi, or allow more in those settings." };
	});
	// How the runner knows, before it sends anything (src/pi/turn.ts).
	pi.registerCommand(`10and2-limit-${limit}`, { description: "10 & 2: what this run may do", handler: async () => {} });
}

export default function (pi: ExtensionAPI) {
	if (process.env.TENANDTWO_PI_LIMIT) holdTo(pi, process.env.TENANDTWO_PI_LIMIT);
	let server: net.Server | undefined;
	let ctx: ExtensionContext | undefined;
	let status: Status = "idle";
	// The dialog Pi is blocked on, any extension's.
	let prompt: { kind: string; title: string | null; since: string } | undefined;
	let sockPath = "";
	let regPath = "";
	const subscribers = new Set<net.Socket>();
	// Questions the connector can answer while this Pi shows the same question; whichever answer comes first wins.
	const questions = new Map<string, Question>();

	const dir = () => path.join(getAgentDir(), "10and2");

	function snapshot() {
		const sm = ctx?.sessionManager;
		return {
			sessionId: sm?.getSessionId(),
			sessionFile: sm?.getSessionFile() ?? null,
			cwd: sm?.getCwd() ?? ctx?.cwd,
			name: sm?.getSessionName() ?? null,
			pid: process.pid,
			mode: ctx?.mode,
			status,
			prompt: prompt ?? null,
			questions: [...questions].map(([questionId, q]) => ({ questionId, title: q.title, options: q.options })),
			socket: sockPath,
			piVersion: VERSION,
			updatedAt: new Date().toISOString(),
		};
	}

	function writeRegistry() {
		if (!regPath) return;
		const tmp = `${regPath}.${process.pid}.tmp`;
		try {
			const text = JSON.stringify(snapshot()) + "\n";
			fs.writeFileSync(tmp, text, { mode: 0o600 });
			replace(tmp, regPath, text);
		} catch {
			// The registry is a convenience for the connector; Pi carries on without it.
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				// A leftover temporary file is harmless.
			}
		}
	}

	// Windows won't replace a file another program (antivirus, the search indexer) briefly has open: it's tried again
	// for about a tenth of a second, then written in place. The connector reads a half-written entry again on its next
	// scan, where a stale one would mislead it.
	function replace(from: string, to: string, text: string) {
		for (let attempt = 0; ; attempt++) {
			try {
				return fs.renameSync(from, to);
			} catch (e) {
				const code = (e as NodeJS.ErrnoException).code ?? "";
				if (!WINDOWS || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw e;
				if (attempt >= 4) {
					fs.rmSync(from, { force: true });
					return fs.writeFileSync(to, text, { mode: 0o600 });
				}
				try {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
				} catch {
					// No blocking wait here: try again at once.
				}
			}
		}
	}

	function broadcast(obj: unknown) {
		const line = JSON.stringify(obj) + "\n";
		for (const s of subscribers) s.write(line);
	}

	function changed() {
		writeRegistry();
		broadcast({ type: "status", ...snapshot() });
	}

	function setStatus(next: Status) {
		if (next === status) return;
		status = next;
		changed();
	}

	function handle(sock: net.Socket, msg: any) {
		const reply = (o: object) => sock.write(JSON.stringify({ id: msg?.id, ...o }) + "\n");
		if (msg?.type === "status") return reply({ type: "status", ...snapshot() });
		if (msg?.type === "subscribe") {
			subscribers.add(sock);
			return reply({ type: "status", ...snapshot() });
		}
		if (msg?.type === "user") {
			const text = typeof msg.text === "string" ? msg.text.trim() : "";
			if (!text) return reply({ type: "error", error: "empty text" });
			if (!ctx) return reply({ type: "error", error: "no session" });
			const idle = ctx.isIdle();
			const deliverAs = msg.deliverAs === "followUp" ? "followUp" : "steer";
			try {
				// deliverAs is ignored when idle (the message starts a turn) and required while streaming. Words starting
				// with "/" stay words: extension commands and prompt templates aren't expanded.
				pi.sendUserMessage(text, { deliverAs });
			} catch (e) {
				return reply({ type: "error", error: String((e as Error)?.message ?? e) });
			}
			return reply({ type: "ack", delivered: idle ? "prompt" : deliverAs });
		}
		if (msg?.type === "answer") {
			const q = questions.get(msg.questionId);
			if (!q) return reply({ type: "error", error: "no such question" });
			q.answer(String(msg.value));
			return reply({ type: "ack", delivered: "answer" });
		}
		if (msg?.type === "abort") {
			if (!ctx) return reply({ type: "error", error: "no session" });
			if (ctx.isIdle()) return reply({ type: "error", error: "idle" });
			try {
				ctx.abort();
			} catch (e) {
				return reply({ type: "error", error: String((e as Error)?.message ?? e) });
			}
			return reply({ type: "ack", delivered: "abort" });
		}
		reply({ type: "error", error: `unknown type ${msg?.type}` });
	}

	/**
	 * Asks the user something the connector can answer too: this Pi shows it as a picker meanwhile, and the first answer
	 * wins (the other side's is dismissed). A headless run of Driver's own has nobody at its picker, so only the connector
	 * answers there.
	 */
	async function ask(c: ExtensionContext, title: string, options: string[]): Promise<{ value?: string; via: string }> {
		const questionId = Math.random().toString(36).slice(2, 10);
		const dismiss = new AbortController();
		let remote: string | undefined;
		const remoteAnswer = new Promise<void>((resolve) => {
			questions.set(questionId, {
				title,
				options,
				answer: (v) => {
					remote = v;
					dismiss.abort();
					resolve();
				},
			});
		});
		changed();
		broadcast({ type: "question", questionId, title, options });
		try {
			const local = c.hasUI && process.env.TENANDTWO_PI_HEADLESS !== "1"
				? c.ui.select(title, options, { signal: dismiss.signal })
				: remoteAnswer.then(() => undefined);
			const value = await local;
			if (remote !== undefined) return { value: remote, via: "connector" };
			return { value, via: "local" };
		} finally {
			questions.delete(questionId);
			changed();
			broadcast({ type: "question_closed", questionId });
		}
	}

	// Test only: a model can't be made to ask in tests, so this command takes the path an ask tool would.
	if (process.env.TENANDTWO_PI_TEST === "1") {
		pi.registerCommand("tt-ask", {
			description: "10 & 2 test: ask a question 10 & 2 can answer",
			handler: async (args, c) => {
				const r = await ask(c, args || "Which database?", ["Postgres", "SQLite", "Skip"]);
				pi.appendEntry("tenandtwo-answer", r);
				c.ui.notify(`Answer: ${r.value ?? "none"} (${r.via === "connector" ? "from 10 & 2" : "here"})`, "info");
			},
		});
	}

	function listen(p: string): Promise<boolean> {
		return new Promise((resolve) => {
			const srv = net.createServer((sock) => {
				let buf = "";
				sock.setEncoding("utf8");
				sock.on("data", (chunk) => {
					buf += chunk;
					if (buf.length > 1024 * 1024) return sock.destroy();
					let i: number;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i).trim();
						buf = buf.slice(i + 1);
						if (!line) continue;
						let msg: unknown;
						try {
							msg = JSON.parse(line);
						} catch {
							sock.write(JSON.stringify({ type: "error", error: "bad json" }) + "\n");
							continue;
						}
						handle(sock, msg);
					}
				});
				sock.on("close", () => subscribers.delete(sock));
				sock.on("error", () => subscribers.delete(sock));
			});
			srv.once("error", () => resolve(false));
			srv.listen(p, () => {
				try {
					if (!WINDOWS) fs.chmodSync(p, 0o600);
				} catch {
					srv.close();
					return resolve(false);
				}
				server = srv;
				resolve(true);
			});
		});
	}

	// A socket file left by a crashed Pi refuses connections, and a gone Pi's pipe isn't there; a live owner accepts them.
	// One that's there but doesn't answer within a second (a pipe whose every instance is busy waits up to 30 s) is
	// still someone's.
	function ownerAlive(p: string): Promise<boolean> {
		return new Promise((resolve) => {
			const c = net.connect(p);
			const done = (owned: boolean) => {
				clearTimeout(timer);
				c.destroy();
				resolve(owned);
			};
			const timer = setTimeout(() => done(true), 1000);
			c.once("connect", () => done(true));
			c.once("error", () => done(false));
		});
	}

	// Whether another Pi has this session open: on Windows its registry entry says where its pipe is, and it counts
	// while its process is alive and the pipe answers; elsewhere its socket file answers. A socket file nobody answers
	// on is removed.
	async function openElsewhere(): Promise<boolean> {
		if (!WINDOWS) {
			if (!fs.existsSync(sockPath)) return false;
			if (await ownerAlive(sockPath)) return true;
			fs.rmSync(sockPath, { force: true });
			return false;
		}
		let entry: any;
		try {
			entry = JSON.parse(fs.readFileSync(regPath, "utf8"));
		} catch {
			return false;
		}
		if (!Number.isInteger(entry?.pid) || !alive(entry.pid)) return false;
		return typeof entry.socket === "string" && PIPE.test(entry.socket) && (await ownerAlive(entry.socket));
	}

	function registeredHere(): boolean {
		try {
			return JSON.parse(fs.readFileSync(regPath, "utf8")).pid === process.pid;
		} catch {
			return false;
		}
	}

	// Takes this Pi's files away: its entry, then its socket's file, which closing the server removes. All of it at once and
	// in that order, so another Pi that opens the session from then on keeps its own.
	function forget(closed?: () => void) {
		process.off("exit", exiting);
		try {
			if (regPath) fs.rmSync(regPath, { force: true });
		} catch {
			// The connector leaves it out while no process has this pid.
		}
		sockPath = regPath = "";
		if (server) server.close(closed);
		else closed?.();
		server = undefined;
	}
	// Pi exits with no `session_shutdown` when it writes to a terminal that's gone.
	const exiting = () => forget();

	pi.on("session_start", async (_event, c) => {
		if (c.mode !== "tui" && c.mode !== "rpc") return;
		ctx = c;
		status = c.isIdle() ? "idle" : "busy";
		const id = c.sessionManager.getSessionId();
		sockPath = WINDOWS ? `\\\\.\\pipe\\10and2-pi-${randomUUID()}` : path.join(dir(), `${id}.sock`);
		regPath = path.join(dir(), `${id}.json`);
		try {
			fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
			if (await openElsewhere()) {
				// Another Pi has this session open and stays the one Driver talks to. Both would write to the same
				// file and split it into branches, so the user hears about it. Not when it's this Pi, with the extension
				// loaded twice (its file, and a package or a headless run's own).
				if (c.hasUI && !registeredHere()) c.ui.notify("This session is already open in another Pi. Close one of them, or your messages will end up on separate branches.", "warning");
				sockPath = regPath = "";
				ctx = undefined;
				return;
			}
		} catch {
			sockPath = regPath = "";
			ctx = undefined;
			return;
		}
		if (!(await listen(sockPath))) {
			sockPath = regPath = "";
			ctx = undefined;
			return;
		}
		process.once("exit", exiting);
		writeRegistry();
	});

	pi.on("agent_start", () => setStatus("busy"));
	pi.on("ui_prompt_start", (event) => {
		prompt = { kind: event.kind, title: event.title ?? null, since: new Date().toISOString() };
		status = "waiting";
		changed();
	});
	pi.on("ui_prompt_end", () => {
		prompt = undefined;
		status = ctx?.isIdle() ? "idle" : "busy";
		changed();
	});
	pi.on("session_info_changed", () => changed());
	pi.on("agent_settled", (event) => {
		const last = [...(ctx?.sessionManager.getBranch() ?? [])]
			.reverse()
			.find((e: any) => e.type === "message" && e.message?.role === "assistant") as any;
		const m = last?.message;
		const text = Array.isArray(m?.content)
			? m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("")
			: "";
		setStatus("idle");
		broadcast({ type: "settled", aborted: event.aborted ?? false, stopReason: m?.stopReason, errorMessage: m?.errorMessage, text });
	});

	pi.on("session_shutdown", async () => {
		for (const s of subscribers) s.destroy();
		subscribers.clear();
		await new Promise<void>((r) => forget(r));
		ctx = undefined;
	});
}
