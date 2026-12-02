const {
  createResetPasswordSubmissionLimiter,
  limiterCache,
  removePorts,
} = require('@librechat/api');
const { logViolation } = require('~/cache');

module.exports = createResetPasswordSubmissionLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
