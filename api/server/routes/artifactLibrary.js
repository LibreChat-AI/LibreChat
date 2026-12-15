const express = require('express');
const { SystemCapabilities } = require('@librechat/data-schemas');
const { generateCheckAccess, createLibraryHandlers } = require('@librechat/api');
const {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} = require('librechat-data-provider');
const { requireJwtAuth, configMiddleware, canAccessResource } = require('~/server/middleware');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { grantPermission } = require('~/server/services/PermissionService');
const db = require('~/models');

const router = express.Router();
router.use(requireJwtAuth);
router.use(configMiddleware);

const checkUse = generateCheckAccess({
  permissionType: PermissionTypes.ARTIFACT_LIBRARY,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});
const checkCreate = generateCheckAccess({
  permissionType: PermissionTypes.ARTIFACT_LIBRARY,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName: db.getRoleByName,
});
const access = (requiredPermission) =>
  canAccessResource({
    resourceType: ResourceType.PUBLISHED_ARTIFACT,
    requiredPermission,
    resourceIdParam: 'id',
  });

// Thin wiring over the TypeScript implementation in packages/api.
const handlers = createLibraryHandlers({
  getMessage: db.getMessage,
  createPublishedArtifact: db.createPublishedArtifact,
  getPublishedArtifact: db.getPublishedArtifact,
  getPublishedArtifactVersion: db.getPublishedArtifactVersion,
  listPublishedArtifacts: db.listPublishedArtifacts,
  deletePublishedArtifact: db.deletePublishedArtifact,
  grantPermission,
  canManage: (user) => hasCapability(user, SystemCapabilities.MANAGE_PUBLISHED_ARTIFACTS),
});

router.get('/', checkUse, handlers.list);
router.post('/', checkCreate, handlers.publish);
router.get('/:id', checkUse, access(PermissionBits.VIEW), handlers.get);
router.delete('/:id', checkUse, access(PermissionBits.DELETE), handlers.remove);

module.exports = router;
