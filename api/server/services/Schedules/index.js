let service;

let erasureDeferred = false;

/** Has this process leave deleted schedules to another one. Call it before the first use. */
function deferErasure() {
  erasureDeferred = true;
}

/**
 * Build the schedule service on first use. Controllers import this facade in many
 * focused test/runtime paths that never use scheduling; eagerly loading Config and
 * the trigger worker made those paths initialize two unrelated service graphs just
 * by requiring a controller.
 */
function getService() {
  if (service != null) {
    return service;
  }
  const {
    cancelPausedA2ATasks,
    createSchedulesService,
    isShutdownInProgress,
  } = require('@librechat/api');
  const { getAppConfig } = require('~/server/services/Config/app');
  const {
    enqueueAgentTrigger,
    getAgentTriggerDelivery,
  } = require('~/server/services/Agents/triggers');
  const { resolveAgentFireAccess } = require('./access');
  const methods = require('~/models');
  const isUserDeleting = async (userId) => !(await methods.isAgentTriggerPrincipalActive(userId));

  service = createSchedulesService({
    preflightMCP: require('./mcp'),
    methods,
    getAppConfig,
    findUserById: (userId) => methods.findScheduleOwner(userId.toString()),
    findBalance: (userId, options) =>
      methods.findBalanceByUser(userId, { includeReservedCredits: true, ...options }),
    upsertBalance: (userId, { set, setOnInsert }) =>
      methods.upsertBalanceFields(userId, set ?? {}, setOnInsert ?? {}),
    initializeNullBalance: methods.initializeNullBalance,
    enqueueAgentTrigger,
    // Reconciliation reads the durable delivery to tell a still-live admission (a
    // deferred Retry-After) or a dead-letter apart from a genuinely orphaned run.
    getTriggerDelivery: getAgentTriggerDelivery,
    resolveAgentFireAccess,
    // Existence and access in one read, for the fire-time destination precheck.
    getChatProjectGrant: methods.getChatProjectGrant,
    // Reuse the merged trigger/deletion admission fence. A schedule fire and every
    // generic trigger now fail closed on the same durable principal state.
    isUserDeleting,
    onAccessLost: (userId) => require('~/server/services/BackgroundSignIn').recheck(userId),
    isSignInRequired: (userId) =>
      require('~/server/services/BackgroundSignIn').isBlocked('automations', userId),
    isShuttingDown: isShutdownInProgress,
    erasureDeferred,
    cancelPausedA2A: cancelPausedA2ATasks,
  });
  return service;
}

const invoke =
  (method) =>
  (...args) =>
    getService()[method](...args);

module.exports = {
  deferErasure,
  getLimits: invoke('getLimits'),
  fireScheduleNow: invoke('fireScheduleNow'),
  wakeSchedules: invoke('wake'),
  recordScheduleOutcome: invoke('recordScheduleOutcome'),
  registerMCPSettlement: invoke('registerMCPSettlement'),
  recordMCPToolAuthFailure: (input) =>
    require('@librechat/api').recordScheduledMCPToolAuthFailure(
      input,
      () => getService().recordMCPToolAuthFailure,
      () => getService().getMCPReceiptRetryPolicy(input),
    ),
  beginFixedScheduleStop: invoke('beginFixedScheduleStop'),
  releaseFixedScheduleStop: invoke('releaseFixedScheduleStop'),
  bindFixedScheduleStop: invoke('bindFixedScheduleStop'),
  acknowledgeFixedScheduleStop: invoke('acknowledgeFixedScheduleStop'),
  beginScheduledStop: invoke('beginScheduledStop'),
  acknowledgeScheduledStopPersistence: invoke('acknowledgeScheduledStopPersistence'),
  claimScheduleResume: invoke('claimScheduleResume'),
  releaseScheduleResumeClaim: invoke('releaseScheduleResumeClaim'),
  finalizeScheduleResumeClaim: invoke('finalizeScheduleResumeClaim'),
  releaseScheduleResumeFence: invoke('releaseScheduleResumeFence'),
  isScheduleLive: invoke('isScheduleLive'),
  deleteScheduleForOwner: invoke('deleteScheduleForOwner'),
  quiesceUserSchedules: invoke('quiesceUserSchedules'),
  restoreUserSchedulesFromDeletion: invoke('restoreUserSchedulesFromDeletion'),
  initializeScheduleEngine: invoke('initializeScheduleEngine'),
  initializeScheduleErasureSweep: invoke('initializeScheduleErasureSweep'),
  recordExpiredScheduleApproval: (streamId, job) =>
    require('@librechat/api').recordExpiredScheduleApproval(streamId, job, getService),
  isUserDeleting: async (userId) => {
    const methods = require('~/models');
    return !(await methods.isAgentTriggerPrincipalActive(userId));
  },
};
