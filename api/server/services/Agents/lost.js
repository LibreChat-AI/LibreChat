const {
  createLostRunHandler,
  GenerationJobManager,
  withSourceIdentity,
} = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config');
const { failBackgroundResponse } = require('~/server/services/Responses');
const stop = require('./stop');
const db = require('~/models');

module.exports = createLostRunHandler({
  stop,
  jobs: GenerationJobManager,
  failResponse: failBackgroundResponse,
  findUser: async (userId) => withSourceIdentity(await db.findUser({ _id: userId })),
  getConfig: (user) =>
    getAppConfig({
      userId: String(user._id),
      tenantId: user.tenantId,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
      failClosed: true,
    }),
});
