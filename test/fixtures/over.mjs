// How a test ends the fake agents it started that still run: it says it's over in their folder, and each ends itself. Never
// by their process ids: most have ended by then, and Windows soon gives an id to another process, such as another test's.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** In a fake: ends it once the test that `dir` belongs to is over, or has removed it. */
export const endWith = (dir) => { setInterval(() => { if (existsSync(join(dir, "over")) || !existsSync(dir)) process.exit(0); }, 20).unref(); };
/** In a test, before it removes `dir`. */
export const over = (dir) => { writeFileSync(join(dir, "over"), ""); };
