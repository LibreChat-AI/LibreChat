const { CacheKeys } = require('librechat-data-provider');
const { createMCPSession } = require('@librechat/api');
const { getMCPManager, getFlowStateManager, getMCPServersRegistry } = require('~/config');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { invalidateCachedTools } = require('~/server/services/Config');
const {
  clearMCPAuthorizationFenceRetry,
  persistMCPAuthorizationFenceRetry,
} = require('~/server/services/MCPAuthorizationFenceRetry');
const { findToken, createToken, updateToken, deleteTokens } = require('~/models');
const { getLogStores } = require('~/cache');

module.exports = createMCPSession({
  getManager: getMCPManager,
  getRegistry: getMCPServersRegistry,
  getFlowManager: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  tokenMethods: { findToken, createToken, updateToken, deleteTokens },
  invalidateRecoveryGeneration: invalidateCachedTools,
  persistPublicationRetry: persistMCPAuthorizationFenceRetry,
  clearPublicationRetry: clearMCPAuthorizationFenceRetry,
  createOpenIDSessionTokenProvider,
});
