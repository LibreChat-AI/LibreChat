const { createKeyRunRecorder, GenerationJobManager } = require('@librechat/api');
const presence = require('./presence');
const db = require('~/models');

/** One record per run an API key starts, on any entry point. */
module.exports = createKeyRunRecorder({
  startAgentKeyRun: db.startAgentKeyRun,
  endAgentKeyRun: db.endAgentKeyRun,
  jobs: GenerationJobManager,
  processId: presence.id,
  // Read when an event run reports, not when the run routes load this module.
  deliveries: {
    record: (...args) => require('~/server/services/Events/runs').runs.record(...args),
    resume: (...args) => require('~/server/services/Events/runs').runs.resume(...args),
  },
});
