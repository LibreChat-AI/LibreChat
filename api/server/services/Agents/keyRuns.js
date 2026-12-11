const { createKeyRunRecorder, GenerationJobManager } = require('@librechat/api');
const db = require('~/models');

/** One record per run an API key starts, on any entry point. */
module.exports = createKeyRunRecorder({
  startAgentKeyRun: db.startAgentKeyRun,
  endAgentKeyRun: db.endAgentKeyRun,
  jobs: GenerationJobManager,
});
