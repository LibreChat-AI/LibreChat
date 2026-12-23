const {
  createArtifactMount,
  createArtifactStore,
  createArtifactAccess,
  createArtifactFilter,
  createArtifactService,
  createArtifactBuilder,
  createArtifactSweeper,
  createArtifactHandlers,
  createPublicAccess,
  createPublicLinks,
  createLinkHandlers,
  createChatArtifacts,
  createSharedLinkRules,
  createChatArtifactHandlers,
  createPublicLinkAuditor,
  createViewLinks,
  createDraftChecker,
  draftWorkerPath,
  getLocalStorageRegion,
  createAxiosInstance,
  getCodeApiAuthHeaders,
  getCodeUploadBaseUrl,
  isShutdownInProgress,
} = require('@librechat/api');
const { getCodeBaseURL } = require('@librechat/agents');
const mongoose = require('mongoose');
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
  isShuttingDown: isShutdownInProgress,
});

const check = createArtifactAccess({ db, hasCapability });

const artifactService = createArtifactService({
  hasCapability,
  db,
  store,
  logger,
  grantPermission,
  check,
  builder: createArtifactBuilder({
    logger,
    request: createAxiosInstance(),
    getBaseUrl: () => getCodeUploadBaseUrl(getCodeBaseURL(), process.env),
    getAuthHeaders: (user) => getCodeApiAuthHeaders({ user }),
  }),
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
  appUrl: process.env.DOMAIN_CLIENT,
  service: artifactService,
  checker: createDraftChecker(draftWorkerPath(), {
    logger,
    isShuttingDown: isShutdownInProgress,
  }),
};

const closeArtifactChecker = () => artifactTools.checker.close();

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

const chatArtifacts = createChatArtifacts({
  db,
  check,
  filter: createArtifactFilter({ db }),
  isBanned,
  getAppConfig,
  env: process.env,
  rules: createSharedLinkRules({ mongoose }),
});

const chatArtifactHandlers = createChatArtifactHandlers({ views, logger, chats: chatArtifacts });

const mountArtifactOrigin = createArtifactMount({
  db,
  check,
  store,
  logger,
  isBanned,
  getAppConfig,
  openPublicLink,
  openChatArtifact: chatArtifacts.open,
  env: process.env,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = {
  startArtifactSweep,
  closeArtifactChecker,
  artifactHandlers,
  linkHandlers,
  chatArtifacts,
  chatArtifactHandlers,
  artifactTools,
  mountArtifactOrigin,
};
