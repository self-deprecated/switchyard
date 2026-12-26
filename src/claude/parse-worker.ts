// One of the threads a long first start parses on (ahead.ts): it's sent a transcript's path and says what it parsed to.
import { Session } from "node:inspector";
import { parentPort, workerData } from "node:worker_threads";
import { VERSION } from "../version.ts";
import type { Parsed, Start } from "./ahead.ts";
import { newerVersions } from "./registry.ts";
import { Transcript } from "./transcript.ts";

/** How much is read between two words that it's still going. */
const STEP = 1024 * 1024;
/**
 * How much is parsed between two collections. V8 lets a new thread's heap grow past 200 MB before it collects any of it, and
 * nearly all of that is lines already done with. Its inspector is the one way to ask that isn't a flag for the whole process;
 * where there's none, this file doesn't load, and the host parses for itself.
 */
const COLLECT = 64 * 1024 * 1024;

const start = workerData as Start | null;
// A package upgraded under a running host leaves it another version's file here, which may read or hand over a transcript
// differently: that one listens for nothing, so it ends at once and the host parses for itself.
if (start?.version === VERSION && parentPort) {
  const port = parentPort, session = new Session();
  let parsed = 0;
  session.connect();
  port.on("message", (path: string) => {
    const t = new Transcript(path, () => {}, start.own);
    // Until it's at the end, gets no further (the file is gone, or was cut short), or starts again with another file.
    for (let from = -1; t.offset > from && t.more; ) {
      from = t.offset;
      t.read(from + STEP);
      port.postMessage(null);
      if ((parsed += Math.max(0, t.offset - from)) >= COLLECT) { parsed = 0; session.post("HeapProfiler.collectGarbage"); }
    }
    port.postMessage({ state: t.handOver(), newer: [...newerVersions] } satisfies Parsed);
  });
}
