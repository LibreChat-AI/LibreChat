const mongoose = require('mongoose');
const { createTriggerRuns } = require('@librechat/data-schemas');
const {
  cancelPausedA2ATasks,
  deleteAgentCheckpoint,
  captureAgentCheckpointGeneration,
} = require('@librechat/api');
const {
  getConvo,
  saveConvo,
  getMessages,
  saveMessage,
  getPrivateMessageTexts,
  getPersistedPrivateTextId,
} = require('~/models');
const {
  beginFixedScheduleStop,
  releaseFixedScheduleStop,
  bindFixedScheduleStop,
  acknowledgeFixedScheduleStop,
  beginScheduledStop,
  recordScheduleOutcome,
  acknowledgeScheduledStopPersistence,
} = require('~/server/services/Schedules');

module.exports = {
  messages: { getMessages, saveMessage, getPersistedPrivateTextId, getPrivateMessageTexts },
  getConvo,
  saveConvo,
  runs: createTriggerRuns(mongoose),
  settleEvent: (run) => require('~/server/services/Events/subject').settle(run),
  restoreEventProject: (job) =>
    require('~/server/services/Events/subject').restoreEventProject(job),
  checkpoints: { capture: captureAgentCheckpointGeneration, remove: deleteAgentCheckpoint },
  cancelPausedA2A: cancelPausedA2ATasks,
  schedules: {
    beginFixedScheduleStop,
    releaseFixedScheduleStop,
    bindFixedScheduleStop,
    acknowledgeFixedScheduleStop,
    beginScheduledStop,
    acknowledgeScheduledStopPersistence,
    recordScheduleOutcome,
  },
};
