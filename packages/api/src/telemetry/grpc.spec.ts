import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'node:events';
import { trace } from '@opentelemetry/api';
import { FileSources } from 'librechat-data-provider';
import { Server, ServerCredentials } from '@grpc/grpc-js';
import { fixedOccurrenceToken, logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { sendUnaryData, ServerUnaryCall, ServiceDefinition } from '@grpc/grpc-js';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import {
  bindProtectedTelemetry,
  protectChatReplayTelemetry,
  protectChatTelemetry,
  protectSearchTelemetry,
} from '../protection/telemetry';
import { protectDetachedDispatchTelemetry, runWithDetachedTelemetry } from '../protection/detached';
import { initializeTelemetry, resetTelemetryForTests, shutdownTelemetry } from './sdk';
import { createFixedStreamHandler, FIXED_STREAM_HEADER } from '../schedules/stream';
import { RedisEventTransport } from '../stream/implementations/RedisEventTransport';
import { InMemoryJobStore } from '../stream/implementations/InMemoryJobStore';
import { createMockPublisher } from '../stream/__tests__/helpers/publisher';
import { resetConfigDigestForTests, setConfigDigest } from './digest';
import { createFixedPauseReferences } from '../schedules/reference';
import { createTestText } from '~/protection/private/keys.helper';
import { asTurn } from '~/agents/chat/turn.helper';
import { observeToolExecution } from './tools';

const LOGS_EXPORT_PATH = '/opentelemetry.proto.collector.logs.v1.LogsService/Export';
const TRACES_EXPORT_PATH = '/opentelemetry.proto.collector.trace.v1.TraceService/Export';
const SERVICE_NAME = 'librechat-grpc-spec';
const SPAN_NAME = 'grpc-spec-span';
const INFO_MESSAGE = 'grpc-spec-info-message';
const DEBUG_MESSAGE = 'grpc-spec-debug-message';
const SECRET_SUFFIX = 'GRPCSPECSECRET1234567890';
const BUILD_COMMIT = 'c0ffee0123456789abcdef0123456789abcdef01';
const CONFIG_DIGEST = 'feedc0de4321';
const EXPORTER_ENV_KEYS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_METRICS_EXPORTER',
  'OTEL_NODE_RESOURCE_DETECTORS',
] as const;

const ordinary: AppConfig = { config: {}, fileStrategy: FileSources.local, imageOutputType: 'png' };
const audit: AppConfig = {
  ...ordinary,
  filters: { messages: { pii: { action: 'audit' } } },
};

function chat(
  tenantId: string,
  config: AppConfig | Error | undefined,
  emit: () => Promise<void>,
  authenticated?: object,
) {
  const req = Object.assign({} as Request & { config?: AppConfig }, {
    method: 'POST',
    user: { tenantId },
    headers: { 'x-lc-agent-trigger': '1' },
    body: { route: 'do-not-modify', control: 'do-not-modify-either' },
    ...authenticated,
  });
  const middleware = protectChatTelemetry(async (_req, _res, next) => {
    await Promise.resolve();
    if (config instanceof Error) {
      logger.error(config);
      return next(config);
    }
    req.config = config;
    next();
  });
  return tenantStorage.run(
    { tenantId },
    () =>
      new Promise<void>((resolve, reject) => {
        const res = {} as Response;
        const dispatch = () =>
          middleware(req, res, async (error?: unknown) => {
            try {
              expect(req.body).toEqual({ route: 'do-not-modify', control: 'do-not-modify-either' });
              if (error) {
                logger.error('config error', { error, tenantId: 'tenant-b', proof: 'allowlisted' });
              }
              await emit();
              resolve();
            } catch (failure) {
              reject(failure);
            }
          });
        protectDetachedDispatchTelemetry(req, res, dispatch);
      }),
  );
}

function replay(tenantId: string, emit: () => Promise<void>): Promise<void> {
  const req = Object.assign({} as Request, {
    method: 'GET',
    originalUrl: 'http://example.test/api/agents/chat/stream/synthetic-generation?resume=true',
  });
  return tenantStorage.run(
    { tenantId },
    () =>
      new Promise<void>((resolve, reject) => {
        void protectChatReplayTelemetry(req, {} as Response, () => {
          void emit().then(resolve, reject);
        });
      }),
  );
}

