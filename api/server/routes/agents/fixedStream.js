const {
  GenerationJobManager,
  createOwnerTextFactory,
  createFixedStreamHandler,
} = require('@librechat/api');
const { loadStreamKeepaliveMs } = require('~/server/middleware');
const { negotiateExistingGenerationProtocol } = require('~/server/controllers/agents/protocol');
const { getFixedScheduleJob, getUserTextKey, addUserTextKey } = require('~/models');

module.exports = createFixedStreamHandler({
  getOwnerText: createOwnerTextFactory('schedules', { getUserTextKey, addUserTextKey }),
  registry: { getFixedScheduleJob },
  canAccess: require('~/server/services/Schedules/pause'),
  jobs: GenerationJobManager,
  loadKeepalive: loadStreamKeepaliveMs,
  getProtocol: negotiateExistingGenerationProtocol,
});
