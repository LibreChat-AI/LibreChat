const { createToolCallLimiter, limiterCache, removePorts } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

module.exports = createToolCallLimiter({
  env: process.env,
  limiterCache,
  removePorts,
  logViolation,
});
