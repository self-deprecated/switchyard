// Best effort at the outbound boundary: keep prose useful without sending common credential shapes.
/** A word matched in any case, letter by letter ("key" is `[kK][eE][yY]`), so a name's ending is read however it's cased. */
const anyCase = (w: string) => w.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
/**
 * What a secret's name ends in, in any case and after any name (`PGPASSWORD`, `db_password`, `TF_VAR_db_password`,
 * `dbPassword`, `apiKey`, npm's `_authToken`: the skeptic's should and both reviews' nits on fix5); a key only when the
 * name says it's a secret's, so `S3_BUCKET_KEY` and `ENV_KEY` are shown.
 */
const SECRET_END = ["password", "passwd", "secret", "token", "api[-_]?key", "secret[-_]?key", "access[-_]?key", "private[-_]?key"];
/** Hyphens too, as a header's or a flag's name has them (`X-Api-Key`, `--api-key`). */
const SECRET_NAME = `[A-Za-z0-9_-]*(?:${SECRET_END.map(anyCase).join("|")})`;
/**
 * A value taken whole from the shell, which is no secret and stays shown: a variable alone (`$TF_TOKEN`, `${PW}`, bare or
 * in double quotes) or a command's output (`$(…)`). A literal written after `$` is masked (`$'hunter2'`, `$"hunter2"`, a
 * `${TF_TOKEN:-hunter2}` default, `'$T'` in single quotes: both reviews' nits on fix6).
 */
const FROM_SHELL = String.raw`"?\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})(?=["\s,;&]|$)|"?\$\(`;
/**
 * A value with a token's shape rather than a prose word's, one run with no spaces: one with a digit in it (`hunter2`,
 * 6 characters or more), or a long one (16 or more). "expires", "authentication" and "use" are words.
 */
const TOKEN_LIKE = String.raw`(?=[^\s,;&"'\x60]*\d)[^\s,;&"'\x60]{6,}|[^\s,;&"'\x60]{16,}`;
/** A string in double quotes to its closing quote, past an escaped one (`"abc\"def123"`), as JSON and the shell read it. */
const DQ = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
/**
 * A linked document can be 200 KB of anything, and a pattern that reads the same text again from each place it could start
 * takes seconds on some. So some masks below have one condition more, which skips a start that must fail: an earlier start
 * in the same run of characters could take the text between the two as well, so had this one matched, that one would have.
 * No mask ends between the two and leaves only the later start: each ends where such a run does.
 *
 * This one is for a name's run (`[A-Za-z0-9_-]*`): only hyphens, or nothing, are between this start and a word before it.
 */
