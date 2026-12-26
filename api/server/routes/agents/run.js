const { logger } = require('@librechat/data-schemas');
const {
  keyRunContext,
  createRunAdmission,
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
  agentRunConcurrency,
  requireTermsAcceptance,
  strictConfigMiddleware,
} = require('~/server/middleware');
const ownAccessContext = require('~/server/middleware/ownAccess');
const { checkRemoteAgentsFeature } = require('./middleware');

/** What a signed-in caller of a remote agent route has to pass, for every request. */
const callerAccess = [
  checkBan,
  requireTermsAcceptance,
  strictConfigMiddleware,
  checkRemoteAgentsFeature,
  keyRunContext,
  ownAccessContext,
];

const steps = {
  limiters: agentRunLimiters,
  protectOutput: admitResponsesOutputProtection,
  attachSignIn: backgroundSignIn.attach,
  moderate: createRemoteModeration('responses', process.env),
  restoreSchemas: restoreResponseToolSchemas,
  concurrency: agentRunConcurrency,
  admitBalance: agentRunBalance.admitBackground,
  continueTools: createStoredToolContinuation({
    getMessage: db.getMessage,
    findKeyAnswer: db.findKeyAnswer,
    logger,
  }),
};
const admitRun = createRunAdmission(steps);
/** The same without the rate limits, which are counted before a run is handed over. */
const executeRun = createRunAdmission({ ...steps, limiters: [] });

module.exports = { admitRun, executeRun, callerAccess };
