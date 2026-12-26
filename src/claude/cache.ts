import { homedir } from "node:os";
import { SessionCache, type State } from "../cache.ts";
import type { OwnChecks } from "../checks.ts";
import { Transcript } from "./transcript.ts";

/** Raise it when what a row holds, or how a record is read, changes without a new package version. */
const FORMAT = 3;
/** The `checks` and the home folder decide how records are read. */
const how = (own: OwnChecks) => [FORMAT, own, homedir()];

/** What each of Claude Code's transcripts was parsed to (src/cache.ts). */
export class Cache extends SessionCache<Transcript> {
  private readonly head: number;
  /** `head`: how much of a transcript decides whether it's listed at all (adapter.ts `HEAD_BYTES`). */
  constructor(path: string, head: number) { super(path); this.head = head; }
  protected decided(state: State, size: number): boolean { return !!state.head || size < this.head; }
  protected settled(t: Transcript): boolean { return !!t.head; }
  protected ready(t: Transcript): void {
    if (t.offset < this.head || t.head) return;
    // It grew that long while this process read it. The next one judges it on that much, as if reading it anew.
    const { cwd, t3, entrypoint } = t.start(this.head);
    t.head = { cwd, t3, entrypoint };
  }
  load(path: string, log?: (s: string) => void, own: OwnChecks = {}): Transcript | null {
    return this.restored(path, how(own), (state, fd) => Transcript.restore(path, state, fd, log, own));
  }
  save(t: Transcript, out: () => boolean, all = false): void { this.keep(t, how(t.own), out, all); }
}
