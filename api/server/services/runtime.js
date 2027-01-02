const path = require('path');
const axios = require('axios');
const mongoose = require('mongoose');
const {
  createSdkFileHost,
  createSdkModelHost,
  setPluginHookSource,
  GenerationJobManager,
  readPausedPin,
  registerShutdownTask,
  reportRoleCacheError,
  createEntraGroupFilter,
  initializeFileStorage,
  installSocksProxySupport,
  getRemainingShutdownMs,
  hasDeploymentPluginHooks,
  getDeploymentPluginSkills,
  getDeploymentPluginFingerprint,
  requiresDeploymentPluginGuards,
  initializeDeploymentSkills,
  configureAgentEventRuntime,
  startRoleCacheInvalidation,
  reportRoleCacheInvalidation,
  initializeDeploymentPlugins,
  createExpiryReasonWriter,
  createRunSettlementHandler,
  registerDeploymentPluginHooks,
  getSubmissionPlugins,
  checkPluginSubmission,
  startDeploymentPluginSession,
  startsDeploymentPluginSessions,
  registerBackgroundTaskShutdown,
  warnOnUnreachableDeliveryPaths,
  createAgentEventTerminalHandler,
  getDeploymentPluginHookCapabilities,
  hasDeploymentPluginToolApprovalHooks,
} = require('@librechat/api');
const { CacheKeys } = require('librechat-data-provider');
const { createRoleChangeSource } = require('@librechat/data-schemas');
const { configureSubagentTaskRouting } = require('./Endpoints/agents/subagentThreadStore');
const { promoteInterruptedRunSteers } = require('../controllers/agents/promotion');
const { resumeAgentEventDetachedAction } = require('./Agents/detachedActionResume');
const { configureTitleStream } = require('./Endpoints/agents/titles');
const configureGenerationStorage = require('./GenerationStorage');
const { recordExpiredScheduleApproval } = require('./Schedules');
const endLostRun = require('./Agents/lost');
const getLogStores = require('~/cache/getLogStores');
const agentEventMethods = require('~/models');

/** For every process that loads this, before its first request. */
installSocksProxySupport(axios);

/** Reserved for the shutdown tasks that run after the generation job manager. */
const SHUTDOWN_TEARDOWN_RESERVE_MS = 10_000;

/** Streams, approvals and recovery of the runs in this process. */
const configureGenerationStreams = (appConfig) => {
  configureGenerationStorage(appConfig);
  GenerationJobManager.setExpiryReasonWriter(createExpiryReasonWriter(agentEventMethods));
  GenerationJobManager.setApprovalExpiredHandler(recordExpiredScheduleApproval);
  GenerationJobManager.setAdmissionGuard(agentEventMethods.isAgentTriggerPrincipalActive);
  GenerationJobManager.setTerminalHostActionHandler(
    createAgentEventTerminalHandler(agentEventMethods, {
      resumeDetachedAction: resumeAgentEventDetachedAction,
    }),
  );
  GenerationJobManager.setInterruptedGenerationHandler(promoteInterruptedRunSteers);
  GenerationJobManager.setLostRunHandler(endLostRun);
  GenerationJobManager.setPinReader((pin) => readPausedPin(agentEventMethods, pin));
  GenerationJobManager.setGenerationEndHandler(createRunSettlementHandler(appConfig));
  GenerationJobManager.initialize();
  // Stop active generations and close their SSE streams while the HTTP server drains.
  registerShutdownTask(
    'generation job manager prepare',
    () => GenerationJobManager.prepareForShutdown(),
    {
      phase: 'pre-drain',
      priority: 100,
    },
  );
  /** Spend the shutdown budget that is actually left waiting for detached generations to
   *  record their own provider drains, holding back a reserve for the tasks after this one.
   *  Abandoning an unrecorded drain fences the next generation permanently. */
  const destroyGenerationJobManager = () => {
    const remaining = getRemainingShutdownMs();
    return GenerationJobManager.destroy(
      remaining == null
        ? undefined
        : { settlementBudgetMs: Math.max(0, remaining - SHUTDOWN_TEARDOWN_RESERVE_MS) },
    );
  };
  // Tear down stream resources before shared caches and telemetry exporters shut down.
  registerShutdownTask('generation job manager', destroyGenerationJobManager, { priority: 100 });
};

/**
 * What a process needs before it can execute agent runs, whether or not it also serves the app.
 * The caller has connected the database and loaded the base configuration. `getBudgetMs` is for a
 * process that a parent stops: what it has left for its shutdown.
 */
const startRuntime = async (app, appConfig, { getBudgetMs } = {}) => {
  registerShutdownTask(
    'role cache invalidation',
    await startRoleCacheInvalidation({
      config: appConfig?.config?.roleCache,
      cache: getLogStores(CacheKeys.ROLES),
      open: createRoleChangeSource(mongoose),
      onError: reportRoleCacheError,
      onInvalidate: reportRoleCacheInvalidation,
    }),
    { priority: 50 },
  );
  app.locals.entraGroupFilter = createEntraGroupFilter(appConfig?.registration?.entraGroupIds);
  app.locals.sdkFileHost = createSdkFileHost(appConfig?.endpoints?.agents?.sdkHostFiles);
  app.locals.sdkModelHost = createSdkModelHost(appConfig?.endpoints?.agents?.sdkHostModels);
  await configureSubagentTaskRouting(appConfig?.endpoints?.agents?.subagentActivity);
  configureTitleStream();
  registerBackgroundTaskShutdown({
    interruptGraceMs: appConfig?.endpoints?.agents?.backgroundTasks?.shutdownInterruptGraceMs,
    getBudgetMs,
  });
  configureAgentEventRuntime(appConfig?.endpoints?.agents?.eventDriven);
  warnOnUnreachableDeliveryPaths(appConfig);
  initializeFileStorage(appConfig);
  const projectRoot = path.resolve(__dirname, '../../..');
  // Plugin hooks execute only when the operator opts in via DEPLOYMENT_PLUGIN_HOOKS;
  // without it, declared hook documents load as parsed-but-inert with a warning.
  await initializeDeploymentPlugins({
    projectRoot,
    config: appConfig?.config?.agentPlugins,
    hookCapabilities: getDeploymentPluginHookCapabilities(),
  });
  // Hand the run seam its plugin-hook source without a packages/api-internal
  // agents -> plugins import (see agents/hooks/source.ts).
  setPluginHookSource({
    hasHooks: hasDeploymentPluginHooks,
    hasToolApprovalHooks: hasDeploymentPluginToolApprovalHooks,
    register: registerDeploymentPluginHooks,
    fingerprint: getDeploymentPluginFingerprint,
    requiresGuards: requiresDeploymentPluginGuards,
    submissionPlugins: getSubmissionPlugins,
    checkSubmission: checkPluginSubmission,
    startSession: startDeploymentPluginSession,
    startsSessions: startsDeploymentPluginSessions,
  });
  await initializeDeploymentSkills({
    projectRoot,
    additionalSkills: getDeploymentPluginSkills(),
  });
};

module.exports = { configureGenerationStreams, startRuntime };
