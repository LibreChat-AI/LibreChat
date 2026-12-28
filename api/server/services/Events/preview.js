const { createFollowPreview } = require('@librechat/api');
const { getAppConfig } = require('~/server/services/Config/app');
const { getRoleByName } = require('~/models');

module.exports = (req) =>
  createFollowPreview(req, {
    getRoleByName,
    getAppConfig,
    getDeps: () => require('./subscribe'),
  });
