const mongoose = require('mongoose');
const { createConnections } = require('@librechat/data-schemas');
const { createConnectionSharing } = require('@librechat/api');
const {
  checkPermission,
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
  names: async (ids) => {
    const valid = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (valid.length === 0) return new Map();
    const users = await db.findUsers({ _id: { $in: valid } }, 'name username');
    return new Map(users.map((user) => [String(user._id), user.name || user.username]));
  },
  unowned: connections.unowned,
  ttlSeconds: async () =>
    (await getAppConfig({ baseOnly: true }))?.endpoints?.agents?.events?.connections
      ?.accessTtlSeconds,
});
