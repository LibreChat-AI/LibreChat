const { createVerifyEmailSubmissionLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createVerifyEmailSubmissionLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
