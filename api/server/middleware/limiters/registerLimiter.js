const { createRegisterLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createRegisterLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
