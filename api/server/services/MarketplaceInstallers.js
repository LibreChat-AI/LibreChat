const { CacheKeys } = require('librechat-data-provider');
const { createMarketplaceInstallers, getDeploymentSkillIds } = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
const { grantPermission } = require('~/server/services/PermissionService');
const { deleteSkillById } = require('~/server/services/Skills/deletion');
const { getLogStores } = require('~/cache');
const db = require('~/models');

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
const { installers } = createMarketplaceInstallers({
  db,
  grantPermission,
  getStrategyFunctions,
  deleteSkill: deleteSkillById,
  getDeploymentSkillIds,
  saveSkillFile: getSkillManagementFileSaver(),
  caches: {
    linkedInstructions: getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS),
    authUserDoc: getLogStores(CacheKeys.AUTH_USER_DOC),
  },
});

module.exports = { installers };
