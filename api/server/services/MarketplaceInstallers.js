const { createMarketplaceInstallers } = require('@librechat/api');
const { CacheKeys } = require('librechat-data-provider');
const { grantPermission } = require('~/server/services/PermissionService');
const { getLogStores } = require('~/cache');
const db = require('~/models');

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
const { installers } = createMarketplaceInstallers({
  db,
  grantPermission,
  caches: { linkedInstructions: getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS) },
});

module.exports = { installers };
