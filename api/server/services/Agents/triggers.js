const {
  createAgentTriggerService,
  createSessionStartAuthorization,
  createSessionRunBudgetReader,
  createSendLockReader,
  isEnabled,
  onPlaceFreed,
  mayStartEventRun,
  bindEventRunSettings,
  bindHostWait,
  createManualActivity,
  createDeadLetters,
  createCheckpointDeletionReclaimer,
  createTriggerText,
  createAgentContinuationResolver,
  createAgentEventContinueResolver,
  createSubagentCompletionWakeupResolver,
  SUBAGENT_COMPLETION_SOURCE,
  createBackgroundToolCompletionWakeupResolver,
  createBackgroundToolDeadClaimRecovery,
  BACKGROUND_TOOL_COMPLETION_SOURCE,
  createAgentQueuedTurnLifecycle,
  createEphemeralRunAccess,
  completePromotedSteerHandoff,
  AGENT_QUEUED_TURN_SOURCE,
  GenerationJobManager,
  SUBSCRIPTION_SOURCE,
  createWatchContinueResolver,
} = require('@librechat/api');
const mongoose = require('mongoose');
const {
  createWatches,
  createSubscriptions,
  createEventLogs,
  createEventStops,
  createTriggerRuns,
} = require('@librechat/data-schemas');
const methods = require('~/models');
const subscriptions = createSubscriptions(mongoose);

const getGenerationAdmissionEvidence = (userId, clientRequestId, streamId, conversationId) =>
  GenerationJobManager.getGenerationAdmissionEvidence(
    userId,
    clientRequestId,
    streamId,
    conversationId,
  );

const subagentCompletionAdapter = createSubagentCompletionWakeupResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getGenerationEpoch: (conversationId) => GenerationJobManager.getGenerationEpoch(conversationId),
  getScheduleMCPCompletionState: methods.getScheduleMCPCompletionState,
  getWaitMaxIntervalMs: () => service.getCompletionWaitMaxIntervalMs(),
});
const backgroundToolCompletionAdapter = createBackgroundToolCompletionWakeupResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getGenerationEpoch: (conversationId) => GenerationJobManager.getGenerationEpoch(conversationId),
  getScheduleMCPCompletionState: methods.getScheduleMCPCompletionState,
  getResultBatchSize: () => service.getBackgroundCompletionResultBatchSize(),
  getGenerationAdmissionEvidence,
  recoverDeadClaim: createBackgroundToolDeadClaimRecovery(
    (...args) => service.retire(...args),
    methods.releaseBackgroundToolResultClaims,
    (conversationId) => GenerationJobManager.getJob(conversationId),
    ({ userId, conversationId, claimId }) =>
      GenerationJobManager.fenceGenerationClaimForRecovery(
        userId,
        claimId,
        conversationId,
        conversationId,
      ),
    methods.releaseAgentBackgroundToolResultClaims,
    methods,
    getGenerationAdmissionEvidence,
  ),
  getWaitMaxIntervalMs: () => service.getCompletionWaitMaxIntervalMs(),
  getSettleMs: () => service.getCompletionSettleMs(),
});
const watchContinueAdapter = createWatchContinueResolver({
  watches: createWatches(mongoose),
  subscriptions,
  people: { allowed: (...args) => require('../Events/people').allowed(...args) },
  getMessages: methods.getMessages,
  recovery: {
    runs: createTriggerRuns(mongoose),
    getDelivery: methods.getAgentTriggerDelivery,
    stops: createEventStops(mongoose),
    getConvo: methods.getConvo,
    getEpoch: (id) => GenerationJobManager.getGenerationEpoch(id),
  },
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getLast: methods.getLastAgentTriggerLaneDelivery,
  giveUp: (...args) => require('../Events/subject').giveUp(...args),
});
const eventActorAdapter = createAgentEventContinueResolver({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
});
let service;
/** Its MCP lookup is bound at initialization, keeping this module off the MCP service graph. */
const ephemeralRunAccess = createEphemeralRunAccess({
  getUserById: methods.getUserById,
  getRoleByName: methods.getRoleByName,
});
const queuedTurnLifecycle = createAgentQueuedTurnLifecycle({
  methods,
  getGenerationJob: (conversationId) => GenerationJobManager.getJob(conversationId),
  getGenerationEpoch: (conversationId) => GenerationJobManager.getGenerationEpoch(conversationId),
  completeSteerHandoff: (handoff) =>
    completePromotedSteerHandoff(GenerationJobManager.steering, handoff),
  authorizeEphemeralRun: ephemeralRunAccess.authorize,
  getSessionRunBudget: createSessionRunBudgetReader((options) =>
    require('~/server/services/Config/app').getAppConfig(options),
  ),
  getSendLockMs: createSendLockReader((options) =>
    require('~/server/services/Config/app').getAppConfig(options),
  ),
  getGenerationAdmissionEvidence,
  expedite: (...args) => service.expediteCompletionWakeups(...args),
  enqueue: (...args) => service.enqueue(...args),
  retireDelivery: (...args) => service.retire(...args),
  getDelivery: (...args) => service.getDelivery(...args),
});

