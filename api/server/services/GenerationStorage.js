const mongoose = require('mongoose');
const { createGenerationFenceStorage } = require('@librechat/data-schemas');
const {
  isEnabled,
  GenerationJobManager,
  createFixedDrainRecorder,
  createConversationClaims,
  conversationClaimsEnabled,
  createStreamServices,
  createCompactionRetirement,
} = require('@librechat/api');
const agentEventMethods = require('~/models');
const { getAppConfig } = require('./Config');

module.exports = function configureGenerationStorage() {
  const streamServices = createStreamServices();
  GenerationJobManager.configure({
    ...streamServices,
    generationFence: createGenerationFenceStorage(mongoose),
    conversationClaims: {
      enabled: () => getAppConfig({ baseOnly: true }).then(conversationClaimsEnabled),
      acquire: createConversationClaims({
        acquireResourceLock: agentEventMethods.acquireResourceLock,
        renewResourceLock: agentEventMethods.renewResourceLock,
        releaseResourceLock: agentEventMethods.releaseResourceLock,
        ...agentEventMethods.fixedScheduleWrites,
      }),
    },
    retireCompaction: createCompactionRetirement(agentEventMethods),
    recordFixedDrain: createFixedDrainRecorder(agentEventMethods.recordFixedScheduleDrain, {
      getJob: (streamId) => streamServices.jobStore.getJob(streamId),
      recordPause: agentEventMethods.recordFixedSchedulePause,
    }),
    cleanupOnComplete: !isEnabled(process.env.STREAM_KEEP_COMPLETED_JOBS),
  });
};
