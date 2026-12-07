const { createLoginLimiter, limiterCache, removePorts } = require('@librechat/api');
const { isOAuthNavigation, redirectOAuthFailure } = require('~/server/middleware/oauthNavigation');
const { logViolation } = require('~/cache');

module.exports = createLoginLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
  isOAuthNavigation,
  redirectOAuthFailure,
});
