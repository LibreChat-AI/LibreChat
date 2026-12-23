const { createSTTLimiters: create, limiterCache, removePorts } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

const createSTTLimiters = () =>
  create({ env: process.env, limiterCache, removePorts, logViolation });

module.exports = createSTTLimiters;