async function fixedReplay(): Promise<void> {
  const ref = {
    userId: 'owner',
    tenantId: 'tenant-a',
    conversationId: 'conversation',
    scheduleId: 'schedule',
    scheduledFor: new Date(),
    deliveryKey: 'delivery',
    anchorMessageId: 'anchor',
  };
  const fixedScheduleToken = fixedOccurrenceToken(ref);
  const streamId = `fixed-schedule:${fixedScheduleToken}`;
  const store = new InMemoryJobStore();
  const { createdAt } = await store.createJob(
    streamId,
    ref.userId,
    ref.conversationId,
    ref.tenantId,
  );
  const actionId = 'action';
  const provider = 'provider';
  const checkpointNamespace = 'checkpoint';
  await store.updateJob(streamId, {
    fixedScheduleToken,
    scheduleId: ref.scheduleId,
    scheduledFor: ref.scheduledFor.toISOString(),
    endpoint: 'agents',
    agent_id: 'agent',
    status: 'requires_action',
    terminalPersistencePending: false,
    providerDrained: true,
    providerExecutionId: provider,
    providerExecutionStartedId: provider,
    checkpointNamespace,
    pendingActionId: actionId,
    pendingAction: {
      actionId,
      streamId,
      conversationId: ref.conversationId,
      threadId: ref.conversationId,
      createdAt,
      expiresAt: Date.now() + 60_000,
      payload: { type: 'ask_user_question', question: { question: 'Synthetic question?' } },
    },
  });
  const registry = {
    getFixedScheduleJob: async () => ({
      streamId,
      createdAt,
      checkpointNamespace,
      anchorMessageId: ref.anchorMessageId,
      pausedActionId: actionId,
      pausedProviderExecutionId: provider,
    }),
  };
  const text = createTestText('schedules');
  const subscription = {
    activate: jest.fn(),
    unsubscribe: jest.fn(() => emitCanary('protected-fixed-close')),
  };
  const handler = createFixedStreamHandler({
    getOwnerText: () => text,
    canAccess: async () => true,
    registry,
    jobs: {
      getJobStore: () => store,
      subscribeWithResume: async () => ({ subscription, resumeState: null, pendingEvents: [] }),
      markSyncSent: jest.fn(),
    },
    loadKeepalive: () => 0,
    getProtocol: () => 2,
  });
  const res = Object.assign(new EventEmitter(), {
    set: jest.fn(),
    write: jest.fn(() => true),
    flushHeaders: jest.fn(),
  });
  await tenantStorage.run({ userId: ref.userId, tenantId: ref.tenantId }, async () => {
    const refs = createFixedPauseReferences({ text, registry, store });
    const token = await refs.issue('stream', ref, { ...ref, actionId, createdAt });
    if (!token) throw new Error('Missing fixed stream reference');
    const req = Object.assign({} as Request, {
      method: 'GET',
      originalUrl: `/api/agents/chat/fixed/stream/${ref.conversationId}`,
      headers: { [FIXED_STREAM_HEADER]: token },
      params: { conversationId: ref.conversationId },
      user: { id: ref.userId, tenantId: ref.tenantId },
    });
    await new Promise<void>((resolve, reject) => {
      void protectChatReplayTelemetry(req, res as unknown as Response, () => {
        void Promise.resolve(handler(req, res as unknown as Response, reject)).then(
          () => resolve(),
          reject,
        );
      });
    });
  });
  expect(subscription.activate).toHaveBeenCalledTimes(1);
  expect(subscription.unsubscribe).not.toHaveBeenCalled();
  res.emit('close');
  expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
}

async function redisReplay(): Promise<void> {
  const socket = Object.assign(new EventEmitter(), {
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
  });
  const transport = new RedisEventTransport(
    createMockPublisher() as unknown as Redis,
    socket as unknown as Redis,
  );
  try {
    const protectedStream = 'protected-redis-gap';
    const ordinaryStream = 'ordinary-redis-gap';
    await Promise.all(
      [protectedStream, ordinaryStream].map(async (stream) => {
        let delivered!: () => void;
        const received = new Promise<void>((resolve) => {
          delivered = resolve;
        });
        const subscribe = () => transport.subscribe(stream, { onChunk: delivered });
        if (stream === protectedStream) {
          await replay('tenant-a', async () => {
            await subscribe().ready;
          });
        } else {
          await subscribe().ready;
        }
        socket.emit(
          'message',
          `stream:{${stream}}:events`,
          JSON.stringify({ type: 'chunk', seq: 1, data: {} }),
        );
        await received;
      }),
    );
  } finally {
    transport.destroy();
  }
}

function emitCanary(value: string): void {
  trace.getTracer('librechat.grpc.spec').startSpan(`${value}-span`).end();
  logger.child({ tenantId: 'tenant-b' }).error(`${value}-log`, {
    proof: 'allowlisted',
    destination: 'central',
  });
}

type ExportHandler = (
  call: ServerUnaryCall<Buffer, Buffer>,
  callback: sendUnaryData<Buffer>,
) => void;

const identity = (value: Buffer): Buffer => value;

