const express = require('express');
const {
  limiterCache,
  removePorts,
  createKindRegistry,
  createPromptKind,
  createSkillKind,
  createSkillFileReader,
  createMarketplaceRouter,
} = require('@librechat/api');
const { distributedLock } = require('~/cache/distributedLock');
const { installers } = require('~/server/services/MarketplaceInstallers');
const { requireJwtAuth, checkBan } = require('~/server/middleware');
const configMiddleware = require('~/server/middleware/config/app');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { checkPermission, grantPermission } = require('~/server/services/PermissionService');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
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
    kinds: createKindRegistry([
      createPromptKind(db),
      createSkillKind({
        ...db,
        readSkillFile: createSkillFileReader({ getStrategyFunctions }),
      }),
    ]),
  }),
);

module.exports = router;
