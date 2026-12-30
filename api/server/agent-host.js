/** Wiring of the process that executes agent runs (`endpoints.agents.host`). */
/* Not the web process's file, which holds secrets this process refuses to start with. */
process.env.LIBRECHAT_ENV_PATH ||= '.env.agent-host';
/* The web process creates collections and indexes; this login may not. */
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
require('dotenv').config({ path: process.env.LIBRECHAT_ENV_PATH });
const { reserveWebSecrets, cleanClientVariables } = require('@librechat/api/credentials');
reserveWebSecrets();
cleanClientVariables();

const telemetry = require('./telemetry');
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..') });
const { runAsSystem } = require('@librechat/data-schemas');
const {
  isEnabled,
  onlyQueued,
  cacheConfig,
  startRunHost,
  logRefusals,
  ioredisClient,
  ErrorController,
  keyRunContext,
  createRunIntake,
  keyvRedisClient,
  withSourceIdentity,
  getAgentCheckpointer,
  performStartupChecks,
  registerShutdownTask,
  deferScheduleErasure,
  createRunAsker,
  createRunCharges,
  createExitSignal,
  awaitRunStorage,
  createRunSecrets,
  placePrograms,
  createProgramRunner,
  createSubmissionRouter,
  createRunQueueClient,
  createRunViolationReport,
  createRunSignInClient,
  handleUncaughtErrors,
  waitForKeyvRedisClient,
  loadConfiguredToolApprovalHooks,
  configureFileConfigRegexEngine,
  createProductTrackingMiddleware,
  configureMessageFilterRegexValidator,
} = require('@librechat/api');
const { connectDb } = require('~/db');
const db = require('~/models');
const initializeOAuthReconnectManager = require('./services/initializeOAuthReconnectManager');
const { capabilityContextMiddleware } = require('./middleware/roles/capabilities');
const {
  stopAgentTriggerService,
  enqueueAgentTrigger,
  initializeAgentTriggerService,
  isAgentTriggerServiceReady,
} = require('./services/Agents/triggers');
const {
  admitBackgroundResponse,
  initializeBackgroundResponses,
  configureBackgroundResponseQueue,
} = require('./services/Responses');
const { configureGenerationStreams, startRuntime } = require('./services/runtime');
const { closeArtifactChecker } = require('./services/Exhibits');
const { attachAuditPolicy, getAppConfig } = require('./services/Config');
const initializeMCPs = require('./services/initializeMCPs');
const { getAccessibleMCPServers } = require('./services/MCP');
const { readHostSettings, runSignIn } = require('./services/Agents/host');

/** The database login of this process may not remove `scheduleruns`; the web process does. */
deferScheduleErasure();

configureFileConfigRegexEngine();
configureMessageFilterRegexValidator();

const findUser = async (id) => withSourceIdentity(await db.findUser({ _id: id }));

/** Asks the web process, once the settings that say where it is were read. */
let ask;

const prepare = async (app, appConfig) => {
  /* Also tells history reads here to check for an edit that the web process is publishing. */
  registerShutdownTask(
    'playground history recovery',
    db.startPlaygroundRecovery(
      appConfig?.config?.messages?.playgroundRepairBatchSize,
      appConfig?.interfaceConfig?.playground,
    ),
  );
  await startRuntime(app, appConfig);
  await loadConfiguredToolApprovalHooks(appConfig, { basePath: path.resolve(__dirname, '../..') });
  await runAsSystem(() => performStartupChecks(appConfig));
  configureGenerationStreams(appConfig);
};

