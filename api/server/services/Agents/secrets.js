/** What the web process opens or signs for a run that executes elsewhere. */
const { CacheKeys } = require('librechat-data-provider');
const {
  createTextKeyReader,
  createToolValueReader,
  createActionTokenReader,
  createAgentSecretReader,
  createServerKeyReader,
  createWorkerStatusReader,
} = require('@librechat/api');
const { getEffectivePermissions, grantPermission } = require('~/server/services/PermissionService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config');
const { resolveAllMcpConfigs } = require('~/server/services/MCP');
const { getActionFlowStateManager } = require('~/config');
const { getLogStores, logViolation } = require('~/cache');
const { readGrant } = require('./host');
const db = require('~/models');

module.exports = {
  db,
  readGrant,
  logViolation,
  hasCapability,
  grantPermission,
  getEffectivePermissions,
  authorizeBinding: (...key) =>
    require('~/server/services/ChannelAuthority').authorizeChannelResponseKeySource(...key),
  adopt: (...connection) => require('~/server/services/Events/sharing').adopt(...connection),
  readValue: createToolValueReader(db),
  findTextKey: createTextKeyReader(db),
  readAgentSecret: createAgentSecretReader(db),
  readServerKey: createServerKeyReader(db),
  resolveServers: resolveAllMcpConfigs,
  readWorker: createWorkerStatusReader(getAppConfig),
  readActionToken: createActionTokenReader({
    findToken: db.findToken,
    updateToken: db.updateToken,
    createToken: db.createToken,
    getFlows: () => getActionFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  }),
  getConfig: ({ id, role, tenantId, idOnTheSource }) =>
    getAppConfig({ role, userId: id, tenantId, idOnTheSource }),
};
