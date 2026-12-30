const { PermissionTypes, Permissions } = require('librechat-data-provider');
const {
  generateCheckAccess,
  preAuthTenantMiddleware,
  createRequireApiKeyAuth,
  createRemoteAgentAuth,
  createRemoteAgentKeyAuth,
  createAgentManagementAuth,
  createCheckAgentTriggerAccess,
  createCheckRemoteAgentAccess,
} = require('@librechat/api');
const { getEffectivePermissions } = require('~/server/services/PermissionService');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

const apiKeyMiddleware = createRequireApiKeyAuth({
  authorizeBinding: (...args) =>
    require('~/server/services/ChannelAuthority').authorizeChannelResponseKeyRequest(...args),
  validateAgentApiKey: db.validateAgentApiKey,
  validateBoundAgentApiKey: db.validateBoundAgentApiKey,
  findUser: db.findUser,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
});

const requireRemoteAgentAuth = createRemoteAgentAuth({
  apiKeyMiddleware,
  findUser: db.findUser,
  getRolesByNames: db.findRolesByNames,
  updateUser: db.updateUser,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  getAppConfig,
  recordAuditEntry: db.recordAuditEntry,
  loginClientId: process.env.OPENID_CLIENT_ID,
});

/** Takes personal agent API keys only: without `authorizeBinding`, the key of a channel is refused. */
const requireAgentKeyAuth = createRemoteAgentKeyAuth({
  apiKeyMiddleware: createRequireApiKeyAuth({
    validateAgentApiKey: db.validateAgentApiKey,
    findUser: db.findUser,
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
  }),
  getAppConfig,
});

const managementAuthDeps = {
  findUser: db.findUser,
  isPrincipalActive: db.isAgentTriggerPrincipalActive,
  getAppConfig,
};
const requireAgentManagementAuth = createAgentManagementAuth(managementAuthDeps);
const requireConversationReadAuth = createAgentManagementAuth(managementAuthDeps, {
  requireConversationRead: true,
});

const checkRemoteAgentsFeature = generateCheckAccess({
  permissionType: PermissionTypes.REMOTE_AGENTS,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});

const agentAccessDependencies = {
  getAgent: db.getAgent,
  getEffectivePermissions,
};

const checkAgentPermission = createCheckRemoteAgentAccess(agentAccessDependencies);
const checkAgentTriggerPermission = createCheckAgentTriggerAccess(agentAccessDependencies);

module.exports = {
  checkAgentPermission,
  checkAgentTriggerPermission,
  preAuthTenantMiddleware,
  requireRemoteAgentAuth,
  requireAgentKeyAuth,
  requireAgentManagementAuth,
  requireConversationReadAuth,
  checkRemoteAgentsFeature,
};
