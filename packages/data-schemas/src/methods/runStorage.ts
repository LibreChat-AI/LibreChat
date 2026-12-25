import type { MongoCheckpointRepositoryOptions } from '~/checkpoints/mongo';
import type { IndexedModel } from '~/utils/retry';
import { buildUserView, isUserViewMissing, useUserView, USER_VIEW } from '~/models/userView';
import { createIndexesWithRetry, findMissingIndexes } from '~/utils/retry';
import { authorizationFenceIndex } from './mcpAuthorizationFenceRetry';
import { listCheckpointIndexes } from '~/checkpoints/mongo';
import { publicationRepairIndex } from './chatPublication';
import { generationFenceIndex } from './generationFence';
import { deletionJournalIndex } from './deletionJournal';
import { runAsSystem } from '~/config/tenantContext';
import { createEventStopModel } from './eventStop';
import { ticketIndexes } from './responseTicket';
import { createTriggerRuns } from './triggerRun';
import logger from '~/config/winston';

/** Where checkpoints are kept. Undefined where they stay in memory. */
type CheckpointStorage = Pick<
  MongoCheckpointRepositoryOptions,
  'ttl' | 'checkpointCollectionName' | 'checkpointWritesCollectionName'
>;

export interface RunStorageMethods {
  /** Builds all of it. What cannot be built is logged and does not hold back the rest. */
  buildRunStorage: (checkpoints?: CheckpointStorage) => Promise<void>;
  /** Names what is not there: indexes by their collection and keys. */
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
      authorizationFenceIndex(mongoose),
      ...(checkpoints ? listCheckpointIndexes(db, checkpoints) : []),
    ];
  }

  return {
    buildRunStorage: (checkpoints) =>
      runAsSystem(async () => {
        await buildUserView(mongoose).catch((error: Error) => {
          logger.warn(`[agent host] The view ${USER_VIEW} was not created: ${error.message}`);
        });
        for (const index of list(checkpoints)) {
          await createIndexesWithRetry(index).catch((error: Error) => {
            logger.error(`[agent host] An index of ${index.modelName} was not built`, error);
          });
        }
        await createTriggerRuns(mongoose)
          .prepare()
          .catch((error: Error) => {
            logger.error('[agent host] Event subscription runs cannot be recorded yet', error);
          });
      }),
    findMissingRunStorage: (checkpoints) =>
      runAsSystem(async () => {
        const missing = await Promise.all(
          list(checkpoints).map(async (index) =>
            (await findMissingIndexes(index)).map((keys) => `${index.modelName} ${keys}`),
          ),
        );
        const view = (await isUserViewMissing(mongoose)) ? [USER_VIEW] : [];
        return [...view, ...missing.flat()];
      }),
    useRunUsers: () => useUserView(mongoose),
  };
}
