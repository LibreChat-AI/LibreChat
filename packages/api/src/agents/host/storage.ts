import { logger } from '@librechat/data-schemas';
import type { AppConfig, RunStorageMethods } from '@librechat/data-schemas';
import { resolveCheckpointerConfig } from '../checkpoints/config';
import { isShutdownInProgress } from '~/app/shutdown';

const RECHECK_MS = 2000;

function checkpointsOf(config?: AppConfig) {
  const { type, ttlSeconds, ...names } = resolveCheckpointerConfig(
    config?.endpoints?.agents?.checkpointer,
  );
  return type === 'memory' ? undefined : { ...names, ttl: ttlSeconds };
}

/**
 * The web process's part: builds what runs need in the database, which the process that executes
 * them may not do. Nothing waits for it here; that process is not ready before they are there.
 */
export async function buildRunHostStorage(
  { buildRunStorage }: Pick<RunStorageMethods, 'buildRunStorage'>,
  config?: AppConfig,
): Promise<void> {
  try {
    await buildRunStorage(checkpointsOf(config));
  } catch (error) {
    logger.error('[agent host] What agent runs need in the database was not built', error);
  }
}

/** Waits until everything runs need in the database is there, and logs what is not. */
export async function awaitRunStorage(
  { findMissingRunStorage }: Pick<RunStorageMethods, 'findMissingRunStorage'>,
  config: AppConfig,
  recheckMs: number = RECHECK_MS,
): Promise<void> {
  const checkpoints = checkpointsOf(config);
  let named = '';
  while (!isShutdownInProgress()) {
    const missing = (await findMissingRunStorage(checkpoints)).join(', ');
    if (missing === '') return;
    if (missing !== named) {
      logger.warn(`[agent host] Not ready: the web process has yet to build ${missing}`);
      named = missing;
    }
    await new Promise((resolve) => setTimeout(resolve, recheckMs));
  }
  throw new Error('Shut down before the database was ready for agent runs');
}
