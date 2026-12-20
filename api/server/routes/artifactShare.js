const express = require('express');
const {
  limiterCache,
  removePorts,
  createLinkLimiters,
  createBaseConfigMiddleware,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { linkHandlers } = require('~/server/services/Exhibits');
const { getAppConfig } = require('~/server/services/Config');

/** Public links of artifacts, without sign-in. Nothing here reads a session or a cookie. */
const router = express.Router();

const { opens, refusals } = createLinkLimiters({ limiterCache, removePorts });
const withConfig = createBaseConfigMiddleware(() => getAppConfig({ baseOnly: true }), logger);

router.get('/:linkId', withConfig, opens, refusals, linkHandlers.open);

module.exports = router;
