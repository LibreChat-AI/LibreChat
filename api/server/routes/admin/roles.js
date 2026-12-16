const express = require('express');
const { isAuditFailClosed, createAdminRolesHandlers } = require('@librechat/api');
const { SystemCapabilities } = require('@librechat/data-schemas');
const {
  requireCapability,
  getHeldCapabilities,
} = require('~/server/middleware/roles/capabilities');
const { invalidateConfigCaches } = require('~/server/services/Config');
const { requireJwtAuth } = require('~/server/middleware');
const db = require('~/models');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadRoles = requireCapability(SystemCapabilities.READ_ROLES);
const requireManageRoles = requireCapability(SystemCapabilities.MANAGE_ROLES);

const roles = db.withRoleRecovery(invalidateConfigCaches);
const handlers = createAdminRolesHandlers({
  getHeldCapabilities,
  getMembershipGrants: db.getCapabilitiesForPrincipal,
  listRoles: db.listRoles,
  countRoles: db.countRoles,
  getRoleByName: db.getPartitionRole,
  createRoleByName: roles.createRoleByName,
  updateRoleByName: db.updateRoleByName,
  updateAccessPermissions: db.updateAccessPermissions,
  getRoleForDeletion: roles.getRoleForDeletion,
  deleteRoleByName: roles.deleteRoleByName,
  findUser: db.findUser,
  updateUser: db.updateUser,
  prepareRoleMembers: db.prepareRoleMembers,
  confirmRoleProfile: db.confirmRoleProfile,
  prepareRoleRename: db.prepareRoleRename,
  reserveRoleRename: roles.reserveRoleRename,
  settleRoleRename: db.settleRoleRename,
  listUsersByRole: db.listUsersByRole,
  countUsersByRole: db.countUsersByRole,
  deleteConfig: db.deleteConfig,
  deleteAclEntries: db.deletePrincipalAclEntries,
  deleteGrantsForPrincipal: db.deleteGrantsForPrincipal,
  restoreConfig: db.restoreConfig,
  findConfigByPrincipal: db.findConfigByPrincipal,
  findGrantsForPrincipal: db.findGrantsForPrincipal,
  renameConfigPrincipal: db.moveRoleProfile,
  moveGrantsToPrincipal: db.moveGrantsToPrincipal,
  restoreMovedGrants: db.restoreMovedGrants,
  moveAclEntriesToPrincipal: db.moveAclEntriesToPrincipal,
  invalidateConfigCaches,
  recordAuditEntry: db.recordAuditEntry,
  auditFailClosed: isAuditFailClosed(process.env, false),
  invalidatePromptGroupAccessContext: db.invalidatePromptGroupAccessContext,
});

router.use(requireJwtAuth, requireAdminAccess);

router.get('/', requireReadRoles, handlers.listRoles);
router.post('/', requireManageRoles, handlers.createRole);
router.get('/:name', requireReadRoles, handlers.getRole);
router.patch('/:name', requireManageRoles, handlers.updateRole);
router.delete('/:name', requireManageRoles, handlers.deleteRole);
router.patch('/:name/permissions', requireManageRoles, handlers.updateRolePermissions);
router.get('/:name/members', requireReadRoles, handlers.getRoleMembers);
router.post('/:name/members', requireManageRoles, handlers.addRoleMember);
router.delete('/:name/members/:userId', requireManageRoles, handlers.removeRoleMember);

module.exports = router;
