const {
  createArtifactStore,
  createArtifactSweeper,
  getLocalStorageRegion,
} = require('@librechat/api');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getFileStrategy } = require('~/server/utils/getFileStrategy');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

const store = createArtifactStore({ getFileStrategy, getStrategyFunctions });

const startArtifactSweep = createArtifactSweeper({
  db,
  store,
  logger,
  runAsSystem,
  getRegion: getLocalStorageRegion,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = { startArtifactSweep };