const FIRST = String.raw`(?<![A-Za-z0-9_]-*)`;
/** Each credential shape and what's shown in its place, in the order they're masked (each on what the ones before left). */
const MASKS: [RegExp, (span: string, key: string) => string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => "[REDACTED PRIVATE KEY]"],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|ek_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16})\b/g, () => "[REDACTED]"],
  // `(?<!…)`: an earlier `eyJ` in this run, whose first part would be all of the run too. (A mask here can
  // leave the hyphens its last run ends in, never an `eyJ`.)
  [/\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, () => "[REDACTED]"],
  // Stripe's secret and restricted keys, Google's API keys, GitLab's and npm's access tokens, Hugging Face's tokens.
  [/\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[0-9A-Za-z_-]{20,}|npm_[0-9A-Za-z]{20,}|hf_[0-9A-Za-z]{20,})/g, () => "[REDACTED]"],
  // Bearer tokens: any after `Authorization:`, and in prose only a token's shape, so "the bearer of bad news" is shown.
  [/\b(Authorization["']?\s*:\s*["']?Bearer\s+)[^\s"'`]+/gi, (_, key) => `${key}[REDACTED]`],
  [new RegExp(String.raw`\b(Bearer\s+\x60?)(?:${TOKEN_LIKE})`, "gi"), (_, key) => `${key}[REDACTED]`],
  // Basic credentials only in an Authorization header, so "Basic setup" in prose is shown.
  [/\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?Basic\s+)[^\s"'`]+/gi, (_, key) => `${key}[REDACTED]`],
  // A database's or a service's address with its password in it: the user and host stay shown.
  // `(?<!…)`: an earlier address in this run up to an `@`, whose password would be all of the run to that `@`.
  [/\b((?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/[^:/@\s]+:)(?<!\b(?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/[^:/@\s]+:[^@\s]*?\b(?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/[^:/@\s]+:)[^@\s]+@/g, (_, key) => `${key}[REDACTED]@`],
  // A line that's only a secret's name and one value (`password: hunter`, `- password: correct-horse`, `X-Auth-Token: …`,
  // `export DB_PASSWORD = …`), as a config file or a header writes it: the value whatever its shape, so a short or plain
  // one is masked too; several words after the name are prose ("Password: use the one in Doppler") and are shown. A
  // quoted value is left to the rules after, which keep its quotes.
  // `(?<!\S)(?![ \t])`: the name comes after a space or at a line's start, and doesn't start with a space, so the line
  // before isn't read again from each space in a row of them.
  [new RegExp(String.raw`(?<!\S)(?![ \t])(?<=^[ \t]*(?:[-*][ \t]+)?(?:export[ \t]+)?)(["']?${SECRET_NAME}["']?[ \t]*[:=][ \t]*)(?!${FROM_SHELL}|["'\x60]|\[REDACTED)\S+(?=[ \t]*$)`, "gm"), (_, key) => `${key}[REDACTED]`],
  // A value not in quotes ends at a quote: `-var "token=abc"` keeps its closing quote, so the value is all that's masked.
  // In a URL it ends at its `@` too, an empty one as well (the skeptic's nits on fix4 and fix5): `https://token=@host/x`
  // keeps the host shown. One already masked (`token=sk-…`) isn't masked again: its own piece is what it hides. One taken
  // from the shell (`-var token=$TF_TOKEN`, as the agent is told to give it) is no secret, so it's shown, as a name's is
  // (both reviews' should on fix5: it was stopped again); a literal after `$` (`$'hunter2'`) is masked whole.
  [new RegExp(String.raw`\b(password|token)\s*=\s*(?!${FROM_SHELL}|["']?\[REDACTED)(?:\$?${DQ}|\$?'[^'\r\n]*'|(?<=:\/\/[^\s"'@]*)[^\s,;&"'@]*|[^\s,;&"']+)`, "gi"), (_, key) => `${key}=[REDACTED]`],
  // A name for a secret (`PGPASSWORD=hunter2 dropdb shop`, Fable's nit on stage 4's fix4): its literal value; one taken from
  // the shell (`NPM_TOKEN=$NPM_TOKEN`) is no secret, so it stays shown.
  [new RegExp(String.raw`\b${FIRST}(${SECRET_NAME})=(?!${FROM_SHELL}|["']?\[REDACTED)(?:\$?${DQ}|\$?'[^'\r\n]*'|\$?[^\s,;&"'$]+)`, "g"), (_, key) => `${key}=[REDACTED]`],
  // The same with spaces around `=`, as config files write it (`DB_PASSWORD = hunter2hunter2`): a quoted (or backticked) or
  // token-shaped value, so a sentence with an `=` in it is shown.
  [new RegExp(String.raw`\b${FIRST}(${SECRET_NAME}\s*=\s*)(?!${FROM_SHELL}|["']?\[REDACTED)(?:${DQ}|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60|${TOKEN_LIKE})`, "g"), (_, key) => `${key}[REDACTED]`],
  // Any other name ending in key (`export STRIPE_KEY=…`) only before a key's shape, letters and digits, 12 or more, bare
  // or in quotes, so `S3_BUCKET_KEY=prod/terraform.tfstate` and `sort_key = name` are shown.
  [new RegExp(String.raw`\b([A-Za-z0-9_]*${anyCase("key")}\s*=\s*)(?!["']?\[REDACTED)(["']?)(?=[^\s,;&"']*\d)(?=[^\s,;&"']*[A-Za-z])[^\s,;&"']{12,}\2`, "g"), (_, key) => `${key}[REDACTED]`],
  // A secret's name as a JSON key (`"client_secret": "…"`), or a dict's in single quotes: its string value, in its quotes.
  [new RegExp(String.raw`((["'])${SECRET_NAME}\2\s*:\s*)(?!["']\[REDACTED)(?:${DQ}|'(?:[^'\\\r\n]|\\.)*')`, "g"), (span, key) => `${key}${span[key.length]}[REDACTED]${span[key.length]}`],
  // Colon-delimited secrets in YAML/headers/JSON (`api_key: value`, `X-Api-Key: value`, `"apiKey":"value"`): a value in
  // quotes or backticks, or one with a token's shape, so prose ("Access token: expires after one hour") is shown.
  [new RegExp(String.raw`\b${FIRST}(${SECRET_NAME}(?:["']\s*:\s*|\s*:\s+))(?!${FROM_SHELL}|["']?\[REDACTED)(?:${DQ}|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60|${TOKEN_LIKE})`, "g"), (_, key) => `${key}[REDACTED]`],
  // Any other address with a password in it (`https://user:pass@host`), which ends at a `/`, `?` or `#` as a URL's does.
  // Last, so a value already masked in it (`https://user:token=[REDACTED]@…`) isn't masked again.
  // `(?<!…)`: a letter this address's scheme could start at earlier in its run. `(?=…)` only asks first for the letter next.
  [/\b(?=[A-Za-z])(?<!\b[A-Za-z][A-Za-z0-9+.-]*?)([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/@\s]+:)(?![^@\s/?#]*\[REDACTED\])[^@\s/?#]+@/g, (_, key) => `${key}[REDACTED]@`],
];

/** `text` masked, each piece masked given to `seen` as it was before (what a masked command hides: gate.ts `hidesCode`). */
function mask(text: string, seen?: (span: string) => void): string {
  for (const [re, to] of MASKS) {
    // Most titles and names match none of the rules. Only set up a replacement on a hit.
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    text = text.replace(re, (span: string, key: string) => { seen?.(span); return to(span, key); });
  }
  return text;
}

export const redactText = (text: string): string => mask(text);

/** The pieces of `text` that `redactText` masks, as they were. */
export function maskedSpans(text: string): string[] {
  const spans: string[] = [];
  mask(text, (span) => spans.push(span));
  return spans;
}

// `label`: a check's (stage 3.10), only ever a runner's name, redacted too should one ever carry a credential's shape.
// `headings`: a linked document's section headings.
// `choices`: an open question's options, the agent's own words. `why`: a held send's reason, a receipt's error at times.
// `to`, `repo`: the computer a thread moved to, and a pull request's repository.
// `yours`, `held`, `source`, `detail`: CLI signal fields (docs/launch/agent-cli.md §6).
const TEXT_FIELDS = new Set(["title", "group", "name", "text", "progress", "question", "choices", "prompt", "error", "message", "label", "headings", "why", "yours", "held", "source", "detail", "to", "repo"]);

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
/** True when `text` carries a private key block or multiple high-confidence secret spans (refused locally on CLI signals). */
export function hasHardSecret(text: string): boolean {
  if (PRIVATE_KEY_RE.test(text)) return true;
  return maskedSpans(text).length >= 2;
}

/** Packed places and models recur in every delta. Only reuse flat, frozen data without getters. */
const redactedNames = new WeakMap<object, object>();
// Group names additionally carry a masking flag. The same object can also occur outside a membership.
const redactedGroups = new WeakMap<object, object>();

/** Redact display text throughout snapshots and RPC results, keeping routing ids and reply refs intact. */
export function redactOutbound(value: unknown, field = ""): unknown {
  // A resource's contents are JSON text redacted field by field before encoding; redacting the encoding would break it.
  if (field === "contents") return value;
  if (typeof value === "string") return TEXT_FIELDS.has(field) || field === "value" ? redactText(value) : value;
  if (Array.isArray(value)) return value.map((v) => redactOutbound(v, field));
  if (value && typeof value === "object") {
    const cache = field === "threadGroup" ? redactedGroups : redactedNames;
    const cached = cache.get(value);
    if (cached) return cached;
    const entries = Object.entries(value);
    const out = Object.fromEntries(entries.map(([key, v]) => [key, redactOutbound(v, key)]));
    if (field === "threadGroup" && typeof out.name === "string" && out.name !== (value as { name?: string }).name) {
      out.redacted = true;
      if (out.name.length > 80) out.name = "[REDACTED]";
    }
    if (Object.hasOwn(value, "name") && Object.isFrozen(value) && entries.every(([key, v]) =>
      (v === null || typeof v === "string") && !Object.getOwnPropertyDescriptor(value, key)?.get)) {
      cache.set(value, Object.freeze(out));
    }
    return out;
  }
  return value;
}
