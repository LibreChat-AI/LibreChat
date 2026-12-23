const { logger } = require('@librechat/data-schemas');
const {
  keyRunContext,
  createRemoteModeration,
  createStoredToolContinuation,
  admitResponsesOutputProtection,
  restoreResponseToolSchemas,
} = require('@librechat/api');
const agentRunBalance = require('~/server/services/Agents/balance');
const backgroundSignIn = require('~/server/services/BackgroundSignIn');
const db = require('~/models');
const {
  checkBan,
  agentRunLimiters,
  configMiddleware,
  agentRunConcurrency,
  requireTermsAcceptance,
} = require('~/server/middleware');
const { checkRemoteAgentsFeature } = require('./middleware');

const continueTools = createStoredToolContinuation({
  getMessage: db.getMessage,
  logger,
});

/** What a signed-in caller of a remote agent route has to pass, for every request. */
const callerAccess = [
  checkBan,
  requireTermsAcceptance,
  configMiddleware,
  checkRemoteAgentsFeature,
  keyRunContext,
];

/**
 * What every run passes that is asked for with a body of the Responses API, whatever protocol the
 * caller speaks. `access` checks the agent, for a route that has not done so.
 */
const admitRun = (handler, access = []) => [
  ...agentRunLimiters,
  admitResponsesOutputProtection,
  ...access,
  backgroundSignIn.attach,
  createRemoteModeration('responses', process.env),
  restoreResponseToolSchemas,
  agentRunConcurrency.admit,
  agentRunBalance.admitBackground,
  continueTools,
  agentRunConcurrency.run(handler),
];

module.exports = { admitRun, callerAccess };
