const { createShareLimiters: create, limiterCache, removePorts } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

const createShareLimiters = () =>
  create({ env: process.env, limiterCache, removePorts, logViolation });

module.exports = { createShareLimiters };
