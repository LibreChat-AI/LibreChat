const { createEmailChangeLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createEmailChangeLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
