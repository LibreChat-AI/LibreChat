const {
  createArtifactMount,
  createArtifactStore,
  createArtifactAccess,
  createArtifactService,
  createArtifactSweeper,
  createArtifactHandlers,
  createViewLinks,
  createDraftChecker,
  draftWorkerPath,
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

const artifactHandlers = createArtifactHandlers({
  logger,
  service: artifactService,
  links: createViewLinks(process.env),
});

/** What the artifact tools of agents are built from. Starts no process before the first check. */
const artifactTools = {
  logger,
  service: artifactService,
  checker: createDraftChecker(draftWorkerPath(), { logger }),
};

const mountArtifactOrigin = createArtifactMount({
  db,
  store,
  logger,
  env: process.env,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = { startArtifactSweep, artifactHandlers, artifactTools, mountArtifactOrigin };
