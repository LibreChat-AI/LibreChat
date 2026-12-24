const { createTurnSteps } = require('@librechat/api');
const { strictConfigMiddleware } = require('~/server/middleware');

/** Taken by the web process for every chat request, and by the process that executes runs. */
module.exports = createTurnSteps(strictConfigMiddleware);
