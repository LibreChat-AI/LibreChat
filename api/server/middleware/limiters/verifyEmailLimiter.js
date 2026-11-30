const { createVerifyEmailLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createVerifyEmailLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
