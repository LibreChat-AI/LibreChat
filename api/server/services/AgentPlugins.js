const multer = require('multer');
const {
  createArtifactStore,
  createPluginCleaner,
  createPluginService,
  createPluginHandlers,
  createAxiosInstance,
  createSkillRepoDownload,
  getLocalStorageRegion,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { grantPermission } = require('~/server/services/PermissionService');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { getAppConfig } = require('~/server/services/Config');
const { getMCPServersRegistry } = require('~/config');
const db = require('~/models');

const store = createArtifactStore({ getFileStrategy, getStrategyFunctions });

const clearPlugins = createPluginCleaner({
  db,
  store,
  logger,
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
    hasCapability,
    grantPermission,
    onChange: () => getMCPServersRegistry().invalidateAddedServers(),
    download: createSkillRepoDownload(createAxiosInstance()),
  }),
});

module.exports = { clearPlugins, pluginHandlers };
