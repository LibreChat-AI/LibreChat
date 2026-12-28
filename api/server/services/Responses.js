const mongoose = require('mongoose');
const {
  createInteractiveResponsesHost,
  cancelPausedA2ATasks,
  createKeyAuthority,
  createLostKeyRunEnder,
  createBindingAuthority,
  createPrivateTextCipher,
  readTextKey,
  createAgentTriggerProducerBinding,
  checkRemoteAgentAccess,
  getRemoteAgentPermissions,
  getAgentCheckpointer,
  checkAccess,
  reportLocatorTraversalFailure,
  GenerationJobManager,
  withSourceIdentity,
  getSafeErrorMetadata,
  openActionMetadata,
} = require('@librechat/api');
const { createResponseStorage, logger } = require('@librechat/data-schemas');
const { getEffectivePermissions } = require('./PermissionService');
const { handOverWorker } = require('./Agents/host');
const balance = require('./Agents/balance');
const presence = require('./Agents/presence');
const { getAppConfig } = require('./Config');
const db = require('~/models');

const producer = createAgentTriggerProducerBinding();
const dependencies = {
  storage: createResponseStorage(mongoose, {
    ...db.fixedScheduleWrites,
    getMCPAppMessageBudget: db.getMCPAppMessageBudget,
  }),
  jobs: GenerationJobManager,
  balance,
  getDeploymentConfig: getAppConfig,
  publicBaseURL: process.env.DOMAIN_CLIENT,
  findUser: async (userId) => withSourceIdentity(await db.findUser({ _id: userId })),
  getKey: db.getAgentApiKeyById,
  authorizeBinding: createBindingAuthority((...args) =>
    require('./ChannelAuthority').authorizeChannelResponseKeySource(...args),
  ),
  // Required on first use: the limiters read `rateLimits` once librechat.yaml has loaded.
  runs: {
    transfer: (...args) =>
      require('~/server/middleware/limiters/messageLimiters').agentRunConcurrency.transfer(...args),
    release: (...args) =>
      require('~/server/middleware/limiters/messageLimiters').agentRunConcurrency.release(...args),
  },
  getRole: db.getRoleByName,
  getConfig: (user) =>
    getAppConfig({
      userId: String(user._id),
      tenantId: user.tenantId,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
      failClosed: true,
    }),
  getAgentPermissions: (agentId, user) =>
    checkRemoteAgentAccess({
      agentId,
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
      getAgent: db.getAgent,
      getEffectivePermissions,
    }).then((result) => result.permissions),
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  getMessage: db.getMessage,
  getConvoRetention: db.getConvoRetention,
  enqueue: producer.enqueue,
  isQueueReady: producer.isReady,
  signingSecret: () => process.env.JWT_SECRET,
  handOver: handOverWorker,
  getFileCipher: () => createPrivateTextCipher(readTextKey()),
  onError: (error) =>
    logger.error('[Responses background] Operation failed', getSafeErrorMetadata(error)),
  cancelPausedA2A: cancelPausedA2ATasks,
  presence,
  claimKeyRun: db.claimPausedKeyRun,
};
const host = createInteractiveResponsesHost({
  ...dependencies,
  getRemotePermissions: getRemoteAgentPermissions.bind(null, { getEffectivePermissions }),
  projects: {
    getConvo: db.getConvo,
    getChatProjectGrant: db.getChatProjectGrant,
    getProjectFiles: db.getProjectFiles,
  },
  content: {
    onTraversalFailure: reportLocatorTraversalFailure,
    getAgentCheckpointer,
    checkAccess,
    getMessages: db.getMessages,
    getFiles: db.getFiles,
    getAgent: db.getAgent,
    getActions: db.getActions,
    getUserMemories: db.getUserMemories,
    getRoleByName: db.getRoleByName,
    openActionMetadata,
  },
});

// After the host, so that a lost run's response has ended before its key run record does.
presence.onGone(
  createLostKeyRunEnder({
    listProcessKeyRuns: db.listProcessKeyRuns,
    closeProcessKeyRun: db.closeProcessKeyRun,
    readResponse: dependencies.storage.read,
    isProcessGone: presence.isGone,
    onError: dependencies.onError,
  }),
);

module.exports = {
  authorizeKey: (...args) => createKeyAuthority(dependencies)(...args),
  backgroundResponses: host.responses,
  configureBackgroundResponseQueue: producer.bind,
  readInteractiveReview: host.readInteractiveReview,
  submitInteractiveReview: host.submitInteractiveReview,
  reviewBackgroundResponse: host.review,
  submitBackgroundResponseReview: host.submitReview,
  cancelOwnerBackgroundResponse: host.cancelReview,
  retireBackgroundResponse: host.retireResponse,
  failBackgroundResponse: host.failResponse,
  readBackgroundResponse: host.readResponse,
  cancelBackgroundResponse: host.cancelResponse,
  initializeBackgroundResponses: host.initialize,
  backgroundResponseSourceDispatchers: host.sourceDispatchers,
  createBackgroundResponseHandlers: host.handlers,
  authenticateBackgroundResponses: host.authenticate,
  admitBackgroundResponse: host.admitWorker,
};
