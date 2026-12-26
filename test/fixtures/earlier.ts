// What a report says of the replies before its own (`Report.earlier`), held against what `replies` gives.
import assert from "node:assert/strict";
import type { Adapter } from "../../src/contract.ts";

/**
 * That a report's `earlier` has `count` times, newest first, and each is the very `at` that `replies` gives for that reply:
 * a time off by a millisecond would be a reply that's missing for ever.
 */
export async function countsEarlier(adapter: Pick<Adapter, "report"> & Required<Pick<Adapter, "replies">>, id: string, count: number): Promise<void> {
  // The report first: `replies` may read more of a session, which would then be at hand.
  const { reply, earlier } = await adapter.report(id), replies = await adapter.replies(id);
  assert.equal(reply?.at, replies[0]?.at);
  assert.deepEqual(earlier, replies.slice(1, 10).map((r) => r.at));
  assert.equal(earlier?.length, count);
  assert.deepEqual((await adapter.report(id)).earlier, earlier, "and the same after");
}
