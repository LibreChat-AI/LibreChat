import type { MongoCheckpointRepositoryOptions } from '~/checkpoints/mongo';
import type { IndexedModel } from '~/utils/retry';
import type { IndexWait } from '~/utils/gate';
import {
  createIndexGate,
  waitForIndexGate,
  IndexesNotReadyError,
  isRetryableIndexFailure,
} from '~/utils/gate';
import { buildUserView, findUserViewGap, useUserView, USER_VIEW } from '~/models/userView';
import { listCheckpointIndexes } from '~/checkpoints/mongo';
import { publicationRepairIndex } from './chatPublication';
import { createResourceLockMethods } from './resourceLock';
import { generationFenceIndex } from './generationFence';
import { deletionJournalIndex } from './deletionJournal';
import { runAsSystem } from '~/config/tenantContext';
import { findMissingIndexes } from '~/utils/retry';
import { createEventStopModel } from './eventStop';
import { ticketIndexes } from './responseTicket';
import { createTriggerRuns } from './triggerRun';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

/** Where checkpoints are kept. Undefined where they stay in memory. */
type CheckpointStorage = Pick<
  MongoCheckpointRepositoryOptions,
  'ttl' | 'checkpointCollectionName' | 'checkpointWritesCollectionName'
>;

/** Longest wait for another server that writes the view. Nothing waits for this server meanwhile. */
const VIEW_WAIT_MS = 60_000;

export interface RunStorageMethods {
  /** Builds all of it. What cannot be built is logged and does not hold back the rest. */
  buildRunStorage: (checkpoints?: CheckpointStorage) => Promise<void>;
  /** Names what the database lacks: indexes by their collection and keys, the view of users. */
  findMissingRunStorage: (checkpoints?: CheckpointStorage) => Promise<string[]>;
  /** Has a process whose login may not read users look at them through a view. */
  useRunUsers: () => Promise<void>;
}

/**
 * What agent runs need in the database and may not create where another process executes them:
 * the indexes they would otherwise build the first time they need one, and a view of the users
 * without their secrets. The web process builds it as it starts.
 */
export function createRunStorageMethods(mongoose: typeof import('mongoose')): RunStorageMethods {
  function list(checkpoints?: CheckpointStorage): IndexedModel[] {
    const { db } = mongoose.connection;
    if (!db) throw new Error('The database is not connected');
    return [
      mongoose.models.ResourceLock,
      mongoose.models.AuditLog,
      mongoose.models.ScheduleRun,
      mongoose.models.AgentEventWatch,
      createEventStopModel(mongoose),
      publicationRepairIndex(mongoose),
      deletionJournalIndex(mongoose),
      ...ticketIndexes(mongoose),
      generationFenceIndex(mongoose),
      ...(checkpoints ? listCheckpointIndexes(db, checkpoints) : []),
    ];
  }

  const locks = createResourceLockMethods(mongoose);
  const lockView = <T>(work: (fence: () => Promise<void>) => Promise<T>): Promise<T> =>
    withStoredLease(
      locks,
      'run-users-view',
      work,
      {
        busy: () => new Error(`Another server is writing the view ${USER_VIEW}`),
        unavailable: () => {
          throw new Error(`The lock for the view ${USER_VIEW} is unavailable`);
        },
        releaseFailure: () =>
          logger.warn(`[agent host] Could not release the lock for the view ${USER_VIEW}`),
      },
      { waitMs: VIEW_WAIT_MS, indexBuildWaitMs: VIEW_WAIT_MS },
    );

  return {
    buildRunStorage: (checkpoints) =>
      runAsSystem(async () => {
        await buildUserView(mongoose, lockView).catch((error: Error) => {
          logger.error(`[agent host] The view ${USER_VIEW} was not created or updated`, error);
        });
        const deferred: Array<{
          index: IndexedModel;
          gate: (wait?: IndexWait) => Promise<void>;
          stalled: boolean;
        }> = [];
        for (const index of list(checkpoints)) {
          const gate = createIndexGate(() => index, {
            peerBuildDeadlineMs: 0,
            logPermanentFailure: false,
          });
          try {
            await gate();
          } catch (error) {
            if (isRetryableIndexFailure(error)) {
              logger.warn(
                `[agent host] Deferring index build for ${index.modelName}; retrying in background`,
                error,
              );
              deferred.push({ index, gate, stalled: error instanceof IndexesNotReadyError });
            } else {
              logger.error(`[agent host] An index of ${index.modelName} was not built`, error);
            }
          }
        }
        await createTriggerRuns(mongoose)
          .prepare()
          .catch((error: Error) => {
            logger.error('[agent host] Event subscription runs cannot be recorded yet', error);
          });
        if (deferred.length > 0) {
          const conn = mongoose.connection;
          let closed = conn.readyState === 3;
          const onClose = () => {
            closed = true;
          };
          conn.once('disconnecting', onClose);
          conn.once('close', onClose);
          const waitConnected = () =>
            new Promise<void>((resolve) => {
              if (closed || conn.readyState === 1) return resolve();
              const done = () => {
                conn.off('connected', done);
                conn.off('reconnected', done);
                conn.off('disconnecting', done);
                conn.off('close', done);
                resolve();
              };
              conn.once('connected', done);
              conn.once('reconnected', done);
              conn.once('disconnecting', done);
              conn.once('close', done);
            });
          void (async () => {
            try {
              for (const { index, gate, stalled } of deferred) {
                if (closed) break;
                await waitForIndexGate(gate, () => index.modelName, {
                  alreadyStalled: stalled,
                  shouldStop: () => closed,
                  beforeRetry: waitConnected,
                  unrefTimers: true,
                }).catch(() => undefined);
              }
            } finally {
              conn.off('disconnecting', onClose);
              conn.off('close', onClose);
            }
          })();
        }
      }),
    findMissingRunStorage: (checkpoints) =>
      runAsSystem(async () => {
        const missing = await Promise.all(
          list(checkpoints).map(async (index) =>
            (await findMissingIndexes(index)).map((keys) => `${index.modelName} ${keys}`),
          ),
        );
        const gap = await findUserViewGap(mongoose);
        return [...(gap ? [gap] : []), ...missing.flat()];
      }),
    useRunUsers: () => useUserView(mongoose),
  };
}
