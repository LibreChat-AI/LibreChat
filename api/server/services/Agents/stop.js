const { deleteAgentCheckpoint, captureAgentCheckpointGeneration } = require('@librechat/api');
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
  restoreEventProject: (job) =>
    require('~/server/services/Events/subject').restoreEventProject(job),
  checkpoints: { capture: captureAgentCheckpointGeneration, remove: deleteAgentCheckpoint },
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
