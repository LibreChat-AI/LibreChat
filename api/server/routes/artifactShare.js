const express = require('express');
const {
  limiterCache,
  removePorts,
  createLinkLimiters,
  createSlotLimiter,
  createCheckLimiter,
  createBaseConfigMiddleware,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { linkHandlers, slotHandlers, checkHandlers } = require('~/server/services/Exhibits');
const { getAppConfig } = require('~/server/services/Config');

/** Public links of artifacts, without sign-in. Nothing here reads a session or a cookie. */
const router = express.Router();

const { opens, refusals } = createLinkLimiters({ limiterCache, removePorts });
const limitSlots = createSlotLimiter({ limiterCache, removePorts });
const limitChecks = createCheckLimiter({ limiterCache, removePorts });
const withConfig = createBaseConfigMiddleware(() => getAppConfig({ baseOnly: true }), logger);

router.get('/:linkId', withConfig, opens, refusals, linkHandlers.open);
router.post('/:linkId/embeds', withConfig, limitSlots, slotHandlers.forVisitor);
router.post('/:linkId/check', withConfig, limitChecks, checkHandlers.forVisitor);

module.exports = router;
