const { CacheKeys } = require('librechat-data-provider');
const { MCPOAuthHandler, MCPTokenStorage, cleanupMCPServerOAuth } = require('@librechat/api');
const { getFlowStateManager, getMCPServersRegistry } = require('~/config');
const { getLogStores } = require('~/cache');
const db = require('~/models');

/** Revocation must still reach a server the owner's profile hides. */
const INCLUDE_HIDDEN = { includeHidden: true };

const maybeUninstallOAuthMCP = async (
  userId,
  pluginKey,
  appConfig,
  serverConfigOverride,
  teardown,
) => {
  const registry = getMCPServersRegistry();
  return cleanupMCPServerOAuth({
    userId,
    pluginKey,
    appConfig,
    serverConfigOverride,
    teardown,
    dependencies: {
      flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      oauthHandler: MCPOAuthHandler,
      tokenStorage: MCPTokenStorage,
      findToken: db.findToken,
      deleteTokens: db.deleteTokens,
      getServerConfig: (serverName, ownerId, configServers) =>
        registry.getServerConfig(serverName, ownerId, configServers, undefined, INCLUDE_HIDDEN),
      ensureConfigServers: (mcpConfig) => registry.ensureConfigServers(mcpConfig),
      isRegisteredOAuthServer: async (serverName, ownerId) =>
        (await registry.getOAuthServers(ownerId, INCLUDE_HIDDEN)).has(serverName),
    },
  });
};

module.exports = { maybeUninstallOAuthMCP };
