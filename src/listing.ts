// A list of this computer's processes where a command has to make it (macOS's ps and lsof, Windows' tasklist and
// PowerShell): that takes from a moment to seconds, so it's made in the background, one at a time, and shared by whoever
// asks. A read makes do with a recent one, or what's known when none comes. A send's check needs one begun after the check
// itself did (`begin`, `since`), as one already under way may have passed over a terminal opened since. Linux reads /proc
// and has none of this.

/** One that was begun longer ago than this isn't gone by for a send: any command's own limit is up by then. */
const LATE_MS = 15_000;

/** What a send's check asks of a listing. `unsure`: what a refusal says when it didn't come. */
export type Lister = { readonly count: number; begin(): Promise<void>; since(count: number): boolean; readonly unsure: string };

export class Listing<T> implements Lister {
  /** The one begun last of those that have ended; its `rows` are null when it failed. */
  last: { n: number; from: number; at: number; rows: T | null } | null = null;
  /** How many have begun: `count` before a wait, for `since` after it. */
  count = 0;
  readonly unsure: string;
  private running: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private hung = false;
  private readonly make: () => Promise<T | null>;
  private readonly limitMs: number;
  private readonly now: () => number;
  /** `by`: the command, as a refusal names it. `limitMs`: a little over its own limit, for one that can't even be ended. */
  constructor(by: string, make: () => Promise<T | null>, limitMs: number, now: () => number = Date.now) {
    this.make = make; this.limitMs = limitMs; this.now = now;
    this.unsure = `10 & 2 can't tell whether that session is open elsewhere, so it won't send to it: ${by} didn't list what's running on this computer. Try again in a moment. If it keeps happening, ${by} may be blocked here.`;
  }

  private keep(n: number, from: number, rows: T | null) {
    // One made at once meanwhile (`atOnce`) knows more than one begun before it.
    if (!this.last || n > this.last.n) this.last = { n, from, at: this.now(), rows };
  }
  /** Makes one here and now, holding everything up. */
  atOnce(make: () => T | null): T | null { const n = ++this.count; this.keep(n, this.now(), make()); return this.last!.rows; }
  get busy(): boolean { return this.running !== null; }
  /** The one under way, or a new one. While a command that ran past every limit is still there, it fails without another. */
  run(): Promise<void> {
    return this.running ??= (async () => {
      const n = ++this.count, from = this.now();
      let rows: T | null = null, timer: NodeJS.Timeout | undefined;
      if (!this.hung) {
        this.hung = true;
        const made = this.make().catch(() => null).finally(() => { this.hung = false; });
        rows = await Promise.race([made, new Promise<null>((r) => { timer = setTimeout(() => r(null), this.limitMs); })]);
        clearTimeout(timer);
      }
      this.keep(n, from, rows);
    })().finally(() => { this.running = null; });
  }
  /**
   * Before a read: one if it's `due`, or undefined when there's nothing to wait for. After one that failed the next is
   * made behind the read, which has the last answer that worked: it would only wait as long again to learn no more.
   */
  recent(due: () => boolean): Promise<void> | undefined {
    if (!due()) return undefined;
    const failed = this.last?.rows === null, run = this.run();
    return failed ? undefined : run;
  }
  /** One that begins from now on: at once, or as soon as the one under way ends, for all who asked meanwhile. */
  begin(): Promise<void> {
    if (!this.running) return this.run();
    return this.next ??= this.running.then(() => { this.next = null; return this.run(); });
  }
  /** Whether the last one says what runs, was begun after `count` was read, and isn't late. */
  since(count: number): boolean { return !!this.last && this.last.rows !== null && this.last.n > count && this.now() - this.last.from < LATE_MS; }
}

/** What a send is answered when what it was checked against is no longer so. */
export const MOVED = "That session changed while 10 & 2 was checking it. Nothing was sent.";

/** What a send rests on besides what's read as it's decided: the listings it needs, and what changes when someone else goes on with the session. */
export type Rests = { needs: Lister[]; mark: string };

/**
 * What a send's decision rests on, taken as its check begins, with its listings begun from then on. Once `done`, and with
 * nothing awaited between, `refusal` says whether that still holds.
 */
export class Proof {
  readonly done: Promise<unknown>;
  private readonly counts: Map<Lister, number>;
  private readonly mark: string;
  constructor({ needs, mark }: Rests) {
    this.counts = new Map(needs.map((l) => [l, l.count])); this.mark = mark;
    this.done = Promise.all(needs.map((l) => l.begin()));
  }
  /** Against what it rests on now: a listing needed only since then wasn't asked, so the session has changed. */
  refusal({ needs, mark }: Rests): string | null {
    if (mark !== this.mark || needs.some((l) => !this.counts.has(l))) return MOVED;
    return needs.find((l) => !l.since(this.counts.get(l)!))?.unsure ?? null;
  }
}

/** An adapter's side of the waiting (`Waits`). */
type Waiting<A> = {
  /** Before a read: makes the listings the next scan will ask, or undefined when none is due. Always so on Linux. */
  ready(): Promise<unknown> | undefined;
  rests(action: A): Rests;
  /** Why `action` can't go, read and decided at once, `unproven` last. */
  preflight(action: A, proof: Proof | null): string | null;
  /** Loaded, and not closing. */
  up(): boolean;
  /** This computer's limits, which an organization can change at any time. */
  policy(): object;
};
/** How an adapter keeps its reads from stopping everything for a listing, and its sends from resting on an old one. */
export class Waits<A> {
  private readonly of: Waiting<A>;
  constructor(of: Waiting<A>) { this.of = of; }
  /** A scan by timer or event, once `ready`: it finds the listing made, and stays in one piece. One that fails says so itself. */
  soon(scan: () => void): void {
    let wait: Promise<unknown> | undefined;
    try { wait = this.of.ready(); } catch { /* the scan meets it too */ }
    if (!wait) return scan();
    void wait.then(() => { if (this.of.up()) scan(); });
  }
  /**
   * `preflight`, once what it rests on has been listed. When the session changed during the wait it's tried once more, as
   * the listing may be from before that. `limits`: as they were when the action was allowed, if they mustn't have changed.
   */
  async checked(action: A, limits?: string): Promise<{ why: string | null; proof: Proof | null }> {
    for (let again = false; ; again = true) {
      let proof: Proof | null = null;
      if (this.of.up()) {
        const rests = this.of.rests(action), begun = new Proof(rests), wait = this.of.ready();
        // On Linux there's never a wait, nor anything to prove: `preflight` reads it all itself.
        if (rests.needs.length || wait) { proof = begun; await Promise.all([begun.done, wait]); }
      }
      const why = this.of.preflight(action, proof) ?? (limits !== undefined && limits !== this.limits() ? MOVED : null);
      if (why !== MOVED || again) return { why, proof };
    }
  }
  limits(): string { return JSON.stringify(this.of.policy()); }
  /** Why what a send rests on doesn't hold: it needs a listing, and has none begun since its check began that worked. */
  unproven(action: A, proof: Proof | null): string | null {
    const rests = this.of.rests(action);
    return proof ? proof.refusal(rests) : rests.needs.length ? MOVED : null;
  }
}