function createExportService(path: string): ServiceDefinition {
  return {
    Export: {
      path,
      requestStream: false,
      responseStream: false,
      requestSerialize: identity,
      requestDeserialize: identity,
      responseSerialize: identity,
      responseDeserialize: identity,
    },
  };
}

function createExportHandler(received: Buffer[]): ExportHandler {
  return (call, callback) => {
    received.push(call.request);
    callback(null, Buffer.alloc(0));
  };
}

function bindServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(port);
    });
  });
}

/**
 * Exercises the real Node SDK, OTLP/gRPC exporters and winston bridge against an
 * in-process gRPC collector, so the environment-driven protocol selection is
 * verified end to end rather than assumed.
 */
describe('OTLP/gRPC export', () => {
  const server = new Server();
  const receivedLogs: Buffer[] = [];
  const receivedTraces: Buffer[] = [];
  const reached: string[] = [];
  const previousEnv: Partial<Record<(typeof EXPORTER_ENV_KEYS)[number], string | undefined>> = {};
  let startedStatus = '';
  let traceId = '';

  beforeAll(async () => {
    server.addService(createExportService(LOGS_EXPORT_PATH), {
      Export: createExportHandler(receivedLogs),
    });
    server.addService(createExportService(TRACES_EXPORT_PATH), {
      Export: createExportHandler(receivedTraces),
    });
    const port = await bindServer(server);
    server.start();

    for (const key of EXPORTER_ENV_KEYS) {
      previousEnv[key] = process.env[key];
    }
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${port}`;
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL = 'grpc';
    process.env.OTEL_METRICS_EXPORTER = 'none';
    process.env.OTEL_NODE_RESOURCE_DETECTORS = 'none';

    setConfigDigest(CONFIG_DIGEST);
    const controller = initializeTelemetry({
      BUILD_COMMIT,
      OTEL_LOGS_ENABLED: 'true',
      OTEL_SERVICE_NAME: SERVICE_NAME,
      OTEL_TRACING_ENABLED: 'true',
    });
    startedStatus = controller.status;

    await trace.getTracer('librechat.grpc.spec').startActiveSpan(SPAN_NAME, async (span) => {
      traceId = span.spanContext().traceId;
      logger.info(`${INFO_MESSAGE} sk-${SECRET_SUFFIX}`);
      logger.debug(DEBUG_MESSAGE);
      await observeToolExecution(
        {
          toolName: 'search_mcp_docs',
          toolCallId: 'grpc-tool-call',
          userId: 'grpc-user',
          conversationId: 'grpc-conversation',
          mode: 'foreground',
        },
        async () => ({ content: 'private-tool-output-canary' }),
      );
      span.end();
    });

    // Queue raw writes to prove the gate runs in the submitter's context, not during drain.
    logger.cork();
    try {
      await Promise.all([
        chat('tenant-a', audit, async () => {
          await runAsSystem(async () => emitCanary('protected-audit'));
        }),
        replay('tenant-a', async () => {
          await Promise.resolve();
          emitCanary('protected-reattach');
        }),
        chat('tenant-b', ordinary, async () => emitCanary('ordinary-b')),
      ]);
      for (const source of [
        'prompts',
        'agentInstructions',
        'conversationStarters',
        'skills',
        'memories',
      ] as const) {
        await chat(
          'tenant-a',
          { ...ordinary, filters: { [source]: { pii: { action: 'audit' } } } },
          async () => emitCanary(`protected-${source}`),
        );
      }
      await chat('tenant-a', undefined, async () => emitCanary('protected-missing-config'));
      await chat('tenant-a', new Error('protected-config-failure'), async () =>
        emitCanary('protected-error-handler'),
      );
      const socket = new EventEmitter();
      await replay('tenant-a', async () => {
        socket.once(
          'close',
          bindProtectedTelemetry(() => emitCanary('protected-replay-close')),
        );
      });
      socket.emit('close');
      await fixedReplay();
      await redisReplay();
      await Promise.all([
        tenantStorage.run({ tenantId: 'tenant-a' }, () =>
          runWithDetachedTelemetry(
            () => runAsSystem(async () => emitCanary('detached-a')),
            'schedule',
          ),
        ),
        tenantStorage.run(
          { tenantId: 'detached-private-tenant', userId: 'detached-private-user' },
          () =>
            runWithDetachedTelemetry(async () => {
              emitCanary('detached-b');
              logger.warn('detached-private-warning', new Error('detached-private-error'));
            }, 'trigger'),
        ),
        chat('tenant-b', ordinary, async () => emitCanary('ordinary-concurrent')),
        chat('tenant-a', ordinary, async () => emitCanary('detached-trigger-receiver'), {
          ...asTurn({ triggered: true }),
        }),
      ]);
      const app = express();
      const router = express.Router();
      app.use(protectSearchTelemetry);
      router.get('/', async (req, res) => {
        await Promise.resolve();
        const marker = String(req.query.search);
        reached.push(marker);
        emitCanary(marker);
        res.sendStatus(204);
      });
      app.use('/api/messages', router);
      app.use('/api/convos', router);
      await Promise.all([
        request(app).get('/api/messages//?%73earch=protected-search').expect(204),
        request(app).head('/api/convos//?search=protected-sidebar-search').expect(204),
        chat('tenant-b', ordinary, async () => emitCanary('ordinary-search-neighbor')),
      ]);
      await chat('tenant-a', ordinary, async () => emitCanary('recovered-a'));
    } finally {
      logger.uncork();
    }

    await shutdownTelemetry();
  });

  afterAll(async () => {
    await resetTelemetryForTests();
    resetConfigDigestForTests();
    for (const key of EXPORTER_ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    server.forceShutdown();
  });

  it('starts the Node SDK with gRPC exporters', () => {
    expect(startedStatus).toBe('started');
  });

  it('exports winston records over gRPC, redacted and correlated with the active span', () => {
    const payload = Buffer.concat(receivedLogs);

    expect(receivedLogs.length).toBeGreaterThan(0);
    expect(payload.includes(INFO_MESSAGE)).toBe(true);
    expect(payload.includes(SERVICE_NAME)).toBe(true);
    expect(payload.includes(Buffer.from(traceId, 'hex'))).toBe(true);
    expect(payload.includes(SECRET_SUFFIX)).toBe(false);
    expect(payload.includes(DEBUG_MESSAGE)).toBe(false);
  });

  it('exports structured tool lifecycle records without tool output', () => {
    const payload = Buffer.concat(receivedLogs);
    for (const value of [
      'librechat.tool.execution.started',
      'librechat.tool.execution.completed',
      'gen_ai.tool.call.id',
      'grpc-tool-call',
      'search_mcp_docs',
      'enduser.id',
      'grpc-user',
      'grpc-conversation',
      'librechat.tool.duration_ms',
    ]) {
      expect(payload.includes(value)).toBe(true);
    }
    expect(payload.includes('private-tool-output-canary')).toBe(false);
  });

  it('names the build in the resource and the loaded config on each record', () => {
    const logs = Buffer.concat(receivedLogs);
    const traces = Buffer.concat(receivedTraces);

    expect(logs.includes(BUILD_COMMIT)).toBe(true);
    expect(traces.includes(BUILD_COMMIT)).toBe(true);
    expect(logs.includes('librechat.config.digest')).toBe(true);
    expect(logs.includes(CONFIG_DIGEST)).toBe(true);
  });

  it('does not serialize protected, audit-only, or unresolved writes, without starving another tenant or a retry', () => {
    expect(reached.sort()).toEqual(['protected-search', 'protected-sidebar-search']);
    const logs = Buffer.concat(receivedLogs);
    const spans = Buffer.concat(receivedTraces);
    for (const canary of [
      'detached-a',
      'detached-b',
      'detached-trigger-receiver',
      'detached-private-warning',
      'detached-private-error',
      'detached-private-user',
      'detached-private-tenant',
      'protected-audit',
      'protected-search',
      'protected-sidebar-search',
      'protected-missing-config',
      'protected-config-failure',
      'protected-error-handler',
      'protected-reattach',
      'protected-replay-close',
      'protected-fixed-close',
      'protected-redis-gap',
      'protected-prompts',
      'protected-agentInstructions',
      'protected-conversationStarters',
      'protected-skills',
      'protected-memories',
    ]) {
      expect(logs.includes(canary)).toBe(false);
      expect(spans.includes(canary)).toBe(false);
    }
    expect(logs.includes('[schedules] Protected worker diagnostic')).toBe(true);
    expect(logs.includes('[agent-triggers] Protected worker diagnostic')).toBe(true);
    expect(logs.includes('[dispatch] Protected worker diagnostic')).toBe(true);
    expect(logs.includes('ordinary-redis-gap')).toBe(true);
    for (const canary of [
      'ordinary-b',
      'ordinary-concurrent',
      'ordinary-search-neighbor',
      'recovered-a',
    ]) {
      expect(logs.includes(`${canary}-log`)).toBe(true);
      expect(spans.includes(`${canary}-span`)).toBe(true);
    }
  });

  it('exports spans over gRPC', () => {
    const payload = Buffer.concat(receivedTraces);

    expect(receivedTraces.length).toBeGreaterThan(0);
    expect(payload.includes(SPAN_NAME)).toBe(true);
    expect(payload.includes(Buffer.from(traceId, 'hex'))).toBe(true);
  });
});