const mount = (app, appConfig) => {
  /* Loaded late, as in the web process: their rate limiters read `rateLimits` as they load. */
  const { chatCompletion, response } = require('./routes/agents/execution');
  const { checkRemoteAgentsFeature } = require('./routes/agents/middleware');
  const { handedOver } = require('./routes/agents/turn');
  const { firstTurn } = require('./routes/agents/sessionHandoff');
  const chat = require('./routes/agents/chat');
  const {
    checkBan,
    agentRunLimiters,
    strictConfigMiddleware,
    requireTermsAcceptance,
  } = require('./middleware');
  const tracking = createProductTrackingMiddleware(appConfig.config?.telemetry);
  const intake = createRunIntake({
    admitWorker: admitBackgroundResponse,
    findUser,
    turns: { signIn: runSignIn.client },
    secrets: () => ask && createRunSecrets(ask),
    report: () => ask && createRunViolationReport(ask),
  });

  if (telemetry.enabled) app.use(telemetry.telemetryMiddleware);
  app.use(createSubmissionRouter());
  app.use(capabilityContextMiddleware);
  app.use(attachAuditPolicy);
  app.post(
    '/api/agents/v1/chat/completions',
    intake('chat.completions'),
    tracking,
    strictConfigMiddleware,
    keyRunContext,
    ...chatCompletion,
  );
  app.post(
    '/api/agents/v1/responses',
    intake('responses'),
    tracking,
    ...onlyQueued([checkBan, requireTermsAcceptance]),
    strictConfigMiddleware,
    ...onlyQueued([checkRemoteAgentsFeature]),
    keyRunContext,
    ...onlyQueued(agentRunLimiters),
    ...response,
  );
  app.post('/api/agents/chat', intake('chat'), tracking, ...handedOver, chat);
  app.post(
    '/api/agents/session-handoff/confirmations',
    intake('handoff'),
    tracking,
    strictConfigMiddleware,
    ...firstTurn,
  );
  if (telemetry.enabled) app.use(telemetry.telemetryErrorMiddleware);
  app.use(ErrorController);

  configureBackgroundResponseQueue({
    enqueue: enqueueAgentTrigger,
    isReady: isAgentTriggerServiceReady,
  });
  registerShutdownTask('agent trigger service', stopAgentTriggerService, {
    phase: 'pre-drain',
    priority: 105,
  });
};

const open = async ({ config, settings, address }) => {
  await awaitRunStorage(db, config);
  const { agents } = config.endpoints;
  runSignIn.use(createRunSignInClient(settings));
  ask = createRunAsker(settings);
  db.runCharges.use(createRunCharges(settings, createExitSignal()));
  await runAsSystem(async () => {
    await initializeMCPs({
      sealed: true,
      programs: placePrograms(config.mcpSettings?.programs),
    });
    await initializeOAuthReconnectManager();
  });
  initializeBackgroundResponses(address);
  await initializeAgentTriggerService({
    producer: createRunQueueClient(settings),
    getAccessibleMCPServers,
    completionSettleMs: agents.backgroundTasks?.completionSettleMs,
    completionResultBatchSize: agents.backgroundTasks?.completionResultBatchSize,
    completionReceiptBatching: agents.backgroundTasks?.completionReceiptBatching,
    idlePolling: agents.eventDriven?.idlePolling,
  });
  await getAgentCheckpointer(agents.checkpointer);
};

const programs = (settings, { mcpConfig }) => {
  const servers = initializeMCPs.withPluginServers(mcpConfig ?? {});
  return createProgramRunner(settings, { servers: () => servers, findUser });
};

startRunHost({
  open,
  programs,
  mount,
  prepare,
  env: process.env,
  close: closeArtifactChecker,
  readSettings: readHostSettings,
  connectCache: waitForKeyvRedisClient,
  connectDatabase: async () => {
    const connection = await connectDb({ monitorCommands: true });
    await db.useRunUsers();
    logRefusals(connection.getClient());
  },
  loadConfig: () => getAppConfig({ baseOnly: true }),
  redis: { useRedis: cacheConfig.USE_REDIS, ioredis: ioredisClient, keyv: keyvRedisClient },
  pingDatabase: db.pingDatabase,
});

/* One run's stray error must not end the others here. */
handleUncaughtErrors({ keepRunning: isEnabled(process.env.CONTINUE_ON_UNCAUGHT_EXCEPTION) });
