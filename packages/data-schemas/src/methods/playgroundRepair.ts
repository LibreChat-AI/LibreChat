import type { PlaygroundHistory } from './playgroundHistory';
import { runAsSystem } from '~/config/tenantContext';
import { LEASE_TTL_MS } from '~/utils/lease';

/** A worker visits at most one batch per lease period. The timer never overlaps
 * an earlier batch, and shutdown waits for any in-flight database operation. */
export function startPlaygroundRepair(
  history: Pick<PlaygroundHistory, 'repair'>,
  onError: () => void,
  batchSize = 32,
): () => Promise<void> {
  let running: Promise<void> | undefined;
  function tick() {
    if (running) return;
    running = runAsSystem(() => history.repair(batchSize))
      .then(() => undefined, onError)
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(tick, LEASE_TTL_MS);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
