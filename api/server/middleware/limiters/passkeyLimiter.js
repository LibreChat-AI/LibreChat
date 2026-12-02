const { createPasskeyLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createPasskeyLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
