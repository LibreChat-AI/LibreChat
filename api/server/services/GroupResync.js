const { CacheKeys } = require('librechat-data-provider');
const { createGroupResync } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { syncUserEntraGroupMemberships } = require('./PermissionService');
const { getAppConfig } = require('./Config');
const getLogStores = require('~/cache/getLogStores');

module.exports = createGroupResync({
  getAppConfig,
  cache: getLogStores(CacheKeys.GROUP_SYNC),
  syncMemberships: syncUserEntraGroupMemberships,
  logger,
});
