const { startMarketplaceJobs, isShutdownInProgress } = require('@librechat/api');
const { CacheKeys } = require('librechat-data-provider');
const { getLogStores } = require('~/cache');
const { distributedLock } = require('~/cache/distributedLock');
const { getAppConfig } = require('~/server/services/Config');
/* Not `~/server/middleware`: it also builds the rate limiters, which have to wait until the startup
 * checks have applied `rateLimits` from librechat.yaml. */
const checkBan = require('~/server/middleware/checkBan');
const { checkPermission } = require('~/server/services/PermissionService');
const { installers, listingMCP } = require('./MarketplaceInstallers');
const db = require('~/models');

/** Starts the Marketplace v2 takedown and install repair sweeps; both are no-ops while `marketplace.enabled` is off. */
module.exports = {
  startMarketplaceJobs: (config) =>
    startMarketplaceJobs(config, {
      db,
      installers,
      lock: distributedLock,
      getAppConfig,
      getRoleByName: db.getRoleByName,
      getUserById: db.getUserById,
      getUserPrincipals: db.getUserPrincipals,
      checkBan,
      promptCache: getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS),
      steps: { mcpServer: listingMCP.takedown },
      materialize: listingMCP.activate,
      checkPermission,
      isShuttingDown: isShutdownInProgress,
    }),
};
