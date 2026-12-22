import type { Receipt } from "./contract.ts";

export type HeldState = "waiting" | "firing" | "sent" | "not_sent" | "missed" | "cancelled" | "unknown" | "refused";

/**
 * Why, as a short code the brain picks its line by (Fable's 4-G), beside the words in `why`. At its time: `asleep` (this
 * computer saw itself sleep), `unreached` (awake, no link to 10 & 2), `busy` (the thread still on the run it was on at
 * the yes, or its subagents working), `app` (its work system not running here, named in `app`). The checks at firing:
 * `wrote`, `ran`, `asking`, `answered`, `gone`, `settled`, `policy`, `ceiling`, `place`, `refused` (its work system's own refusal).
 * A chain's trigger: `working` (it hadn't finished), `failed`, `stopped`, `asked`, `vanished`. A set's entry: `time`,
 * `full`, `invalid`, `conflict`, `version`.
 */
export type Why = "asleep" | "unreached" | "busy" | "app" | "wrote" | "ran" | "asking" | "answered" | "gone" | "settled" | "org" | "policy" | "ceiling" | "place" | "refused"
  | "working" | "failed" | "stopped" | "asked" | "vanished" | "time" | "full" | "invalid" | "conflict" | "version";


/**
 * What this computer holds, as the view and `set_schedules` report it. `code`, `why` and `app`: on a waiting row, why it
 * hasn't gone yet (past its time); on a sent or missed one, why it didn't go at its time; on a not-sent or refused one,
 * why not. `at`: when it was due (a chain: when its thread finished); `firedAt`: when it was handed to its work system;
 * `receipt`: what that answered (`itemId`, a start's new thread); `after`: the target then, a chain's baseline.
 */
export type Held = {
  id: string;
  state: HeldState;
  code?: Why; why?: string; app?: string;
  at?: string; firedAt?: string; receipt?: Receipt;
  after?: { lastRunAt: string | null; questionId: string | null };
};
