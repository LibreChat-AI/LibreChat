import { createServer } from 'node:http';
import { Registry, collectDefaultMetrics, Counter, Histogram } from 'prom-client';
import type { Server } from 'node:http';
import type { SocketConnection } from './socket';
import { GatewayStartupError, startupFailure, reportStart, systemCode, reach } from './startup';
import { loadBootstrap, resolveGatewayConfig } from './config';
import { runSharedWorkers } from './shared/worker';
import { DiscordGatewayApp } from './discord/app';
import { WorkspaceClient } from './shared/client';
import { SharedGatewayApp } from './shared/app';
import { slack as provider } from './providers';
import { ChannelWorker } from './worker';
import { connectSocket } from './socket';
import { ChannelClient } from './client';
import { scrapeAllowed } from './http';
import { SlackClient } from './slack';
import { GatewayApp } from './app';
import { logger } from './types';

async function main(): Promise<void> {
  const bootstrap = loadBootstrap(process.env);
  const controller = new AbortController();
  let app: GatewayApp | SharedGatewayApp | DiscordGatewayApp | undefined;
  let server: Server | undefined;
  let connection: SocketConnection | undefined;
  let worker: Promise<void> | undefined;
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (app) app.ready = false;
    controller.abort();
    if (server) {
      server.close();
      const listener = server;
      const timer = setTimeout(() => listener.closeAllConnections(), 5000);
      timer.unref();
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  try {
    const config = bootstrap.config;
    let application: GatewayApp | SharedGatewayApp | DiscordGatewayApp;
    let startWorker: () => Promise<void>;
    let startSocket: (() => Promise<SocketConnection>) | undefined;
    let announce: (() => Promise<void>) | undefined;
    const registry = new Registry();
    collectDefaultMetrics({ register: registry, prefix: 'channel_gateway_' });
    const httpRequests = new Counter({
      name: 'channel_gateway_http_requests_total',
      help: 'Gateway HTTP requests by bounded outcome',
      labelNames: ['status'],
      registers: [registry],
    });
    if (bootstrap.mode === 'discord') {
      const interactions = new Counter({
        name: 'channel_gateway_discord_interactions_total',
        help: 'Relayed Discord interactions by the status returned to Discord',
        labelNames: ['status'],
        registers: [registry],
      });
      const relay = new Histogram({
        name: 'channel_gateway_discord_relay_seconds',
        help: 'Time to relay a Discord interaction to LibreChat and receive its acknowledgement',
        buckets: [0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1, 1.5, 2, 3],
        registers: [registry],
      });
      const gateway = await DiscordGatewayApp.start(
        bootstrap.config,
        logger,
        controller.signal,
        fetch,
        {
          relayed: (status, seconds) => {
            interactions.labels(String(status)).inc();
            relay.observe(seconds);
          },
        },
      );
      application = gateway;
      startWorker = gateway.run;
    } else if (bootstrap.mode === 'shared') {
      const client = new WorkspaceClient(bootstrap.config);
      const settings = await reach(client.bootstrap(controller.signal));
      application = new SharedGatewayApp(
        bootstrap.config,
        client,
        settings,
        logger,
        provider.channels,
      );
      startWorker = () => runSharedWorkers(bootstrap.config, client, logger, controller.signal);
    } else {
      const client = new ChannelClient(bootstrap.config);
      const bundle = await reach(client.channel(controller.signal));
      const runtime = resolveGatewayConfig(bootstrap.config, bundle.gateway);
      const slack = new SlackClient(runtime, logger);
      const boundApp = new GatewayApp(runtime, client, slack, logger);
      application = boundApp;
      if (runtime.SLACK_TRANSPORT === 'socket_mode')
        startSocket = () =>
          connectSocket(runtime, boundApp, bundle.channel.slack.appId, logger, controller.signal);
      startWorker = () =>
        new ChannelWorker(runtime, client, slack, logger).run(
          controller.signal,
          runtime.workerConcurrency,
        );
      announce = () => client.started(controller.signal);
    }
    app = application;
    const listener = createServer((request, response) => {
      response.on('finish', () => httpRequests.labels(String(response.statusCode)).inc());
      if (request.method === 'GET' && request.url === '/metrics') {
        if (!scrapeAllowed(request.headers.authorization, process.env.METRICS_SECRET)) {
          response.writeHead(401);
          response.end();
          return;
        }
        void registry
          .metrics()
          .then((metrics) => {
            response.writeHead(200, { 'Content-Type': registry.contentType });
            response.end(metrics);
          })
          .catch(() => {
            response.writeHead(500);
            response.end();
          });
        return;
      }
      void application.http(request, response).catch(() => {
        logger.error('gateway_http_failed');
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    server = listener;
    listener.requestTimeout = 5000;
    listener.headersTimeout = 5000;
    listener.maxConnections = 128;
    await new Promise<void>((resolve, reject) => {
      listener.once('error', (error) =>
        reject(
          new GatewayStartupError(
            'listen_failed',
            'The gateway could not listen on its port',
            ['PORT', 'LISTEN_HOST'],
            systemCode(error),
          ),
        ),
      );
      listener.listen(config.PORT, config.LISTEN_HOST, resolve);
    });
    controller.signal.throwIfAborted();
    if (startSocket)
      connection = await startSocket().catch((error: unknown) => {
        if (controller.signal.aborted || startupFailure(error).reason !== 'unexpected') throw error;
        throw new GatewayStartupError('slack_socket_failed', 'Slack Socket Mode did not connect', [
          'SLACK_APP_TOKEN',
        ]);
      });
    application.ready = true;
    logger.info('channel_gateway_started');
    if (announce) void reportStart(announce, logger);
    worker = startWorker();
    if (connection)
      await Promise.race([
        worker,
        connection.closed.then(() => {
          if (!controller.signal.aborted) throw new Error('Socket supervision ended');
        }),
      ]);
    else await worker;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    shutdown();
    await Promise.allSettled([worker, connection?.closed]);
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
  }
}

void main().catch((error: unknown) => {
  logger.error('channel_gateway_startup_failed', startupFailure(error));
  process.exitCode = 1;
});
