const { createSkillsHandlers } = require('@librechat/api');
const { isValidObjectIdString } = require('@librechat/data-schemas');
const { PermissionBits } = require('librechat-data-provider');
const {
  createSkill,
  updateSkill,
  deleteSkillFile,
  reconcileSkillFiles,
  createPendingSkillRevision,
  commitSkillRevision,
  recoverSkillRevision,
  discardSkillRevision,
  trimSkillRevisions,
  listSkillRevisions,
  getSkillRevision,
  deleteSkillRevision,
  listSkillSuggestions,
  getSkillSuggestion,
  claimSkillSuggestion,
  releaseSkillSuggestion,
  deleteSkillSuggestion,
} = require('~/models');
const {
  findAccessibleResources,
  findPubliclyAccessibleResources,
  hasPublicPermission,
  grantPermission,
} = require('~/server/services/PermissionService');
const {
  getSkillDbMethods,
  withDeploymentSkillIds,
  getSkillStrategyFunctions,
} = require('~/server/services/Endpoints/agents/skillDeps');
const { deleteSkillById, deleteSkillForLegacy } = require('./deletion');
const { getContentDisposition } = require('~/server/utils/files');

function getSkillsHandlers() {
  const skillDbMethods = getSkillDbMethods();
  return createSkillsHandlers({
    createSkill,
    getSkillById: skillDbMethods.getSkillById,
    listSkillsByAccess: skillDbMethods.listSkillsByAccess,
    updateSkill,
    deleteSkill: deleteSkillForLegacy,
    deleteSkillById,
    listSkillFiles: skillDbMethods.listSkillFiles,
    deleteSkillFile,
    reconcileSkillFiles,
    createPendingSkillRevision,
    commitSkillRevision,
    recoverSkillRevision,
    discardSkillRevision,
    trimSkillRevisions,
    listSkillRevisions,
    getSkillRevision,
    deleteSkillRevision,
    listSkillSuggestions,
    getSkillSuggestion,
    claimSkillSuggestion,
    releaseSkillSuggestion,
    deleteSkillSuggestion,
    getSkillFileByPath: skillDbMethods.getSkillFileByPath,
    updateSkillFileContent: skillDbMethods.updateSkillFileContent,
    getStrategyFunctions: getSkillStrategyFunctions,
    findAccessibleResources: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? withDeploymentSkillIds(await findAccessibleResources(params))
        : findAccessibleResources(params),
    findPubliclyAccessibleResources: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? withDeploymentSkillIds(await findPubliclyAccessibleResources(params))
        : findPubliclyAccessibleResources(params),
    hasPublicPermission: async (params) =>
      params.resourceType === 'skill' && params.requiredPermissions === PermissionBits.VIEW
        ? withDeploymentSkillIds([]).some((id) => id.toString() === params.resourceId.toString()) ||
          hasPublicPermission(params)
        : hasPublicPermission(params),
    grantPermission,
    getContentDisposition,
    isValidObjectIdString,
  });
}
module.exports = { getSkillsHandlers };
