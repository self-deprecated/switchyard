// What reads links, headings and a page's icons (src/documents.ts, src/icon.ts) takes time in step with a text's length,
// whatever is in it, and answers as the patterns of 0.2.2 did (fixtures/links-0.2.2.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractCandidates, extractHeadings, normalizeCandidate } from "../src/documents.ts";
import { htmlIconHrefs } from "../src/icon.ts";
import * as old from "./fixtures/links-0.2.2.ts";

type Read = (s: string) => unknown[];
/** Each as it is and as it was, with what's put before a text so more of them come to be a link, a heading or a tag. */
const READS: Record<string, [now: Read, before: Read, opens: string[]]> = {
  links: [extractCandidates, old.extractCandidates, ["", "[a](", "[a](b"]],
  targets: [(s) => [normalizeCandidate(s)], (s) => [old.normalizeCandidate(s)], ["a"]],
  headings: [(s) => extractHeadings(s, 50), (s) => old.extractHeadings(s, 50), ["", "# "]],
  icons: [htmlIconHrefs, old.htmlIconHrefs, ["", "<link rel=icon "]],
};
/** True when `what` finds something in `s`. */
function same(what: string, s: string, note = ""): boolean {
  const [now, before, opens] = READS[what]!;
  let found = false;
  for (const open of opens) {
    const got = now(open + s);
    assert.deepEqual(got, before(open + s), `${note} ${what} ${JSON.stringify(open + s)}`);
    found ||= got.length > 0 && got[0] !== null;
  }
  return found;
}

const again = (unit: string, before = "", after = "") => (n: number) => before + unit.repeat(Math.ceil(n / unit.length)) + after;
/** Each took seconds at 200 KB. */
const HOSTILE: [what: string, read: (s: string) => unknown, text: (n: number) => string][] = [
  ["spaces in a heading", extractHeadings, again(" ", "# a", "b")],
  ["marks in a heading", extractHeadings, again("#", "# a", "b")],
  ["open brackets", extractCandidates, again("[")],
  ["links with no end", extractCandidates, again("[a](b ")],
  ["spaces after a link's target", extractCandidates, again(" ", "[a](b")],
  ["dots in a link's target", extractCandidates, again(".", "[a](", "a)")],
  ["line numbers in a link's target", extractCandidates, again(":1", "[a](", "a)")],
  ["<link with no end", htmlIconHrefs, again("<link ")],
];

test("no link, heading or page takes longer than its length", () => {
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

const PIECES: Record<string, string[]> = {
  links: ["[a](", "[", "]", "](", ")", "b", " ", "\"", "!"],
  targets: [":", "1", "-", ".", ",", "a"],
  headings: ["#", " ", "a", "*", "\r", "\u2028"],
  icons: ["<link", " ", ">", "rel=icon", "href=a", "\""],
};

test("every short text of a pattern's pieces is read as it was", () => {
  for (const [what, pieces] of Object.entries(PIECES)) {
    let found = 0;
    const from = (s: string, more: number) => {
      if (same(what, s)) found++;
      if (more) for (const piece of pieces) from(s + piece, more - 1);
    };
    from("", what === "links" ? 5 : 6);
    assert.ok(found > 100, `${what}: only ${found} texts had any`);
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

const LINKS = ["[a](", "[a](b", "[", "]", "](", "[]", "![a](", "[a](b.md)", "(", ")", " \"t\"", "\"t\")", "  \"", " \")", " )", "b.md", ".md", "/x.md", "~/a.txt", ".md:12", ":1", ":12", "-3", ":1-2", ".", "..", ".,;", "%20", "file:///a.md", "`", "`/a.md`", "```\n", "<"];
const HEADINGS = ["# ", "## ", "\n# ", "\n### ", "#### ", "#", "##", " #", " ## ", "Title", "**b**", "_"];
const HTML = ["<link", "<link ", "<LINK rel=icon ", "<linked ", " rel=", " rel=\"icon\"", " rel='shortcut icon'", " href=", " href=\"/a.png\"", " href='b.svg?x'", ">", "/>", " rel = ", "icon", "\"", "'"];
const SPACES = [" ", " ", "  ", "   ", "\t", "\n", "\n", "\r", "\r\n", "\u2028", "\u2029", "\u00a0", "\ufeff", "\n- ", "\n* ", "\nexport ", "export ", "- ", "\n  "];

test("random links, headings and pages are read as they were", () => {
  const seed = 20261225, r = random(seed), of = (from: string[]) => from[r(from.length)]!;
  let found = 0;
  for (let i = 0; i < 20_000; i++) {
    const kinds = [LINKS, LINKS, HEADINGS, HTML, SPACES], a = kinds[r(5)]!, b = kinds[r(5)]!;
    let s = "";
    for (let n = 1 + r(12); n--;) s += r(4) ? of(r(3) ? a : b) : (of(a) + of(b)).repeat(1 + r(3));
    for (const what of Object.keys(READS)) if (same(what, s, `seed ${seed}, text ${i}:`)) found++;
  }
  assert.ok(found > 10_000, `only ${found} had any`);
});
