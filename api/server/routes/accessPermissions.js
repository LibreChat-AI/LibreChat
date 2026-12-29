const { findSharedLinkById } = require('~/models');
const express = require('express');
const { ResourceType, PermissionBits } = require('librechat-data-provider');
const {
  isAgentPermissionsAdmin,
  createSharedLinkOwnerGuard,
  createResourcePermissionAccess,
  createAgentAdminPermissionAccess,
} = require('@librechat/api');
const {
  getUserEffectivePermissions,
  getAllEffectivePermissions,
  updateResourcePermissions,
  getResourcePermissions,
  getResourceRoles,
  searchPrincipals,
} = require('~/server/controllers/PermissionsController');
const {
  checkShareAccess,
  checkSharePublicAccess,
} = require('~/server/middleware/checkSharePublicAccess');
const {
  requireJwtAuth,
  uaParser,
  canAccessResource,
  configMiddleware,
} = require('~/server/middleware');
const { checkPeoplePickerAccess } = require('~/server/middleware/checkPeoplePickerAccess');
const projectSharing = require('~/server/services/Projects/sharing');
const slackSharing = require('~/server/services/SlackBotSharing');
const db = require('~/models');
const { findMCPServerByObjectId, getSkillById, getArtifactByObjectId, getPlugin } = db;

const router = express.Router();

// Apply common middleware
router.use(requireJwtAuth);
router.use(uaParser);
/** Every route that names the Slack bot type is for Slack administrators, reading too. */
router.param('resourceType', slackSharing.gate);

/**
 * Generic routes for resource permissions
 * Pattern: /api/permissions/{resourceType}/{resourceId}
 */

/**
 * GET /api/permissions/search-principals
 * Search for users and groups to grant permissions
 */
router.get('/search-principals', checkPeoplePickerAccess, searchPrincipals);

/**
 * GET /api/permissions/{resourceType}/roles
 * Get available roles for a resource type
 */
router.get('/:resourceType/roles', getResourceRoles);

/**
 * Middleware factory to check resource access for permission-related operations.
 * SECURITY: Users must have SHARE permission to view or modify resource permissions.
 * @param {string} requiredPermission - The permission bit required (e.g., SHARE)
 * @returns Express middleware function
 */
const dispatchResourceAccess = createResourcePermissionAccess({
  canAccessResource,
  idResolvers: {
    [ResourceType.MCPSERVER]: findMCPServerByObjectId,
    [ResourceType.SKILL]: getSkillById,
    [ResourceType.ARTIFACT]: getArtifactByObjectId,
    [ResourceType.PLUGIN]: async (id) => (await getPlugin(id))?.pluginId,
  },
  guards: { [ResourceType.PROJECT]: projectSharing.guard },
});

const checkResourcePermissionAccess = (requiredPermission) =>
  createAgentAdminPermissionAccess({
    getAgent: db.getAgent,
    fallback: dispatchResourceAccess(requiredPermission),
  });

const checkShareAccessUnlessAgentAdmin = (req, res, next) => {
  if (isAgentPermissionsAdmin(req)) {
    return next();
  }
  return checkShareAccess(req, res, next);
};

const rejectSharedLinkOwnerPermissionChanges = createSharedLinkOwnerGuard({
  findSharedLinkById,
});

/**
 * GET /api/permissions/{resourceType}/{resourceId}
 * Get all permissions for a specific resource
 * SECURITY: Requires SHARE permission to view resource permissions
 */
router.get(
  '/:resourceType/:resourceId',
  slackSharing.read,
  checkResourcePermissionAccess(PermissionBits.SHARE),
  getResourcePermissions,
);

/**
 * PUT /api/permissions/{resourceType}/{resourceId}
 * Bulk update permissions for a specific resource
 * SECURITY: Requires resource ACL SHARE and role SHARE to modify resource permissions
 * SECURITY: Requires SHARE_PUBLIC permission to enable public sharing
 */
router.put(
  '/:resourceType/:resourceId',
  slackSharing.write,
  checkResourcePermissionAccess(PermissionBits.SHARE),
  checkShareAccessUnlessAgentAdmin,
  checkSharePublicAccess,
  rejectSharedLinkOwnerPermissionChanges,
  configMiddleware,
  updateResourcePermissions,
);

/**
 * GET /api/permissions/{resourceType}/effective/all
 * Get user's effective permissions for all accessible resources of a type
 */
router.get('/:resourceType/effective/all', getAllEffectivePermissions);

/**
 * GET /api/permissions/{resourceType}/{resourceId}/effective
 * Get user's effective permissions for a specific resource
 */
router.get('/:resourceType/:resourceId/effective', getUserEffectivePermissions);

module.exports = router;
