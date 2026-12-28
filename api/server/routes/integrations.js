const { createIntegrationRouter } = require('@librechat/api');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
const { markOAuthNavigation } = require('~/server/middleware/oauthNavigation');
const { service } = require('~/server/services/Integrations');
const { loginLimiter } = require('~/server/middleware/limiters');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

module.exports = createIntegrationRouter({
  service,
  env: process.env,
  getAppConfig,
  getUserById: db.getUserById,
  requireJwtAuth,
  markNavigation: markOAuthNavigation,
  callbackLimiter: loginLimiter,
  // Lazy: the events services load the permission service, needed only on a disconnect.
  onDisconnect: (userId, accountId) =>
    require('~/server/services/Events/tokens').removal.start(userId, accountId),
});
