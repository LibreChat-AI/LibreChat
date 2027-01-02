import express from 'express';
import { logger, checkIndexesOnly } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Application } from 'express';
import type { Server } from 'node:http';
import type { RedisReadinessClients } from '~/app/readiness';
import type { RunHandoverProtocol } from './handover';
import type { RunHostSettings } from './settings';
import type { ProgramRunner } from './runner';
import {
  runFailureShutdown,
  isShutdownInProgress,
  registerShutdownTask,
  setupGracefulShutdown,
} from '~/app/shutdown';
import { assertNoWebSecrets, readWorkerTokenNames } from './secrets';
import { createReadinessHandler } from '~/app/readiness';
import { configureServerTimeouts } from '~/app/server';
import { createImageReplacer } from '~/cdn/response';
import { abstainFromLeadership } from '~/cluster';
import { RUN_HANDOVER_PATHS } from './handover';
import { requireServiceToken } from './intake';
import { createMetrics } from '~/app/metrics';
import { refuseNotTaken } from './client';

const DEFAULT_PORT = 3081;
const DEFAULT_ADDRESS = 'localhost';

/** The app's part of the start. Each step is called once, in the order it has here. */
export interface RunHostDependencies {
  connectCache: () => Promise<unknown>;
  connectDatabase: () => Promise<unknown>;
  /** The deployment's own configuration, without any user's overrides. */
  loadConfig: () => Promise<AppConfig>;
  /** Everything a process needs before it can execute runs, the generation streams included. */
  prepare: (app: Application, config: AppConfig) => Promise<void>;
  readSettings: (config: AppConfig) => RunHostSettings | undefined;
  /** The programs of MCP servers, which web processes ask for as soon as they start. */
  programs: (settings: RunHostSettings, config: AppConfig) => ProgramRunner;
  /** Adds the routes that execute runs. Only holders of the service token reach them. */
  mount: (app: Application, config: AppConfig) => void;
  /** Connects what runs use, once this process listens and before it says that it is ready. */
  open: (started: {
    config: AppConfig;
    settings: RunHostSettings;
    address: AddressInfo;
  }) => Promise<void>;
  /** Stops what the app opened as it loaded, at shutdown and when the start fails. */
  close: () => Promise<void>;
  redis: RedisReadinessClients;
  /** Resolves when the database answers in time. */
  pingDatabase: (limitMs: number) => Promise<unknown>;
  env: NodeJS.ProcessEnv;
}

function protocolOf(path: string): RunHandoverProtocol {
  if (path === RUN_HANDOVER_PATHS.chat) return 'chat';
  if (path === RUN_HANDOVER_PATHS.handoff) return 'handoff';
  return path === RUN_HANDOVER_PATHS.responses ? 'responses' : 'chat.completions';
}

async function serve(deps: RunHostDependencies): Promise<Server | undefined> {
  assertNoWebSecrets(deps.env);
  await deps.connectCache();
  if (isShutdownInProgress()) return undefined;
  const { metricsMiddleware, metricsRouter } = createMetrics();
  await deps.connectDatabase();
  if (isShutdownInProgress()) return undefined;
  const config = await deps.loadConfig();
  if (isShutdownInProgress()) return undefined;
  assertNoWebSecrets(deps.env, readWorkerTokenNames(config));
  const app = express();
  app.disable('x-powered-by');
  app.set('json replacer', createImageReplacer(deps.env));
  await deps.prepare(app, config);
  if (isShutdownInProgress()) return undefined;
  const settings = deps.readSettings(config);
  if (!settings) throw new Error('endpoints.agents.host is not configured');

  let ready = false;
  app.get('/livez', (_req, res) => void res.status(200).send('OK'));
  app.get(
    '/readyz',
    createReadinessHandler(() => ready, deps.redis, {
      checks: { database: config.config?.server?.readiness?.checks?.database },
      silentMs: config.config?.server?.readiness?.silentMs,
      isDraining: isShutdownInProgress,
      pingDatabase: deps.pingDatabase,
    }),
  );
  app.use('/metrics', metricsRouter);
  app.use(requireServiceToken(settings.tokens));
  app.use(metricsMiddleware);
  /* Before this process is ready: a web process that starts at the same time lists their tools. */
  const programs = deps.programs(settings, config);
  registerShutdownTask('MCP programs', programs.stop, { phase: 'pre-drain' });
  app.use(programs.router);
  app.use(express.json({ limit: '4mb' }));
  /* The web process does not ask `/readyz` before it sends a run. */
  app.use((req, res, next) => {
    if (ready) return next();
    refuseNotTaken(res, protocolOf(req.path));
  });
  deps.mount(app, config);

  if (isShutdownInProgress()) return undefined;
  const server = app.listen(
    Number(deps.env.PORT) || DEFAULT_PORT,
    deps.env.HOST || DEFAULT_ADDRESS,
  );
  configureServerTimeouts(server);
  setupGracefulShutdown(server);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  if (isShutdownInProgress()) {
    server.close();
    return undefined;
  }
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('No port to listen on');
  await deps.open({ config, settings, address });
  if (isShutdownInProgress()) return undefined;
  ready = true;
  logger.info(`Agent host listening on port ${address.port}`);
  return server;
}

/**
 * Starts the process that executes agent runs for a web process (`endpoints.agents.host`). It
 * answers only holders of the service token, serves no page, and creates no queued work itself.
 * A start that fails closes what it had opened and ends the process.
 */
export async function startRunHost(deps: RunHostDependencies): Promise<Server | undefined> {
  setupGracefulShutdown();
  registerShutdownTask('artifact checker', deps.close, { phase: 'pre-drain' });
  /* The leader's work, such as removing expired files, is started by web processes only. */
  abstainFromLeadership();
  /* Its database login may not build any. */
  checkIndexesOnly();
  try {
    return await serve(deps);
  } catch (error) {
    logger.error('Failed to start the agent host:', error);
    await runFailureShutdown();
    return process.exit(1);
  }
}
