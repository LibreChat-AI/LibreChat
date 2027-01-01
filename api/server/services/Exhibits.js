const {
  createArtifactMount,
  createArtifactStore,
  createArtifactAccess,
  createArtifactFilter,
  createArtifactImporter,
  createArtifactService,
  createArtifactBuilder,
  createArtifactSweeper,
  createArtifactHandlers,
  createLiveHandlers,
  createLiveServers,
  createLiveService,
  createCallCounter,
  approveTool,
  limiterCache,
  createPublicAccess,
  createPublicLinks,
  createLinkHandlers,
  createHiddenPlaces,
  createSlotLinks,
  createSlotHandlers,
  createCheckHandlers,
  createAddressReader,
  createServedVersions,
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
const mcpSession = require('~/server/services/MCPSession');
const { exchangeForPages } = require('~/server/services/OboTokenService');
const { createOboTrustChecker } = require('~/server/services/OboPolicyService');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { grantPermission } = require('~/server/services/PermissionService');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { clearPlugins } = require('~/server/services/AgentPlugins');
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
  clearPlugins,
});

const check = createArtifactAccess({ db, hasCapability });

const filter = createArtifactFilter({ db });

const publicLinks = createPublicLinks({
  db,
  check,
  filter,
  logger,
  isBanned,
  getAppConfig,
  env: process.env,
});

const chatArtifacts = createChatArtifacts({
  db,
  check,
  filter,
  isBanned,
  getAppConfig,
  env: process.env,
  rules: createSharedLinkRules({ mongoose }),
});

const artifactService = createArtifactService({
  hasCapability,
  links: publicLinks,
  chats: chatArtifacts,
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

const liveService = createLiveService({
  db,
  check,
  logger,
  approveTool,
  openServers: createLiveServers({
    ...mcpSession,
    db,
    exchange: exchangeForPages,
    oboTrustChecker: createOboTrustChecker(),
  }),
  countCall: createCallCounter({ limiterCache }),
});

/** What the artifact tools of agents are built from. Starts no process before the first check. */
const artifactTools = {
  logger,
  live: { ...mcpSession, review: liveService.review },
  appUrl: process.env.DOMAIN_CLIENT,
  service: artifactService,
  importer: createArtifactImporter({
    db,
    logger,
    getStrategyFunctions,
    request: createAxiosInstance(),
    getAuthHeaders: (user) => getCodeApiAuthHeaders({ user }),
  }),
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
  findHidden: createHiddenPlaces({ db, check, openLink: openPublicLink }),
  audit: createPublicLinkAuditor(db.recordAuditEntry),
  links: publicLinks,
});

const liveHandlers = createLiveHandlers({
  ...mcpSession,
  logger,
  service: liveService,
  usageKey: process.env.CREDS_KEY,
  recordItemUsage: db.recordItemUsage,
  recordAuditEntry: db.recordAuditEntry,
});

const chatArtifactHandlers = createChatArtifactHandlers({ views, logger, chats: chatArtifacts });

const versionDeps = {
  db,
  check,
  isBanned,
  getAppConfig,
  openPublicLink,
  openChatArtifact: chatArtifacts.open,
};

const versions = createServedVersions(versionDeps);

const slotHandlers = createSlotHandlers({
  logger,
  versions,
  live: liveService,
  openSession: liveHandlers.openSession,
  slots: createSlotLinks(process.env),
});

const checkHandlers = createCheckHandlers({
  logger,
  versions,
  openLink: openPublicLink,
  read: createAddressReader(process.env),
});

const mountArtifactOrigin = createArtifactMount({
  ...versionDeps,
  store,
  logger,
  env: process.env,
  loadConfig: () => getAppConfig({ baseOnly: true }),
});

module.exports = {
  startArtifactSweep,
  closeArtifactChecker,
  artifactHandlers,
  linkHandlers,
  liveHandlers,
  slotHandlers,
  checkHandlers,
  chatArtifacts,
  chatArtifactHandlers,
  artifactTools,
  mountArtifactOrigin,
};
