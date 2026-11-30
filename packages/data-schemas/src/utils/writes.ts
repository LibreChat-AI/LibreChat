/** Wait for every independent write before propagating a failure to recovery or invalidation. */
export async function settleWrites(
  writes: readonly (PromiseLike<unknown> | undefined)[],
): Promise<void> {
  const results = await Promise.allSettled(writes);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}
