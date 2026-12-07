const { GenerationJobManager, createFixedStreamHandler } = require('@librechat/api');
const { loadStreamKeepaliveMs } = require('~/server/middleware');
const { negotiateExistingGenerationProtocol } = require('~/server/controllers/agents/protocol');
const { getFixedScheduleJob } = require('~/models');

module.exports = createFixedStreamHandler({
  getKey: () => process.env.CREDS_KEY,
  registry: { getFixedScheduleJob },
  canAccess: require('~/server/services/Schedules/pause'),
  jobs: GenerationJobManager,
  loadKeepalive: loadStreamKeepaliveMs,
  getProtocol: negotiateExistingGenerationProtocol,
});
