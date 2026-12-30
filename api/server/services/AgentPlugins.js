const multer = require('multer');
const {
  createArtifactStore,
  createPluginCleaner,
  createPluginService,
  createPluginHandlers,
  createAxiosInstance,
  createSignInCleaner,
  createSkillRepoDownload,
  getLocalStorageRegion,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { grantPermission } = require('~/server/services/PermissionService');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { getAppConfig, invalidateCachedTools } = require('~/server/services/Config');
const { maybeUninstallOAuthMCP } = require('~/server/services/MCP/oauthCleanup');
const { getMCPManager, getMCPServersRegistry } = require('~/config');
const { findServers } = require('~/server/services/pluginLibrary');
const db = require('~/models');

const store = createArtifactStore({ getFileStrategy, getStrategyFunctions });

const clearSignIns = createSignInCleaner({
  findHolders: db.findMCPServerOAuthTokenUserIds,
  uninstallOAuthMCP: maybeUninstallOAuthMCP,
  resolveAllowlists: (userId) => getMCPServersRegistry().resolveAllowlists({ userId }),
  disconnect: async (userId, serverName) => {
    await invalidateCachedTools({ userId, serverName });
    await getMCPManager()?.disconnectUserConnection(userId, serverName);
  },
});

const clearPlugins = createPluginCleaner({
  db,
  store,
  logger,
  clearSignIns,
  getRegion: getLocalStorageRegion,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

/** In the system's temporary folder, so that an upload waits for its turn without memory. */
const storage = multer.diskStorage({});

const pluginHandlers = createPluginHandlers({
  logger,
  receiveFile: (limits) => multer({ storage, limits }).single('file'),
  service: createPluginService({
    db,
    store,
    logger,
    findServers,
    clearSignIns,
    hasCapability,
    grantPermission,
    onChange: () => getMCPServersRegistry().invalidateAddedServers(),
    download: createSkillRepoDownload(createAxiosInstance()),
  }),
});

module.exports = { clearPlugins, pluginHandlers };
