/** What the web process does with MCP servers for a run that executes elsewhere. */
const { CacheKeys } = require('librechat-data-provider');
const { changeCredentials } = require('~/server/services/initializeOAuthReconnectManager');
const { getFlowStateManager, getMCPManager, getMCPServersRegistry } = require('~/config');
const { getGraphApiToken } = require('~/server/services/GraphTokenService');
const getLogStores = require('~/cache/getLogStores');
const db = require('~/models');

module.exports = {
  db: {
    findToken: db.findToken,
    updateToken: db.updateToken,
    createToken: db.createToken,
    deleteTokens: db.deleteTokens,
    findPluginAuthsByKeys: db.findPluginAuthsByKeys,
  },
  getManager: getMCPManager,
  getGraphToken: getGraphApiToken,
  onCredentialsChanging: changeCredentials,
  getFlows: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  resolveAllowlists: (who) => getMCPServersRegistry().resolveAllowlists(who),
  recover: (...server) => getMCPServersRegistry().recoverServerConfig(...server),
};
