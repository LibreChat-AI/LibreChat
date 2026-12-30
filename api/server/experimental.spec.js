const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { rejectClusteredAgentEvents } = require('@librechat/api');

const STANDARD_START = 'await startRuntime(app, appConfig);';
const CLUSTER_START =
  'await startRuntime(app, appConfig, { getBudgetMs: clusterShutdownBudgetMs });';

describe('Experimental server configuration', () => {
  const cluster = fs.readFileSync(path.join(__dirname, 'experimental.js'), 'utf8');
  const runtime = fs.readFileSync(path.join(__dirname, 'services/runtime.js'), 'utf8');
  /** The steps of a worker, with those of the shared start in their place. */
  const source = cluster.replace(CLUSTER_START, () => runtime);

  it('reports clustered Automations as unsupported without mounting event ingress or arming schedules', () => {
    const eventGuard = source.indexOf(
      "app.use('/api/agents/events', requireJwtAuth, rejectClusteredAgentEvents);",
    );
    expect(source).toContain("app.locals.automationsUnavailable = 'clustered';");
    expect(eventGuard).toBeGreaterThan(-1);
    expect(eventGuard).toBeLessThan(source.indexOf("app.use('/api/agents', routes.agents);"));
    expect(source).not.toMatch(
      /routes\.(?:events|ingress|adminEvents)\b|initializeScheduleEngine\(/,
    );
  });

  it('refuses event setup and ingress without falling through to agent routes', async () => {
    const app = express();
    const authenticate = (req, res, next) =>
      req.get('Authorization') === 'Bearer signed-in' ? next() : res.sendStatus(401);
    const agents = jest.fn((_req, res) => res.sendStatus(200));
    app.use('/api/agents/events', authenticate, rejectClusteredAgentEvents);
    app.use('/api/agents', agents);

    const [anonymous, setup, ingress] = await Promise.all([
      request(app).post('/api/agents/events/in/github'),
      request(app).get('/api/agents/events/setup/access').set('Authorization', 'Bearer signed-in'),
      request(app)
        .post('/api/agents/events/in/github/source')
        .set('Authorization', 'Bearer signed-in'),
    ]);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).not.toHaveProperty('code');
    for (const response of [setup, ingress]) {
      expect(response.status).toBe(501);
      expect(response.body).toMatchObject({ code: 'AGENT_EVENTS_NOT_SUPPORTED' });
      expect(response.headers['retry-after']).toBeUndefined();
    }
    expect(agents).not.toHaveBeenCalled();
    await request(app).get('/api/agents/agent-1').expect(200);
  });

  it('configures HTTP timeouts for each cluster worker server', () => {
    const listenIndex = source.indexOf('const server = app.listen');
    const timeoutConfigIndex = source.indexOf('configureServerTimeouts(server);');

    expect(listenIndex).toBeGreaterThan(-1);
    expect(timeoutConfigIndex).toBeGreaterThan(-1);
    expect(listenIndex).toBeLessThan(timeoutConfigIndex);
  });

  it.each([
    ['File', 'Files'],
    ['Model', 'Models'],
  ])('installs the SDK %s host from base config before serving requests', (host, setting) => {
    const configIndex = source.indexOf('await getAppConfig({ baseOnly: true });');
    const binding = `app.locals.sdk${host}Host = createSdk${host}Host(appConfig?.endpoints?.agents?.sdkHost${setting});`;
    const bindingIndex = source.indexOf(binding);
    const listenIndex = source.indexOf('const server = app.listen');

    expect(configIndex).toBeGreaterThan(-1);
    expect(bindingIndex).toBeGreaterThan(configIndex);
    expect(listenIndex).toBeGreaterThan(bindingIndex);
    expect(source.indexOf(binding, bindingIndex + 1)).toBe(-1);
  });

  it('lets each worker drain registered services before cluster shutdown', () => {
    const listenIndex = source.indexOf('const server = app.listen');
    const gracefulShutdownIndex = source.indexOf('setupGracefulShutdown(server);');

    expect(gracefulShutdownIndex).toBeGreaterThan(-1);
    expect(listenIndex).toBeLessThan(gracefulShutdownIndex);
    expect(source).toContain('if (shuttingDown) {');
    expect(source).toMatch(/if \(shuttingDown\) \{[\s\S]*?return;[\s\S]*?Starting a new worker/);
  });

  it("drains background tasks within the primary's cluster shutdown deadline", () => {
    expect(source).toMatch(/registerBackgroundTaskShutdown\(\{[\s\S]*?getBudgetMs,\s*\}\);/);
    expect(source).toMatch(
      /const clusterShutdownBudgetMs = \(\) =>\s*getClusterShutdownBudgetMs\(\{\s*deadlineAt: clusterShutdownDeadlineAt,\s*forceExitMs: CLUSTER_FORCE_EXIT_MS,\s*\}\);/,
    );
    expect(source).toMatch(
      /const destroyGenerationJobManager = \(\) => \{\s*const budgetMs = clusterShutdownBudgetMs\(\);/,
    );
  });

  it('starts approval expiry after installing the scheduled-run callback', () => {
    const registration = source.match(
      /GenerationJobManager\.setExpiryReasonWriter\(createExpiryReasonWriter\(agentEventMethods\)\);\s*GenerationJobManager\.setApprovalExpiredHandler\(recordExpiredScheduleApproval\);/,
    );
    const handlerIndex = registration?.index ?? -1;
    const initializeIndex = source.indexOf('GenerationJobManager.initialize();');

    expect(handlerIndex).toBeGreaterThan(-1);
    expect(initializeIndex).toBeGreaterThan(handlerIndex);
  });

  it('starts erasure-only schedule maintenance after connecting to Mongo, once per worker', () => {
    const connectIndex = source.indexOf('await connectDb();');
    const sweepIndex = source.indexOf('initializeScheduleErasureSweep({ idleCeilingMs });');

    expect(connectIndex).toBeGreaterThan(-1);
    expect(sweepIndex).toBeGreaterThan(-1);
    // Mongo must be up before the sweep reads soft-deleted rows.
    expect(sweepIndex).toBeGreaterThan(connectIndex);
    // Idempotent guard lives in the service; started exactly once from this entrypoint.
    expect(source.match(/initializeScheduleErasureSweep\(\{ idleCeilingMs \}\);/g)).toHaveLength(1);
  });

  it('starts code-environment lifecycle reconciliation after Mongo connects in each worker', () => {
    const connectIndex = source.indexOf('await connectDb();');
    const reconcileIndex = source.indexOf(
      'startCodeEnvironmentLifecycleReconciler({ mongoose, getAppConfig, idleCeilingMs });',
    );
    const listenIndex = source.indexOf('const server = app.listen');

    expect(connectIndex).toBeGreaterThan(-1);
    expect(reconcileIndex).toBeGreaterThan(connectIndex);
    expect(listenIndex).toBeGreaterThan(reconcileIndex);
    expect(
      source.match(
        /startCodeEnvironmentLifecycleReconciler\(\{ mongoose, getAppConfig, idleCeilingMs \}\);/g,
      ),
    ).toHaveLength(1);
  });

  it('reads the deployment-wide idle ceiling from the base config before it starts an idle loop', () => {
    const configIndex = source.indexOf('const appConfig = await getAppConfig({ baseOnly: true });');
    const ceilingIndex = source.indexOf(
      'const idleCeilingMs = appConfig?.endpoints?.agents?.eventDriven?.idlePolling?.maxIntervalMs;',
    );
    const reconcileIndex = source.indexOf(
      'startCodeEnvironmentLifecycleReconciler({ mongoose, getAppConfig, idleCeilingMs });',
    );
    const sweepIndex = source.indexOf('initializeScheduleErasureSweep({ idleCeilingMs });');

    expect(configIndex).toBeGreaterThan(-1);
    expect(ceilingIndex).toBeGreaterThan(configIndex);
    expect(reconcileIndex).toBeGreaterThan(ceilingIndex);
    expect(sweepIndex).toBeGreaterThan(ceilingIndex);
  });

  it('never arms the full schedule engine in a clustered worker', () => {
    // The clustered entrypoint runs erasure-only maintenance: arming the engine here
    // would claim/fire/absence-reconcile runs whose peer generations it cannot see.
    expect(source).not.toContain('initializeScheduleEngine(');
  });

  it('runs cross-tenant startup work in the system context', () => {
    expect(source).toContain('await runAsSystem(seedDatabase);');
    expect(source).toMatch(
      /await runAsSystem\(async \(\) => \{\s+await performStartupChecks\(appConfig\);\s+await updateInterfacePerms/,
    );
  });

  it('configures routed subagent controls before a worker accepts requests', () => {
    const redisReadyIndex = source.indexOf('await waitForKeyvRedisClient();');
    const routingIndex = source.indexOf(
      'await configureSubagentTaskRouting(appConfig?.endpoints?.agents?.subagentActivity);',
    );
    const listenIndex = source.indexOf('const server = app.listen');

    expect(redisReadyIndex).toBeGreaterThan(-1);
    expect(routingIndex).toBeGreaterThan(redisReadyIndex);
    expect(listenIndex).toBeGreaterThan(routingIndex);
  });

  it('projects base-only event rollout barriers before accepting requests', () => {
    const baseConfigIndex = source.indexOf(
      'const appConfig = await getAppConfig({ baseOnly: true });',
    );
    const eventRuntimeIndex = source.indexOf(
      'configureAgentEventRuntime(appConfig?.endpoints?.agents?.eventDriven);',
    );
    const listenIndex = source.indexOf('const server = app.listen');

    expect(baseConfigIndex).toBeGreaterThan(-1);
    expect(eventRuntimeIndex).toBeGreaterThan(baseConfigIndex);
    expect(listenIndex).toBeGreaterThan(eventRuntimeIndex);
  });

  it('runs the start that every process with agent runs shares, before a worker accepts requests', () => {
    const standard = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    const host = fs.readFileSync(path.join(__dirname, 'agent-host.js'), 'utf8');
    expect(standard).toContain(STANDARD_START);
    expect(host).toContain(STANDARD_START);
    expect(cluster.split(CLUSTER_START)).toHaveLength(2);
    const startIndex = cluster.indexOf(CLUSTER_START);
    expect(startIndex).toBeLessThan(cluster.indexOf('const server = app.listen'));
    expect(startIndex).toBeLessThan(cluster.indexOf('await initializeMCPs('));
  });

  it('has the MCP servers of every process start their programs in the place that is set', () => {
    const calls = fs
      .readdirSync(path.join(__dirname, '..'), { recursive: true })
      .filter((file) => /\.js$/.test(file) && !/\.(spec|test)\.js$|node_modules/.test(file))
      .flatMap((file) => {
        const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        return [...text.matchAll(/await initializeMCPs\(([^;]*)\);/g)].map(([, options]) => ({
          file: path.basename(file),
          options,
        }));
      });
    expect(calls.map(({ file }) => file).sort()).toEqual(
      expect.arrayContaining(['agent-host.js', 'experimental.js', 'index.js']),
    );
    for (const { file, options } of calls) {
      expect(`${file}: ${options}`).toContain('programs: placePrograms(');
    }
  });

  it('passes the same idle recovery policy to both server startup paths', () => {
    const standard = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    for (const entrypoint of [source, standard]) {
      const start = entrypoint.indexOf('await initializeAgentTriggerService({');
      expect(start).toBeGreaterThan(-1);
      const call = entrypoint.slice(start, entrypoint.indexOf('});', start));
      expect(call).toContain('idlePolling: appConfig?.endpoints?.agents?.eventDriven?.idlePolling');
      expect(call).toContain('idleCeilingMs,');
      expect(call.replace(/\s+/g, ' ')).toContain(
        'deadLetterRetentionDays: appConfig?.endpoints?.agents?.eventDriven?.deadLetterRetentionDays',
      );
    }
  });

  it('boots from librechat.yaml only, like the standard entry, so `__base__` overrides never reach worker-wide state', () => {
    const standard = fs
      .readFileSync(path.join(__dirname, 'index.js'), 'utf8')
      .replace(STANDARD_START, () => runtime);
    for (const entrypoint of [source, standard]) {
      const reads = entrypoint.match(/await getAppConfig\([^)]*\)/g);
      expect(reads).toEqual(['await getAppConfig({ baseOnly: true })']);
      const readIndex = entrypoint.indexOf(
        'const appConfig = await getAppConfig({ baseOnly: true });',
      );
      expect(readIndex).toBeGreaterThan(-1);
      for (const consumer of [
        'initializeFileStorage(appConfig);',
        'initializeGitHubSkillSync(appConfig);',
        'startSkillDeletionSweep(appConfig.skillDeletion);',
        'await performStartupChecks(appConfig);',
        'await configureSocialLogins(app, appConfig, openIdReadiness);',
      ]) {
        expect(entrypoint.indexOf(consumer)).toBeGreaterThan(readIndex);
      }
    }
    expect(source).toContain(
      'expiredFileSweep.configure({ appConfig, loadAppConfig: getAppConfig });',
    );
    expect(source).not.toContain('baseAppConfig');
  });

  it('matches the standard server pre-authentication tenant routes', () => {
    expect(source).toContain("app.use('/oauth', preAuthTenantMiddleware, routes.oauth);");
    expect(source).toContain("app.use('/api/auth', preAuthTenantMiddleware, routes.auth);");
    expect(source).toContain(
      "app.use('/api/config', preAuthTenantMiddleware, optionalJwtAuth, routes.config);",
    );
    expect(source).toContain("app.use('/api/share', preAuthTenantMiddleware, routes.share);");
  });

  it("serves an artifact's public link in both server entries, before the other shared routes", () => {
    const standard = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    for (const entry of [source, standard]) {
      const visitor = entry.indexOf("app.use('/api/share/artifact', routes.artifactShare);");
      const shared = entry.indexOf("app.use('/api/share', preAuthTenantMiddleware, routes.share);");
      expect(visitor).toBeGreaterThan(-1);
      expect(visitor).toBeLessThan(shared);
      expect(entry).toContain("app.use('/share/artifact', publicPageHeaders);");
    }
  });

  it('warms the durable agent checkpointer before reporting readiness in both server entries', () => {
    const standard = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    const call = 'await getAgentCheckpointer(appConfig?.endpoints?.agents?.checkpointer);';

    for (const [name, contents, readyMarker] of [
      ['index.js', standard, 'serverReady = true;'],
      ['experimental.js', source, 'readiness.markReady();'],
    ]) {
      const triggerIndex = contents.indexOf('await initializeAgentTriggerService({');
      const checkpointerIndex = contents.indexOf(call);
      const readyIndex = contents.indexOf(readyMarker);

      expect([name, triggerIndex > -1]).toEqual([name, true]);
      expect([name, checkpointerIndex > triggerIndex]).toEqual([name, true]);
      expect([name, readyIndex > checkpointerIndex]).toEqual([name, true]);
    }
  });
});
