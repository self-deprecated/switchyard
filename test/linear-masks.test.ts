// The masks (src/redact.ts) hide what the ones of 0.2.2 hid (fixtures/masks-0.2.2.ts), and the ones with a start skipped
// take time in step with a text's length.
import assert from "node:assert/strict";
import { test } from "node:test";
import { maskedSpans, redactText } from "../src/redact.ts";
import { mask } from "./fixtures/masks-0.2.2.ts";

function same(s: string, what = ""): string {
  const spans: string[] = [], shown = mask(s, (span) => spans.push(span));
  assert.equal(redactText(s), shown, `${what} ${JSON.stringify(s)}`);
  assert.deepEqual(maskedSpans(s), spans, `${what} ${JSON.stringify(s)}`);
  return shown;
}

const again = (unit: string, before = "", after = "") => (n: number) => before + unit.repeat(Math.ceil(n / unit.length)) + after;
/** Each took seconds at 200 KB. */
const HOSTILE: [what: string, read: (s: string) => unknown, text: (n: number) => string][] = [
  ["hyphens in one run", redactText, again("a-")],
  ["dots in one run", redactText, again("a.")],
  ["names in one run", redactText, again("token-")],
  ["eyJ in one run", redactText, again("eyJ-")],
  ["spaces", redactText, again(" ", "a", "b")],
  ["database addresses with no @", redactText, again("mysql://a:")],
  ["schemes in one run", redactText, again("a://a:")],
];

test("no run of characters makes these masks slower than its length", () => {
  for (const [what, read, text] of HOSTILE) {
    const fastest = (s: string, tries: number) => {
      let best = Infinity;
      for (let i = 0; i < tries && (i === 0 || best < 400); i++) { const from = performance.now(); read(s); best = Math.min(best, performance.now() - from); }
      return best;
    };
    // Eight times the text takes 8 times as long, and 64 if each start reads the rest again. Below 100 ms a busy computer says little, and one that reads the rest again takes seconds at the largest.
    // From 512 up, so one that is slow again fails at a small size, not after minutes at a large one.
    for (let n = 512; n < 256 * 1024; n *= 8) {
      let few = 0, many = 0;
      for (let tries = 3; tries <= 12; tries *= 2) { // a busy computer gets another go
        few = fastest(text(n), tries); many = fastest(text(n * 8), tries);
        if (many < 100 || many < few * 24) break;
      }
      assert.ok(many < 100 || many < few * 24, `${what}: ${n} characters took ${few.toFixed(2)} ms, ${n * 8} took ${many.toFixed(2)} ms`);
    }
  }
});

/** Pieces of each mask with a start skipped. A start is skipped wrongly only by what's just before it, so short texts tell. */
const PIECES: Record<string, string[]> = {
  name: ["token", "-", "a1b2c3", "=", " = ", ": "],
  "name in quotes": ["token", "-", "a1b2c3", "=", "\"", ": "],
  line: ["- ", "export ", " ", "password", ": x", "\n"],
  eyJ: ["eyJ", "a", ".a", "-", ".-", " "],
  database: ["mysql://", "mysql://a:", "a", "@", " "],
  address: ["a", ".", "1", "://a:", "@"],
};

test("every short text of a mask's pieces is masked as it was", () => {
  for (const [what, pieces] of Object.entries(PIECES)) {
    let masked = 0;
    const from = (s: string, more: number) => {
      if (same(s, what) !== s) masked++;
      if (more) for (const piece of pieces) from(s + piece, more - 1);
    };
    from("", 6);
    assert.ok(masked > 100, `${what}: only ${masked} texts had anything to mask`);
  }
});

/** A seeded generator (mulberry32), so a failure's seed gives its text again. */
function random(seed: number): (below: number) => number {
  return (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * below);
  };
}