service = createAgentTriggerService({
  sourceDispatchers: require('../Responses').backgroundResponseSourceDispatchers,
  methods,
  authorizeSource: createSessionStartAuthorization({
    db: methods,
    moderationEnabled: isEnabled(process.env.OPENAI_MODERATION),
    getConfig: ({ id, tenantId, role, idOnTheSource }) =>
      require('~/server/services/Config/app').getAppConfig({
        userId: id,
        tenantId,
        role,
        idOnTheSource,
        failClosed: true,
      }),
  }),
  text: createTriggerText({
    getUser: methods.getUserById,
    getAppConfig: (...args) => require('~/server/services/Config/app').getAppConfig(...args),
    getKey: () => process.env.CREDS_KEY ?? '',
    store: methods,
  }),
  recordManualActivity: createManualActivity({
    getSubscription: subscriptions.get,
    getAppConfig: (...args) => require('~/server/services/Config/app').getAppConfig(...args),
    record: createEventLogs(mongoose).recordManual,
  }),
  skipForBalance: (...args) => require('../Events/subject').skipForBalance(...args),
  settleGivenUp: (...args) => require('../Events/subject').giveUp(...args),
  authorizeKey: (...args) => require('../Responses').authorizeKey(...args),
  subscribePlaceFreed: (listener) => onPlaceFreed(listener),
  mayStart: (userId) => mayStartEventRun(userId),
  getEventRuns: bindEventRunSettings((options) =>
    require('~/server/services/Config/app').getAppConfig(options),
  ),
  getHostWaitMinutes: bindHostWait((options) =>
    require('~/server/services/Config/app').getAppConfig(options),
  ),
  reclaimCheckpointDeletions: createCheckpointDeletionReclaimer((userId, tenantId) =>
    GenerationJobManager.getAccountCleanupJobIdsForUser(userId, tenantId),
  ),
  isPrincipalActive: methods.isAgentTriggerPrincipalActive,
  supportsDetachedActionCompletion: () => GenerationJobManager.supportsDetachedAgentEventActions,
  subscribeGenerationSettled: (listener) => GenerationJobManager.onGenerationSettled(listener),
  settleSourceBeforeDeadLetter: queuedTurnLifecycle.settleBeforeDeadLetter,
  prepareContinue: createAgentContinuationResolver({
    eventActor: eventActorAdapter,
    internalSources: new Map([
      [SUBAGENT_COMPLETION_SOURCE, subagentCompletionAdapter],
      [BACKGROUND_TOOL_COMPLETION_SOURCE, backgroundToolCompletionAdapter],
      [AGENT_QUEUED_TURN_SOURCE, queuedTurnLifecycle.prepareContinue],
    ]),
    sources: new Map([[SUBSCRIPTION_SOURCE, watchContinueAdapter]]),
  }),
});

const initializeAgentTriggerService = async (options) => {
  ephemeralRunAccess.bind(options?.getAccessibleMCPServers);
  await service.initialize(options);
  /** Turns are queued and taken up where work is delivered, never where runs only execute. */
  if (options?.producer) return;
  await queuedTurnLifecycle.initialize({
    maxIdleIntervalMs: options?.idlePolling?.queuedTurnMaxIntervalMs,
    idleCeilingMs: options?.idleCeilingMs,
    admissionUnconfirmedAfterMinutes: options?.queuedTurnUnconfirmedAfterMinutes,
  });
};

const stopAgentTriggerService = async () => {
  await queuedTurnLifecycle.stop();
  await service.stop();
};

const purgeAgentTriggerDeliveriesForUser = async (userId) => {
  await service.purgeUser(userId);
};

module.exports = {
  isAgentTriggerServiceReady: service.isReady,
  bindAgentTriggerDispatch: service.bindDispatch,
  initializeAgentTriggerService,
  stopAgentTriggerService,
  dispatchAgentTrigger: service.dispatch,
  enqueueAgentTrigger: service.enqueue,
  joinAgentTriggerBatch: service.join,
  getAgentTriggerDelivery: service.getDelivery,
  getAgentTriggerDeliveryStatus: service.getDeliveryStatus,
  getAgentTriggerDeadLetters: service.getDeadLetters,
  agentTriggerDeadLetters: createDeadLetters({
    methods,
    requeue: service.requeue,
    onRecord: createTriggerRuns(mongoose).onRecord,
  }),
  requeueAgentTrigger: service.requeue,
  retireAgentTrigger: service.retire,
  renewAgentTriggerProducerLease: service.renewProducerLease,
  persistAgentBackgroundToolResult: service.persistBackgroundToolResult,
  expediteCompletionWakeups: service.expediteCompletionWakeups,
  fillEventPlace: service.fillPlace,
  getAgentBackgroundToolResultClaim: service.getBackgroundToolResultClaim,
  getBackgroundCompletionReceiptBatching: service.getBackgroundCompletionReceiptBatching,
  releaseAgentBackgroundToolResultClaims: service.releaseBackgroundToolResultClaims,
  drainAgentTriggerDeliveriesForUser: service.drainUser,
  prepareAgentTriggerUserPurge: service.prepareUserPurge,
  cancelAgentTriggerUserPurge: service.cancelUserPurge,
  purgeAgentTriggerDeliveriesForUser,
  scheduleAgentQueuedTurn: queuedTurnLifecycle.schedule,
  cancelAgentQueuedTurn: queuedTurnLifecycle.cancel,
  settleAgentQueuedTurnExecutionAdmission: queuedTurnLifecycle.recordExecutionAdmission,
  verifyAgentQueuedTurnExecutionAdmission: queuedTurnLifecycle.verifyExecutionAdmission,
};
