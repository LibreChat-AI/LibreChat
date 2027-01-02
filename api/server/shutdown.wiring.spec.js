const { readFileSync } = require('node:fs');
const { resolve, dirname, join } = require('node:path');
const { runInNewContext } = require('node:vm');
const {
  continueStartup,
  registerShutdownTask,
  runFailureShutdown,
  setupGracefulShutdown,
  isShutdownInProgress,
  __resetShutdownStateForTests,
} = require('@librechat/api');

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Built ids have the separator of the system, ids in the source always have "/". */
const toPosixPath = (value) => value.replaceAll('\\', '/');

describe.each(['index', 'experimental'])('%s recovery loop shutdown wiring', (entrypoint) => {
  afterEach(() => {
    __resetShutdownStateForTests();
  });
  it('registers code-environment and agent-trigger shutdown tasks in pre-drain before starting them', async () => {
    const file = resolve(__dirname, `${entrypoint}.js`);
    const events = [];
    const registrations = new Map();
    const stopCodeEnvironmentLifecycleReconciler = jest.fn(async () => {
      events.push('stop:code-env');
    });
    const startCodeEnvironmentLifecycleReconciler = jest.fn(() => {
      events.push('start:code-env');
    });
    const initializeAgentTriggerService = jest.fn(async () => {
      events.push('start:triggers');
    });
    const stopAgentTriggerService = jest.fn(async () => {
      events.push('stop:triggers');
    });
    const stopMarketplaceJobs = jest.fn(async () => {
      events.push('stop:marketplace');
    });
    const startMarketplaceJobs = jest.fn(() => {
      events.push('start:marketplace');
      return {
        listingJobs: null,
        blobSweep: null,
        installRepair: null,
        stop: stopMarketplaceJobs,
      };
    });
    const stopSkillDeletionSweep = jest.fn(async () => {
      events.push('stop:skill-deletion');
    });
    const startSkillDeletionSweep = jest.fn(() => {
      events.push('start:skill-deletion');
      return { stop: stopSkillDeletionSweep, runOnce: async () => {} };
    });
    const stopArtifactSweep = jest.fn(async () => {
      events.push('stop:artifact-sweep');
    });
    const startArtifactSweep = jest.fn(() => {
      events.push('start:artifact-sweep');
      return { stop: stopArtifactSweep, runOnce: async () => {} };
    });
    const closeArtifactChecker = jest.fn(async () => {
      events.push('close:artifact-checker');
    });
    const stopExpiredFileSweep = jest.fn(async () => {
      events.push('stop:file-sweeps');
    });
    const startExpiredFileSweep = jest.fn(() => {
      events.push('start:file-sweeps');
      return { stop: stopExpiredFileSweep };
    });
    const isShutdownInProgress = jest.fn(() => false);
    const stopClusteredFileSweep = jest.fn(async () => {
      events.push('stop:clustered-file-sweeps');
    });
    const createClusteredFileSweep = jest.fn(() => ({
      configure: jest.fn(() => {
        events.push('configure:file-sweeps');
      }),
      assign: jest.fn(),
      stop: stopClusteredFileSweep,
    }));
    const noop = new Proxy(
      function () {
        return noop;
      },
      {
        get(_target, key) {
          return key === 'then' ? undefined : noop;
        },
      },
    );
    const app = {
      locals: {},
      disable() {},
      set() {},
      use() {},
      get() {},
      listen(_port, _host, cb) {
        const srv = { address: () => ({ address: '127.0.0.1', port: 3080 }) };
        setImmediate(() => cb(null));
        return srv;
      },
    };
    const api = new Proxy(
      {
        cacheConfig: { USE_REDIS: false },
        isEnabled: () => false,
        waitForKeyvRedisClient: async () => {},
        createMetrics: () => ({ metricsMiddleware: noop, metricsRouter: noop }),
        createServerReadinessSettings: () => ({
          checks: [],
          openIdReadiness: { isReady: () => true },
        }),
        createStartupReadiness: () => ({
          handler: noop,
          gate: noop,
          markReady: () => events.push('ready'),
        }),
        registerShutdownTask: (name, fn, options) => {
          events.push(`register:${name}`);
          registrations.set(name, { fn, options });
        },
        startCodeEnvironmentLifecycleReconciler,
        stopCodeEnvironmentLifecycleReconciler,
        isShutdownInProgress,
        createClusteredFileSweep,
        startRoleCacheInvalidation: async () => noop,
        createDeploymentThemeShell: () => () => '',
        createCspPolicy: () => null,
        shellCacheHeaders: () => ({}),
        shellOpenerHeaders: () => ({}),
        configureServerTimeouts: () => {},
        setupGracefulShutdown: (srv) =>
          events.push(srv ? 'setupGracefulShutdown' : 'setupGracefulShutdown:early'),
        GenerationJobManager: {
          setExpiryReasonWriter() {},
          setApprovalExpiredHandler() {},
          setAdmissionGuard() {},
          setTerminalHostActionHandler() {},
          setInterruptedGenerationHandler() {},
          initialize() {},
          prepareForShutdown: async () => {},
          destroy: async () => {},
          isRedis: false,
        },
      },
      {
        get(target, key) {
          return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
        },
      },
    );
    const models = new Proxy(
      {
        seedDatabase: async () => {},
        sweepOrphanedPreviews: async () => {},
        initializeFavorites: async () => {},
        closeFavorites: async () => {},
        startPlaygroundRecovery: () => noop,
        startChatPublicationRecovery: () => noop,
        listAllConfigs: async () => [],
      },
      {
        get(target, key) {
          return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
        },
      },
    );
    const routes = new Proxy(
      {
        files: { initialize: async () => noop },
      },
      {
        get(target, key) {
          return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
        },
      },
    );

    runInNewContext(
      readFileSync(file, 'utf8'),
      {
        require: (id) => {
          if (id === 'fs') {
            return { readFileSync: () => '<html><head><base href="/"></head></html>' };
          }
          if (id === 'path') {
            return { resolve, dirname, join };
          }
          if (id === 'cluster') {
            return { isMaster: false };
          }
          if (id === 'express') {
            const expressFn = () => app;
            expressFn.json = () => noop;
            expressFn.urlencoded = () => noop;
            return expressFn;
          }
          if (id === '@librechat/api') {
            return api;
          }
          if (id === '@librechat/data-schemas') {
            return {
              logger: { info() {}, warn() {}, error() {} },
              runAsSystem: async (fn) => fn(),
              createRoleChangeSource: () => noop,
              createSearchSourceStorage: () => noop,
              createSearchOwnerReader: () => noop,
              createSearchTitleReader: () => noop,
              createPostgresDatabase: () => noop,
            };
          }
          if (id === '~/models') {
            return models;
          }
          if (id === '~/db') {
            return { connectDb: async () => {}, indexSync: async () => {} };
          }
          if (id === './services/Config') {
            return {
              attachAuditPolicy: noop,
              loadCustomConfig: async () => ({}),
              getAppConfig: async () => ({
                config: {},
                paths: { dist: '/tmp', fonts: '/tmp', assets: '/tmp' },
                interfaceConfig: {},
                endpoints: {},
              }),
              rederiveEndpoints: noop,
            };
          }
          if (id === './services/Agents/triggers') {
            return {
              initializeAgentTriggerService,
              stopAgentTriggerService,
              enqueueAgentTrigger: noop,
              isAgentTriggerServiceReady: () => true,
            };
          }
          if (id === './services/Marketplace') {
            return { startMarketplaceJobs };
          }
          if (id === './services/Skills/deletion') {
            return { startSkillDeletionSweep };
          }
          if (id === './services/Exhibits') {
            return {
              startArtifactSweep,
              closeArtifactChecker,
              mountArtifactOrigin: async () => {},
            };
          }
          if (id === './services/Files/process') {
            return { startExpiredFileSweep };
          }
          if (id === './routes') {
            return routes;
          }
          if (id === './services/Events/sharing') {
            return { migrate: async () => {} };
          }
          if (id === './services/Schedules') {
            return {
              initializeScheduleEngine: async () => ({}),
              initializeScheduleErasureSweep: noop,
              recordExpiredScheduleApproval: noop,
            };
          }
          if (id === './services/Channels') {
            return {
              initializeChannelFeedback: async () => {},
              stopChannelFeedback: async () => {},
              initializeChannelCleanup: async () => {},
              stopChannelCleanup: async () => {},
            };
          }
          if (id === './services/initializeMCPs') {
            return async () => {};
          }
          if (id === './services/initializeOAuthReconnectManager') {
            return async () => {};
          }
          if (id === './services/start/migration') {
            return { checkMigrations: async () => {} };
          }
          if (id === './telemetry') {
            return { enabled: false };
          }
          return noop;
        },
        __dirname: dirname(file),
        module: { exports: {} },
        console: { ...console, warn() {} },
        process: {
          env: {},
          execArgv: [],
          pid: 1,
          on() {},
          exit: (code) => events.push(`exit:${code}`),
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Buffer,
        URL,
      },
      { filename: file },
    );

    for (let i = 0; i < 15; i += 1) {
      await flush();
    }

    expect(events).not.toContain('exit:1');

    const codeEnv = registrations.get('code environment lifecycle reconciler');
    expect(codeEnv).toEqual({
      fn: stopCodeEnvironmentLifecycleReconciler,
      options: { phase: 'pre-drain' },
    });
    expect(events.indexOf('register:code environment lifecycle reconciler')).toBeLessThan(
      events.indexOf('start:code-env'),
    );

    const triggers = registrations.get('agent trigger service');
    expect(triggers).toEqual({
      fn: stopAgentTriggerService,
      options: { phase: 'pre-drain', priority: 105 },
    });
    expect(events.indexOf('register:agent trigger service')).toBeLessThan(
      events.indexOf('setupGracefulShutdown'),
    );
    expect(events.indexOf('register:agent trigger service')).toBeLessThan(
      events.indexOf('start:triggers'),
    );

    if (entrypoint === 'index') {
      const marketplace = registrations.get('marketplace jobs');
      expect(marketplace).toEqual({
        fn: stopMarketplaceJobs,
        options: { phase: 'pre-drain' },
      });
      expect(startMarketplaceJobs).toHaveBeenCalledTimes(1);
      expect(events.indexOf('start:marketplace')).toBeLessThan(
        events.indexOf('register:marketplace jobs'),
      );
      expect(events.indexOf('register:marketplace jobs')).toBeLessThan(
        events.indexOf('setupGracefulShutdown'),
      );
    } else {
      expect(registrations.has('marketplace jobs')).toBe(false);
    }

    expect(registrations.get('skill deletion sweep')).toEqual({
      fn: stopSkillDeletionSweep,
      options: { phase: 'pre-drain' },
    });
    expect(events.indexOf('register:skill deletion sweep')).toBeLessThan(
      events.indexOf('setupGracefulShutdown'),
    );

    expect(registrations.get('artifact sweep')).toEqual({
      fn: stopArtifactSweep,
      options: { phase: 'pre-drain' },
    });
    expect(events.indexOf('register:artifact sweep')).toBeLessThan(
      events.indexOf('setupGracefulShutdown'),
    );

    expect(registrations.get('file sweeps')).toEqual({
      fn: entrypoint === 'experimental' ? stopClusteredFileSweep : stopExpiredFileSweep,
      options: { phase: 'pre-drain' },
    });
    expect(events.indexOf('register:file sweeps')).toBeLessThan(
      events.indexOf('setupGracefulShutdown'),
    );
    if (entrypoint === 'experimental') {
      expect(createClusteredFileSweep).toHaveBeenCalledWith(
        false,
        startExpiredFileSweep,
        isShutdownInProgress,
      );
      expect(events.indexOf('register:file sweeps')).toBeLessThan(
        events.indexOf('configure:file-sweeps'),
      );
    }

    const artifactChecker = registrations.get('artifact checker');
    expect(artifactChecker).toEqual({
      fn: closeArtifactChecker,
      options: { phase: 'pre-drain' },
    });
    expect(events.indexOf('register:artifact checker')).toBeLessThan(
      events.indexOf('setupGracefulShutdown'),
    );
  });

  it('closes the shared artifact checker and favorites on startup failure', async () => {
    const file = resolve(__dirname, `${entrypoint}.js`);
    const events = [];
    const errors = [];
    const bootError = new Error('startup boom');
    const closeArtifactChecker = jest.fn(async () => {
      events.push('close:artifact-checker');
    });
    const closeFavorites = jest.fn(async () => {
      events.push('close:favorites');
    });
    const noop = new Proxy(
      function () {
        return noop;
      },
      {
        get(_target, key) {
          return key === 'then' ? undefined : noop;
        },
      },
    );
    const api = new Proxy(
      {
        cacheConfig: { USE_REDIS: false },
        isEnabled: () => false,
        waitForKeyvRedisClient: async () => {},
        createMetrics: () => ({ metricsMiddleware: noop, metricsRouter: noop }),
        registerShutdownTask,
        runFailureShutdown,
      },
      {
        get(target, key) {
          return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
        },
      },
    );

    runInNewContext(
      readFileSync(file, 'utf8'),
      {
        require: (id) => {
          if (id === 'path') {
            return { resolve, dirname, join };
          }
          if (id === 'cluster') {
            return { isMaster: false };
          }
          if (id === 'express') {
            const expressFn = () => ({ locals: {}, disable() {}, set() {}, use() {}, get() {} });
            expressFn.json = () => noop;
            expressFn.urlencoded = () => noop;
            return expressFn;
          }
          if (id === '@librechat/api') {
            return api;
          }
          if (id === '@librechat/data-schemas') {
            return {
              logger: { info() {}, warn() {}, error: (...args) => errors.push(args) },
              runAsSystem: async (fn) => fn(),
            };
          }
          if (id === '~/models') {
            return new Proxy(
              {
                seedDatabase: async () => {},
                sweepOrphanedPreviews: async () => {},
                initializeFavorites: async () => {},
                closeFavorites,
              },
              {
                get(target, key) {
                  return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
                },
              },
            );
          }
          if (id === '~/db') {
            return { connectDb: async () => {}, indexSync: async () => {} };
          }
          if (id === './services/Config') {
            return {
              loadCustomConfig: async () => ({}),
              getAppConfig: async () => {
                throw bootError;
              },
            };
          }
          if (id === './services/Exhibits') {
            return {
              startArtifactSweep: noop,
              closeArtifactChecker,
              mountArtifactOrigin: async () => {},
            };
          }
          return noop;
        },
        __dirname: dirname(file),
        module: { exports: {} },
        console: { ...console, warn() {} },
        process: {
          env: {},
          execArgv: [],
          pid: 1,
          on() {},
          exit: (code) => events.push(`exit:${code}`),
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Buffer,
        URL,
      },
      { filename: file },
    );

    for (let i = 0; i < 10; i += 1) {
      await flush();
    }

    expect(closeArtifactChecker).toHaveBeenCalledTimes(1);
    expect(closeFavorites).toHaveBeenCalledTimes(1);
    expect(events).toContain('close:artifact-checker');
    expect(events).toContain('close:favorites');
    expect(events).toContain('exit:1');
    expect(errors[errors.length - 1]).toContain(bootError);
  });

  it('closes HTTP server and awaits registered MCP and sweeper cleanup before exiting 1 on post-listen failure', async () => {
    const file = resolve(__dirname, `${entrypoint}.js`);
    const events = [];
    const errors = [];
    const initError = new Error('post-listen boom');
    let releaseMcpDisconnect;

    const noop = new Proxy(
      function () {
        return noop;
      },
      {
        get(_target, key) {
          return key === 'then' ? undefined : noop;
        },
      },
    );
    const app = {
      locals: {},
      disable() {},
      set() {},
      use() {},
      get() {},
      listen(_port, _host, cb) {
        const srv = {
          listening: true,
          address: () => ({ address: '127.0.0.1', port: 3080 }),
          close(done) {
            events.push('server.close');
            srv.listening = false;
            setImmediate(() => done?.());
          },
        };
        setImmediate(() => cb(null));
        return srv;
      },
    };
    const api = new Proxy(
      {
        cacheConfig: { USE_REDIS: false },
        isEnabled: () => false,
        waitForKeyvRedisClient: async () => {},
        createMetrics: () => ({ metricsMiddleware: noop, metricsRouter: noop }),
        createServerReadinessSettings: () => ({
          checks: [],
          openIdReadiness: { isReady: () => true },
        }),
        createStartupReadiness: () => ({
          handler: noop,
          gate: noop,
          markReady: () => events.push('ready'),
        }),
        registerShutdownTask,
        runFailureShutdown,
        isShutdownInProgress,
        setupGracefulShutdown: () => {},
        startCodeEnvironmentLifecycleReconciler: () => {},
        stopCodeEnvironmentLifecycleReconciler: async () => {
          events.push('stop:code-env');
        },
        createClusteredFileSweep: () => ({
          configure: () => {},
          assign: () => {},
          stop: async () => {
            events.push('stop:file-sweeps');
          },
        }),
        startRoleCacheInvalidation: async () => async () => {},
        createDeploymentThemeShell: () => () => '',
        createCspPolicy: () => null,
        shellCacheHeaders: () => ({}),
        shellOpenerHeaders: () => ({}),
        configureServerTimeouts: () => {},
        GenerationJobManager: {
          setExpiryReasonWriter() {},
          setApprovalExpiredHandler() {},
          setAdmissionGuard() {},
          setTerminalHostActionHandler() {},
          setInterruptedGenerationHandler() {},
          initialize() {},
          prepareForShutdown: async () => {},
          destroy: async () => {},
          isRedis: false,
        },
      },
      {
        get(target, key) {
          return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
        },
      },
    );

    runInNewContext(
      readFileSync(file, 'utf8'),
      {
        require: (id) => {
          if (id === 'fs') {
            return { readFileSync: () => '<html><head><base href="/"></head></html>' };
          }
          if (id === 'path') {
            return { resolve, dirname, join };
          }
          if (id === 'cluster') {
            return { isMaster: false };
          }
          if (id === 'express') {
            const expressFn = () => app;
            expressFn.json = () => noop;
            expressFn.urlencoded = () => noop;
            return expressFn;
          }
          if (id === '@librechat/api') {
            return api;
          }
          if (id === '@librechat/data-schemas') {
            return {
              logger: { info() {}, warn() {}, error: (...args) => errors.push(args) },
              runAsSystem: async (fn) => fn(),
              createRoleChangeSource: () => noop,
              createSearchSourceStorage: () => noop,
              createSearchOwnerReader: () => noop,
              createSearchTitleReader: () => noop,
              createPostgresDatabase: () => noop,
            };
          }
          if (id === '~/models') {
            return new Proxy(
              {
                seedDatabase: async () => {},
                sweepOrphanedPreviews: async () => {},
                initializeFavorites: async () => {},
                closeFavorites: async () => {
                  events.push('close:favorites');
                },
                startPlaygroundRecovery: () => async () => {},
                startChatPublicationRecovery: () => async () => {},
                listAllConfigs: async () => [],
              },
              {
                get(target, key) {
                  return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
                },
              },
            );
          }
          if (id === '~/db') {
            return { connectDb: async () => {}, indexSync: async () => {} };
          }
          if (id === './services/Config') {
            return {
              attachAuditPolicy: noop,
              loadCustomConfig: async () => ({}),
              getAppConfig: async () => ({
                config: {},
                paths: { dist: '/tmp', fonts: '/tmp', assets: '/tmp' },
                interfaceConfig: {},
                endpoints: {},
              }),
              rederiveEndpoints: noop,
            };
          }
          if (id === './services/Agents/triggers') {
            return {
              initializeAgentTriggerService: async () => {},
              stopAgentTriggerService: async () => {},
              enqueueAgentTrigger: noop,
              isAgentTriggerServiceReady: () => true,
            };
          }
          if (id === './services/Marketplace') {
            return { startMarketplaceJobs: () => ({ stop: async () => {} }) };
          }
          if (id === './services/Skills/deletion') {
            return { startSkillDeletionSweep: () => ({ stop: async () => {} }) };
          }
          if (id === './services/Exhibits') {
            return {
              startArtifactSweep: () => ({ stop: async () => {} }),
              closeArtifactChecker: async () => {
                events.push('close:artifact-checker');
              },
              mountArtifactOrigin: async () => {},
            };
          }
          if (id === './services/Files/process') {
            return { startExpiredFileSweep: () => ({ stop: async () => {} }) };
          }
          if (id === './routes') {
            return new Proxy(
              { files: { initialize: async () => noop } },
              {
                get(target, key) {
                  return Reflect.has(target, key) ? Reflect.get(target, key) : noop;
                },
              },
            );
          }
          if (id === './services/Events/sharing') {
            return { migrate: async () => {} };
          }
          if (id === './services/initializeMCPs') {
            return async () => {
              registerShutdownTask('MCP app connections', () => {
                events.push('mcp-disconnect:start');
                return new Promise((resolveDisconnect) => {
                  releaseMcpDisconnect = () => {
                    events.push('mcp-disconnect:done');
                    resolveDisconnect();
                  };
                });
              });
            };
          }
          if (id === './services/initializeOAuthReconnectManager') {
            return async () => {
              throw initError;
            };
          }
          if (id === './telemetry') {
            return { enabled: false };
          }
          return noop;
        },
        __dirname: dirname(file),
        module: { exports: {} },
        console: { ...console, warn() {} },
        process: {
          env: {},
          execArgv: [],
          pid: 1,
          on() {},
          exit: (code) => events.push(`exit:${code}`),
        },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Buffer,
        URL,
      },
      { filename: file },
    );

    for (let i = 0; i < 15; i += 1) {
      await flush();
    }

    expect(events).toContain('server.close');
    expect(events).toContain('stop:code-env');
    expect(events).toContain('mcp-disconnect:start');
    expect(events).not.toContain('exit:1');

    releaseMcpDisconnect();
    for (let i = 0; i < 10; i += 1) {
      await flush();
    }

    expect(events).not.toContain('ready');
    expect(events.indexOf('mcp-disconnect:done')).toBeLessThan(events.indexOf('exit:1'));
    expect(events.indexOf('close:favorites')).toBeLessThan(events.indexOf('exit:1'));
    expect(errors[errors.length - 1]).toContain(initError);
  });

  it.each(['before-db', 'during-seeding', 'before-listen'])(
    'runs shutdown tasks once and skips listening on early SIGTERM (%s)',
    async (stage) => {
      const file = resolve(__dirname, `${entrypoint}.js`);
      const events = [];
      let listened = false;
      let releaseTask;
      let releaseStage;
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => {
        events.push(`exit:${code}`);
      });
      const originalSigterm = process.listeners('SIGTERM');
      process.removeAllListeners('SIGTERM');
      registerShutdownTask('early-task', () => {
        events.push('early-task:start');
        return new Promise((done) => {
          releaseTask = () => {
            events.push('early-task:done');
            done();
          };
        });
      });

      const noop = new Proxy(() => noop, { get: (_, k) => (k === 'then' ? undefined : noop) });
      const pause = () => new Promise((done) => (releaseStage = done));
      const app = {
        locals: {},
        disable: noop,
        set: noop,
        use: noop,
        get: noop,
        listen: () => ((listened = true), {}),
      };
      const api = new Proxy(
        {
          cacheConfig: { USE_REDIS: false },
          isEnabled: () => false,
          registerShutdownTask,
          runFailureShutdown,
          setupGracefulShutdown,
          continueStartup,
          isShutdownInProgress,
          getClusterShutdownBudgetMs: () => null,
          createCspPolicy: () => null,
          createDeploymentThemeShell: () => () => '',
        },
        { get: (t, k) => (Reflect.has(t, k) ? Reflect.get(t, k) : noop) },
      );
      const modules = {
        fs: { readFileSync: () => '<html><head><base href="/"></head></html>' },
        path: { resolve, dirname, join },
        cluster: { isMaster: false },
        express: Object.assign(() => app, { json: () => noop, urlencoded: () => noop }),
        '@librechat/api': api,
        '@librechat/data-schemas': new Proxy(
          { logger: { info: noop, warn: noop, error: noop }, runAsSystem: async (fn) => fn() },
          { get: (t, k) => (Reflect.has(t, k) ? Reflect.get(t, k) : noop) },
        ),
        '~/db': { connectDb: stage === 'before-db' ? pause : noop, indexSync: async () => {} },
        '~/models': new Proxy(
          {
            seedDatabase: stage === 'during-seeding' ? pause : noop,
            sweepOrphanedPreviews: async () => {},
          },
          { get: (t, k) => (Reflect.has(t, k) ? Reflect.get(t, k) : noop) },
        ),
        './services/Config': new Proxy(
          {
            getAppConfig: async () => ({
              config: {},
              paths: { dist: '/tmp', fonts: '/tmp', assets: '/tmp' },
              interfaceConfig: {},
              endpoints: {},
            }),
          },
          { get: (t, k) => (Reflect.has(t, k) ? Reflect.get(t, k) : noop) },
        ),
        './routes': new Proxy(
          { files: { initialize: stage === 'before-listen' ? pause : noop } },
          { get: (t, k) => (Reflect.has(t, k) ? Reflect.get(t, k) : noop) },
        ),
        './services/Events/sharing': { migrate: async () => {} },
        './telemetry': { enabled: false },
      };

      try {
        runInNewContext(
          readFileSync(file, 'utf8'),
          {
            require: (id) => modules[id] ?? noop,
            __dirname: dirname(file),
            module: { exports: {} },
            console: { ...console, warn: noop },
            process: {
              env: {},
              execArgv: [],
              pid: 1,
              on: noop,
              exit: (c) => events.push(`vm-exit:${c}`),
            },
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
            Buffer,
            URL,
          },
          { filename: file },
        );

        for (let i = 0; i < 10; i += 1) await flush();
        expect(process.listenerCount('SIGTERM')).toBe(1);
        for (const listener of process.listeners('SIGTERM')) {
          listener('SIGTERM');
          listener('SIGTERM');
        }
        releaseStage?.();
        for (let i = 0; i < 5; i += 1) await flush();
        expect(events).toEqual(['early-task:start']);

        releaseTask();
        for (let i = 0; i < 10; i += 1) await flush();
        expect(events).toEqual(['early-task:start', 'early-task:done', 'exit:0']);
        expect(listened).toBe(false);
        expect(exitSpy).toHaveBeenCalledTimes(1);
      } finally {
        __resetShutdownStateForTests();
        process.removeAllListeners('SIGTERM');
        originalSigterm.forEach((l) => process.on('SIGTERM', l));
        exitSpy.mockRestore();
      }
    },
  );
});

describe('e2e/setup/start-server.js centralized shutdown wiring', () => {
  const startServerFile = resolve(__dirname, '../../e2e/setup/start-server.js');

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
  });

  function loadE2eLauncher({
    env = {},
    mongoCreate,
    mongoStop,
    scheduleTickClose,
    onApiRequire,
    requireRedisError,
    streams = { isRedis: true },
    apiOverrides = {},
    authService,
    clock = Date,
  }) {
    const events = [];
    const exportsObj = {};
    const moduleObj = { exports: exportsObj };
    const apiModule = {
      setupGracefulShutdown,
      registerShutdownTask,
      runFailureShutdown,
      isShutdownInProgress,
      ioredisClient: requireRedisError
        ? { ping: async () => Promise.reject(requireRedisError) }
        : { ping: async () => 'PONG' },
      GenerationJobManager: streams,
      ...apiOverrides,
    };

    runInNewContext(
      readFileSync(startServerFile, 'utf8'),
      {
        require: (id) => {
          if (id === 'dotenv') {
            return { config() {} };
          }
          if (id === 'fs') {
            return {
              mkdirSync() {},
              writeFileSync() {},
              existsSync: () => false,
            };
          }
          if (id === 'http') {
            return {
              createServer: () => {
                const srv = {
                  listening: false,
                  once() {},
                  listen(_port, _host, cb) {
                    srv.listening = true;
                    cb();
                  },
                  address: () => ({ port: 43210 }),
                  close(cb) {
                    srv.listening = false;
                    events.push('tick-close:start');
                    if (scheduleTickClose) {
                      scheduleTickClose(() => {
                        events.push('tick-close:done');
                        cb?.();
                      });
                    } else {
                      events.push('tick-close:done');
                      cb?.();
                    }
                  },
                  closeIdleConnections() {},
                };
                return srv;
              },
            };
          }
          if (id === 'net') {
            return { createConnection: () => ({ setTimeout() {}, once() {}, destroy() {} }) };
          }
          if (id === 'path') {
            return { resolve, dirname, join };
          }
          if (id === 'module-alias') {
            return { addAlias() {} };
          }
          if (toPosixPath(id).endsWith('server/services/Schedules')) {
            return { initializeScheduleEngine: async () => ({ runTick: async () => {} }) };
          }
          if (toPosixPath(id).endsWith('server/services/AuthService') && authService) {
            return authService;
          }
          if (id === 'mongodb-memory-server') {
            return {
              MongoMemoryServer: {
                create: async () => {
                  if (mongoCreate) {
                    await mongoCreate();
                  }
                  return {
                    getUri: () => 'mongodb://127.0.0.1:27019/',
                    stop: async () => {
                      events.push('mongo-stop');
                      if (mongoStop) {
                        await mongoStop();
                      }
                    },
                  };
                },
              },
            };
          }
          if (id === '@librechat/data-schemas') {
            return require('@librechat/data-schemas');
          }
          if (id === './mongo') {
            const { stopMongo } = require('../../e2e/setup/mongo');
            return { stopMongo, createFolder: async () => 'librechat-e2e-mongo-test' };
          }
          if (id === '@librechat/api') {
            return apiModule;
          }
          if (toPosixPath(id).endsWith('api/server/index.js')) {
            onApiRequire?.(events, apiModule);
            return {};
          }
          throw new Error(`Unexpected require in test: ${id}`);
        },
        __dirname: dirname(startServerFile),
        module: moduleObj,
        exports: exportsObj,
        console: { ...console, log() {}, error() {} },
        process: {
          env: {
            E2E_USE_MEMORY_MONGO: 'true',
            ...env,
          },
          exit: (code) => events.push(`launcher-exit:${code}`),
        },
        setTimeout,
        clearTimeout,
        URL,
        Date: clock,
      },
      { filename: startServerFile },
    );

    return { startServer: moduleObj.exports.startServer, events };
  }

  it('orders tick server close, API drain, and API cleanup before stopping memory MongoDB on SIGTERM', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    const originalSigterm = process.listeners('SIGTERM');
    const originalSigint = process.listeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');

    try {
      let releaseApiCleanup;
      let releaseTickClose;
      const { startServer, events } = loadE2eLauncher({
        env: { NODE_ENV: 'CI', E2E_SCHEDULE_TICK: 'true' },
        scheduleTickClose: (done) => {
          releaseTickClose = done;
        },
        onApiRequire: (ev) => {
          const fakeHttpServer = {
            listening: true,
            close(cb) {
              ev.push('api-http-close');
              fakeHttpServer.listening = false;
              setImmediate(() => cb?.());
            },
          };
          registerShutdownTask('delayed api cleanup', () => {
            ev.push('api-cleanup:start');
            return new Promise((resolveCleanup) => {
              releaseApiCleanup = () => {
                ev.push('api-cleanup:done');
                resolveCleanup();
              };
            });
          });
          setupGracefulShutdown(fakeHttpServer);
        },
      });

      expect(process.listenerCount('SIGTERM')).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(0);

      await startServer();
      expect(process.listenerCount('SIGTERM')).toBe(1);
      expect(process.listenerCount('SIGINT')).toBe(1);

      for (const listener of process.listeners('SIGTERM')) {
        listener('SIGTERM');
      }
      for (const listener of process.listeners('SIGINT')) {
        listener('SIGINT');
      }
      await flush();

      expect(events).toEqual(['api-http-close', 'tick-close:start']);
      releaseTickClose();
      await flush();
      await flush();
      expect(events).toEqual([
        'api-http-close',
        'tick-close:start',
        'tick-close:done',
        'api-cleanup:start',
      ]);
      expect(events).not.toContain('mongo-stop');

      releaseApiCleanup();
      await flush();
      await flush();
      await flush();

      expect(events).toEqual([
        'api-http-close',
        'tick-close:start',
        'tick-close:done',
        'api-cleanup:start',
        'api-cleanup:done',
        'mongo-stop',
      ]);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      __resetShutdownStateForTests();
      process.removeAllListeners('SIGTERM');
      process.removeAllListeners('SIGINT');
      originalSigterm.forEach((l) => process.on('SIGTERM', l));
      originalSigint.forEach((l) => process.on('SIGINT', l));
    }
  });

  it('stops memory MongoDB and exits 1 when E2E startup fails after starting MongoDB', async () => {
    const { startServer, events } = loadE2eLauncher({
      env: { E2E_REQUIRE_REDIS_STREAMS: 'true' },
      requireRedisError: new Error('redis down'),
    });

    await startServer();

    expect(events).toEqual(['mongo-stop', 'launcher-exit:1']);
  });

  it.each([
    ['starts when the app chooses Redis streams late', true, ['configured', 'started']],
    [
      'stops when the app chooses streams in memory',
      false,
      ['configured', 'mongo-stop', 'launcher-exit:1', 'started'],
    ],
    [
      'stops when the app never chooses its streams',
      undefined,
      ['mongo-stop', 'launcher-exit:1', 'started'],
    ],
  ])('%s', async (_name, isRedis, expected) => {
    const streams = { isRedis: false, configure: (next) => Object.assign(streams, next) };
    /** Each look at the clock takes the launcher twenty seconds on. */
    let time = 0;
    const { startServer, events } = loadE2eLauncher({
      env: { E2E_REQUIRE_REDIS_STREAMS: 'true' },
      streams,
      clock: { now: () => (time += 20_000) },
      onApiRequire: (ev) => {
        if (isRedis === undefined) {
          return;
        }
        setTimeout(() => {
          ev.push('configured');
          streams.configure({ isRedis });
        }, 120);
      },
    });

    await startServer();
    events.push('started');

    expect(events).toEqual(expected);
  });

  it('still stops memory MongoDB if create() resolves while an earlier post-drain task is running', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    const originalSigterm = process.listeners('SIGTERM');
    process.removeAllListeners('SIGTERM');

    try {
      let releaseMongoCreate;
      let releaseLeaderResign;
      registerShutdownTask('leader election', () => {
        return new Promise((resolve) => {
          releaseLeaderResign = resolve;
        });
      });

      const { startServer, events } = loadE2eLauncher({
        mongoCreate: () =>
          new Promise((resolve) => {
            releaseMongoCreate = resolve;
          }),
      });

      const bootPromise = startServer();
      await flush();

      for (const listener of process.listeners('SIGTERM')) {
        listener('SIGTERM');
      }
      await flush();

      // Mongo finishes starting while leader resignation is still pending
      releaseMongoCreate();
      await bootPromise;
      await flush();
      expect(events).not.toContain('mongo-stop');

      // Once leader resignation finishes, the deferred Mongo teardown must still stop the instance
      releaseLeaderResign();
      await flush();
      await flush();
      await flush();

      expect(events).toEqual(['mongo-stop']);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      __resetShutdownStateForTests();
      process.removeAllListeners('SIGTERM');
      originalSigterm.forEach((l) => process.on('SIGTERM', l));
    }
  });

  it('injects skipSessionCheck and setAuthTokens into createLocalRefreshHandler only under NODE_ENV=CI', async () => {
    const setAuthTokens = jest.fn();
    for (const [nodeEnv, expectInjected] of [
      ['CI', true],
      ['production', false],
    ]) {
      const baseCreate = jest.fn((deps) => deps);
      const apiOverrides = { createLocalRefreshHandler: baseCreate };
      let capturedDeps;
      const { startServer } = loadE2eLauncher({
        env: { NODE_ENV: nodeEnv },
        apiOverrides,
        authService: { setAuthTokens },
        onApiRequire: (_events, loadedApi) => {
          capturedDeps = loadedApi.createLocalRefreshHandler({ findSession: jest.fn() });
        },
      });
      await startServer();
      expect(baseCreate).toHaveBeenCalledTimes(1);
      if (expectInjected) {
        expect(capturedDeps).toMatchObject({ skipSessionCheck: true, setAuthTokens });
      } else {
        expect(capturedDeps).not.toHaveProperty('skipSessionCheck');
        expect(capturedDeps).not.toHaveProperty('setAuthTokens');
      }
      __resetShutdownStateForTests();
    }
  });
});
