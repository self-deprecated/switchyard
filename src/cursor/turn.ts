// `switchyard grok-turn`: the user's words to a session open in a Grok Build window, sent from a detached process of 10 & 2's
// own. The window shows a turn it didn't start, and the agent's questions in it, but not what needs permission: that's for
// whoever started the turn to answer (measured on 2.0.31; a turn sent without this waited, with nothing to answer in the
// window). So this stays while a turn it started runs, and refuses each: a permission is never given. Words that go into a
// turn of the user's own leave nothing to do, as the window shows all of that one.
import { Hosts, type Held, type Sent } from "./host.ts";

/** What to send, one JSON line on stdin, so the words never show in a process list. */
export type GrokTurn = { home: string; held: Held; id: string; message: string; timeoutMs: number; tools?: string[] };
/** What's said of it on stdout: that the words are going, then what came of it. */
export type GrokSaid = { sending: true } | { said: Sent };

export async function runGrokTurn(input: NodeJS.ReadableStream = process.stdin, out: (o: GrokSaid) => void = (o) => { try { process.stdout.write(JSON.stringify(o) + "\n"); } catch { /* nobody listens anymore */ } }): Promise<number> {
  process.stdout.on("error", () => {});
  let text = "";
  for await (const chunk of input) text += chunk.toString();
  let t: GrokTurn;
  try { t = JSON.parse(text); if (typeof t.held?.socket !== "string" || typeof t.id !== "string" || typeof t.message !== "string") throw new Error("bad turn"); } catch { return 64; }
  const hosts = new Hosts(t.home);
  let minding: Promise<void> | undefined;
  out({ sending: true });
  const { said } = await hosts.send(t.held, t.id, t.message, t.timeoutMs, t.tools, (turnId) => { minding ??= hosts.mind(t.held.socket, t.id, turnId); });
  out({ said });
  await minding;
  return 0;
}
