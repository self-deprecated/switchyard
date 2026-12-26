// The session readers on lines longer than a chunk (an image, a big tool result): each byte is copied and searched a
// fixed number of times however long its line is, and what's read is the same as a line at a time.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonLines } from "../src/acp/session.ts";
import { AntigravitySession } from "../src/antigravity/session.ts";
import { Transcript } from "../src/claude/transcript.ts";
import { PiSession } from "../src/pi/session.ts";
import { Tail } from "../src/util.ts";
import { removeDir, WINDOWS } from "./fixtures/platform.ts";

const MB = 1024 * 1024;

/** Each reader with the records it parsed, in order: Pi's counts a malformed line too (null), the others skip it. */
const readers = {
  claude: (path: string) => {
    const seen: any[] = [], r = new class extends Transcript { override apply(e: any) { seen.push(e); } }(path);
    return { seen, read: (limit?: number) => r.read(limit), offset: () => r.offset };
  },
  pi: (path: string) => {
    const seen: any[] = [], r = new class extends PiSession { override apply(e: any) { if (e !== null) seen.push(e); } }(path);
    return { seen, read: (limit?: number) => r.read(limit), offset: () => r.offset };
  },
  acp: (path: string) => {
    const seen: any[] = [], r = new JsonLines(path);
    return { seen, read: () => { seen.push(...r.read().records); }, offset: () => r.offset };
  },
};
const each = Object.entries(readers);

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "long-lines-"));
  t.after(() => removeDir(dir));
  return dir;
}
/** Compared by length and ends first: a failed comparison of two 16 MB strings takes minutes to print. */
const short = (r: any) => typeof r?.data === "string" && r.data.length > 200 ? { ...r, data: `${r.data.length}:${r.data.slice(0, 20)}` } : r;
const line = (n: number, length: number) => JSON.stringify({ n, data: "x".repeat(length) }) + "\n";

for (const [name, open] of each) test(`${name}: a long line is copied and searched once, not again for every chunk`, (t) => {
  const path = join(folder(t), "s.jsonl"), size = 4 * MB;
  writeFileSync(path, line(1, size) + line(2, 10));
  let copied = 0, searched = 0;
  const concat = Buffer.concat, indexOf = Buffer.prototype.indexOf;
  t.mock.method(Buffer, "concat", (list: Uint8Array[], length?: number) => { const out = concat(list, length); copied += out.length; return out; });
  t.mock.method(Buffer.prototype, "indexOf", function (this: Buffer, value: number, from = 0) {
    const at = indexOf.call(this, value, from);
    searched += (at === -1 ? this.length : at + 1) - from;
    return at;
  });
  const r = open(path);
  r.read();
  t.mock.restoreAll();
  assert.deepEqual(r.seen.map(short), [{ n: 1, data: `${size}:${"x".repeat(20)}` }, { n: 2, data: "x".repeat(10) }]);
  assert.ok(copied < 1.5 * size, `${copied} bytes copied for a ${size} byte line`);
  assert.ok(searched < 1.5 * size, `${searched} bytes searched for a ${size} byte line`);
});

test("Antigravity: a step is compared with the last one, not with every step before it", (t) => {
  const path = join(folder(t), "transcript.jsonl"), count = 2000;
  // Each step written twice, as one that's replaced by its finished self.
  const step = (i: number, content: string) => JSON.stringify({ step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-25T10:00:00Z", content }) + "\n";
  writeFileSync(path, Array.from({ length: count }, (_, i) => step(i, "draft") + step(i, `reply ${i}`)).join(""));
  let looks = 0;
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string) => {
    const { step_index, ...rest } = parse(text);
    return { ...rest, get step_index() { looks++; return step_index; } };
  });
  const s = new AntigravitySession(path);
  s.read();
  t.mock.restoreAll();
  assert.ok(looks < 20 * count, `${looks} looks at a step's number for ${count} steps`);
  assert.equal(s.projection.replies.length, count);
  assert.ok(s.projection.replies.every((r) => r.text !== "draft"));
  // Taken back to step 1, then on from there.
  appendFileSync(path, step(1, "again") + step(5, "after"));
  s.read();
  assert.deepEqual(s.projection.replies.map((r) => r.text).sort(), ["after", "again", "reply 0"]);
});

for (const [name, open] of each) test(`${name}: lines and characters cut anywhere, CRLF, and a last line finished later`, (t) => {
  const path = join(folder(t), "s.jsonl"), chunk = name === "acp" ? 256 * 1024 : 64 * 1024;
  const records: any[] = [], parts: string[] = [];
  const add = (data: string, end = "\n") => { const r = { n: records.length, data }; records.push(r); parts.push(JSON.stringify(r) + end); };
  // Lines that end just before, on and after a chunk's edge, and three-byte characters across each edge.
  for (const over of [-1, 0, 1, 2]) {
    const used = Buffer.byteLength(parts.join("")) % chunk, frame = JSON.stringify({ n: records.length, data: "" }).length + 1;
    add("x".repeat(2 * chunk - used - frame + over));
  }
  for (let i = 0; i < 3; i++) add("x".repeat(i) + "漢".repeat(chunk), "\r\n");
  parts.push("not json\n", "\n", "y".repeat(2 * chunk) + "\n");
  add("last");
  const bytes = Buffer.from(parts.join(""));
  writeFileSync(path, bytes);
  const whole = open(path);
  whole.read();
  assert.deepEqual(whole.seen.map(short), records.map(short));
  assert.ok(whole.seen.every((r, i) => r.data === records[i].data));
  assert.equal(whole.offset(), bytes.length);
  // The same file as it grows, read at every size: most reads end inside a line, some inside a character.
  writeFileSync(path, "");
  const grown = open(path);
  for (let pos = 0, i = 0; pos < bytes.length; i++) {
    const next = Math.min(bytes.length - (pos < bytes.length - 1 ? 1 : 0), pos + [1, 7, 30_001, chunk, chunk + 1, 5][i % 6]!);
    appendFileSync(path, bytes.subarray(pos, next));
    pos = next;
    grown.read();
    assert.equal(grown.offset(), pos);
    if (pos === bytes.length - 1) assert.equal(grown.seen.length, records.length - 1, "an unfinished line isn't a record yet");
  }
  assert.deepEqual(grown.seen.map(short), records.map(short));
  assert.ok(grown.seen.every((r, i) => r.data === records[i].data));
});