const NAMES = ["password", "PASSWORD", "Passwd", "secret", "token", "Token", "TOKEN", "api_key", "api-key", "apiKey", "apikey", "secret-key", "access_key", "PRIVATE_KEY", "key", "KEY", "sort_key", "client_secret", "X-Api-Key", "--token", "-token-", "_token", "PGPASSWORD", "a-token", "tokens", "tokentoken"];
const VALUES = ["hunter2", "hunter", "abc12", "a1b2c3", "hunter2hunter2", "abcdefghijk1", "abcdefghij1", "abcdefghijklmnop", "abcdefghijklmno", "123456789012", "$TF_TOKEN", "${PW}", "${PW:-x1y2z3}", "$(cat x)", "$'hunter2'", "$\"hunter2\"", "[REDACTED]", "[REDACTED", "\"abc\\\"def123\"", "\"open", "'open", "`tick1`", "\"\"", "''", "x"];
const TOKENS = ["sk-abcdefgh1", "sk-", "sk-abc", "ek_abcdefgh", "ghp_abcdefgh12", "gho_", "github_pat_abcdefghij0123456789", "xoxb-1234-abcd", "xoxb-", "AKIAABCDEFGHIJKLMNOP", "AKIA", "eyJ", "eyJa", "eyJa.b.c", "eyJ-", "-eyJa-", ".eyJ", "sk_live_abcdefghij", "rk_test_", "AIzaabcdefghijklmnopqrstuvwxyz012345678", "glpat-abcdefghij0123456789", "npm_abcdefghij0123456789", "hf_abcdefghij0123456789", "Bearer ", "bearer", "Authorization: ", "Authorization: Bearer ", "\"authorization\":\"Basic ", "Proxy-Authorization=Basic ", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "-----BEGIN RSA ", "PRIVATE KEY-----"];
const URLS = ["https://", "http://", "://", "//", "mysql://", "mysql://a:", "postgres://u:", "postgresql://", "redis://", "mongodb+srv://u:p", "amqps://a:b@", "user:pass@", "user:", "u:p@h", "@", "host/x", "?token=", "&password=", "a.b+c-", "x.", "1.a", "_a.", "[REDACTED]@"];
const MARKS = ["=", " = ", "= ", " =", ":", ": ", " : ", "\":\"", "\": \"", "':'", "' : '", "\"", "'", "`", "\\", "\\\"", "\\'", "$", "\"$", "{", "}", "(", ")", ",", ";", "&", ".", "-", "--", "_", "+", "/", "?", "#", "[", "]", "<", ">", "!", "*", "0", "9", "a", "Z", "é", "ſ", "K", "😀", "\u200b"];
const SPACES = [" ", " ", "  ", "   ", "\t", "\n", "\n", "\r", "\r\n", "\u2028", "\u2029", "\u00a0", "\ufeff", "\n- ", "\n* ", "\nexport ", "export ", "- ", "\n  "];

/** One text of near misses: secrets of every kind whole, cut short and run together, with what's written around them. */
function nearMiss(r: (below: number) => number): string {
  const of = (from: string[]) => from[r(from.length)]!, all = [NAMES, VALUES, TOKENS, URLS, MARKS, SPACES], a = all[r(6)]!, b = all[r(6)]!;
  let s = "";
  for (let n = 1 + r(12); n--;) {
    const how = r(9);
    if (how < 2) s += of(NAMES) + of(["=", " = ", ": ", "\": ", "\":", "= ", "=", ":"]) + of(VALUES);
    else if (how === 2) { const q = of(["\"", "'"]); s += q + of(NAMES) + q + of([":", ": ", " : "]) + q + of(VALUES) + of([q, q, ""]); }
    else if (how === 3) s += of(URLS) + of(URLS) + of([...VALUES, ...NAMES, "", "="]) + of(["@", "@h", "", ",", " ", "/"]);
    else if (how === 4) s += of(TOKENS) + of([...TOKENS, ...VALUES, ...MARKS]);
    else if (how === 5) s += of(SPACES);
    // A value that ends in the next one's name: what's masked first decides where the next mask may start.
    else if (how === 6) for (let k = 2 + r(3); k--;) s += of(r(4) ? VALUES : TOKENS) + of(NAMES) + of(["=", " = ", "= ", " =", ": "]);
    else if (how === 7) s += (of(a) + of(b)).repeat(2 + r(3));
    else s += of(r(3) ? a : b) + of(MARKS).repeat(r(2));
  }
  return s;
}

test("random near misses are masked as they were", () => {
  const seed = 20261225, r = random(seed);
  let masked = 0;
  for (let i = 0; i < 30_000; i++) { const s = nearMiss(r); if (same(s, `seed ${seed}, text ${i}:`) !== s) masked++; }
  assert.ok(masked > 10_000, `only ${masked} texts had anything to mask`);
});
