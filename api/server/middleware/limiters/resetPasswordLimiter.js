const { createResetPasswordLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createResetPasswordLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
