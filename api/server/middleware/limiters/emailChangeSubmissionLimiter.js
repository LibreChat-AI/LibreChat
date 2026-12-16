const { createEmailChangeSubmissionLimiter, limiterCache, removePorts } = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createEmailChangeSubmissionLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
