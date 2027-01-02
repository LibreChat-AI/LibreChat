import { randomUUID } from 'node:crypto';
import { FileSources, DEFAULT_SKILL_DELETION_CLEANUP_CONCURRENCY } from 'librechat-data-provider';
import type {
  AppConfig,
  SkillDeletionRecord,
  SkillDeletionFileRecord,
  SkillLifecycleMethods,
  SkillUploadIntentRecord,
} from '@librechat/data-schemas';
import type { SkillDeletionDeps, SkillDeletionProgress } from './deletion';
import type { ServerRequest, StrategyFunctions } from '~/types';
import type { LegacySkillDeletionResult } from './cleanup';
import { runSkillDeletion, SkillDeletionClaimLostError } from './deletion';
import { parseS3Key, resolveStoredS3Key } from '~/storage/s3/crud';
import { createConcurrencyLimiter } from '~/utils/promise';
import { getStorageMetadata } from '~/storage/metadata';
import { getSafeErrorMetadata } from '~/utils/errors';

type Persistence = Omit<
  SkillDeletionDeps,
  'deleteBlob' | 'deleteReservedBlob' | 'completeSkillDeletion'
> & {
  ownsLegacySkillBlob: SkillLifecycleMethods['ownsLegacySkillBlob'];
  stopSkillUploadCleanup: SkillLifecycleMethods['stopSkillUploadCleanup'];
  completeSkillDeletion: (id: string, owner: string) => Promise<boolean>;
  discoverUnjournaledDeletions: (limit: number) => Promise<number>;
  listSkillDeletionTombstones: (limit: number) => Promise<SkillDeletionRecord[]>;
  claimSkillDeletion: (id: string, owner: string, leaseMs: number) => Promise<boolean>;
  refreshSkillDeletionClaim: (id: string, owner: string, leaseMs: number) => Promise<boolean>;
  noteSkillDeletionAttempt: (id: string) => Promise<void>;
  releaseSkillDeletionClaim: (id: string, owner: string) => Promise<void>;
  scheduleSkillDeletionRecheck: (id: string, owner: string, delayMs: number) => Promise<boolean>;
  listAbandonedSkillUploadIntents: (limit: number) => Promise<SkillUploadIntentRecord[]>;
  claimAbandonedSkillUploadIntent: (
    fileId: string,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  refreshAbandonedSkillUploadIntentClaim: (
    fileId: string,
    owner: string,
    leaseMs: number,
  ) => Promise<boolean>;
  noteAbandonedSkillUploadIntentAttempt: (fileId: string) => Promise<void>;
  releaseAbandonedSkillUploadIntentClaim: (fileId: string, owner: string) => Promise<void>;
  scheduleAbandonedSkillUploadIntentRecheck: (
    fileId: string,
    owner: string,
    delayMs: number,
  ) => Promise<boolean>;
  skillFileExistsForIntent: (skillId: string, fileId: string) => Promise<boolean>;
};

interface SkillDeletionServiceDeps {
  persistence: Persistence;
  loadConfig: () => Promise<AppConfig | undefined>;
  getStrategyFunctions: (source: string) => Partial<StrategyFunctions>;
  runAsSystem: <T>(callback: () => Promise<T>) => Promise<T>;
  logger: Pick<Console, 'error' | 'warn'>;
  isShuttingDown?: () => boolean;
}

export interface SkillDeletionSweepOptions {
  sweepIntervalMs: number;
  claimLeaseMs: number;
  batchSize: number;
}

export interface SkillDeletionService {
  deleteSkillById: (skillId: string) => Promise<SkillDeletionProgress>;
  deleteSkillForLegacy: (skillId: string) => Promise<LegacySkillDeletionResult>;
  startSkillDeletionSweep: (options?: Partial<SkillDeletionSweepOptions>) => {
    stop: () => Promise<void>;
    runOnce: () => Promise<void>;
  };
}

class UnsafeLegacyBlobError extends Error {}

type CleanupLimiter = ReturnType<typeof createConcurrencyLimiter>;

/** The legacy server supplies storage, database, and context dependencies; it owns no worker logic. */
export function createSkillDeletionService(deps: SkillDeletionServiceDeps): SkillDeletionService {
  const isShuttingDown = deps.isShuttingDown ?? (() => false);
  async function deleteStoredBlob(
    skillId: string,
    record: SkillDeletionFileRecord | SkillUploadIntentRecord,
    config: AppConfig | undefined,
    assertClaim: () => Promise<void>,
  ) {
    const file: SkillDeletionFileRecord =
      'file_id' in record
        ? record
        : {
            author: record.author,
            tenantId: record.tenantId,
            source: record.source,
            file_id: record.fileId,
            filepath: record.storageKey,
            ...getStorageMetadata({ filepath: record.storageKey, source: record.source }),
          };
    let storageTenant = file.tenantId;
    if (file.source === FileSources.s3 && file.tenantId != null) {
      const storageKey = resolveStoredS3Key(file);
      if (storageKey.startsWith('uploads/')) {
        const key = parseS3Key(storageKey);
        const prefix = `${file.file_id}__`;
        if (
          file.tenantId !== 'default' ||
          !file.file_id ||
          key?.userId !== file.author ||
          !key.fileName.startsWith(prefix) ||
          key.fileName.length === prefix.length ||
          key.fileName.includes('/') ||
          !(await deps.persistence.ownsLegacySkillBlob({
            skillId,
            fileId: file.file_id,
            tenantId: file.tenantId,
            author: file.author,
            // Replacement can persist the original S3 URL as the intent's storage key.
            storageKey: record.storageKey ?? file.filepath,
            kind: 'file_id' in record ? 'file' : 'intent',
          }))
        ) {
          throw new UnsafeLegacyBlobError();
        }
        // Only the stored key predates tenant prefixes. Keep the caller tenant intact.
        await assertClaim();
        storageTenant = undefined;
      }
    }
    const strategy = deps.getStrategyFunctions(file.source);
    if (!strategy.deleteFile) {
      throw new Error(`Skill storage backend ${file.source} has no deletion strategy`);
    }
    const ownerId = file.author;
    await strategy.deleteFile(
      {
        config,
        user: { id: ownerId, _id: ownerId, tenantId: file.tenantId },
      } as unknown as ServerRequest,
      {
        filepath: file.filepath,
        storageKey: file.storageKey,
        storageRegion: file.storageRegion,
        user: ownerId,
        tenantId: storageTenant,
      },
    );
  }

  function pendingDeletion(found: boolean): SkillDeletionProgress {
    return {
      found,
      deleted: false,
      skillAbsent: !found,
      cleanupComplete: !found,
      failedSteps: [],
    };
  }

  function completedDeletion(): SkillDeletionProgress {
    return {
      found: true,
      deleted: true,
      skillAbsent: true,
      cleanupComplete: true,
      failedSteps: [],
    };
  }

  /** Each request or sweep item owns a distinct claim; same-owner reentry would bypass exclusion. */
  async function deleteWithClaim(
    skillId: string,
    claimLeaseMs: number,
    loadedConfig: AppConfig | undefined | null = null,
    limitBlob?: CleanupLimiter,
  ): Promise<SkillDeletionProgress> {
    const journal =
      (await deps.persistence.beginSkillDeletion(skillId)) ??
      (await deps.persistence.getSkillDeletion(skillId));
    if (!journal) return pendingDeletion(false);
    const config = loadedConfig === null ? await deps.loadConfig() : loadedConfig;
    if (config?.skillDeletion?.finalizationEnabled !== true) {
      return journal.completedAt
        ? completedDeletion()
        : { ...pendingDeletion(true), cleanupDeferred: true };
    }
    const owner = randomUUID();
    if (!(await deps.persistence.claimSkillDeletion(skillId, owner, claimLeaseMs))) {
      // A completed tombstone may be deliberately deferred until its next cold audit.
      // Re-read it: another worker could have reopened it after the first lookup.
      if ((await deps.persistence.getSkillDeletion(skillId))?.completedAt) {
        return completedDeletion();
      }
      return pendingDeletion(true);
    }
    let lost = false;
    const assertClaim = async () => {
      if (lost) throw new SkillDeletionClaimLostError();
      try {
        const retained = await deps.persistence.refreshSkillDeletionClaim(
          skillId,
          owner,
          claimLeaseMs,
        );
        if (!retained) {
          lost = true;
          throw new SkillDeletionClaimLostError();
        }
      } catch (error) {
        lost = true;
        throw error;
      }
    };
    const heartbeats = new Set<Promise<void>>();
    const heartbeat = setInterval(() => {
      const refresh = assertClaim()
        .catch((error) =>
          deps.logger.error(
            '[skill deletion] Claim heartbeat failed:',
            getSafeErrorMetadata(error),
          ),
        )
        .finally(() => {
          heartbeats.delete(refresh);
        });
      heartbeats.add(refresh);
    }, claimLeaseMs / 4);
    heartbeat.unref?.();
    const remove = (record: SkillDeletionFileRecord | SkillUploadIntentRecord) => {
      const run = () => deleteStoredBlob(skillId, record, config, assertClaim);
      return limitBlob ? limitBlob(run) : run();
    };
    try {
      const progress = await runSkillDeletion(
        skillId,
        {
          ...deps.persistence,
          completeSkillDeletion: (id) => deps.persistence.completeSkillDeletion(id, owner),
          deleteBlob: remove,
          deleteReservedBlob: remove,
        },
        config?.fileConfig?.skills?.deletionCleanupConcurrency,
        assertClaim,
        journal,
        config?.skillDeletion?.batchSize,
      );
      if (progress.cleanupComplete) {
        await assertClaim();
        const scheduled = await deps.persistence.scheduleSkillDeletionRecheck(
          skillId,
          owner,
          config?.skillDeletion?.recheckIntervalMs ?? 3_600_000,
        );
        if (!scheduled) {
          lost = true;
          throw new SkillDeletionClaimLostError();
        }
      }
      return progress;
    } catch (error) {
      if (error instanceof SkillDeletionClaimLostError) return pendingDeletion(true);
      throw error;
    } finally {
      clearInterval(heartbeat);
      if (heartbeats.size > 0) {
        await Promise.allSettled(heartbeats);
      }
      if (!lost) {
        try {
          await assertClaim();
          await deps.persistence.noteSkillDeletionAttempt(skillId);
        } catch (error) {
          deps.logger.error(
            `[skill deletion] Attempt timestamp failed for ${skillId}:`,
            getSafeErrorMetadata(error),
          );
        }
      }
      try {
        await deps.persistence.releaseSkillDeletionClaim(skillId, owner);
      } catch (error) {
        deps.logger.error(
          `[skill deletion] Claim release failed for ${skillId}:`,
          getSafeErrorMetadata(error),
        );
      }
    }
  }

  async function deleteSkillById(skillId: string) {
    const config = await deps.loadConfig();
    return deleteWithClaim(skillId, config?.skillDeletion?.claimLeaseMs ?? 120_000, config);
  }

  async function deleteSkillForLegacy(skillId: string): Promise<LegacySkillDeletionResult> {
    const progress = await deleteSkillById(skillId);
    return {
      deleted: progress.deleted,
      skillAbsent: progress.skillAbsent,
      skillHidden: progress.found || progress.skillAbsent,
      cleanupComplete: progress.cleanupComplete,
      ...(progress.cleanupDeferred && { cleanupDeferred: true }),
      failedCleanupSteps: progress.failedSteps,
      blobCleanupManaged: true,
    };
  }

  /** Completed tombstones remain eligible for cold audits: delayed writers may surface later. */
  function startSkillDeletionSweep(options: Partial<SkillDeletionSweepOptions> = {}) {
    const { sweepIntervalMs = 60_000, claimLeaseMs = 120_000, batchSize = 100 } = options;
    if (isShuttingDown()) {
      return {
        stop: async () => {},
        runOnce: async () => {},
      };
    }
    let stopped = false;
    let active: Promise<void> | undefined;
    let interval: NodeJS.Timeout | undefined;
    async function sweepAbandonedIntents() {
      if (stopped || isShuttingDown()) return;
      const intents = await deps.persistence.listAbandonedSkillUploadIntents(batchSize);
      if (intents.length === 0) return;
      const config = await deps.loadConfig();
      const recheckIntervalMs = config?.skillDeletion?.recheckIntervalMs ?? 3_600_000;
      const limit = createConcurrencyLimiter(
        config?.fileConfig?.skills?.deletionCleanupConcurrency ??
          DEFAULT_SKILL_DELETION_CLEANUP_CONCURRENCY,
      );
      const results = await Promise.allSettled(
        intents.map((intent) =>
          limit(async () => {
            if (stopped || isShuttingDown()) return;
            const { fileId } = intent;
            const owner = randomUUID();
            if (
              !(await deps.persistence.claimAbandonedSkillUploadIntent(fileId, owner, claimLeaseMs))
            ) {
              return;
            }
            let lost = false;
            const assertClaim = async () => {
              if (lost) throw new SkillDeletionClaimLostError();
              try {
                const retained = await deps.persistence.refreshAbandonedSkillUploadIntentClaim(
                  fileId,
                  owner,
                  claimLeaseMs,
                );
                if (!retained) {
                  lost = true;
                  throw new SkillDeletionClaimLostError();
                }
              } catch (error) {
                lost = true;
                throw error;
              }
            };
            const heartbeats = new Set<Promise<void>>();
            const heartbeat = setInterval(() => {
              const refresh = assertClaim()
                .catch((error) =>
                  deps.logger.error(
                    '[skill upload intent] Claim heartbeat failed:',
                    getSafeErrorMetadata(error),
                  ),
                )
                .finally(() => {
                  heartbeats.delete(refresh);
                });
              heartbeats.add(refresh);
            }, claimLeaseMs / 4);
            heartbeat.unref?.();
            try {
              const skillId = intent.skillId;
              await assertClaim();
              if (await deps.persistence.getSkillDeletion(skillId)) {
                // Whole-Skill deletion owns intents for this Skill.
                await assertClaim();
                if (
                  !(await deps.persistence.scheduleAbandonedSkillUploadIntentRecheck(
                    fileId,
                    owner,
                    recheckIntervalMs,
                  ))
                ) {
                  lost = true;
                  throw new SkillDeletionClaimLostError();
                }
                return;
              }
              await assertClaim();
              if (await deps.persistence.skillFileExistsForIntent(skillId, fileId)) {
                deps.logger.warn(
                  `[skill upload intent] ${fileId} still has a file row; retaining blob`,
                );
                await assertClaim();
                if (
                  !(await deps.persistence.scheduleAbandonedSkillUploadIntentRecheck(
                    fileId,
                    owner,
                    recheckIntervalMs,
                  ))
                ) {
                  lost = true;
                  throw new SkillDeletionClaimLostError();
                }
                return;
              }
              await assertClaim();
              try {
                await deleteStoredBlob(skillId, intent, config, assertClaim);
              } catch (error) {
                if (!(error instanceof UnsafeLegacyBlobError) || intent.state !== 'committed') {
                  throw error;
                }
                await assertClaim();
                const withdrawn = await deps.persistence.stopSkillUploadCleanup(fileId, owner);
                lost = true;
                if (!withdrawn) throw new SkillDeletionClaimLostError();
                deps.logger.warn(
                  `[skill upload intent] Unsafe legacy key for ${fileId}, cleanup stopped`,
                );
                return;
              }
              await assertClaim();
              await deps.persistence.markSkillUploadIntentCleaned(fileId);
              await assertClaim();
              if (
                !(await deps.persistence.scheduleAbandonedSkillUploadIntentRecheck(
                  fileId,
                  owner,
                  recheckIntervalMs,
                ))
              ) {
                lost = true;
                throw new SkillDeletionClaimLostError();
              }
            } catch (error) {
              deps.logger.error(
                `[skill upload intent] Cleanup failed for ${fileId}:`,
                getSafeErrorMetadata(error),
              );
            } finally {
              clearInterval(heartbeat);
              if (heartbeats.size > 0) {
                await Promise.allSettled(heartbeats);
              }
              if (!lost) {
                try {
                  await assertClaim();
                  await deps.persistence.noteAbandonedSkillUploadIntentAttempt(fileId);
                } catch (error) {
                  deps.logger.error(
                    `[skill upload intent] Attempt timestamp failed for ${fileId}:`,
                    getSafeErrorMetadata(error),
                  );
                }
              }
              try {
                await deps.persistence.releaseAbandonedSkillUploadIntentClaim(fileId, owner);
              } catch (error) {
                deps.logger.error(
                  `[skill upload intent] Claim release failed for ${fileId}:`,
                  getSafeErrorMetadata(error),
                );
              }
            }
          }),
        ),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          deps.logger.error(
            '[skill upload intent] Sweep item failed:',
            getSafeErrorMetadata(result.reason),
          );
        }
      }
    }
    function tick(): Promise<void> {
      if (stopped || isShuttingDown() || active != null) {
        return Promise.resolve();
      }
      const pass = (async () => {
        try {
          await deps.runAsSystem(async () => {
            try {
              await deps.persistence.discoverUnjournaledDeletions(batchSize);
              if (stopped || isShuttingDown()) return;
              const tombstones = await deps.persistence.listSkillDeletionTombstones(batchSize);
              if (stopped || isShuttingDown()) return;
              const config = await deps.loadConfig();
              if (config?.skillDeletion?.finalizationEnabled === true) {
                const concurrency =
                  config?.fileConfig?.skills?.deletionCleanupConcurrency ??
                  DEFAULT_SKILL_DELETION_CLEANUP_CONCURRENCY;
                // Bound both active tombstones and their aggregate provider calls;
                // each Skill also bounds its own file fanout in runSkillDeletion.
                const limitTombstones = createConcurrencyLimiter(concurrency);
                const limitBlob = createConcurrencyLimiter(concurrency);
                await Promise.all(
                  tombstones.map((tombstone) =>
                    limitTombstones(async () => {
                      if (stopped || isShuttingDown()) return;
                      const skillId = tombstone.skillId;
                      try {
                        const progress = await deleteWithClaim(
                          skillId,
                          claimLeaseMs,
                          config,
                          limitBlob,
                        );
                        if (!progress.cleanupComplete) {
                          // A live upload is never timed out automatically. Operators must verify
                          // its writer is dead before explicitly abandoning the intent.
                          deps.logger.warn(
                            `[skill deletion] ${skillId} pending manual/retry cleanup: ${progress.failedSteps.join(', ')}`,
                          );
                        }
                      } catch (error) {
                        deps.logger.error(
                          `[skill deletion] Cleanup failed for ${skillId}:`,
                          getSafeErrorMetadata(error),
                        );
                      }
                    }),
                  ),
                );
              }
            } finally {
              // Active Skills can own abandoned upload intents with no deletion tombstone.
              if (!stopped && !isShuttingDown()) {
                await sweepAbandonedIntents();
              }
            }
          });
        } catch (error) {
          deps.logger.error('[skill deletion] Sweep failed:', getSafeErrorMetadata(error));
        } finally {
          active = undefined;
        }
      })();
      active = pass;
      return pass;
    }
    interval = setInterval(() => {
      void tick();
    }, sweepIntervalMs);
    interval.unref?.();
    void tick();
    const stop = async (): Promise<void> => {
      stopped = true;
      if (interval != null) {
        clearInterval(interval);
        interval = undefined;
      }
      await active;
    };
    return { stop, runOnce: tick };
  }

  return { deleteSkillById, deleteSkillForLegacy, startSkillDeletionSweep };
}
