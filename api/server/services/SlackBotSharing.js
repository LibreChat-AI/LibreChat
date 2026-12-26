const mongoose = require('mongoose');
const { ResourceType } = require('librechat-data-provider');
const {
  createSlackBotSharing,
  createSlackWorkspaceAdminGuard,
  createSlackWorkspaceSettingsReader,
  getDirectoryAuthContext,
  runPermissionUpdate,
} = require('@librechat/api');
const { logger, createSlackWorkspaceStorage } = require('@librechat/data-schemas');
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
  prepare: (req, principals) =>
    preparePermissionPrincipals(
      principals,
      getDirectoryAuthContext(req.user, entraIdPrincipalFeatureEnabled),
      req.config,
    ),
  update: (req, resourceId, save) =>
    runPermissionUpdate({
      req,
      resourceType: ResourceType.SLACK_BOT,
      resourceId,
      listing: db,
      audit: { ...db, logger },
      write: (options) =>
        save((change, session) =>
          bulkUpdateResourcePermissions({
            ...change,
            ...options,
            session,
            resourceId,
            resourceType: ResourceType.SLACK_BOT,
            grantedBy: req.user.id,
          }),
        ),
    }),
  configure: configMiddleware,
  logError: (metadata) => logger.error('[SlackBotSharing] Operation failed', metadata),
});
