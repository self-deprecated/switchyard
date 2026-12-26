import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { OwnChecks } from "../checks.ts";
import { VERSION } from "../version.ts";
import { knownVersion } from "./registry.ts";
import type { Transcript } from "./transcript.ts";

/** Less than this left to parse is done before threads would pay for their start and their memory. */
export const WORTH = 50 * 1024 * 1024;
/** On a heavy account three took no more memory at their peak than this thread parsing alone. A fourth took a quarter more, for less gain. */
const MOST = 3;
/** A thread that says nothing from one look to the next is given up on: it says so for every 1 MB it reads (parse-worker.ts). */
const LOOK_MS = 60_000;

/** What a thread is started with, and what it says of each path it's sent: null as it goes on, then this. */
export type Start = { version: string; own: OwnChecks };
export type Parsed = { state: object; newer: string[] };

/**
 * Parses what's left of these transcripts on a few other threads, the longest first, each whole on one of them, and calls
 * `done` as each is; nothing when there's too little to parse, or no two cores beside this thread's. It only saves time: a
 * transcript whose thread couldn't start, failed or went silent is left as it was, for the caller to read on itself. A
 * bundled host has no worker file beside it, so there that's all of them. The threads have ended when it returns.
 */
export async function parseAhead(transcripts: Transcript[], own: OwnChecks, signal: AbortSignal, log: (s: string) => void, done: (t: Transcript) => void): Promise<void> {
  const left = (t: Transcript) => t.file ? Number(t.file.size) - t.offset : 0;
  // A thread reads from the start, which costs little only while most of the file is still to come.
  const queue = transcripts.filter((t) => left(t) > t.offset).sort((a, b) => left(a) - left(b));
  const threads = Math.min(MOST, availableParallelism() - 1, queue.length);
  if (threads < 2 || signal.aborted || queue.reduce((n, t) => n + left(t), 0) < WORTH) return;
  const workers = new Set<Worker>(), stop = () => Promise.all([...workers].map((w) => w.terminate()));
  const run = () => new Promise<void>((resolve, reject) => {
    let worker: Worker, t: Transcript | undefined, over = false, silent = false;
    try {
      // Beside this file, as it is here: a .ts run from source, a .js in the package. No arguments of this process's own,
      // which could load a host's code into each thread. No `resourceLimits`: V8 ends the whole process, not the thread,
      // when a long line of tiny objects passes one in the middle of JSON.parse. The thread keeps its memory down itself.
      worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./parse-worker.ts" : "./parse-worker.js", import.meta.url),
        { workerData: { version: VERSION, own } satisfies Start, execArgv: [] });
    } catch { return resolve(); }
    workers.add(worker);
    // Nothing it says after this counts: what it had is the caller's to read.
    const end = () => { over = true; clearInterval(looks); void worker.terminate(); resolve(); };
    // Two looks with no word between them, so a computer that slept, or a host that was busy, first hears what was said.
    const looks = setInterval(() => {
      if (!silent) { silent = true; return; }
      // One stuck in a read of a dead disk may never end, so nothing waits for it.
      workers.delete(worker); worker.unref(); end();
    }, LOOK_MS);
    const next = () => { if ((t = queue.pop())) worker.postMessage(t.path); else end(); };
    worker.on("message", (parsed: Parsed | null) => {
      silent = false;
      if (over || !parsed) return;
      if (signal.aborted) return end();
      try {
        for (const v of parsed.newer) knownVersion(v, log);
        t!.take(parsed.state); done(t!); next();
      } catch (e) { reject(e); end(); }
    });
    for (const failed of ["error", "messageerror", "exit"]) worker.on(failed, end);
    next();
  });
  signal.addEventListener("abort", stop, { once: true });
  try { await Promise.all(Array.from({ length: threads }, run)); }
  finally { signal.removeEventListener("abort", stop); await stop(); }
}
