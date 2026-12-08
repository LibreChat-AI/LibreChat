import { randomUUID } from 'node:crypto';
import { meiliRetentionSchema } from 'librechat-data-provider';
import type {
  AppConfig,
  ResourceLockAcquireData,
  ResourceLockReleaseData,
} from '@librechat/data-schemas';
import type { Logger } from 'winston';
import { createIdleRecoveryLoop } from '../agents/recovery';
import { getSafeErrorMetadata } from '../utils/errors';
import { isEnabled } from '../utils/common';

type Index = {
  cleanupExpiredMeiliIndex?: (limit: number, fence: () => Promise<boolean>) => Promise<void>;
};

type Dependencies = {
  env: NodeJS.ProcessEnv;
  indexes: Record<string, Index>;
  locks: {
    acquireResourceLock: (input: ResourceLockAcquireData) => Promise<boolean>;
    renewResourceLock: (input: ResourceLockAcquireData) => Promise<boolean>;
    releaseResourceLock: (input: ResourceLockReleaseData) => Promise<boolean>;
  };
  logger: Pick<Logger, 'warn'>;
};

export function startMeiliRetention(
  config: AppConfig['config']['meiliRetention'],
  { env, indexes, locks, logger }: Dependencies,
): () => Promise<void> {
  const { intervalMs, batchSize } = meiliRetentionSchema.parse(config ?? {});
  const targets = [indexes.Message, indexes.Conversation];
  if (
    !intervalMs ||
    !isEnabled(env.SEARCH) ||
    isEnabled(env.MEILI_NO_SYNC) ||
    !targets.some((target) => target?.cleanupExpiredMeiliIndex)
  ) {
    return async () => {};
  }

  const { acquireResourceLock, renewResourceLock, releaseResourceLock } = locks;
  const report = (error: unknown) =>
    logger.warn('[meiliRetention] Sweep failed', getSafeErrorMetadata(error));
  const loop = createIdleRecoveryLoop({
    initialDelayMs: intervalMs,
    intervalMs,
    maxIdleIntervalMs: intervalMs,
    onError: report,
    scan: async () => {
      // Leave time for the existing Meili request and task wait timeouts.
      const lease = { key: 'meili-retention', ownerId: randomUUID(), ttlMs: 30_000 };
      if (!(await acquireResourceLock(lease))) return false;
      try {
        for (const target of targets) {
          try {
            await target?.cleanupExpiredMeiliIndex?.(batchSize, () => renewResourceLock(lease));
          } catch (error) {
            report(error);
          }
        }
      } finally {
        await releaseResourceLock(lease);
      }
      return false;
    },
  });
  void loop.start();
  return loop.stop;
}
