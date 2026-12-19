const mongoose = require('mongoose');
const { createIntegrationAccounts } = require('@librechat/data-schemas');
const { createProxyAwareFetch, createIntegrationRouter } = require('@librechat/api');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
const { markOAuthNavigation } = require('~/server/middleware/oauthNavigation');
const { loginLimiter } = require('~/server/middleware/limiters');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

module.exports = createIntegrationRouter({
  accounts: createIntegrationAccounts(mongoose),
  store: db,
  fetchFn: createProxyAwareFetch(),
  env: process.env,
  getAppConfig,
  getUserById: db.getUserById,
  requireJwtAuth,
  markNavigation: markOAuthNavigation,
  callbackLimiter: loginLimiter,
});
