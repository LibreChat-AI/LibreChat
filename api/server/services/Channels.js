const {
  createChannelHandlers,
  verifySlackChannelToken,
  createSlackAppCheck,
  decryptCredential,
  createChannelRunHandlers,
  createChannelProvenance,
  createChannelExecutionAdapter,
  createChannelResponseProjection,
  createChannelResponseRetirement,
  createChannelIdentityHandlers,
  createChannelLinkHandlers,
  createSlackLinkAdapter,
  createChannelFeedbackRuntime,
  sendFeedbackScore,
  getSafeErrorMetadata,
  createChannelArtifactReader,
  createChannelArtifactService,
  createChannelInboundFileService,
  createOwnedFileWriter,
  createChannelCleanupRuntime,
  createChannelSummaryService,
  createChannelSummaryTraceResolver,
  createSlackAssistantHandlers,
  createSlackChannelHomeHandlers,
  GenerationJobManager,
} = require('@librechat/api');
const {
  logger,
  createResponseStorage,
  createChannelFeedbackStorage,
  createChannelSummaryStorage,
  createSlackAssistantContextStorage,
  createSlackHomeStorage,
} = require('@librechat/data-schemas');
const mongoose = require('mongoose');
const { getHeldCapabilities } = require('~/server/middleware/roles/capabilities');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const backgroundSignIn = require('./BackgroundSignIn');
const readSlackProfile = require('./SlackProfile');
const usesOwnAccess = require('./ChannelOwnAccess');
const db = require('~/models');
const { storage, text, authority, responseCredentials, policy } = require('./ChannelAuthority');
const { channelName, permalink } = require('./SlackWorkspaceAdmin');
const {
  readBackgroundResponse,
  cancelBackgroundResponse,
  retireBackgroundResponse,
  readInteractiveReview,
  submitInteractiveReview,
} = require('./Responses');

const responseStorage = createResponseStorage(mongoose, {
  ...db.fixedScheduleWrites,
  getMCPAppMessageBudget: db.getMCPAppMessageBudget,
});
const getChannelConfig = policy.config;
const onUnlink = (userId) => backgroundSignIn.revokeById(userId, 'unlinked');

const handlers = createChannelHandlers({
  db,
  serviceToken: () => process.env.CHANNEL_SERVICE_TOKEN,
  config: policy.requestConfig,
  getAgent: (id) => db.getAgent({ id }),
  verifySlackToken: verifySlackChannelToken,
  logError: (metadata) => logger.error('[Channels] Operation failed', metadata),
});