for (const [name, open] of each.filter(([n]) => n !== "acp")) test(`${name}: a line over 16 MB is dropped, in one read or several, and the next is read`, (t) => {
  const path = join(folder(t), "s.jsonl");
  writeFileSync(path, line(1, 15.9 * MB) + line(2, 17 * MB) + line(3, 1));
  const r = open(path);
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [1, 3]);
  // Over the limit twice, a third at a time.
  const long = line(4, 34 * MB), third = Math.ceil(long.length / 3);
  for (let i = 0; i < 3; i++) { appendFileSync(path, long.slice(i * third, (i + 1) * third)); r.read(); }
  assert.deepEqual(r.seen.map((x) => x.n), [1, 3]);
  appendFileSync(path, line(5, 1));
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [1, 3, 5]);
});

test("acp: a line over 16 MB is kept, one over 64 MB isn't, and the next is read", (t) => {
  const path = join(folder(t), "s.jsonl");
  writeFileSync(path, line(1, 17 * MB) + line(2, 65 * MB) + line(3, 1));
  const r = readers.acp(path);
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [1, 3]);
});

for (const [name, open] of each.filter(([n]) => n !== "acp")) test(`${name}: a limited read stops inside a long line and the next goes on from there`, (t) => {
  const path = join(folder(t), "s.jsonl"), text = line(1, 300_000) + line(2, 1);
  writeFileSync(path, text);
  const r = open(path);
  r.read(100_000);
  assert.equal(r.offset(), 128 * 1024, "whole chunks, up to the one that reaches the limit");
  assert.equal(r.seen.length, 0);
  r.read();
  assert.equal(r.offset(), text.length);
  assert.deepEqual(r.seen.map((x) => [x.n, x.data.length]), [[1, 300_000], [2, 1]]);
});

for (const [name, open] of each) test(`${name}: a file cut short or replaced forgets the unfinished line`, (t) => {
  const dir = folder(t), path = join(dir, "s.jsonl"), unfinished = line(1, 300_000).slice(0, 200_000);
  writeFileSync(path, unfinished);
  const r = open(path);
  r.read();
  truncateSync(path, 0);
  appendFileSync(path, line(2, 1));
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [2]);
  assert.equal(r.offset(), line(2, 1).length);
  // ACP's tells a rewritten file only by its size, and Claude's compares file ids as numbers, which round Windows's.
  if (name === "acp" || (name === "claude" && WINDOWS)) return;
  appendFileSync(path, unfinished);
  r.read();
  // Another file under the same name, and longer, so only its inode tells.
  writeFileSync(join(dir, "new"), line(3, 1) + line(4, 400_000));
  renameSync(join(dir, "new"), path);
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [2, 3, 4]);
});

for (const [name, open] of each) test(`${name}: with nothing new no buffer is made, and an unfinished line waits for its end`, (t) => {
  const path = join(folder(t), "s.jsonl"), half = line(2, 100);
  writeFileSync(path, line(1, 1) + half.slice(0, 60));
  const r = open(path);
  r.read();
  const made = t.mock.method(Buffer, "alloc");
  for (let i = 0; i < 3; i++) r.read();
  assert.deepEqual(made.mock.calls.map((c) => c.arguments[0]).filter((size) => size >= 64 * 1024), []);
  t.mock.restoreAll();
  assert.deepEqual(r.seen.map((x) => x.n), [1]);
  appendFileSync(path, half.slice(60));
  r.read();
  assert.deepEqual(r.seen.map((x) => x.n), [1, 2]);
});

test("acp: a file cut short says so once, whatever is left of it", (t) => {
  const path = join(folder(t), "s.jsonl"), one = line(1, 1);
  writeFileSync(path, one + line(2, 1));
  const r = new JsonLines(path), read = () => { const { records, reset } = r.read(); return [records.map((x) => x.n), reset]; };
  assert.deepEqual(read(), [[1, 2], false]);
  truncateSync(path, one.length);
  assert.deepEqual(read(), [[1], true]);
  assert.deepEqual(read(), [[], false]);
  truncateSync(path, 0);
  assert.deepEqual(read(), [[], true], "nothing left");
  assert.deepEqual(read(), [[], false]);
  appendFileSync(path, line(3, 1));
  assert.deepEqual(read(), [[3], false]);
});

test("an unfinished line is a copy, in few pieces however it arrives", (t) => {
  const tail = new Tail(), shared = Buffer.from("abc");
  tail.add(shared);
  shared.fill("z");
  assert.equal(tail.length, 3);
  assert.equal(tail.end(Buffer.from("d")).toString(), "abcd");
  assert.equal(tail.length, 0);
  for (let i = 0; i < 1000; i++) tail.add(Buffer.from("x"));
  let pieces = 0;
  const concat = Buffer.concat;
  t.mock.method(Buffer, "concat", (list: Uint8Array[]) => { pieces = list.length; return concat(list); });
  assert.equal(tail.end(Buffer.from("y")).toString(), "x".repeat(1000) + "y");
  assert.equal(pieces, 2);
});
