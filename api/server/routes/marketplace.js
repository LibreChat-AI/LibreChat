const express = require('express');
const {
  limiterCache,
  removePorts,
  createKindRegistry,
  createPromptKind,
  createSkillKind,
  createAgentKind,
  createMCPServerKind,
  createSkillFileReader,
  createMarketplaceRouter,
} = require('@librechat/api');
const { distributedLock } = require('~/cache/distributedLock');
const { installers, listingMCP } = require('~/server/services/MarketplaceInstallers');
const { requireJwtAuth, checkBan } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { checkPermission, grantPermission } = require('~/server/services/PermissionService');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getMCPManager } = require('~/config');
const db = require('~/models');

const router = express.Router();

router.use(requireJwtAuth);
router.use(checkBan);
router.use(configMiddleware);
router.use(
  createMarketplaceRouter({
    hasCapability,
    getRoleByName: db.getRoleByName,
    getUserPrincipals: db.getUserPrincipals,
    browseListings: db.browseListings,
    getListingDetail: db.getListingDetail,
    getListingAuthors: db.getListingAuthors,
    getPromotedListings: db.getPromotedListings,
    getInstalledListingIds: db.getInstalledListingIds,
    db,
    checkPermission,
    grantPermission,
    installers,
    lock: distributedLock,
    recordAuditEntry: db.recordAuditEntry,
    limiter: { limiterCache, removePorts },
    beforeApprove: listingMCP.materialize,
    kinds: createKindRegistry([
      createPromptKind(db),
      createMCPServerKind({ findMCPServerByObjectId: db.findMCPServerByObjectId, getMCPManager }),
      createAgentKind(db),
      createSkillKind({
        ...db,
        readSkillFile: createSkillFileReader({ getStrategyFunctions }),
      }),
    ]),
  }),
);

module.exports = router;
