const {
  createArtifactMount,
  createArtifactStore,
  createArtifactAccess,
  createArtifactService,
  createArtifactSweeper,
  createArtifactHandlers,
  getLocalStorageRegion,
} = require('@librechat/api');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { grantPermission } = require('~/server/services/PermissionService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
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

const artifactService = createArtifactService({
  db,
  store,
  logger,
  grantPermission,
  check: createArtifactAccess({ db, hasCapability }),
});

const artifactHandlers = createArtifactHandlers({ service: artifactService, logger });

const mountArtifactOrigin = createArtifactMount({
  db,
  store,
  logger,
  env: process.env,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = { startArtifactSweep, artifactHandlers, mountArtifactOrigin };
