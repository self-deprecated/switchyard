// One request at a time for each ledger. A second ledger opened beside the first would wait for a lock that only the
// first call can release, on this same thread: neither could move until SQLite gave up.

type Waiting = { same: string | null; answer: Promise<any>; go: () => void; fail: (e: Error) => void };
type Line = { stuck: boolean; waiting: Waiting[] };

// On globalThis, so that a second copy of this module (another version, a bundled one) stands in the same lines. The
// name counts the shape above: a copy with another shape must use another name.
const lines: Map<string, Line> = (globalThis as any)[Symbol.for("@self-deprecated/switchyard turns 1")] ??= new Map();

/**
 * How long a call may run before those behind it stop waiting. Nearly every call ends well before. One to a T3 Code
 * that isn't running never does, and Codex's daemon can take minutes to start the first time.
 */
const STUCK_MS = 60_000;
const stuck = () => new Error("database is locked: an earlier request for this agent hasn't finished. This one did nothing.");

/**
 * Runs `call` once every earlier call for `ledger` has ended, however it ended: at once (in this tick) when there's
 * none. `same` names a call that only reads: the same one asked for again before it has begun gets a copy of its
 * answer, so polling a slow agent never piles up. Not across a send (`same` null), which a later list has to see.
 * After `stuckMs` of one call, those waiting fail, and so do new ones until it ends.
 */
export function inTurn<T>(ledger: string, same: string | null, call: (waited: boolean) => Promise<T>, stuckMs = STUCK_MS): Promise<T> {
  const running = lines.get(ledger), line = running ?? { stuck: false, waiting: [] };
  if (line.stuck) return Promise.reject(stuck());
  const asked = line.waiting.slice(line.waiting.findLastIndex((w) => w.same === null) + 1).find((w) => w.same === same);
  if (asked) return asked.answer.then((answer) => structuredClone(answer));
  const mine = { same } as Waiting;
  const turn = running && new Promise<void>((go, fail) => { mine.go = go; mine.fail = fail; });
  if (running) line.waiting.push(mine); else lines.set(ledger, line);
  return mine.answer = (async () => {
    if (turn) await turn;
    const timer = setTimeout(() => { line.stuck = true; for (const w of line.waiting.splice(0)) w.fail(stuck()); }, stuckMs);
    timer.unref();
    try { return await call(!!turn); }
    finally {
      clearTimeout(timer);
      const next = line.waiting.shift();
      // Not straight on: a call that only reads files never lets go of the thread, and a line of them would hold it.
      if (next) setImmediate(next.go); else lines.delete(ledger);
    }
  })();
}
