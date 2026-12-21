import { runAsSystem } from '~/config/tenantContext';

/** A storage recovery batch never overlaps its predecessor or outlives shutdown. */
export function startStorageRepair(
  repair: (limit: number) => Promise<unknown>,
  onError: () => void,
  intervalMs: number,
  batchSize: number,
): () => Promise<void> {
  let running: Promise<void> | undefined;
  function tick() {
    if (running) return;
    running = runAsSystem(() => repair(batchSize))
      .then(() => undefined, onError)
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
