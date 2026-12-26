const mongoose = require('mongoose');
const {
  createSlackBotSharing,
  createSlackWorkspaceAdminGuard,
  createSlackWorkspaceSettingsReader,
} = require('@librechat/api');
const { createSlackWorkspaceStorage } = require('@librechat/data-schemas');
const {
  bulkUpdateResourcePermissions,
  preparePermissionPrincipals,
} = require('~/server/services/PermissionService');
const { entraIdPrincipalFeatureEnabled } = require('~/server/services/GraphApiService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const configMiddleware = require('~/server/middleware/config/app');
const { getAppConfig } = require('./Config');
const db = require('~/models');

const storage = createSlackWorkspaceStorage(mongoose);

module.exports = createSlackBotSharing({
  storage,
  canManage: createSlackWorkspaceAdminGuard({
    findUser: (id) => db.findUser({ _id: id }),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    hasCapability,
  }),
  settings: createSlackWorkspaceSettingsReader({
    storage,
    readAppConfig: getAppConfig,
    publicBaseUrl: process.env.DOMAIN_SERVER || 'http://localhost:3080',
    clientBaseUrl:
      process.env.DOMAIN_CLIENT || process.env.DOMAIN_SERVER || 'http://localhost:3080',
  }),
  entries: db.findResourcePermissionEntries,
  roleExists: async (name) => Boolean(await db.getPartitionRole(name)),
  prepare: preparePermissionPrincipals,
  isDirectoryEnabled: entraIdPrincipalFeatureEnabled,
  listing: db,
  audit: db,
  write: bulkUpdateResourcePermissions,
  configure: configMiddleware,
});
