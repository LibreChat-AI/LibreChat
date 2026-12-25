import type { createIndexesWithRetry } from '~/utils/retry';
import { createIndexGate } from '~/utils/gate';

/** Unique indexes are correctness fences, even when automatic indexing is disabled. */
export function createChannelIndexGate(
  models: () => Array<Parameters<typeof createIndexesWithRetry>[0]>,
): () => Promise<void> {
  return createIndexGate(models);
}
