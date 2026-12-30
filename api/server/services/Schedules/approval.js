const {
  createFixedApprovalResolver,
  createOwnerTextFactory,
  GenerationJobManager,
} = require('@librechat/api');
const { getFixedScheduleJob, getUserTextKey, addUserTextKey } = require('~/models');

module.exports = createFixedApprovalResolver({
  getOwnerText: createOwnerTextFactory('schedules', { getUserTextKey, addUserTextKey }),
  registry: { getFixedScheduleJob },
  canAccess: require('./pause'),
  jobs: GenerationJobManager,
});
