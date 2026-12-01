const mongoose = require('mongoose');
const { createConnections } = require('@librechat/data-schemas');
const { createConnectionSharing } = require('@librechat/api');
const {
  checkPermission,
  removeAllPermissions,
  getResourcePermissionsMap,
} = require('~/server/services/PermissionService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config/app');
const db = require('~/models');

const connections = createConnections(mongoose);

// Thin wiring over the TypeScript implementation in packages/api: connections as shared
// credentials, owned and shared through the access control list like agents and prompts.
module.exports = createConnectionSharing({
  findRoleByIdentifier: db.findRoleByIdentifier,
  grantPermission: db.grantPermission,
  checkPermission,
  hasCapability,
  permissionsMap: getResourcePermissionsMap,
  names: db.getUserNames,
  unowned: connections.unowned,
  claim: connections.claim,
  adopted: connections.adopted,
  release: connections.release,
  owners: connections.owners,
  removeAllPermissions,
  ttlSeconds: async () =>
    (await getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events?.connections
      ?.accessTtlSeconds,
});
