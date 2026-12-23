const { getTenantId } = require('@librechat/data-schemas');
const { CacheKeys } = require('librechat-data-provider');
const { createAuthIdentityContext, prepareMCPAuthorizationMutation } = require('@librechat/api');
const { getMCPManager, getFlowStateManager, getMCPServersRegistry } = require('~/config');
const { invalidateCachedTools } = require('~/server/services/Config');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const {
  clearMCPAuthorizationFenceRetry,
  persistMCPAuthorizationFenceRetry,
} = require('~/server/services/MCPAuthorizationFenceRetry');
const { findToken, createToken, updateToken, deleteTokens } = require('~/models');
const { getLogStores } = require('~/cache');

/** What a request of a signed-in person, outside a chat, needs to use that person's MCP servers. */
const createMCPSessionDependencies = () => ({
  getManager: getMCPManager,
  getFlowManager: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  ensureConfigServers: (mcpConfig) => getMCPServersRegistry().ensureConfigServers(mcpConfig),
  getServerConfig: (serverName, userId, configServers, role) =>
    getMCPServersRegistry().getServerConfig(serverName, userId, configServers, role),
  recoverServerConfig: (serverName, config, userId) =>
    getMCPServersRegistry().recoverServerConfig(serverName, config, userId),
  isAppServerConfig: (serverName, config) =>
    getMCPServersRegistry().isAppServerConfig(serverName, config),
  tokenMethods: { findToken, createToken, updateToken, deleteTokens },
  createOAuthCredentialsChanging: (req) => {
    const recoveryPolicy = req.config?.mcpSettings?.catalogRecovery;
    return (scope) =>
      prepareMCPAuthorizationMutation(scope, {
        invalidateRecoveryGeneration: invalidateCachedTools,
        persistPublicationRetry: persistMCPAuthorizationFenceRetry,
        clearPublicationRetry: clearMCPAuthorizationFenceRetry,
        clearLocalRecovery: (userId, serverName, generation) =>
          getMCPManager()?.clearCatalogRecoveryState?.(userId, serverName, generation),
        retryDelaysMs: recoveryPolicy?.authorizationFenceRetryMs,
        attemptTimeoutMs: recoveryPolicy?.authorizationFenceTimeoutMs,
      });
  },
  createUpstreamTokenProvider: (req, res, user) =>
    createOpenIDSessionTokenProvider({
      req,
      res,
      user,
      identityContext: createAuthIdentityContext({ user, tenantId: getTenantId() }),
      tokenPreference: 'access_token',
    }),
});

module.exports = { createMCPSessionDependencies };
