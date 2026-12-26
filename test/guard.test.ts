import { test } from "node:test";
import assert from "node:assert/strict";
import { commandsOf, matchOf, matchesOf } from "../src/guard.ts";

/** How a pattern was matched before: a RegExp, each `*` a `.*`. Kept here as what the matcher must still answer. */
const globRe = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s");
/** The same numbers on every run (mulberry32), so a difference found once is found again. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
};

test("a pattern matches the commands it did as a RegExp, and names the same text", () => {
  const random = seeded(10), pick = (from: string[], most: number) => Array.from({ length: Math.floor(random() * most) }, () => from[Math.floor(random() * from.length)]).join("");
  // Few letters, so near misses are common; the RegExp's own characters; half of an emoji, which `?` takes alone.
  const letters = ["a", "a", "b", "A", " ", "/", "\n", ".", "+", "^", "$", "(", ")", "[", "]", "{", "|", "\\", "-", "é", "😀", "\ud83d"];
  let held = 0;
  for (let k = 0; k < 20_000; k++) {
    const command = `x '${pick([...letters, "*", "?"], 14)}'`, [ran] = commandsOf(command);
    // Half of them the command itself with some of it made `*` or `?`, most of which match; the rest at random.
    const pattern = random() < 0.5 ? ran!.replace(/[^]{1,3}/g, (some) => (random() < 0.3 ? "*" : random() < 0.1 ? "?" : some)) + pick(["*", "a"], 2)
      : (random() < 0.5 ? "x " : "") + pick(["*", "*", "*", "?", ...letters], 9);
    const matched = globRe(pattern).test(ran!) ? ran! : null;
    if (matched !== null) held++;
    const said = JSON.stringify([pattern, command]);
    assert.deepEqual(matchOf([pattern], command), matched === null ? null : { pattern, matched }, said);
    assert.deepEqual(matchesOf([pattern], command), matched === null ? [] : [{ pattern, matched }], said);
  }
  assert.ok(held > 5000 && held < 15_000, `both answers are common (${held} held)`);
});

test("what runs a command is still read past, and printf still fills its format", () => {
  const reads = (command: string, ...expected: string[]) => assert.deepEqual(commandsOf(command), expected, command);
  reads("A=1 sudo -u root env B=2 C=3 timeout -s KILL 60 /usr/bin/nice -n 5 -- ./terraform apply", "terraform apply");
  reads("if ! sudo; then A=1; fi");
  reads("timeout");
  reads("terraform -chdir=a -no-color -chdir=b apply -chdir=c", "terraform -no-color apply -chdir=c");
  reads("tofu -chdir=a -chdir=b", "tofu");
  reads("printf '%s %s;' terraform apply npm publish git | sh", "printf %s %s; terraform apply npm publish git", "terraform apply", "npm publish", "git");
  reads("printf 'terraform apply' unused | sh", "printf terraform apply unused", "terraform apply");
});

/** Shapes that once took time growing with a power of the command's length: the list, the command, and its smaller size. */
const SHAPES: [string, string, (n: number) => string, number][] = [
  ["a pattern of several *", "*rm*-r*-f*prod*", (n) => "echo " + "rm -r -f ".repeat(n), 50],
  ["wrappers", "npm publish*", (n) => "sudo ".repeat(n) + "ls", 8000],
  ["assignments", "npm publish*", (n) => "A=1 ".repeat(n) + "ls", 40_000],
  ["Terraform's folders", "npm publish*", (n) => "terraform " + "-chdir=a ".repeat(n) + "plan", 4000],
  ["printf's words", "npm publish*", (n) => `printf '%s ' ${"b ".repeat(n)}| sh`, 20_000],
];
for (const [name, pattern, command, n] of SHAPES) test(`a command eight times as long takes about eight times as long to check: ${name}`, () => {
  // The best of a few runs, so another process taking the CPU meanwhile doesn't count; a square would be 64 times.
  const best = (text: string) => Math.min(...Array.from({ length: 5 }, () => { const from = performance.now(); assert.deepEqual(matchesOf([pattern], text), []); return performance.now() - from; }));
  best(command(n));
  const short = best(command(n)), long = best(command(8 * n));
  assert.ok(long < 30 * short, `${(long / short).toFixed(1)} times (${short.toFixed(2)} ms, then ${long.toFixed(2)} ms)`);
});
