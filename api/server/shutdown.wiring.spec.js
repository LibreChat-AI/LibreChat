const { readFileSync } = require('node:fs');
const { resolve, dirname } = require('node:path');
const { runInNewContext } = require('node:vm');
const { runStartupCleanup } = require('@librechat/api');

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe.each(['index', 'experimental'])('%s recovery loop shutdown wiring', (entrypoint) => {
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
        setupGracefulShutdown: () => events.push('setupGracefulShutdown'),
        GenerationJobManager: {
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
            return { resolve, dirname, join: (...parts) => parts.join('/') };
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
        registerShutdownTask: () => {},
        runStartupCleanup,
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
            return { resolve, dirname, join: (...parts) => parts.join('/') };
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
});