const execution = createChannelExecutionAdapter({
  responseRetirement: createChannelResponseRetirement({
    storage: responseStorage,
    recovery: storage,
    isCredentialCurrent: responseCredentials.isCurrent,
    retireResponse: retireBackgroundResponse,
  }),
  responseProjection: createChannelResponseProjection({
    storage: responseStorage,
    readResponse: readBackgroundResponse,
    cancelResponse: cancelBackgroundResponse,
    readJob: (responseId) => GenerationJobManager.getJob(responseId),
  }),
});
const artifactReader = createChannelArtifactReader({
  getConfig: policy.runConfig,
  getStrategyFunctions,
});
const artifacts = createChannelArtifactService({
  readArtifacts: db.readResponseArtifacts,
  readFile: artifactReader.readFile,
  limits: getChannelConfig,
});
const summary = createChannelSummaryService({
  storage: createChannelSummaryStorage(mongoose),
  trace: createChannelSummaryTraceResolver({
    findUser: (id) => db.findUser({ _id: id }),
    getHeldCapabilities,
    getConfig: policy.traceConfig,
    getMessage: (scope) => db.getMessage(scope),
    getMessages: db.getMessages,
  }),
});
const assistantContext = createSlackAssistantContextStorage(mongoose);
const inboundFiles = createChannelInboundFileService({
  getConfig: policy.runConfig,
  getAgent: (id) => db.getAgent({ id }),
  getStrategyFunctions,
  createFile: createOwnedFileWriter({
    createFile: db.createFile,
    isOwnerActive: db.isAgentTriggerPrincipalActive,
    removeRecord: db.deleteFile,
  }),
  deleteFile: db.deleteFile,
  findFileById: db.findFileById,
});
const runs = createChannelRunHandlers({
  interactive: { readInteractiveReview, submitInteractiveReview },
  responseCredential: responseCredentials.provision,
  retireCredential: responseCredentials.retire,
  artifacts,
  inboundFiles,
  assistantContext,
  storage,
  text,
  guard: handlers.service,
  publicBaseUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
  getLeaseMs: async () => (await getChannelConfig()).leaseMs,
  getMaxWaitMs: async () => (await getChannelConfig()).maxWaitMs,
  usesOwnAccess,
  warn: (message, details) => logger.warn(`[Channels] ${message}`, details),
  resolvePrincipal: authority.resolvePrincipal,
  requireSignIn: backgroundSignIn.requireInChannel,
  readSlackProfile,
  advance: execution.advance,
  summarize: summary.summarize,
  retireForAuthorityLoss: execution.retireForAuthorityLoss,
  isCredentialCurrent: responseCredentials.hasCurrentKey,
  stampProvenance: createChannelProvenance({
    stamp: db.stampConvoChannel,
    channelName,
    permalink,
    getLookupMs: async () => (await getChannelConfig()).slackApp?.provenanceTimeoutMs,
    logError: (metadata) => logger.warn('[Channels] Slack mark failed', metadata),
  }),
});
const assistant = createSlackAssistantHandlers({
  guard: handlers.service,
  context: assistantContext,
  resolvePrincipal: authority.resolvePrincipal,
  getAgent: (id) => db.getAgent({ id }),
});
const home = createSlackChannelHomeHandlers({
  guard: handlers.service,
  home: createSlackHomeStorage(mongoose),
  resolvePrincipal: authority.resolvePrincipal,
  getAgent: (id) => db.getAgent({ id }),
  getNativeSessions: async () => (await getChannelConfig()).nativeSessions,
  publicBaseUrl: process.env.DOMAIN_CLIENT || 'http://localhost:3080',
});
const cleanup = createChannelCleanupRuntime({
  storage,
  channels: db,
  checkApps: createSlackAppCheck({
    channels: db,
    decrypt: decryptCredential,
    verify: verifySlackChannelToken,
    onError: (error) =>
      logger.warn('[Channels] Slack app check failed', getSafeErrorMetadata(error)),
  }),
  resolvePrincipal: authority.resolvePrincipal,
  retireForAuthorityLoss: execution.retireForAuthorityLoss,
  deleteApiKey: db.deleteAgentApiKey,
  isCredentialCurrent: responseCredentials.isCurrent,
  getWorkerSettings: policy.workerSettings,
  onError: (error) =>
    logger.error('[Channels] Cleanup recovery failed', getSafeErrorMetadata(error)),
});
const identityHandlers = createChannelIdentityHandlers({
  identity: authority.identity,
  discord: require('./DiscordControl').link,
  personal: require('./DiscordControl').personal,
  onUnlink,
  readSlackProfile,
  guard: handlers.service,
  logError: (metadata) => logger.error('[Channels] Link route failed', metadata),
});
/** The API's Channels registrations; link routes recognize exactly these providers. */
const registrations = [
  { name: 'slack', channels: { links: createSlackLinkAdapter(authority.identity) } },
  require('./DiscordControl').descriptor,
];
const linkHandlers = createChannelLinkHandlers({
  registrations,
  onUnlink,
  links: async () => (await getChannelConfig()).links,
  logError: (metadata) => logger.error('[Channels] Link route failed', metadata),
});
const feedback = createChannelFeedbackRuntime({
  guard: handlers.service,
  getWorkerSettings: policy.workerSettings,
  hostDeps: {
    channels: db,
    storage: createChannelFeedbackStorage(mongoose),
    getPolicy: policy.feedbackPolicy,
    sendScore: sendFeedbackScore,
  },
  workerDeps: {
    listChannels: db.listAgentChannelTenants,
    onError: (error) =>
      logger.error('[Channels] Feedback recovery failed', getSafeErrorMetadata(error)),
  },
});

module.exports = {
  authorizeChannelResponseKeyRequest: responseCredentials.authorizeRequest,
  authorizeChannelResponseKeySource: responseCredentials.authorizeSource,
  ...handlers,
  runs,
  assistant,
  home,
  identityHandlers,
  linkHandlers,
  feedbackHandlers: feedback.handlers,
  initializeChannelFeedback: feedback.initialize,
  stopChannelFeedback: feedback.stop,
  initializeChannelCleanup: cleanup.initialize,
  stopChannelCleanup: cleanup.stop,
  identity: authority.identity,
};
