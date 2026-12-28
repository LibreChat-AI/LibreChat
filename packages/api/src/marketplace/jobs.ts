import { getMarketplaceConfig } from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { ListingJobRunner, ListingJobRunnerDeps } from './moderation/jobs';
import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import type { InstallRepair, InstallRepairDeps } from './install/repair';
import type { DistributedLock } from '~/cache/lock';
import type { TakedownDb } from './install/db';
import type { BlobSweep } from './blobs';
import {
  startInstallRepair,
  createInstallBanCheck,
  createInstallAccessCheck,
  createInstallRequestBuilder,
} from './install/repair';
import { createCopyTakedownSteps } from './install/takedown';
import { createPromptCacheHooks } from './install/hooks';
import { startListingJobs } from './moderation/jobs';
import { startBlobSweep } from './blobs';

export interface MarketplaceJobsDeps {
  /** Plain string-id methods only: what the job runner, the repair sweep and the takedown steps call. */
  db: ListingJobRunnerDeps['db'] &
    InstallRepairDeps['db'] &
    TakedownDb &
    Parameters<typeof startBlobSweep>[1]['db'];
  installers: InstallRepairDeps['installers'];
  lock: DistributedLock;
  getAppConfig: Parameters<typeof createInstallRequestBuilder>[0]['getAppConfig'];
  getRoleByName: Parameters<typeof createInstallAccessCheck>[0];
  getUserById: Parameters<typeof createInstallRequestBuilder>[0]['getUserById'];
  /** The linked-instructions cache, cleared for each prompt copy a takedown just disabled. */
  promptCache?: LinkedInstructionsCache;
  /** The ban middleware the routes mount; repair runs it for the install's user. */
  checkBan: Parameters<typeof createInstallBanCheck>[0];
  checkPermission: InstallRepairDeps['checkPermission'];
  getUserPrincipals?: InstallRepairDeps['getUserPrincipals'];
  /** Takedown steps owned by other kinds (an MCP listing's server). */
  steps?: ListingJobRunnerDeps['steps'];
  /** Applies an MCP listing's approved config after a failed commit; see `ListingMCP.activate`. */
  materialize?: ListingJobRunnerDeps['materialize'];
  /** Returns true once process shutdown has started, refusing new starts. */
  isShuttingDown?: () => boolean;
}

export interface MarketplaceJobs {
  listingJobs: ListingJobRunner | null;
  blobSweep: BlobSweep | null;
  installRepair: InstallRepair | null;
  stop: () => Promise<void>;
}

const stopJob = (job: { stop: () => Promise<void> } | null): Promise<void> =>
  job ? Promise.resolve().then(() => job.stop()) : Promise.resolve();

/**
 * Starts the Marketplace v2 takedown, blob sweep, and install repair jobs. All are no-ops while
 * `marketplace.enabled` is off or shutdown is in progress, so a deployment without the marketplace
 * runs no timer or query.
 */
export function startMarketplaceJobs(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: MarketplaceJobsDeps,
): MarketplaceJobs {
  if (deps.isShuttingDown?.()) {
    return {
      listingJobs: null,
      blobSweep: null,
      installRepair: null,
      stop: async () => undefined,
    };
  }
  const { db, installers, lock, isShuttingDown } = deps;
  const { batchSize } = getMarketplaceConfig(config?.marketplace).takedown;
  const listingDeps: ListingJobRunnerDeps = {
    db,
    lock,
    isShuttingDown,
    steps: {
      ...createCopyTakedownSteps(
        db,
        batchSize,
        deps.promptCache && createPromptCacheHooks(deps.promptCache).onRemoved,
      ),
      ...deps.steps,
    },
    materialize: deps.materialize,
  };
  const repairDeps: InstallRepairDeps = {
    db,
    installers,
    lock,
    isShuttingDown,
    checkPermission: deps.checkPermission,
    getRoleByName: deps.getRoleByName,
    getUserPrincipals: deps.getUserPrincipals,
    isBanned: createInstallBanCheck(deps.checkBan),
    buildRequest: createInstallRequestBuilder(deps),
    canInstall: createInstallAccessCheck(deps.getRoleByName),
  };

  let blobSweep: BlobSweep | null = null;
  let listingJobs: ListingJobRunner | null = null;
  let installRepair: InstallRepair | null = null;
  try {
    blobSweep = startBlobSweep(config, { db, lock, isShuttingDown });
    listingJobs = startListingJobs(config, listingDeps);
    installRepair = startInstallRepair(config, repairDeps);
  } catch (error) {
    void Promise.allSettled([stopJob(blobSweep), stopJob(listingJobs), stopJob(installRepair)]);
    throw error;
  }

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopping != null) {
      return stopping;
    }
    stopping = Promise.allSettled([
      stopJob(listingJobs),
      stopJob(blobSweep),
      stopJob(installRepair),
    ]).then((results) => {
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (rejected) {
        throw rejected.reason;
      }
    });
    return stopping;
  };

  return { listingJobs, blobSweep, installRepair, stop };
}
