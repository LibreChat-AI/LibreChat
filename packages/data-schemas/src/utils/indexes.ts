import type { IndexBuildOptions, IndexedModel } from './retry';
import { createIndexesWithRetry, isIndexBuildOvertaken, isManagedIndexBuild } from './retry';
import { getTenantIndexMigrationHint } from '~/migrations/tenantIndexes';
import logger from '~/config/winston';

/** Ceiling on background peer-build polling when an automatic index build is overtaken. */
const WATCH_BUILD_DEADLINE_MS = 60_000;

interface WatchedModel extends IndexedModel {
  collection: { collectionName: string } & NonNullable<IndexedModel['collection']>;
  on(event: 'index', listener: (error?: Error) => void): unknown;
}

/**
 * Background index builds fail silently unless an 'index' listener is attached (e.g. Amazon
 * DocumentDB <5.0 rejecting partialFilterExpression), leaving unique constraints unenforced with
 * no trace in the logs.
 *
 * DocumentDB also refuses a build while another one runs on the same collection, and one of two
 * equal builds in the same instant, as when two servers start together. Such a build is tried
 * again: nothing else would ask for the index before the next restart.
 */
export function watchIndexBuilds(model: WatchedModel, options?: IndexBuildOptions): void {
  let rebuilding = false;
  model.on('index', (error) => {
    if (!error) return;
    if (isIndexBuildOvertaken(error)) {
      if (rebuilding || isManagedIndexBuild(model)) return;
      rebuilding = true;
      createIndexesWithRetry(model, { peerBuildDeadlineMs: WATCH_BUILD_DEADLINE_MS, ...options })
        .catch(() => logger.debug(`Indexes for "${model.modelName}" were not rebuilt`))
        .finally(() => {
          rebuilding = false;
        });
      return;
    }
    logger.error(`Index build failed for "${model.modelName}": ${error.message}`);
    // eslint-disable-next-line no-restricted-syntax -- Collection name metadata only, no raw driver operations.
    const hint = getTenantIndexMigrationHint(model.collection.collectionName, error);
    if (hint) {
      logger.warn(hint);
    }
  });
}
