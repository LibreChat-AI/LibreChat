const {
  createArtifactMount,
  createArtifactStore,
  createArtifactAccess,
  createArtifactService,
  createArtifactSweeper,
  createArtifactHandlers,
  createPublicAccess,
  createPublicLinks,
  createLinkHandlers,
  createPublicLinkAuditor,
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
const isBanned = require('~/cache/accountBan');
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

const check = createArtifactAccess({ db, hasCapability });

const artifactService = createArtifactService({
  hasCapability,
  db,
  store,
  logger,
  grantPermission,
  check,
});

const views = createViewLinks(process.env);

const artifactHandlers = createArtifactHandlers({
  logger,
  service: artifactService,
  links: views,
});

/** What the artifact tools of agents are built from. Starts no process before the first check. */
const artifactTools = {
  logger,
  service: artifactService,
  checker: createDraftChecker(draftWorkerPath(), { logger }),
};

const openPublicLink = createPublicAccess({
  db,
  check,
  isBanned,
  getAppConfig,
  env: process.env,
});

const linkHandlers = createLinkHandlers({
  views,
  logger,
  openLink: openPublicLink,
  audit: createPublicLinkAuditor(db.recordAuditEntry),
  links: createPublicLinks({ db, check, logger, env: process.env }),
});

const mountArtifactOrigin = createArtifactMount({
  db,
  check,
  store,
  logger,
  isBanned,
  getAppConfig,
  openPublicLink,
  env: process.env,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = {
  startArtifactSweep,
  artifactHandlers,
  linkHandlers,
  artifactTools,
  mountArtifactOrigin,
};
