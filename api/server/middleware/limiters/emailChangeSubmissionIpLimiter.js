const {
  createEmailChangeSubmissionIpLimiter,
  limiterCache,
  removePorts,
} = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createEmailChangeSubmissionIpLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
