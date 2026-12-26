// One T3 session for the one-shot calls this process makes close together. T3's CLI is a whole program to start, twice a
// call (0.2-0.6 s each), around a question T3 answers in milliseconds. The session is kept in this module's memory and
// nowhere else, with the scopes it always had (auth.ts), and revoked KEPT_MS after the last call or as the process ends.
// A process killed outright can't revoke it, so it's issued for KEPT_TTL rather than a day.
import { which } from "../command.ts";
import { issueSession, revokeSession, revokeSessionNow, CONNECTOR_SCOPES, type Cli, type T3Session } from "./auth.ts";

/** How long after the last call that used it. */
export const KEPT_MS = 60_000;
const KEPT_TTL = "15m";
/** A call takes one over only with this much left of it: longer than a call that isn't waiting on a very slow link. */
const LEFT_MS = 5 * 60_000;
/** All the time revoking may take as the process ends; T3's CLI needs a quarter of a second, and past it the ttl does it. */
const EXIT_MS = 5000;

type Kept = { key: string; cli: Cli; session: T3Session; users: number; over: boolean; timer?: NodeJS.Timeout };
/** Every session not yet revoked, by its id. */
const held = new Map<string, Kept>();
/** Sessions being issued, which overlapping calls share. */
const issuing = new Map<string, Promise<Kept>>();

const usable = (k: Kept) => !k.over && Date.parse(k.session.expiresAt) - Date.now() > LEFT_MS;

async function end(k: Kept): Promise<void> {
  k.over = true;
  clearTimeout(k.timer);
  await revokeSession(k.cli, k.session.sessionId).catch(() => {});
  held.delete(k.session.sessionId);
}

/** A call is done with it: the last one starts the clock, or ends it at once when it isn't to be used again. */
async function leave(sessionId: string, again: boolean): Promise<void> {
  const k = held.get(sessionId);
  if (!k) return;
  k.users--;
  if (!again) k.over = true;
  if (k.users > 0) return;
  if (!usable(k)) return end(k);
  k.timer = setTimeout(() => void end(k), KEPT_MS);
  k.timer.unref(); // never what keeps the process alive
}

/** Revokes what no call is using, now: for a process about to end anyway (the CLI). */
export const endSessions = async (): Promise<void> => { await Promise.all([...held.values()].filter((k) => !k.users && !k.over).map(end)); };

/** Nothing asynchronous runs any more here, so each is waited for, as each call used to wait for its own. */
function atExit() {
  const until = Date.now() + EXIT_MS;
  for (const k of held.values()) if (until > Date.now()) revokeSessionNow(k.cli, k.session.sessionId, until - Date.now());
}

/** `T3Adapter`'s `auth` for one request. `where`: T3's address and folder, since another T3 is never shown this one's session. */
export function keptAuth(cli: Cli, label: string, where: readonly (string | undefined)[]) {
  // By the file the command is now: a PATH or T3_CLI that changed may lead to another T3's.
  const key = JSON.stringify([which(cli[0]!) ?? cli[0], cli.slice(1), label, where]);
  return {
    async issue(): Promise<T3Session> {
      let k = [...held.values()].find((h) => h.key === key && usable(h));
      const kept = k !== undefined;
      if (!k) {
        let next = issuing.get(key);
        if (!next) {
          next = issueSession({ cli, label, ttl: KEPT_TTL, scopes: CONNECTOR_SCOPES }).then((session) => {
            if (!process.listeners("exit").includes(atExit)) process.on("exit", atExit);
            const made: Kept = { key, cli, session, users: 0, over: false };
            held.set(session.sessionId, made);
            return made;
          }).finally(() => issuing.delete(key));
          issuing.set(key, next);
        }
        k = await next;
      }
      clearTimeout(k.timer);
      k.users++;
      return kept ? { ...k.session, kept } : k.session;
    },
    revoke: (sessionId: string) => leave(sessionId, false),
    release: (sessionId: string) => leave(sessionId, true),
  };
}
