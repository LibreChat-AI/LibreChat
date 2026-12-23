const { createTTSLimiters: create, limiterCache, removePorts } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

const createTTSLimiters = () =>
  create({ env: process.env, limiterCache, removePorts, logViolation });

module.exports = createTTSLimiters;
