require('../config/credentials');

const telemetry = require('./telemetry');
const fs = require('fs');
const path = require('path');
require('module-alias')({ base: path.resolve(__dirname, '..') });
const cors = require('cors');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');
const passport = require('passport');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const mongoSanitize = require('express-mongo-sanitize');
const {
  logger,
  runAsSystem,
  createSearchSourceStorage,
  createSearchOwnerReader,
  createSearchTitleReader,
  createPostgresDatabase,
} = require('@librechat/data-schemas');
const {
  isEnabled,
  issueCsp,
  apiNotFound,
  createMetrics,
  createProductTrackingMiddleware,
  protectSearchTelemetry,
  applyCspNonce,
  createCspPolicy,
  shellCacheHeaders,
  shellOpenerHeaders,
  escapeHtmlAttribute,
  ErrorController,
  memoryDiagnostics,
  createSecurityHeaders,
  performStartupChecks,
  handleJsonParseError,
  excludeRumBodyParser,
  GenerationJobManager,
  checkDiscordWorkerStreams,
  startDiscordApiWorker,
  QUERY_DEVTOOLS_HEADER,
  agentStartupIngressMiddleware,
  loadConfiguredToolApprovalHooks,
  maybeInjectQueryDevtoolsBootstrap,
  injectConfiguredFooterBootstrap,
  injectSidebarBootstrap,
  injectBrand,
  injectColorModeHandoff,
  createAppRevision,
  createRumWithholdHeader,
  readBundledThemeBoot,
  createDeploymentThemeShell,
  preAuthTenantMiddleware,
  mountImages,
  requestContextMiddleware,
  registerShutdownTask,
  runFailureShutdown,
  configureServerTimeouts,
  createReadinessHandler,
  createServerReadinessSettings,
  createChatReadinessGate,
  isShutdownInProgress,
  keyvRedisClient,
  ioredisClient,
  cacheConfig,
  setupGracefulShutdown,
  updateInterfacePermissions,
  configureMessageFilterRegexValidator,
  configureFileConfigRegexEngine,
  createScheduleWriteGate,
  startCodeEnvironmentLifecycleReconciler,
  stopCodeEnvironmentLifecycleReconciler,
  startMeiliRetention,
  mountProtectedSearch,
  waitForKeyvRedisClient,
  createRequestSanitizer,
  reportEndpointOverrides,
  getAgentCheckpointer,
  configureProxyTrust,
  publicPageHeaders,
  createImageReplacer,
  handleUncaughtErrors,
  createRunQueueRouter,
  createAutomationCaller,
  placePrograms,
} = require('@librechat/api');
const { connectDb, indexSync } = require('~/db');
const {
  updateAccessPermissions,
  sweepOrphanedPreviews,
  startPlaygroundRecovery,
  markRoleMigration,
  getPartitionRole,
  getRoleByName,
  pingDatabase,
  seedDatabase,
  initializeFavorites,
  closeFavorites,
  listAllConfigs,
  recordAuditEntry,
} = require('~/models');
const initializeOAuthReconnectManager = require('./services/initializeOAuthReconnectManager');
const { capabilityContextMiddleware } = require('./middleware/roles/capabilities');
const createValidateImageRequest = require('./middleware/validateImageRequest');
const { initializeGitHubSkillSync } = require('./services/Skills/sync');
const { startSkillDeletionSweep } = require('./services/Skills/deletion');
const {
  startArtifactSweep,
  closeArtifactChecker,
  mountArtifactOrigin,
} = require('./services/Exhibits');
const { startMarketplaceJobs } = require('./services/Marketplace');
const {
  initializeAgentTriggerService,
  stopAgentTriggerService,
  enqueueAgentTrigger,
  isAgentTriggerServiceReady,
  expediteCompletionWakeups,
  fillEventPlace,
} = require('./services/Agents/triggers');
const {
  initializeBackgroundResponses,
  configureBackgroundResponseQueue,
} = require('./services/Responses');
const {
  initializeChannelFeedback,
  stopChannelFeedback,
  initializeChannelCleanup,
  stopChannelCleanup,
} = require('./services/Channels');
const subscriptionRuns = require('./services/Events/reconcile');
const eventRuns = require('./services/Events/runs').reconciler;
const redeliveries = require('./services/Events/redeliver');
const renewals = require('./services/Events/renew');
const tokenHooks = require('./services/Events/tokens').reconciler;
const { signingSecret, readHostSettings, configureRunHost } = require('./services/Agents/host');
const { configureGenerationStreams, startRuntime } = require('./services/runtime');
const { initializeScheduleEngine } = require('./services/Schedules');
const { jwtLogin, ldapLogin, passportLogin } = require('~/strategies');
const { startExpiredFileSweep } = require('./services/Files/process');
const { checkMigrations } = require('./services/start/migration');
const optionalJwtAuth = require('./middleware/optionalJwtAuth');
const initializeMCPs = require('./services/initializeMCPs');
const { getAccessibleMCPServers } = require('./services/MCP');
const configureSocialLogins = require('./socialLogins');
const createSpaFallback = require('./utils/fallback');
const {
  attachAuditPolicy,
  getAppConfig,
  getCurrentBaseConfig,
  rederiveEndpoints,
  loadCustomConfig,
} = require('./services/Config');
const staticCache = require('./utils/staticCache');
const noIndex = require('./middleware/noIndex');
const agentEventMethods = require('~/models');

