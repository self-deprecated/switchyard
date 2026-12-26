import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { replyPromptOf, sameReplyPrompt, type Action, type WorkItem } from "./contract.ts";

// Keep errors readable without importing any brain runtime code.
export const describe = (e: unknown): string => e instanceof Error ? e.message : String(e);

/**
 * A report's `choices` (docs/launch/engine.md, stage 2): the labels of the one question asked, exactly as listed, when
 * it lists two or more; null for several questions at once (one tap can't answer them all) or one with no options.
 */
export const choicesOf = (questions: { options: string[] }[]): string[] | null =>
  questions.length === 1 && questions[0]!.options.length >= 2 ? [...questions[0]!.options] : null;

/**
 * An email as `10and2 status` shows it, mostly hidden (Jordan, 25 November): the name's first two characters (one when
 * it has only two), always three stars so its length isn't given away, and the whole domain: `jo***@gmail.com`.
 */
export const maskedEmail = (email: string): string => {
  const at = email.lastIndexOf("@");
  // In characters, so an emoji isn't cut in half.
  const name = [...(at < 0 ? email : email.slice(0, at))];
  return `${name.slice(0, name.length > 2 ? 2 : 1).join("")}***${at < 0 ? "" : email.slice(at)}`;
};

/** An answer to a question its thread no longer asks (a tap after it was answered, or asked again since): nothing goes. */
export const ANSWERED = "Already answered, so nothing was sent.";

/** A message, an answer and a refusal of a held command use the same tool. Keep its meaning
 * across the socket and across any final scan the work system does after Local's check. */
export function promptRefusal(action: Extract<Action, { kind: "follow_up" }>, item: WorkItem | undefined): string | null {
  if (action.replyPrompt === undefined) return null;
  if (action.questionId !== undefined && (!item?.pendingQuestion || item.questionId !== action.questionId)) return ANSWERED;
  return item && sameReplyPrompt(action.replyPrompt, replyPromptOf(item))
    ? null : "That thread has moved on. Nothing was sent. Check the thread before replying.";
}

/** Words that let a plan go ahead as it is: a short yes, with nothing asking for a change. */
export const goAhead = (words: string) => words.trim().length <= 60
  && /^(yes|yeah|yep|yup|sure|ok|okay|go|go ahead|do it|approve|approved|proceed|sounds good|looks good|ship it|that works|go for it|let's go|start)\b/i.test(words.trim())
  && !/\b(but|except|change|instead|first|wait|don't|not)\b/i.test(words);

/**
 * A model's name as compared for "one per name": without case, spaces or punctuation, as the brain compares and says
 * them (brain/src/thread-models.ts), so "GPT-6.1 Sol" and "GPT-6.1-Sol" are one.
 */
export const modelKey = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** 128 random bits as 32 hex digits: a token, a secret or a nonce. */
export const randomHex = () => randomBytes(16).toString("hex");

/**
 * What a local server answers a client's nonce with to show it knows the secret in the user's private files, which a
 * pipe's name can't show: on Windows another account can take a pipe's name once it's free. HMAC-SHA256, so the
 * secret itself is never sent.
 */
export const proof = (secret: string, nonce: string) => createHmac("sha256", secret).update(nonce).digest("hex");

/** Whether `answer` is that proof, compared in constant time. */
export function proves(answer: string, secret: string, nonce: string): boolean {
  const got = Buffer.from(answer), want = Buffer.from(proof(secret, nonce));
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Moves a freshly written file over `path`. On Windows that fails while another program (antivirus, the search
 * indexer, an editor) briefly has the old file open, so it's tried again for about a second; the temporary file is
 * removed if it still can't be moved.
 */
export function replaceFile(tmp: string, path: string): void {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmp, path); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") || attempt >= 10) {
        rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

/**
 * The start of a line whose end hasn't been read yet, for a file read a chunk at a time. It's kept as the pieces it came
 * in and joined once, at its end: joining it to every chunk copies and searches a long line (an image, a big tool
 * result) again for each, which blocks for about half a second at 15 MB.
 */
export class Tail {
  private pieces: Buffer[] = [];
  length = 0;
  /** Keeps a copy: `piece` is a view of the chunk, which is read into again and is bigger than what's kept. */
  add(piece: Buffer): void {
    if (!piece.length) return;
    // A line that arrives a few bytes a read is joined up to 64 KB, so it's never thousands of tiny pieces.
    const last = this.pieces.at(-1);
    if (last && last.length < 64 * 1024) this.pieces[this.pieces.length - 1] = Buffer.concat([last, piece]);
    else this.pieces.push(Buffer.from(piece));
    this.length += piece.length;
  }
  /** The whole line, given its last piece; nothing is kept. */
  end(piece: Buffer): Buffer {
    if (!this.length) return piece;
    const line = Buffer.concat([...this.pieces, piece]);
    this.clear();
    return line;
  }
  clear(): void { this.pieces = []; this.length = 0; }
}
