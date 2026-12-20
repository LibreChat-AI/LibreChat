import type { PlaygroundHistory } from './playgroundHistory';
import { startStorageRepair } from '~/utils/storageRepair';
import { LEASE_TTL_MS } from '~/utils/lease';

/** A worker visits at most one batch per lease period. The timer never overlaps
 * an earlier batch, and shutdown waits for any in-flight database operation. */
export function startPlaygroundRepair(
  history: Pick<PlaygroundHistory, 'repair'>,
  onError: () => void,
  batchSize = 32,
): () => Promise<void> {
  return startStorageRepair((limit) => history.repair(limit), onError, LEASE_TTL_MS, batchSize);
}
