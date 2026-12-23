const {
  createFileLimiters: create,
  limiterCache,
  removePorts,
  createFileUsageLimiter: usage,
} = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

const createFileLimiters = ({ onLimit } = {}) =>
  create({ env: process.env, limiterCache, removePorts, logViolation }, onLimit);
const createFileUsageLimiter = () =>
  usage({ env: process.env, limiterCache, removePorts, logViolation });

module.exports = {
  createFileLimiters,
  createFileUsageLimiter,
};
