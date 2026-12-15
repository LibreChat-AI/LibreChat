import { getMarketplaceConfig } from 'librechat-data-provider';
import type { TMarketplaceConfigInput } from 'librechat-data-provider';
import type { LinkedInstructionsCache } from '~/agents/instructions/linked';
import type { ListingJobRunnerDeps } from './moderation/jobs';
import type { InstallRepairDeps } from './install/repair';
import type { DistributedLock } from '~/cache/lock';
import type { TakedownDb } from './install/db';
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
}

/**
 * Starts the Marketplace v2 takedown and install repair sweeps. Both are no-ops while
 * `marketplace.enabled` is off, so a deployment without the marketplace runs no timer or query.
 */
export function startMarketplaceJobs(
  config: { marketplace?: TMarketplaceConfigInput } | undefined,
  deps: MarketplaceJobsDeps,
): void {
  const { db, installers, lock } = deps;
  const { batchSize } = getMarketplaceConfig(config?.marketplace).takedown;
  startListingJobs(config, {
    db,
    lock,
    steps: {
      ...createCopyTakedownSteps(
        db,
        batchSize,
        deps.promptCache && createPromptCacheHooks(deps.promptCache).onRemoved,
      ),
      ...deps.steps,
    },
    materialize: deps.materialize,
  } satisfies ListingJobRunnerDeps);
  startBlobSweep(config, { db, lock });
  startInstallRepair(config, {
    db,
    installers,
    lock,
    checkPermission: deps.checkPermission,
    getRoleByName: deps.getRoleByName,
    getUserPrincipals: deps.getUserPrincipals,
    isBanned: createInstallBanCheck(deps.checkBan),
    buildRequest: createInstallRequestBuilder(deps),
    canInstall: createInstallAccessCheck(deps.getRoleByName),
  });
}
