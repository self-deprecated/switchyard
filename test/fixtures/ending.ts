// How a run that takes nothing ends, for the adapters that wait for its record (src/command.ts `ended`).
import assert from "node:assert/strict";
import type { Receipt } from "../../src/contract.ts";
import { SLOW } from "./platform.ts";

/** Longer than any test may take: a receipt that comes at all came from the run's end, not from waiting this out. */
export const NEVER_MS = 60_000;
/** How long after its agent ended a process it left behind writes: later than a fixed wait after the end would last. */
export const LATE_MS = 2500;

/** The receipt, unless it's still being waited for long after the run ended. */
export async function answered(receipt: Promise<Receipt>): Promise<Receipt> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("still waiting for a run that has ended")), 12_000 * SLOW); });
  try { return await Promise.race([receipt, late]); } finally { clearTimeout(timer); }
}
export function unknown(r: Receipt) { assert.equal(r.ok, false); if (!r.ok) { assert.equal(r.unknown, true); assert.match(r.error, /won't send it again/); } }
/** A script's line that leaves a process behind, which appends `line` (an expression) to `file` (one too) once the script has gone. */
export const leaveBehind = (file: string, line: string) =>
  `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').appendFileSync(process.argv[1], process.argv[2]), ${LATE_MS})", ${file}, ${line}], { stdio: "ignore" }).unref();`;
