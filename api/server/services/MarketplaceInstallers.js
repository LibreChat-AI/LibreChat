const { CacheKeys } = require('librechat-data-provider');
const { createMarketplaceInstallers, getDeploymentSkillIds } = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
const {
  grantPermission,
  checkPermission,
  findAccessibleResources,
} = require('~/server/services/PermissionService');
const { getMCPManager, getMCPServersRegistry } = require('~/config');
const { hasDurableMCPAuthorization } = require('~/server/services/MCP');
const { invalidateCachedTools, getAppConfig } = require('~/server/services/Config');
const { createAgentForRequest, getAgentToolFilterDeps } = require('~/server/controllers/agents/v1');
const { createMCPPermissionContext } = require('~/server/services/MCP');
const { deleteSkillById } = require('~/server/services/Skills/deletion');
const { maybeUninstallOAuthMCP } = require('~/server/services/MCP/oauthCleanup');
const { getLogStores } = require('~/cache');
const { domainParser } = require('~/server/services/ActionService');
const { distributedLock } = require('~/cache/distributedLock');
const db = require('~/models');

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
const { installers, listingMCP } = createMarketplaceInstallers({
  db,
  domainParser,
  grantPermission,
  checkPermission,
  findAccessibleResources,
  getStrategyFunctions,
  deleteSkill: deleteSkillById,
  getDeploymentSkillIds,
  createAgent: createAgentForRequest,
  saveSkillFile: getSkillManagementFileSaver(),
  toolFilterDeps: (req) => getAgentToolFilterDeps(req, createMCPPermissionContext(req)),
  mcp: {
    getAppConfig,
    getMCPManager,
    invalidateCachedTools,
    lock: distributedLock,
    uninstallOAuthMCP: maybeUninstallOAuthMCP,
    hasAuthorization: hasDurableMCPAuthorization,
    getRegistry: getMCPServersRegistry,
  },
  caches: {
    linkedInstructions: getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS),
    authUserDoc: getLogStores(CacheKeys.AUTH_USER_DOC),
  },
});

module.exports = { installers, listingMCP };