/** Route admin file-config MIME patterns through a linear-time engine (ReDoS-safe) on upload. */
configureFileConfigRegexEngine();

/** Reject messageFilter PII patterns the RE2 runtime engine cannot compile, at config load. */
configureMessageFilterRegexValidator();

const { PORT, HOST, ALLOW_SOCIAL_LOGIN, DISABLE_COMPRESSION, TRUST_PROXY } = process.env ?? {};

// Allow PORT=0 to be used for automatic free port assignment
const port = isNaN(Number(PORT)) ? 3080 : Number(PORT);
const host = HOST || 'localhost';

const app = express();
let serverReady = false;
/** @type {import('@librechat/api').ScheduleEngineState} */
let scheduleEngineState = 'starting';
app.locals.scheduleEngineState = scheduleEngineState;

const CHAT_START_RETRY_AFTER_SECONDS = '1';
const rejectChatStartsUntilReady = createChatReadinessGate(() => serverReady, isShutdownInProgress);

const rejectScheduleWritesUntilReady = createScheduleWriteGate({
  getState: () => scheduleEngineState,
  retryAfterSeconds: CHAT_START_RETRY_AFTER_SECONDS,
});

const startServer = async () => {
  setupGracefulShutdown();
  await waitForKeyvRedisClient();
  if (isShutdownInProgress() === true) {
    return;
  }
  const { metricsMiddleware, metricsRouter } = createMetrics({
    collectAgentEventActorStorageMetrics: () =>
      runAsSystem(async () => {
        const now = new Date();
        const [receiptMetrics, reconciliationMetrics] = await Promise.all([
          agentEventMethods.getAgentEventActorReceiptStorageMetrics(now),
          agentEventMethods.getAgentEventActorReconciliationStorageMetrics(now),
        ]);
        return {
          ...receiptMetrics,
          pendingReconciliations: reconciliationMetrics.pending,
          oldestPendingAgeSeconds: reconciliationMetrics.oldestPendingAgeSeconds,
        };
      }),
  });
  if (!process.env.METRICS_SECRET) {
    logger.warn('[metrics] METRICS_SECRET is not set - /metrics will return 401 for all requests');
  }

  if (typeof Bun !== 'undefined') {
    axios.defaults.headers.common['Accept-Encoding'] = 'gzip';
  }
  await connectDb();
  if (isShutdownInProgress() === true) {
    return;
  }

  logger.info('Connected to MongoDB');
  indexSync().catch((err) => {
    logger.error('[indexSync] Background sync failed:', err);
  });

  app.disable('x-powered-by');
  configureProxyTrust(app, { trustProxy: TRUST_PROXY, logger });
  app.set('json replacer', createImageReplacer(process.env));

  /* Registered ahead of every route so health checks carry the headers too. */
  const securityHeaders = createSecurityHeaders();
  if (securityHeaders) {
    app.use(securityHeaders);
  }

  if (isEnabled(process.env.TRUST_TENANT_HEADER)) {
    logger.warn(
      '[Security] TRUST_TENANT_HEADER is active. Ensure your reverse proxy strips and sets ' +
        'X-Tenant-Id — untrusted clients must not be able to supply it directly.',
    );
  } else if (isEnabled(process.env.TENANT_ISOLATION_STRICT)) {
    logger.warn(
      '[Security] TENANT_ISOLATION_STRICT is active while TRUST_TENANT_HEADER is disabled. ' +
        'Pre-authentication tenant headers will be ignored.',
    );
  }

  await runAsSystem(seedDatabase);
  if (isShutdownInProgress() === true) {
    return;
  }
  /* Agent event connections made before they were shared credentials get their owner and
   * stay usable by their whole tenant. Awaited, so no delivery is refused for an unowned one. */
  await require('./services/Events/sharing')
    .migrate()
    .catch((err) => logger.error('[events] connection owners could not be set', err));
  /* Recover stuck `status: 'pending'` records from a crash mid-render.
   * `runAsSystem` is required — `File` is tenant-isolated and strict
   * mode rejects unscoped queries. Lazy sweep in the preview endpoint
   * covers anything younger than the boot cutoff. */
  runAsSystem(sweepOrphanedPreviews).catch((err) => {
    logger.error('[sweepOrphanedPreviews] Background sweep failed:', err);
  });
  await initializeFavorites(await loadCustomConfig(false, { storageSelection: true }));
  registerShutdownTask('favorites persistence', closeFavorites, { priority: -100 });
  if (isShutdownInProgress() === true) {
    return;
  }
  const appConfig = await getAppConfig({ baseOnly: true });
  /** Merges the stored base config once, which reports the stored addresses that are refused. */
  void getAppConfig().catch(() => undefined);
  const {
    checks: readinessChecks,
    silentMs,
    openIdReadiness,
  } = createServerReadinessSettings(appConfig?.config, {
    socialLoginEnabled: isEnabled(ALLOW_SOCIAL_LOGIN),
    clientId: process.env.OPENID_CLIENT_ID,
    clientSecret: process.env.OPENID_CLIENT_SECRET,
    issuer: process.env.OPENID_ISSUER,
    scope: process.env.OPENID_SCOPE,
    sessionSecret: process.env.OPENID_SESSION_SECRET,
    usePkce: isEnabled(process.env.OPENID_USE_PKCE),
  });
  registerShutdownTask('artifact checker', closeArtifactChecker, { phase: 'pre-drain' });
  await mountArtifactOrigin(app, appConfig);
  await mountProtectedSearch(
    app,
    appConfig,
    {
      storage: createSearchSourceStorage(mongoose),
      readOwner: createSearchOwnerReader(mongoose),
      readTitles: createSearchTitleReader(mongoose),
      readConfig: getAppConfig,
      warn: () => logger.warn('[search] Protected search unavailable or rebuild failed'),
    },
    createPostgresDatabase,
    process.env.PROTECTED_SEARCH_POSTGRES_URL,
  );
  registerShutdownTask(
    'Meili retention',
    startMeiliRetention(appConfig?.config?.meiliRetention, {
      env: process.env,
      indexes: mongoose.models,
      locks: agentEventMethods,
      logger,
    }),
  );
  registerShutdownTask('stored Chat recovery', agentEventMethods.startChatPublicationRecovery());
  registerShutdownTask(
    'playground history recovery',
    startPlaygroundRecovery(
      appConfig?.config?.messages?.playgroundRepairBatchSize,
      appConfig?.interfaceConfig?.playground,
    ),
  );
  /* One ceiling for every idle recovery loop below; each keeps its own default while it is unset. */
  const idleCeilingMs = appConfig?.endpoints?.agents?.eventDriven?.idlePolling?.maxIntervalMs;
  registerShutdownTask(
    'code environment lifecycle reconciler',
    stopCodeEnvironmentLifecycleReconciler,
    { phase: 'pre-drain' },
  );
  startCodeEnvironmentLifecycleReconciler({ mongoose, getAppConfig, idleCeilingMs });
  await startRuntime(app, appConfig);
  initializeGitHubSkillSync(appConfig);
  const skillDeletionSweep = startSkillDeletionSweep(appConfig.skillDeletion);
  registerShutdownTask('skill deletion sweep', skillDeletionSweep.stop, { phase: 'pre-drain' });
  const artifactSweep = startArtifactSweep(appConfig);
  registerShutdownTask('artifact sweep', artifactSweep.stop, { phase: 'pre-drain' });
  const marketplaceJobs = startMarketplaceJobs(appConfig.config);
  registerShutdownTask('marketplace jobs', marketplaceJobs.stop, { phase: 'pre-drain' });
  const expiredFileSweep = startExpiredFileSweep({ appConfig, loadAppConfig: getAppConfig });
  registerShutdownTask('file sweeps', expiredFileSweep.stop, { phase: 'pre-drain' });
  // Register any programmatic tool-approval policy hooks declared in
  // `endpoints.agents.toolApproval.hooks`. They load even while the file leaves approval off,
  // because an admin override can turn it on, and act only in runs where it is on. Hooks are
  // read from the BASE config only: they register process-wide, so per-user/tenant differences
  // belong inside the hook (via its context), not in per-override module lists.
  await loadConfiguredToolApprovalHooks(appConfig, {
    basePath: path.resolve(__dirname, '../..'),
  });
  await runAsSystem(async () => {
    await performStartupChecks(appConfig);
    await updateInterfacePermissions({
      appConfig,
      getRoleByName,
      updateAccessPermissions,
      markRoleMigration,
      recordAuditEntry,
      getPartitionRole,
    });
  });

  /* Route modules build their rate limiters as they load, so they load only after the
   * startup checks have applied `rateLimits` from librechat.yaml. */
  const routes = require('./routes');

  const indexPath = path.join(appConfig.paths.dist, 'index.html');
  let indexHTML = fs.readFileSync(indexPath, 'utf8');
  const startupPayload = routes.config.buildStartupPayload(appConfig);
  const appRevision = createAppRevision({
    html: indexHTML,
    secret: process.env.JWT_SECRET,
    startup: startupPayload,
    env: process.env,
    enabled: appConfig?.interfaceConfig?.updateNotice !== false,
  });
  app.locals.appRevision = appRevision;
  const rumWithhold = createRumWithholdHeader(getCurrentBaseConfig);
  app.locals.rumWithhold = rumWithhold;
  indexHTML = appRevision.tag(indexHTML);

  // In order to provide support to serving the application in a sub-directory
  // We need to update the base href if the DOMAIN_CLIENT is specified and not the root path
  if (process.env.DOMAIN_CLIENT) {
    const clientUrl = new URL(process.env.DOMAIN_CLIENT);
    const baseHref = clientUrl.pathname.endsWith('/')
      ? clientUrl.pathname
      : `${clientUrl.pathname}/`;
    if (baseHref !== '/') {
      logger.info(`Setting base href to ${baseHref}`);
      indexHTML = indexHTML.replace(/base href="\/"/, () => `base href="${baseHref}"`);
    }
  }

  /* The composer lays out against whether a footer bar sits beneath it, and
     `/api/config` answers that only after it has painted. One shell serves every
     request, before there is a caller whose overrides could be resolved, so the
     answer is the deployment's base configuration; `/api/config` resolves the
     caller's and the client prefers it. */
  indexHTML = injectConfiguredFooterBootstrap(indexHTML, {
    customFooter: process.env.CUSTOM_FOOTER,
    landingFooter: appConfig?.interfaceConfig?.landingFooter,
  });

  indexHTML = injectSidebarBootstrap(indexHTML, appConfig?.interfaceConfig);
  indexHTML = injectBrand(indexHTML, appConfig?.interfaceConfig?.logo);

  indexHTML = injectColorModeHandoff(indexHTML, appConfig.interfaceConfig?.colorModeFromUrl);
  const indexShell = createDeploymentThemeShell(
    indexHTML,
    appConfig.interfaceConfig?.theme,
    readBundledThemeBoot(appConfig.paths.dist),
  );

  const cspPolicy = createCspPolicy();
  const shellCache = shellCacheHeaders(cspPolicy != null);
  const shellOpener = shellOpenerHeaders(process.env);

  const sendIndexHtml = (req, res) => {
    res.set(shellCache);
    res.set(shellOpener);
    res.vary(QUERY_DEVTOOLS_HEADER);

    const lang = req.cookies.lang || req.headers['accept-language']?.split(',')[0] || 'en-US';
    const saneLang = escapeHtmlAttribute(lang);
    let updatedIndexHtml = indexShell(req, res).replace(
      /lang="en-US"/g,
      () => `lang="${saneLang}"`,
    );
    updatedIndexHtml = maybeInjectQueryDevtoolsBootstrap(updatedIndexHtml, req);

    /* Nonce last: every injected script above must be stamped too. */
    if (cspPolicy) {
      const csp = issueCsp(cspPolicy);
      res.set(csp.headerName, csp.headerValue);
      updatedIndexHtml = applyCspNonce(updatedIndexHtml, csp.nonce);
    }

    res.type('html');
    res.send(updatedIndexHtml);
  };

  app.use(['/health', '/api'], appRevision.mark, rumWithhold.mark);
  app.get('/health', (_req, res) => res.status(200).send('OK'));
  app.get('/livez', (_req, res) => res.status(200).send('OK'));
  app.get(
    '/readyz',
    createReadinessHandler(
      () => serverReady,
      {
        useRedis: cacheConfig.USE_REDIS,
        ioredis: ioredisClient,
        keyv: keyvRedisClient,
      },
      {
        checks: readinessChecks,
        isOpenIdReady: openIdReadiness.isReady,
        isDraining: isShutdownInProgress,
        pingDatabase,
        silentMs,
      },
    ),
  );

  /* Middleware */
  app.use(protectSearchTelemetry);
  app.use(createProductTrackingMiddleware(appConfig.config?.telemetry));
  app.use(requestContextMiddleware);
  app.use('/api/agents/chat', agentStartupIngressMiddleware);
  app.use(metricsMiddleware);
  app.use(noIndex);
  app.use('/share/artifact', publicPageHeaders);
  /** Signed provider deliveries: before every body parser, since the signature covers the raw body. */
  app.use('/api/agents/events/in', routes.ingress);
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      signingSecret,
      settings: () => readHostSettings(appConfig),
      service: {
        enqueue: enqueueAgentTrigger,
        expediteCompletionWakeups,
        fillPlace: fillEventPlace,
      },
      signIn: require('./services/Agents/signin'),
      secrets: require('./services/Agents/secrets'),
      approvals: require('./services/Agents/secrets'),
      owners: require('./services/Agents/secrets'),
      bindings: require('./services/Agents/secrets'),
      servers: require('./services/Agents/servers'),
      events: {
        takeAnswer: (...run) => require('./services/Events/subject').takeAnswer(...run),
        locate: (...asked) => require('./services/Events/watch').locate(...asked),
      },
      automations: {
        automate: createAutomationCaller({
          app,
          getAppConfig,
          getRoleByName,
          schedules: () => require('./services/Schedules/write').scheduleTools,
          subscriptions: () => require('./services/Events/subscribe'),
        }),
      },
      charges: require('./services/Agents/secrets'),
      violations: require('./services/Agents/secrets'),
    }),
  );
  app.use(excludeRumBodyParser(express.json({ limit: '3mb' })));
  app.use(excludeRumBodyParser(express.urlencoded({ extended: true, limit: '3mb' })));
  app.use(handleJsonParseError);

  /**
   * Express 5 Compatibility: Make req.query writable for mongoSanitize
   * In Express 5, req.query is read-only by default, but express-mongo-sanitize needs to modify it
   */
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'query', {
      ...Object.getOwnPropertyDescriptor(req, 'query'),
      value: req.query,
      writable: true,
    });
    next();
  });

  app.use(createRequestSanitizer(mongoSanitize));
  app.use(cors());
  app.use(cookieParser());

  if (!isEnabled(DISABLE_COMPRESSION)) {
    app.use(compression());
  } else {
    console.warn('Response compression has been disabled via DISABLE_COMPRESSION.');
  }

  app.get('/index.html', sendIndexHtml);
  app.use(staticCache(appConfig.paths.dist));
  app.use(staticCache(appConfig.paths.fonts));
  app.use(staticCache(appConfig.paths.assets));

  if (telemetry.enabled) {
    app.use(telemetry.telemetryMiddleware);
  }

  if (!ALLOW_SOCIAL_LOGIN) {
    console.warn('Social logins are disabled. Set ALLOW_SOCIAL_LOGIN=true to enable them.');
  }

  /* OAUTH */
  app.use(passport.initialize());
  passport.use(jwtLogin());
  passport.use(passportLogin());

  /* LDAP Auth */
  if (process.env.LDAP_URL && process.env.LDAP_USER_SEARCH_BASE) {
    passport.use(ldapLogin);
  }

  if (isEnabled(ALLOW_SOCIAL_LOGIN)) {
    await configureSocialLogins(app, appConfig, openIdReadiness);
  }

  /* Per-request capability cache — must be registered before any route that calls hasCapability */
  app.use(capabilityContextMiddleware);

  /* Pre-auth tenant context for unauthenticated routes that need tenant scoping.
   * The reverse proxy / auth gateway sets `X-Tenant-Id` header for multi-tenant deployments. */
  app.use('/oauth', preAuthTenantMiddleware, routes.oauth);
  /* API Endpoints */
  app.use('/api', attachAuditPolicy);
  app.use('/api/auth', preAuthTenantMiddleware, routes.auth);
  app.use('/api/insights', routes.insights);
  app.use('/api/admin', routes.adminAuth);
  app.use('/api/admin/config', routes.adminConfig);
  app.use('/api/admin/code-environments', routes.adminCodeEnvironments);
  app.use('/api/code-environments', routes.codeEnvironments);
  app.use('/api/admin/langfuse', routes.adminLangfuse);
  app.use('/api/admin/grants', routes.adminGrants);
  app.use('/api/admin/groups', routes.adminGroups);
  app.use('/api/admin/roles', routes.adminRoles);
  app.use('/api/admin/projects', routes.adminProjects);
  app.use('/api/admin/skills', routes.adminSkills);
  app.use('/api/admin/users', routes.adminUsers);
  app.use('/api/admin/audit-log', routes.adminAuditLog);
  app.use('/api/admin/events', routes.adminEvents);
  app.use('/api/actions', routes.actions);
  app.use('/api/keys', routes.keys);
  app.use('/api/api-keys', routes.apiKeys);
  app.use('/api/user', routes.user);
  app.use('/api/search', routes.search);
  app.use('/api/messages', routes.messages);
  app.use('/api/convos', routes.convos);
  app.use('/api/pull-requests', preAuthTenantMiddleware, routes.pullRequests);
  app.use('/api/background-sign-in', preAuthTenantMiddleware, routes.backgroundSignIn);
  app.use('/api/integrations', preAuthTenantMiddleware, routes.integrations);
  app.use('/api/traces', routes.traces);
  app.use('/api/presets', routes.presets);
  app.use('/api/projects', routes.projects);
  app.use('/api/marketplace', routes.marketplace);
  app.use('/api/prompts', routes.prompts);
  app.use('/api/skills', routes.skills);
  app.use('/api/artifacts', routes.exhibits);
  app.use('/api/agent-plugins', routes.agentPlugins);
  app.use('/api/categories', routes.categories);
  app.use('/api/endpoints', routes.endpoints);
  app.use('/api/balance', routes.balance);
  app.use('/api/models', routes.models);
  app.use('/api/config', preAuthTenantMiddleware, optionalJwtAuth, routes.config);
  app.use('/api/files', await routes.files.initialize());
  mountImages(
    app,
    optionalJwtAuth,
    createValidateImageRequest({
      secureImageLinks: appConfig.secureImageLinks,
    }),
    routes.staticRoute,
  );
  /** Before `/api/share`, whose `/:shareId` routes would otherwise read `artifact` as a chat link. */
  app.use('/api/share/artifact', routes.artifactShare);
  app.use('/api/share', preAuthTenantMiddleware, routes.share);
  app.use('/api/roles', routes.roles);
  app.use('/api/agents/chat', rejectChatStartsUntilReady);
  /** Before `/api/agents`, whose `/:id` routes would otherwise read `events` as an agent id. */
  app.use('/api/agents/events', routes.events);
  app.use(
    '/api/agents/session-handoff',
    require('./routes/agents/sessionHandoff')(rejectChatStartsUntilReady),
  );
  app.use('/api/agents', routes.agents);
  app.use('/api/channels', routes.channels);
  app.use('/api/banner', routes.banner);
  app.use('/api/memories', routes.memories);
  app.use('/api/schedules', rejectScheduleWritesUntilReady, routes.schedules);
  app.use('/api/permissions', routes.accessPermissions);

  app.use('/api/tags', routes.tags);
  app.use('/api/mcp', routes.mcp);
  app.use('/api/rum', routes.rum);

  app.use('/metrics', metricsRouter);

  app.use('/api', routes.openapi);

  /** 404 for unmatched API routes */
  app.use('/api', apiNotFound);

  /** SPA fallback - serve index.html for all unmatched routes */
  app.use(createSpaFallback(sendIndexHtml));

  /** Record trace errors before the final error controller. */
  if (telemetry.enabled) {
    app.use(telemetry.telemetryErrorMiddleware);
  }
  /** Error handler (must be last - Express identifies error middleware by its 4-arg signature) */
  app.use(ErrorController);

  configureGenerationStreams(appConfig);
  configureRunHost(appConfig);
  checkDiscordWorkerStreams(
    appConfig?.endpoints?.agents?.channels?.discord?.worker?.placement,
    GenerationJobManager.isRedis,
  );

  configureBackgroundResponseQueue({
    enqueue: enqueueAgentTrigger,
    isReady: isAgentTriggerServiceReady,
  });
  registerShutdownTask('agent trigger service', stopAgentTriggerService, {
    phase: 'pre-drain',
    priority: 105,
  });
  if (isShutdownInProgress() === true) {
    return;
  }
  const server = app.listen(port, host, async (err) => {
    if (err) {
      logger.error('Failed to start server:', err);
      await runFailureShutdown({
        server,
        fallbackCleanup: [closeArtifactChecker, closeFavorites],
      });
      process.exit(1);
      return;
    }
    if (isShutdownInProgress() === true) {
      server.close?.();
      return;
    }

    if (host === '0.0.0.0') {
      logger.info(
        `Server listening on all interfaces at port ${port}. Use http://localhost:${port} to access it`,
      );
    } else {
      logger.info(`Server listening at http://${host == '0.0.0.0' ? 'localhost' : host}:${port}`);
    }

    /**
     * The listen callback is async, so any rejection from these awaits would
     * otherwise be detached from `startServer().catch(...)` (which only
     * catches errors that happen before `app.listen`). Without explicit
     * handling, the global `unhandledRejection` handler would swallow init
     * failures and leave the server listening but only partially
     * initialized — passing liveness checks while serving broken requests.
     */
    try {
      await runAsSystem(async () => {
        await initializeMCPs({
          programs: placePrograms(appConfig?.mcpSettings?.programs, readHostSettings(appConfig)),
        });
        await initializeOAuthReconnectManager();
      });
      /** Logs only, so readiness never waits on reading every config document. */
      reportEndpointOverrides({
        listConfigs: () => runAsSystem(() => listAllConfigs()),
        baseYaml: appConfig?.config ?? {},
        rederiveEndpoints,
      }).catch((err) => {
        logger.error('[config] Failed to report endpoint overrides:', err);
      });
      await checkMigrations();

      const inspectFlags = process.execArgv.some((arg) => arg.startsWith('--inspect'));
      if (inspectFlags || isEnabled(process.env.MEM_DIAG)) {
        memoryDiagnostics.start();
      }
      initializeBackgroundResponses(server.address());
      await initializeAgentTriggerService({
        address: server.address(),
        getAccessibleMCPServers,
        completionSettleMs: appConfig?.endpoints?.agents?.backgroundTasks?.completionSettleMs,
        completionResultBatchSize:
          appConfig?.endpoints?.agents?.backgroundTasks?.completionResultBatchSize,
        completionReceiptBatching:
          appConfig?.endpoints?.agents?.backgroundTasks?.completionReceiptBatching,
        deadLetterRetentionDays: appConfig?.endpoints?.agents?.eventDriven?.deadLetterRetentionDays,
        idlePolling: appConfig?.endpoints?.agents?.eventDriven?.idlePolling,
        queuedTurnUnconfirmedAfterMinutes:
          appConfig?.endpoints?.agents?.eventDriven?.queuedTurnUnconfirmedAfterMinutes,
        idleCeilingMs,
      });
      await getAgentCheckpointer(appConfig?.endpoints?.agents?.checkpointer);
      const scheduleEngineArmed = (await initializeScheduleEngine({ idleCeilingMs })) != null;
      subscriptionRuns.initialize();
      registerShutdownTask('subscription runs', subscriptionRuns.stop, { priority: 100 });
      eventRuns.initialize();
      registerShutdownTask('event runs', eventRuns.stop, { priority: 100 });
      redeliveries.initialize();
      registerShutdownTask('event redeliveries', redeliveries.stop, { priority: 100 });
      renewals.initialize();
      registerShutdownTask('event token renewals', renewals.stop, { priority: 100 });
      tokenHooks.initialize();
      registerShutdownTask('event token connection webhooks', tokenHooks.stop, { priority: 100 });
      await initializeChannelFeedback();
      registerShutdownTask('channel feedback export', stopChannelFeedback, { priority: 100 });
      registerShutdownTask('channel authority cleanup', stopChannelCleanup, { priority: 100 });
      await initializeChannelCleanup();
      startDiscordApiWorker(require('~/server/services/DiscordControl'));
      scheduleEngineState = scheduleEngineArmed ? 'armed' : 'unavailable';
      app.locals.scheduleEngineState = scheduleEngineState;
      if (!scheduleEngineArmed) {
        // Terminal, not transient: arming is attempted once, so schedule writes are refused
        // for the life of this process. Logged at error level because the only other signal
        // an operator gets is a 503 on every write — every other health signal stays green.
        logger.error(
          '[schedules] write routes are PERMANENTLY unavailable in this process: the engine did not arm. ' +
            'Resolve the cause logged above and restart.',
        );
      }
      serverReady = true;
      logger.info('Server readiness checks passing.');
    } catch (initErr) {
      serverReady = false;
      logger.error('Post-listen initialization failed:', initErr);
      await runFailureShutdown({
        server,
        fallbackCleanup: [closeArtifactChecker, closeFavorites],
      });
      process.exit(1);
    }
  });

  configureServerTimeouts(server);
  logger.info('HTTP server timeout configuration', {
    keepAliveTimeout: server.keepAliveTimeout,
    keepAliveTimeoutBuffer: server.keepAliveTimeoutBuffer,
    headersTimeout: server.headersTimeout,
    requestTimeout: server.requestTimeout,
  });

  setupGracefulShutdown(server);
};

/**
 * Boot rejections (e.g. `connectDb`, `getAppConfig`, `performStartupChecks`)
 * must remain fail-fast: a half-initialized process with no listening HTTP
 * server should die immediately so the orchestrator restarts it, instead of
 * being kept alive by the `unhandledRejection` handler below until the
 * liveness probe eventually times out. Mirrors the pattern in
 * `experimental.js`.
 */
startServer().catch(async (err) => {
  logger.error('Failed to start server:', err);
  await runFailureShutdown({
    fallbackCleanup: [closeArtifactChecker, closeFavorites],
  });
  process.exit(1);
});

handleUncaughtErrors({ keepRunning: isEnabled(process.env.CONTINUE_ON_UNCAUGHT_EXCEPTION) });

/** Export app for easier testing purposes */
module.exports = app;
