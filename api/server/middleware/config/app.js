const { logger } = require('@librechat/data-schemas');
const {
  getSafeErrorMetadata,
  createStrictConfigMiddleware,
  getAppConfigOptionsFromUser,
  createStreamKeepaliveLoader,
  createReplayConfigLoader,
  stampSettingsRevision,
  stampRequestRumWithholdHeader,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');

const configMiddleware = async (req, res, next) => {
  try {
    req.config = await getAppConfig(getAppConfigOptionsFromUser(req.user));
    stampSettingsRevision(req, res);
    stampRequestRumWithholdHeader(req, res);

    next();
  } catch (error) {
    logger.error('Config middleware error:', {
      error: getSafeErrorMetadata(error),
      userRole: req.user?.role,
      path: req.path,
    });

    try {
      req.config = await getAppConfig({ tenantId: req.user?.tenantId });
      stampRequestRumWithholdHeader(req, res);
      next();
    } catch (fallbackError) {
      logger.error('Fallback config middleware error:', getSafeErrorMetadata(fallbackError));
      next(fallbackError);
    }
  }
};

module.exports = configMiddleware;
module.exports.strictConfigMiddleware = createStrictConfigMiddleware(getAppConfig);
module.exports.loadStreamKeepaliveMs = createStreamKeepaliveLoader(getAppConfig);
module.exports.loadReplayConfig = createReplayConfigLoader(getAppConfig);
