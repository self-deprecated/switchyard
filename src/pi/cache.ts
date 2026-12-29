import { SessionCache } from "../cache.ts";
import type { OwnChecks } from "../checks.ts";
import { PiSession } from "./session.ts";

/** Raise it when what a row holds, or how an entry is read, changes without a new package version. */
const FORMAT = 3;

/** What each of Pi's session files was parsed to (src/cache.ts). */
export class PiCache extends SessionCache<PiSession> {
  private readonly own: OwnChecks;
  /** `own`: the policy's own checks, which decide how commands are read. */
  constructor(path: string, own: OwnChecks = {}) { super(path); this.own = own; }
  /** A session is left out on its header, which an appended file keeps. */
  protected settled(): boolean { return true; }
  /** `header`: whether that's all that's wanted of session `id`, for a call about another one. */
  load(path: string, header: (id: string | null) => boolean): PiSession | null {
    return this.restored(path, [FORMAT, this.own], (state, fd) => PiSession.restore(path, state, fd, header(state.id), this.own));
  }
  save(t: PiSession, out: () => boolean, all = false): void { this.keep(t, [FORMAT, this.own], out, all); }
}
