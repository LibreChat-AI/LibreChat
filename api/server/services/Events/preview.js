const { createFollowPreview } = require('@librechat/api');

// Load event dependencies only for a follow, including on remote runs.
module.exports = (req) => (input) =>
  createFollowPreview(req, {
    getRoleByName: require('~/models').getRoleByName,
    getAppConfig: require('~/server/services/Config/app').getAppConfig,
    getDeps: () => require('./subscribe'),
  })(input);
