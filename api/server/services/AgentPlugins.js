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
const db = require('~/models');

const store = createArtifactStore({ getFileStrategy, getStrategyFunctions });

const clearPlugins = createPluginCleaner({
  db,
  store,
  logger,
  getRegion: getLocalStorageRegion,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

const pluginHandlers = createPluginHandlers({
  logger,
  service: createPluginService({
    db,
    store,
    logger,
    hasCapability,
    grantPermission,
    download: createSkillRepoDownload(createAxiosInstance()),
  }),
});

module.exports = { clearPlugins, pluginHandlers };
