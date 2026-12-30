import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Constants,
  FileContext,
  FileSources,
  PermissionBits,
  RetentionMode,
} from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  createResponseStorage,
  getTenantId,
  tenantStorage,
  runAsSystem,
  AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_RESUME_V1,
  AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_V1,
} from '@librechat/data-schemas';
import type { AppConfig, IUser, ResponseStorage } from '@librechat/data-schemas';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { RequestHandler } from 'express';
import type { Server } from 'node:http';
import type { AgentTriggerDeliveryPersistence } from '../triggers/service';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { DecisionHold, DecisionHoldParams } from '../balance';
import type { BackgroundResponsesHostDependencies } from './host';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { AgentRunConcurrency } from '../limits/runs';
import type { ResponseAggregator } from './service';
import type { OutputItem, Response } from './types';
import type { ServerRequest } from '~/types/http';
import type { ResponseFileWrites } from './files';
import type { RunSlots } from '../limits/slots';
import {
  buildAggregatedResponse,
  createResponseAggregator,
  createResponseContext,
  convertInputToMessages,
} from './service';
import { createAgentTriggerService, createAgentTriggerProducerBinding } from '../triggers/service';
import { mintBackgroundResponseWorkerToken, mintResponseResumeWorkerToken } from './worker';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createBackgroundResponseEnvelope, createResponseResumeEnvelope } from './queue';
import { createResponsePersistence, loadForegroundResponseHistory } from './foreground';
import { buildPendingBackgroundResponse, canonicalResponseJSON } from './background';
import { createUserTextKeys, derivePurposeKey } from '~/protection/private/keys';
import { MCP_NOT_READY_MESSAGE, AgentRunBalanceError } from '~/agents/errors';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createUserTextCipher } from '~/protection/private/crypto';
import { createCheckpointNamespace } from '~/stream/checkpoints';
import { createRequireApiKeyAuth } from '~/apiKeys/middleware';
import { PreflightError } from '~/agents/authority/preflight';
import { sharedKey } from '~/protection/private/keys.helper';
import { createRemoteRunFailure } from '../failures/remote';
import { stoppedOutput, stoppedResponse } from './segments';
import { enrollAgentExecution } from '../remote/lifecycle';
import { createResponseExecutionRuntime } from './runtime';
import { createAgentRunConcurrency } from '../limits/runs';
import { buildResponseInputChain } from './persistence';
import { createBackgroundResponsesHost } from './host';
import { createOwnerTextFactory } from '../host/keys';
import { bufferSubagentUpdate } from '../aggregation';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createAgentRunEnvelope } from '../envelope';
import { selfOriginFromAddress } from '~/app/origin';
import { createProcessPresence } from '../presence';
import { buildPendingAction } from '../hitl/policy';
import { createAgentRunBalance } from '../balance';
import { asTurn } from '~/agents/chat/turn.helper';
import { executeAgentRun } from '../remote/host';
import { createRunSlots } from '../limits/slots';
import { GenerationJobManager } from '~/stream';
import { createResponseTurn } from './turn';

const failure = createRemoteRunFailure({
  logger: { error: jest.fn(), debug: jest.fn() },
  source: '[Test]',
  responseId: 'resp_1',
  protectionEnabled: false,
});

let mongo: MongoMemoryReplSet;
let jobStore: InMemoryJobStore;
let db: ReturnType<typeof createMethods>;
let storage: ResponseStorage;
let user: IUser;
let tenantId: string | undefined = 'responses-host-test';
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const cleanup: Array<() => Promise<void>> = [];

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  storage = createResponseStorage(mongoose);
});
beforeEach(async () => {
  tenantId = 'responses-host-test';
  await runAsSystem(async () => {
    await Promise.all(
      [
        'ProcessPresence',
        'StoredResponse',
        'ResponseScope',
        'UserTextKey',
        'AgentTriggerDelivery',
        'AgentTriggerLaneSequence',
        'AgentTriggerUserPurge',
        'AgentApiKey',
        'Conversation',
        'Message',
        'User',
      ].map((name) => mongoose.models[name].deleteMany({})),
    );
  });
  user = await scoped(async () =>
    mongoose.models.User.create({
      email: 'response-host@example.test',
      name: 'Response test',
      role: 'USER',
      provider: 'local',
      tenantId,
    }),
  );
  jobStore = new InMemoryJobStore({ ttlAfterComplete: 60000 });
  GenerationJobManager.configure({
    jobStore,
    eventTransport: new InMemoryEventTransport(),
    cleanupOnComplete: false,
  });
  GenerationJobManager.initialize();
});
afterEach(async () => {
  await GenerationJobManager.destroy();
  while (cleanup.length) await cleanup.pop()!();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function persistence(): AgentTriggerDeliveryPersistence {
  return {
    ...db,
    getAgentTriggerDeliveryBatch: (delivery) =>
      db.getAgentTriggerDeliveryBatch({
        id: delivery.id,
        batchMemberIds: delivery.batchMemberIds?.map(
          (id) => new mongoose.Types.ObjectId(String(id)),
        ),
      }),
  };
}

async function fixture(
  decisions?: BackgroundResponsesHostDependencies['decisions'],
  interactive?: BackgroundResponsesHostDependencies['interactive'],
  listenAddress = '127.0.0.1',
  startupProbe?: (
    phase: 'unbound' | 'queue-starting',
    client: ReturnType<typeof request>,
    key: string,
    credentialId: string,
  ) => Promise<void>,
  concurrency?: AgentRunConcurrency,
  presence?: BackgroundResponsesHostDependencies['presence'],
  getOwnerText?: BackgroundResponsesHostDependencies['getOwnerText'],
) {
  const config: AppConfig = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: {
      agents: {
        remoteApi: {
          background: {
            enabled: true,
            acknowledgementTimeoutMs: 1000,
            stoppedOutputTimeoutMs: 2000,
          },
        },
      },
    },
  };
  const errors: unknown[] = [];
  const inputs: unknown[] = [];
  const ordinaryRetrievals: string[] = [];
  let browserUser: IUser | undefined = user;
  let browserMode: 'owner' | 'trigger' | 'key' = 'owner';
  let generate: (
    signal: AbortSignal,
    context: { streamId: string | null; jobCreatedAt?: number },
    execution: AgentExecutionEnrollment,
    aggregator: ResponseAggregator,
  ) => Promise<string | { paused: true }> = async () => '# Real Responses lifecycle';
  let fileWrites: ResponseFileWrites = [];
  let naming: { title: string; onStored: () => void } | undefined;
  let beforeReservation: (() => Promise<void>) | undefined;
  let onExecution: ((execution: Promise<void>) => void) | undefined;
  /** Holds a worker between its drain and its own end of the response. */
  let beforeAfterSettle: (() => Promise<void>) | undefined;
  const announceReply = jest.fn(async () => {});
  const holdDecision = jest.fn<Promise<DecisionHold>, [DecisionHoldParams]>(async () => ({
    ok: true,
    release: async () => undefined,
  }));
  const releaseDecision = jest.fn(async (_record: StoredResponseRecord) => undefined);
  let workerGate: RequestHandler = (_req, _res, next) => next();
  const producer = createAgentTriggerProducerBinding();
  const host = createBackgroundResponsesHost({
    decisions,
    balance: { holdDecision, releaseDecision },
    interactive,
    runs: concurrency,
    presence,
    getOwnerText,
    storage: new Proxy(storage, {
      get(target, property, receiver) {
        if (property === 'reserve')
          return async (input: Parameters<ResponseStorage['reserve']>[0]) => {
            await beforeReservation?.();
            return target.reserve(input);
          };
        return Reflect.get(target, property, receiver);
      },
    }),
    jobs: GenerationJobManager,
    publicBaseURL: 'https://agents.example',
    findUser: (id) => db.findUser({ _id: id }),
    getKey: db.getAgentApiKeyById,
    getRole: async () =>
      new mongoose.models.Role({ name: 'USER', permissions: { REMOTE_AGENTS: { USE: true } } }),
    getConfig: async () => config,
    getDeploymentConfig: async () => config,
    isPrincipalActive: async () => true,
    getAgentPermissions: async (agentId) => (agentId === 'agent' ? PermissionBits.VIEW : 0),
    getMessage: db.getMessage,
    getConvoRetention: db.getConvoRetention,
    enqueue: producer.enqueue,
    isQueueReady: producer.isReady,
    signingSecret: () => 'isolated-background-host-secret',
    onError: (error) => {
      errors.push(error);
    },
  });
  const apiKeyAuth = createRequireApiKeyAuth({
    validateAgentApiKey: db.validateAgentApiKey,
    findUser: db.findUser,
    isPrincipalActive: async () => true,
    enrollmentRequired: () => false,
  });
  const handlers = host.handlers({
    create: async (req, res) => {
      const current = (req as ServerRequest).user!;
      const envelope = createAgentRunEnvelope({
        protocol: 'responses',
        requestId: 'http-request',
        receivedAt: Date.now(),
        principal: { id: current.id, tenantId: current.tenantId },
        payload: req.body,
      });
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        failureReason: (error) => failure.reason(error),
        getAgentApiKeyById: db.getAgentApiKeyById,
        getMessage: db.getMessage,
        jobs: GenerationJobManager,
      });
      const continuation = await runtime.resolveContinuation(envelope);
      const turn = createResponseTurn({
        runtime,
        context: createResponseContext(envelope.payload, runtime.responseId),
        requestedStore: true,
        logger: { error: (message, metadata) => errors.push({ message, metadata }) },
      });
      const execution = executeAgentRun({
        envelope,
        runId: runtime.responseId,
        conversationId: continuation.conversationId,
        connection: runtime.connection,
        ...turn.hooks,
        afterSettle: async (...args) => {
          await beforeAfterSettle?.();
          await turn.hooks.afterSettle(...args);
        },
        captureTerminalOutcome: true,
        isPrincipalActive: async () => true,
        execute: async (execution) => {
          inputs.push(envelope.payload);
          const aggregator = createResponseAggregator();
          runtime.seedAggregator(aggregator);
          const input = {
            agents: [],
            request: {
              ...(req as ServerRequest),
              body: { isTemporary: envelope.payload.isTemporary },
            },
            conversationId: continuation.conversationId,
            agentId: envelope.payload.model,
            fileWrites,
            agent: { id: envelope.payload.model, name: 'HTTP Test Agent' },
            ...runtime.inputChain(
              buildResponseInputChain(
                convertInputToMessages(envelope.payload.input),
                continuation.parentMessageId,
              ),
            ),
          };
          const deps: Parameters<typeof turn.stage>[1] = {
            saveConvo: db.saveConvo,
            saveMessage: async (...args) => {
              const saved = await db.saveMessage(...args);
              return saved
                ? { conversationId: saved.conversationId, messageId: saved.messageId }
                : null;
            },
            announceReply,
            resolveTitle: () => naming?.title ?? null,
            traceFields: async () => ({ langfuseSampled: false }),
          };
          turn.open(
            {
              ...input,
              written: () =>
                buildAggregatedResponse(
                  createResponseContext(envelope.payload, runtime.responseId),
                  aggregator,
                ),
            },
            deps,
          );
          const text = await generate(
            execution.signal,
            runtime.toolContext(execution),
            execution,
            aggregator,
          );
          if (typeof text !== 'string') return;
          aggregator.addText(text);
          await turn.stage(
            {
              ...input,
              fileWrites,
              run: { getInterrupt: () => undefined, getRunMessages: () => [] },
              execution,
              response: buildAggregatedResponse(
                createResponseContext(envelope.payload, runtime.responseId),
                aggregator,
              ),
              transport: { type: 'json', response: res },
              onStored: () => naming?.onStored(),
            },
            deps,
          );
        },
        handleExecutionError: () => {
          if (!res.writableEnded) res.status(409).json({ error: { code: 'execution_failed' } });
        },
        onSettlementError: (error) => {
          errors.push(error);
        },
      });
      onExecution?.(execution);
      await execution;
    },
    retrieve: (req, res) => {
      ordinaryRetrievals.push(req.params.id);
      res.status(404).json({ error: { code: 'ordinary_response_not_found' } });
    },
  });
  const app = express();
  app.use(express.json());
  const browserAuth: RequestHandler = (req, _res, next) => {
    Object.assign(req, {
      user: browserUser,
      config,
      ...asTurn({ triggered: browserMode === 'trigger' }),
      apiKeyId: browserMode === 'key' ? 'execution-key' : undefined,
    });
    next();
  };
  app.get('/api/agents/responses/:id/review', browserAuth, host.review);
  app.post('/api/agents/responses/:id/review', browserAuth, host.submitReview);
  app.post('/api/agents/responses/:id/cancel', browserAuth, host.cancelReview);
  app.use((_req, _res, next) => {
    tenantStorage.run({ tenantId }, async () => {
      next();
    });
  });
  const router = express.Router();
  router.use(
    host.authenticate(async (req, res, next) => {
      await apiKeyAuth(req as ApiKeyAuthRequest, res, next);
    }),
  );
  // Whatever the route runs between a worker's sign-in and its handler.
  router.post('/', (req, res, next) => {
    if (req.get('x-lc-response-worker') == null) return next();
    return workerGate(req, res, next);
  });
  if (concurrency) router.post('/', concurrency.admit, concurrency.run(handlers.create));
  else router.post('/', handlers.create);
  router.get('/:id', handlers.retrieve);
  router.post('/:id/cancel', handlers.cancel);
  app.use('/api/agents/v1/responses', router);
  const server: Server = await new Promise((resolve) => {
    const listener = app.listen(0, listenAddress, () => resolve(listener));
  });
  cleanup.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const credential = await scoped(async () =>
    db.createAgentApiKey({ userId: user._id, name: 'background-test' }),
  );
  const origin = selfOriginFromAddress(server.address());
  if (!origin) throw new Error('Missing initialized HTTP listener');
  const client = request(origin);
  await startupProbe?.('unbound', client, credential.key, credential.id);
  host.initialize(server.address());
  const service = createAgentTriggerService({
    methods: persistence(),
    sourceDispatchers: host.sourceDispatchers,
    deliveryOptions: { tickMs: 10 },
  });
  cleanup.push(() => service.stop());
  producer.bind(service);
  await startupProbe?.('queue-starting', client, credential.key, credential.id);
  await service.initialize({ address: server.address() });
  async function readUntil(id: string, status: string) {
    let observed: { httpStatus: number; status?: string; errorCode?: string } | undefined;
    const failure = () =>
      new Error(
        `Response did not reach ${status}: ${JSON.stringify({
          observed,
          executions: inputs.length,
          workerErrors: errors.map(getSafeErrorMetadata),
        })}`,
      );
    for (let attempt = 0; attempt < 150; attempt++) {
      const response = await client
        .get(`/api/agents/v1/responses/${id}`)
        .auth(credential.key, { type: 'bearer' });
      observed = {
        httpStatus: response.status,
        status: response.body.status,
        errorCode: response.body.error?.code,
      };
      if (response.body.status === status) return response;
      if (['completed', 'failed', 'cancelled', 'incomplete'].includes(response.body.status)) {
        throw failure();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw failure();
  }
  return {
    host,
    setBeforeReservation: (callback?: () => Promise<void>) => {
      beforeReservation = callback;
    },
    announceReply,
    holdDecision,
    releaseDecision,
    holdAfterSettle: (hold: () => Promise<void>) => {
      beforeAfterSettle = hold;
    },
    stopQueue: () => service.stop(),
    observeExecution: (observe: NonNullable<typeof onExecution>) => {
      onExecution = observe;
    },
    client,
    credential,
    inputs,
    config,
    errors,
    ordinaryRetrievals,
    readUntil,
    setBrowserUser: (value?: IUser) => {
      browserUser = value;
    },
    setBrowserMode: (value: typeof browserMode) => {
      browserMode = value;
    },
    setGenerate: (value: typeof generate) => {
      generate = value;
    },
    setFileWrites: (value: typeof fileWrites) => {
      fileWrites = value;
    },
    setNaming: (value: NonNullable<typeof naming>) => {
      naming = value;
    },
    setWorkerGate: (value: RequestHandler) => {
      workerGate = value;
    },
  };
}

/** Only messages of a conversation with a real ID are stored. */
const reviewConversation = '5d1f7c52-7f0e-4d0b-9a43-3f6f0c1b2a10';

/** Saves the turn of a paused run as the runtime does, and returns how it ends if it is stopped. */
async function savePausedTurn(partial: Response): Promise<string> {
  const persistence = createResponsePersistence(
    {
      request: { user: { id: String(user._id) }, body: {} },
      conversationId: reviewConversation,
      agentId: 'agent',
      agent: { id: 'agent', name: 'HTTP Test Agent' },
      ...buildResponseInputChain(convertInputToMessages('Question'), Constants.NO_PARENT),
    },
    {
      saveConvo: db.saveConvo,
      saveMessage: async (...args) => {
        const saved = await db.saveMessage(...args);
        return saved ? { conversationId: saved.conversationId, messageId: saved.messageId } : null;
      },
      announceReply: async () => {},
      resolveTitle: () => null,
      traceFields: async () => ({ langfuseSampled: false }),
    },
  );
  await persistence.saveConversation();
  await persistence.saveInput();
  await persistence.saveOutput(partial);
  return persistence.prepare(stoppedResponse(partial, stoppedOutput(partial.output)), {
    saved: true,
  });
}

/** `request`: the idempotency key and body a later POST can replay onto the paused response. */
async function ownerPause(
  keyId: string,
  request?: { key: string; body: object },
  output: OutputItem[] = [],
  saveTurn = false,
) {
  return scoped(async () => {
    const owner = { userId: String(user._id), tenantId };
    const id = 'resp_owner_review';
    const execution = await enrollAgentExecution({
      runId: id,
      ...owner,
      agentId: 'agent',
      conversationId: reviewConversation,
      protocol: 'responses',
      isPrincipalActive: async () => true,
    });
    const reserved = await storage.reserve({
      ...owner,
      responseId: id,
      sourceKeyId: keyId,
      agentId: 'agent',
      requestKey: request?.key ?? id,
      fingerprint: request
        ? createHash('sha256')
            .update(canonicalResponseJSON({ ...request.body, store: true }))
            .digest('hex')
        : id,
      conversationId: reviewConversation,
      parentMessageId: 'root',
      requestJSON: '{"model":"agent","input":"Question","background":true,"store":true}',
    });
    if (!reserved.ok) throw new Error('Review reservation failed');
    const body = JSON.stringify({
      ...buildPendingBackgroundResponse(reserved.record),
      status: 'in_progress',
    });
    await storage.publish(owner, id, 0, {
      status: 'in_progress',
      generationCreatedAt: execution.createdAt,
      responseJSON: body,
    });
    await execution.beginProviderExecution();
    const checkpointNamespace = createCheckpointNamespace(owner.userId, tenantId);
    await GenerationJobManager.getJobStore().updateJob(id, { checkpointNamespace });
    const job = (await GenerationJobManager.getJob(id))!;
    const action = buildPendingAction(
      { type: 'ask_user_question', question: { question: 'Choose an environment' } },
      {
        streamId: id,
        responseMessageId: id,
        conversationId: reviewConversation,
        threadId: reviewConversation,
        ttlMs: 60000,
      },
    );
    const partial: Response = { ...JSON.parse(body), output };
    const stoppedTurnJSON = saveTurn ? await savePausedTurn(partial) : undefined;
    expect(
      await execution.pauseForReview(action, async () => {
        const published = await storage.publishReview(
          owner,
          id,
          { execution: (await storage.read(owner, id))! },
          execution.createdAt,
          {
            actionId: action.actionId,
            providerExecutionId: job.metadata.providerExecutionId!,
            expiresAt: action.expiresAt!,
            partialResponseJSON: JSON.stringify(partial),
            stoppedTurnJSON,
            pendingActionJSON: JSON.stringify(action),
            checkpointConfigJSON: JSON.stringify({
              type: 'mongo',
              checkpointCollectionName: 'responses_review_checkpoints',
              checkpointWritesCollectionName: 'responses_review_checkpoint_writes',
            }),
          },
          body,
        );
        if (!published.ok) throw new Error('Review publication failed');
      }),
    ).toBe(true);
    await execution.settle();
    return { id, action, owner };
  });
}

it('requires owner browser authentication and leaves submission closed without an installed validator/queue', async () => {
  const f = await fixture();
  const path = '/api/agents/responses/anything/review';
  const closed = await f.client
    .post(path)
    .send({ actionId: 'action', answer: 'staging' })
    .expect(503);
  expect(closed.body).toEqual({ error: 'response_decision_unavailable' });
  expect(closed.headers['cache-control']).toBe('no-store');
  f.setBrowserUser(undefined);
  await f.client.post(path).send({}).expect(401);
  f.setBrowserUser(user);
  for (const mode of ['trigger', 'key'] as const) {
    f.setBrowserMode(mode);
    await f.client.post(path).send({}).expect(401);
    await f.client.get(path).expect(401);
  }
});

it('refuses owner and trusted resume submissions before looking up the response', async () => {
  const validate = jest.fn(async () => true);
  const enqueue = jest.fn(async () => {});
  const f = await fixture({ validate, enqueue });
  const { id, action, owner } = await ownerPause(f.credential.id);
  f.config.config!.outputProtection = { version: 1, assistantText: { timeoutMs: 5000 } };
  const path = `/api/agents/responses/${id}/review`;
  const input = { actionId: action.actionId, answer: 'hello' };
  const read = jest.spyOn(storage, 'read');

  await f.client.post(path).send(input).expect(400, { error: 'assistant_output_unsupported' });
  expect(await scoped(() => f.host.submitInteractiveReview(owner, id, input))).toEqual({
    ok: false,
    status: 400,
    code: 'assistant_output_unsupported',
  });
  expect(read).not.toHaveBeenCalled();
  expect(validate).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  await f.client.get(path).expect(200);
});

it('refuses an authenticated resume worker before it admits the saved intent', async () => {
  const admitResume = jest.fn(async () => ({
    ok: false as const,
    code: 'response_resume_unavailable' as const,
  }));
  const f = await fixture(undefined, { validate: async () => true, admitResume });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const record = await scoped(() => storage.read(owner, id));
  if (!record?.generationCreatedAt) throw new Error('Missing paused response');
  const saved = await scoped(() =>
    storage.reserveResume(
      owner,
      id,
      {
        generationCreatedAt: record.generationCreatedAt!,
        actionId: action.actionId,
        previousProviderExecutionId: record.review!.providerExecutionId,
        intentId: 'intent',
        providerExecutionId: 'next-attempt',
        fingerprint: 'fingerprint',
        decisionJSON: '{}',
        resolutionJSON: '{}',
      },
      Date.now(),
    ),
  );
  if (!saved.ok) throw new Error('Missing saved resume');
  const token = mintResponseResumeWorkerToken(saved.record, 'isolated-background-host-secret');
  const submit = (key: string) =>
    f.client
      .post('/api/agents/v1/responses')
      .set('x-lc-response-worker', '1')
      .auth(key, { type: 'bearer' })
      .send({});
  await submit(token).expect(401);
  expect(admitResume).toHaveBeenCalledTimes(1);
  admitResume.mockClear();

  f.config.config!.outputProtection = { version: 1, toolText: { timeoutMs: 5000 } };
  await submit('invalid-worker-credential').expect(401);
  const result = await submit(token).expect(400);
  expect(result.body).toEqual({
    error: {
      type: 'invalid_request',
      code: 'tool_output_unsupported',
      message: expect.any(String),
      param: null,
    },
  });
  expect(admitResume).not.toHaveBeenCalled();
  expect(f.inputs).toEqual([]);
});

it('submits an owner decision through HTTP once, rechecks the source key, and never executes from the control route', async () => {
  const queued: string[] = [];
  const validate = jest.fn(async () => true);
  const f = await fixture({
    validate,
    enqueue: async (record) => {
      queued.push(record.resume!.intentId);
    },
  });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const path = `/api/agents/responses/${id}/review`;
  for (const other of [
    new mongoose.models.User({ ...user.toObject(), _id: new mongoose.Types.ObjectId() }),
    new mongoose.models.User({ ...user.toObject(), tenantId: 'another-tenant' }),
  ]) {
    f.setBrowserUser(other);
    await f.client.post(path).send({ actionId: action.actionId, answer: 'staging' }).expect(404);
  }
  expect(validate).not.toHaveBeenCalled();
  f.setBrowserUser(user);
  const first = await f.client
    .post(path)
    .send({ actionId: action.actionId, answer: 'staging' })
    .expect(202);
  const again = await f.client
    .post(path)
    .send({ answer: 'staging', actionId: action.actionId })
    .expect(202);
  expect(again.body).toEqual(first.body);
  expect(first.body).toMatchObject({ responseId: id, actionId: action.actionId, status: 'queued' });
  expect(JSON.stringify(first.body)).not.toContain('staging');
  expect(new Set(queued)).toEqual(new Set([first.body.intentId]));
  expect((await GenerationJobManager.getJob(id))?.status).toBe('requires_action');
  expect(f.inputs).toEqual([]);
  await f.client
    .post(path)
    .send({ actionId: action.actionId, answer: 'staging', userId: 'another-owner' })
    .expect(400);
  await scoped(() => db.deleteAgentApiKey(f.credential.id, user._id));
  await f.client.post(path).send({ actionId: action.actionId, answer: 'staging' }).expect(404);
  expect(queued).toHaveLength(2);
  expect((await scoped(() => storage.read(owner, id)))?.resume?.intentId).toBe(first.body.intentId);
});

it('denies owner review and first decision after the paused original source key is revoked', async () => {
  const validate = jest.fn(async () => true);
  const enqueue = jest.fn(async () => {});
  const f = await fixture({ validate, enqueue });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const path = `/api/agents/responses/${id}/review`;
  await scoped(() => db.deleteAgentApiKey(f.credential.id, user._id));

  await f.client.get(path).expect(404);
  await f.client.post(path).send({ actionId: action.actionId, answer: 'staging' }).expect(404);

  expect(validate).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  expect(f.inputs).toEqual([]);
  const retained = await scoped(() => storage.read(owner, id));
  expect(retained?.status).toBe('requires_action');
  expect(retained?.resume).toBeUndefined();
  expect((await GenerationJobManager.getJob(id))?.status).toBe('requires_action');
});

it('reuses canonical decision receipts and source preflight for a trusted native transport without browser tokens', async () => {
  const queued: string[] = [];
  const f = await fixture({
    validate: async () => true,
    enqueue: async (record) => {
      queued.push(record.resume!.intentId);
    },
  });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const view = await scoped(() => f.host.readInteractiveReview(owner, id));
  expect(view?.pendingAction?.actionId).toBe(action.actionId);
  expect(view?.oauth).toEqual([]);
  for (const other of [
    { ...owner, userId: 'another-user' },
    { ...owner, tenantId: 'another-tenant' },
  ]) {
    expect(await f.host.readInteractiveReview(other, id)).toBeNull();
    expect(
      await f.host.submitInteractiveReview(other, id, { actionId: action.actionId, answer: 'yes' }),
    ).toMatchObject({ ok: false, status: 404 });
  }
  const input = { actionId: action.actionId, answer: 'yes' };
  const first = await scoped(() => f.host.submitInteractiveReview(owner, id, input));
  expect(first).toMatchObject({ ok: true, receipt: { responseId: id, actionId: action.actionId } });
  expect(await scoped(() => f.host.submitInteractiveReview(owner, id, input))).toEqual(first);
  expect(
    await scoped(() => f.host.submitInteractiveReview(owner, id, { ...input, answer: 'changed' })),
  ).toMatchObject({ ok: false, status: 409 });
  expect(new Set(queued).size).toBe(1);
  expect(f.inputs).toEqual([]);
  await scoped(() => db.deleteAgentApiKey(f.credential.id, user._id));
  expect(await scoped(() => f.host.readInteractiveReview(owner, id))).toBeNull();
  expect(await scoped(() => f.host.submitInteractiveReview(owner, id, input))).toMatchObject({
    ok: false,
    status: 404,
  });
});

it('refuses a browser and a native decision on an empty balance without saving either', async () => {
  const enqueue = jest.fn(async () => {});
  const f = await fixture({ validate: async () => true, enqueue });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const path = `/api/agents/responses/${id}/review`;
  const input = { actionId: action.actionId, answer: 'staging' };
  const scopes: (string | undefined)[] = [];
  f.holdDecision.mockImplementation(async () => {
    scopes.push(getTenantId());
    return { ok: false };
  });

  await f.client.post(path).send(input).expect(429, { error: 'token_balance' });
  // A native transport is not inside a request of this tenant.
  expect(await f.host.submitInteractiveReview(owner, id, input)).toEqual({
    ok: false,
    status: 429,
    code: 'token_balance',
  });
  expect(f.holdDecision.mock.calls).toEqual([
    [
      expect.objectContaining({
        user: owner.userId,
        appConfig: f.config,
        record: expect.objectContaining({ responseId: id }),
        intentId: expect.any(String),
      }),
    ],
    [
      expect.objectContaining({
        user: owner.userId,
        appConfig: f.config,
        req: { user: { id: owner.userId, tenantId: owner.tenantId }, config: f.config },
      }),
    ],
  ]);
  expect(scopes).toEqual([owner.tenantId, owner.tenantId]);
  expect(enqueue).not.toHaveBeenCalled();
  expect((await scoped(() => storage.read(owner, id)))?.resume).toBeUndefined();
  const view = await f.client.get(path).expect(200);
  expect(view.body).toMatchObject({
    canSubmitDecision: true,
    pendingAction: { actionId: action.actionId },
  });

  const release = jest.fn(async () => {
    scopes.push(getTenantId());
  });
  f.holdDecision.mockResolvedValue({ ok: true, release });
  const save = jest.spyOn(storage, 'reserveResume').mockRejectedValueOnce(new Error('store down'));
  await expect(f.host.submitInteractiveReview(owner, id, input)).rejects.toThrow('store down');
  save.mockRestore();
  expect(release).toHaveBeenCalledTimes(1);
  expect(scopes[scopes.length - 1]).toBe(owner.tenantId);
  await f.client.post(path).send(input).expect(202);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);

  // Stopped before its worker came: what the decision held goes free.
  f.releaseDecision.mockImplementation(async () => {
    scopes.push(getTenantId());
  });
  await f.host.cancelResponse(owner, id).catch(() => undefined);
  const intentId = f.holdDecision.mock.lastCall?.[0].intentId;
  expect(f.releaseDecision).toHaveBeenCalledWith(
    expect.objectContaining({ resume: expect.objectContaining({ intentId }) }),
  );
  expect(scopes[scopes.length - 1]).toBe(owner.tenantId);
});

it('registers distinct initial/resume workers and dispatches saved intent through signed Responses ingress', async () => {
  const admitResume = jest.fn<
    ReturnType<NonNullable<BackgroundResponsesHostDependencies['interactive']>['admitResume']>,
    Parameters<NonNullable<BackgroundResponsesHostDependencies['interactive']>['admitResume']>
  >(async () => ({ ok: false, code: 'response_resume_unavailable' }));
  const validate = jest.fn(async () => true);
  const f = await fixture(undefined, { validate, admitResume });
  expect([...f.host.sourceDispatchers.keys()].sort()).toEqual(['responses', 'responses.resume']);
  expect(f.host.sourceDispatchers.get('responses')?.workerCapability).toBe(
    AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_V1,
  );
  expect(f.host.sourceDispatchers.get('responses.resume')?.workerCapability).toBe(
    AGENT_TRIGGER_WORKER_CAPABILITY_RESPONSES_RESUME_V1,
  );
  const { id, action, owner } = await ownerPause(f.credential.id);
  // The first attempt to end it fails after its job is stopped; the queue tries again.
  const stage = jest.spyOn(storage, 'stageTerminal').mockRejectedValueOnce(new Error('lost write'));
  const receipt = await f.client
    .post(`/api/agents/responses/${id}/review`)
    .send({ actionId: action.actionId, answer: 'staging' })
    .expect(202);
  for (let attempt = 0; attempt < 100 && !admitResume.mock.calls.length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(validate).toHaveBeenCalledTimes(1);
  expect(admitResume).toHaveBeenCalled();
  const [record, authenticatedUser, intentId] = admitResume.mock.calls[0];
  expect(record.responseId).toBe(id);
  expect(record.resume?.decisionJSON).toBe(
    JSON.stringify({ actionId: action.actionId, answer: 'staging' }),
  );
  expect(String(authenticatedUser._id)).toBe(owner.userId);
  expect(intentId).toBe(receipt.body.intentId);
  // The refused resume ends the response instead of leaving its owner waiting.
  const failed = await f.readUntil(id, 'failed');
  expect(failed.body).toMatchObject({ output: [], error: { code: 'response_authority_changed' } });
  expect(failed.body.required_action).toBeUndefined();
  expect(stage.mock.calls.length).toBeGreaterThan(1);
  stage.mockRestore();
  expect(f.inputs).toEqual([]);
  expect((await GenerationJobManager.getJob(id))?.status).not.toBe('requires_action');
});

describe('a background response whose worker is refused before it starts', () => {
  const create = (f: Awaited<ReturnType<typeof fixture>>, body: object) =>
    f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Hello', ...body });

  it.each([
    [
      'a content filter',
      400,
      { error: { type: 'invalid_request', code: 'content_filter_block', message: 'secret text' } },
      { type: 'invalid_request', code: 'content_filter_block' },
    ],
    [
      'a check that names no code',
      403,
      { message: 'secret text' },
      { type: 'invalid_request', code: 'response_admission_rejected' },
    ],
    [
      'a check whose code is free text',
      404,
      { error: { code: 'secret text' } },
      { type: 'not_found', code: 'response_admission_rejected' },
    ],
  ])('fails with the reason after %s', async (_case, status, body, error) => {
    const f = await fixture();
    f.setWorkerGate((_req, res) => {
      res.status(status).json(body);
    });
    const created = await create(f, { background: true, store: true }).expect(202);

    const failed = await f.readUntil(created.body.id, 'failed');

    expect(failed.body).toMatchObject({ output: [], completed_at: expect.any(Number) });
    expect(failed.body.error).toEqual({
      ...error,
      message: 'This request was refused before the Agent could start.',
    });
    expect(JSON.stringify(failed.body)).not.toContain('secret text');
    expect(f.inputs).toEqual([]);
    expect(f.errors).toEqual([]);
  });

  it('fails when the original key is revoked while the response is queued', async () => {
    const f = await fixture();
    const record = await reserveUnstarted(f.credential.id);
    await scoped(() => db.deleteAgentApiKey(f.credential.id, String(user._id)));
    const dispatcher = f.host.sourceDispatchers.get('responses')!;
    const envelope = createBackgroundResponseEnvelope(record);
    const refusal = {
      code: 'response_authority_changed',
      message: 'refused',
      certainty: 'definite' as const,
      retryable: false,
      attemptedAt: new Date(),
      status: 403,
    };
    // A lost write is tried again, and stays a refusal.
    const publish = jest.spyOn(storage, 'publish').mockRejectedValueOnce(new Error('lost write'));
    await expect(dispatcher.settleBeforeDeadLetter!(envelope, refusal)).rejects.toThrow();
    await dispatcher.settleBeforeDeadLetter!(envelope, refusal);
    publish.mockRestore();
    const ended = await scoped(() => storage.read(record, record.responseId));
    expect(ended?.status).toBe('failed');
    expect(JSON.parse(ended!.responseJSON!).error.code).toBe('response_authority_changed');

    // Once it has ended, the first answer stands.
    await dispatcher.settleBeforeDeadLetter!(envelope, { ...refusal, code: 'other' });
    expect(await scoped(() => storage.read(record, record.responseId))).toEqual(ended);
  });

  it.each(['before', 'while'] as const)(
    'leaves a resumed run alone that started %s the queue gave it up',
    async (moment) => {
      const f = await fixture(undefined, {
        validate: async () => true,
        admitResume: async () => ({ ok: false, code: 'response_resume_unavailable' }),
      });
      const { id, action, owner } = await ownerPause(f.credential.id);
      const paused = (await scoped(() => storage.read(owner, id)))!;
      const saved = await scoped(() =>
        storage.reserveResume(
          owner,
          id,
          {
            generationCreatedAt: paused.generationCreatedAt!,
            actionId: action.actionId,
            previousProviderExecutionId: paused.review!.providerExecutionId,
            intentId: 'intent',
            providerExecutionId: 'next-attempt',
            fingerprint: 'fingerprint',
            decisionJSON: '{}',
            resolutionJSON: '{}',
          },
          Date.now(),
        ),
      );
      if (!saved.ok) throw new Error('Missing saved resume');
      const start = () =>
        GenerationJobManager.getJobStore().updateJob(id, {
          status: 'running',
          providerExecutionId: 'next-attempt',
          providerExecutionStartedId: 'next-attempt',
        });
      const settle = async () =>
        f.host.sourceDispatchers.get('responses.resume')!.settleBeforeDeadLetter!(
          createResponseResumeEnvelope(saved.record),
          {
            code: 'response_acknowledgement_unavailable',
            message: 'lost',
            certainty: 'ambiguous',
            retryable: true,
            attemptedAt: new Date(),
          },
        );
      if (moment === 'before') await start();
      else {
        const abort = GenerationJobManager.abortJob.bind(GenerationJobManager);
        const spy = jest
          .spyOn(GenerationJobManager, 'abortJob')
          .mockImplementationOnce(async (...args) => {
            await start();
            return abort(...args);
          });
        await expect(settle()).rejects.toThrow('changed while it was ended');
        spy.mockRestore();
      }
      await settle();
      expect(await scoped(() => storage.read(owner, id))).toEqual(saved.record);
      expect((await GenerationJobManager.getJob(id))?.status).toBe('running');
    },
  );

  it('leaves the response to a worker that enrolled while the queue gave it up', async () => {
    const f = await fixture();
    const record = await reserveUnstarted(f.credential.id);
    const publish = storage.publish.bind(storage);
    jest.spyOn(storage, 'publish').mockImplementationOnce(async (owner, id, revision, update) => {
      await publish(owner, id, revision, {
        status: 'in_progress',
        generationCreatedAt: 1234,
        responseJSON: record.responseJSON ?? '{}',
      });
      return publish(owner, id, revision, update);
    });
    const settle = async () =>
      f.host.sourceDispatchers.get('responses')!.settleBeforeDeadLetter!(
        createBackgroundResponseEnvelope(record),
        {
          code: 'response_acknowledgement_unavailable',
          message: 'lost',
          certainty: 'ambiguous',
          retryable: true,
          attemptedAt: new Date(),
        },
      );
    await expect(settle()).rejects.toThrow('changed while it was ended');
    await settle();
    const current = await scoped(() => storage.read(record, record.responseId));
    expect(current).toMatchObject({ status: 'in_progress', generationCreatedAt: 1234 });
    expect(current?.cancellationRequestedAt).toBeUndefined();
    expect(f.errors).toEqual([]);
  });

  it('leaves a foreground request to its own answer', async () => {
    const f = await fixture();
    const gate = jest.fn();
    f.setWorkerGate(gate);
    await create(f, {}).expect(200);
    expect(gate).not.toHaveBeenCalled();
    expect(await runAsSystem(() => mongoose.models.StoredResponse.countDocuments({}))).toBe(0);
  });
});

it('accepts a durable owner decision and recovers publication without resubmitting it', async () => {
  let calls = 0;
  const f = await fixture({
    validate: async () => true,
    enqueue: async () => {
      if (++calls === 1) throw new Error('private queue diagnostics');
    },
  });
  const { id, action, owner } = await ownerPause(f.credential.id);
  const path = `/api/agents/responses/${id}/review`;
  const failed = await f.client
    .post(path)
    .send({ actionId: action.actionId, answer: 'staging' })
    .expect(202);
  expect(failed.body).toMatchObject({
    responseId: id,
    actionId: action.actionId,
    status: 'queued',
  });
  expect((await scoped(() => storage.read(owner, id)))?.dispatchOutbox).toMatchObject({
    kind: 'resume',
    id: failed.body.intentId,
    state: 'pending',
  });
  expect(JSON.stringify(failed.body)).not.toContain('private queue');
  const restored = await f.client.get(path).expect(200);
  expect(restored.body.canSubmitDecision).toBe(true);
  expect(restored.body.pendingDecision.decision).toEqual({
    actionId: action.actionId,
    answer: 'staging',
  });
  const native = await scoped(() => f.host.readInteractiveReview(owner, id));
  expect(native?.pendingDecision).toEqual(restored.body.pendingDecision);
  expect(native?.pendingAction?.actionId).toBe(action.actionId);
  const recover = f.host.sourceDispatchers.get('responses')!.recoverPending!;
  await runAsSystem(() => recover(25, { found: false }));
  const recovered = (await scoped(() => storage.read(owner, id)))!;
  expect(recovered.resume!.intentId).toBe(restored.body.pendingDecision.intentId);
  expect(recovered.dispatchOutbox).toMatchObject({
    kind: 'resume',
    id: failed.body.intentId,
    state: 'settled',
  });
  expect(calls).toBe(2);
  expect(f.errors).toHaveLength(1);
});

it('does not publish a completed response while its provider has durably paused for review', async () => {
  const f = await fixture();
  const worker = Promise.withResolvers<void>();
  void worker.promise.catch(() => {});
  const persisted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.observeExecution((execution) => worker.resolve(execution));
  f.setGenerate(async (_signal, _context, execution) => {
    const job = await GenerationJobManager.getJob(execution.runId);
    if (!job?.metadata.conversationId) throw new Error('Missing admitted conversation');
    const action = buildPendingAction(
      { type: 'ask_user_question', question: { question: 'Which environment?' } },
      {
        streamId: execution.runId,
        responseMessageId: execution.runId,
        runId: execution.runId,
        conversationId: job.metadata.conversationId,
        threadId: job.metadata.conversationId,
        ttlMs: 60_000,
      },
    );
    const checkpointNamespace = createCheckpointNamespace(String(user._id), tenantId);
    await GenerationJobManager.getJobStore().updateJob(execution.runId, { checkpointNamespace });
    if (
      !(await execution.pauseForReview(action, async () => {
        const record = (await storage.read(
          { userId: String(user._id), tenantId },
          execution.runId,
        ))!;
        const published = await storage.publishReview(
          record,
          record.responseId,
          { execution: (await storage.read(record, record.responseId))! },
          execution.createdAt,
          {
            actionId: action.actionId,
            providerExecutionId: job.metadata.providerExecutionId!,
            expiresAt: action.expiresAt!,
            pendingActionJSON: JSON.stringify(action),
            partialResponseJSON: '{}',
            checkpointConfigJSON: JSON.stringify({
              type: 'mongo',
              checkpointCollectionName: 'responses_pause_checkpoints',
              checkpointWritesCollectionName: 'responses_pause_checkpoint_writes',
            }),
          },
          JSON.stringify({
            id: record.responseId,
            object: 'response',
            model: 'agent',
            status: 'in_progress',
            background: true,
            store: true,
            output: [],
            completed_at: null,
          }),
        );
        if (!published.ok) throw new Error('Pause journal publication failed');
        for (const name of ['responses_pause_checkpoints', 'responses_pause_checkpoint_writes']) {
          await mongoose.connection.db!.collection(name).insertMany([
            {
              thread_id: record.conversationId,
              checkpoint_ns: checkpointNamespace,
              checkpoint_id: 'paused-root',
            },
            {
              thread_id: record.conversationId,
              checkpoint_ns: `${checkpointNamespace}|child`,
              checkpoint_id: 'paused-child',
            },
            {
              thread_id: record.conversationId,
              checkpoint_ns: 'other-generation',
              checkpoint_id: 'keep-me',
            },
          ]);
        }
        persisted.resolve();
        await release.promise;
      }))
    )
      throw new Error('Pause admission failed');
    return { paused: true };
  });
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Ask a question', background: true, store: true })
    .expect(202)
    .catch((error: unknown) => {
      release.resolve();
      throw error;
    });
  try {
    await Promise.race([persisted.promise, worker.promise]);
    expect(await GenerationJobManager.getJob(created.body.id)).toMatchObject({
      status: 'requires_action',
      metadata: { providerDrained: false, terminalPersistencePending: true },
    });
  } finally {
    release.resolve();
  }
  // HTTP 202 only acknowledges admission. Await the worker's actual settlement.
  await worker.promise;
  const job = await GenerationJobManager.getJob(created.body.id);
  expect(job).toMatchObject({
    status: 'requires_action',
    metadata: { providerDrained: true, terminalPersistencePending: false },
  });
  const observed = await f.client
    .get(`/api/agents/v1/responses/${created.body.id}`)
    .auth(f.credential.key, { type: 'bearer' })
    .expect(200);
  expect(observed.body).toMatchObject({
    status: 'in_progress',
    output: [],
    completed_at: null,
    required_action: { type: 'librechat_review', kind: 'question' },
  });
  const paused = await scoped(() =>
    storage.read({ userId: String(user._id), tenantId }, created.body.id),
  );
  expect(paused?.preparedTerminal).toBeUndefined();
  expect(paused?.pendingTerminal).toBeUndefined();
  expect(f.inputs).toHaveLength(1);
  expect(f.errors).toEqual([]);
  const cancelled = await f.client
    .post(`/api/agents/v1/responses/${created.body.id}/cancel`)
    .auth(f.credential.key, { type: 'bearer' })
    .send({})
    .expect(200);
  expect(cancelled.body).toMatchObject({ status: 'cancelled', output: [] });
  for (const name of ['responses_pause_checkpoints', 'responses_pause_checkpoint_writes']) {
    const rows = await mongoose.connection.db!.collection(name).find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].checkpoint_id).toBe('keep-me');
  }
  expect(f.errors).toEqual([]);
});

it('serves OAuth secrets only to the authenticated current owner, never the API key caller', async () => {
  const f = await fixture();
  let finish: (value: string) => void = () => {};
  f.setGenerate(async (_signal, context) => {
    expect(context.streamId).toMatch(/^resp_/);
    expect(context.jobCreatedAt).toEqual(expect.any(Number));
    await GenerationJobManager.emitChunk(
      context.streamId!,
      {
        event: 'on_run_step',
        data: {
          id: 'oauth-step',
          runId: 'oauth-run',
          index: 0,
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'oauth-call', name: 'oauth_mcp_example', args: '' }],
          },
        },
      },
      { expectedCreatedAt: context.jobCreatedAt },
    );
    await GenerationJobManager.emitChunk(
      context.streamId!,
      {
        event: 'on_run_step_delta',
        data: {
          id: 'oauth-step',
          delta: {
            type: 'tool_calls',
            tool_calls: [{ name: 'oauth_mcp_example', args: 'private-args' }],
            auth: 'https://oauth.example/authorize?state=private-state',
            expires_at: Date.now() + 60_000,
          },
        },
      },
      { expectedCreatedAt: context.jobCreatedAt },
    );
    return new Promise<string>((resolve) => {
      finish = resolve;
    });
  });
  try {
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Use a tool', background: true, store: true });
    const id = created.body.id;
    let observed = await f.readUntil(id, 'in_progress');
    for (let n = 0; n < 100 && !observed.body.required_action; n++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      observed = await f.client
        .get(`/api/agents/v1/responses/${id}`)
        .auth(f.credential.key, { type: 'bearer' });
    }
    expect(observed.body.required_action).toMatchObject({
      kind: 'oauth',
      review_url: `https://agents.example/responses/${id}/review`,
    });
    expect(JSON.stringify(observed.body)).not.toMatch(/private-|oauth.example|oauth_mcp_example/);
    const review = await f.client.get(`/api/agents/responses/${id}/review`);
    expect(review.status).toBe(200);
    expect(review.headers['cache-control']).toBe('no-store');
    expect(review.body.oauth).toEqual([
      expect.objectContaining({ authURL: 'https://oauth.example/authorize?state=private-state' }),
    ]);
    f.setBrowserUser(undefined);
    expect(
      (
        await f.client
          .get(`/api/agents/responses/${id}/review`)
          .auth(f.credential.key, { type: 'bearer' })
      ).status,
    ).toBe(401);
    f.setBrowserUser(
      new mongoose.models.User({ ...user.toObject(), _id: new mongoose.Types.ObjectId() }),
    );
    expect((await f.client.get(`/api/agents/responses/${id}/review`)).status).toBe(404);
    f.setBrowserUser(new mongoose.models.User({ ...user.toObject(), tenantId: 'another-tenant' }));
    expect((await f.client.get(`/api/agents/responses/${id}/review`)).status).toBe(404);
    f.setBrowserUser(user);
    await scoped(() => db.deleteAgentApiKey(f.credential.id, String(user._id)));
    expect((await f.client.get(`/api/agents/responses/${id}/review`)).status).toBe(404);
  } finally {
    finish('Authorization finished');
  }
});

it('creates, executes and retrieves a background response through HTTP, real auth and the durable queue', async () => {
  const f = await fixture();
  const body = {
    model: 'agent',
    input: 'Keep original input',
    instructions: 'Keep these instructions',
    background: true,
    store: true,
    max_output_tokens: 100,
    metadata: { purpose: 'test' },
  };
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .set('Idempotency-Key', 'same-event')
    .send(body);
  expect(created.status).toBe(202);
  const result = await f.readUntil(created.body.id, 'completed');
  expect(result.body.output[0].content[0].text).toBe('# Real Responses lifecycle');
  expect(f.inputs).toEqual([body]);
  const replay = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .set('Idempotency-Key', 'same-event')
    .send(body);
  expect(replay.body.id).toBe(created.body.id);
  expect(f.inputs).toHaveLength(1);
  const reply = await scoped(() =>
    db.getMessage({ user: String(user._id), messageId: created.body.id }),
  );
  expect(reply).toMatchObject({ finish_reason: 'stop', text: '# Real Responses lifecycle' });
  const messages = await scoped(() =>
    db.getMessages({ user: String(user._id), conversationId: reply!.conversationId }),
  );
  expect(messages).toHaveLength(2);
  expect(messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        messageId: reply!.parentMessageId,
        isCreatedByUser: true,
        text: body.input,
      }),
    ]),
  );
  expect(f.errors).toEqual([]);
});

it('names only a new conversation, which is stored when its title can start', async () => {
  const f = await fixture();
  const userId = String(user._id);
  const chats = () =>
    mongoose.models.Conversation.find({ user: userId }).lean<{ title: string }[]>();
  const turn = async (title: string, previous?: string) => {
    let stored: Awaited<ReturnType<typeof chats>> | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      const onStored = () =>
        void scoped(chats).then((rows) => {
          stored = rows;
          resolve();
        }, reject);
      f.setNaming({ title, onStored });
    });
    const { body } = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Hi', background: true, previous_response_id: previous });
    await f.readUntil(body.id, 'completed');
    await ready;
    return { id: body.id as string, titles: stored?.map((row) => row.title) };
  };

  const first = await turn('New Chat');
  expect(first.titles).toEqual(['New Chat']);
  await scoped(() => mongoose.models.Conversation.updateOne({ user: userId }, { title: 'Named' }));
  expect((await turn('HTTP Test Agent', first.id)).titles).toEqual(['Named']);
});

it('lists the files that a background response made in its own catalog only', async () => {
  const f = await fixture();
  const owner = String(user._id);
  const run = async (previous?: string) => {
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({
        model: 'agent',
        input: 'Make a chart',
        background: true,
        store: true,
        previous_response_id: previous,
      })
      .expect(202);
    await f.readUntil(created.body.id, 'completed');
    return scoped(async () => (await db.getMessage({ user: owner, messageId: created.body.id }))!);
  };
  const list = (reply: { messageId: string; conversationId: string }, userId = owner) =>
    scoped(() =>
      db.readResponseArtifacts(
        {
          userId,
          tenantId,
          conversationId: reply.conversationId,
          runId: reply.messageId,
        },
        { kind: 'list', limit: 10 },
      ),
    );
  f.setGenerate(async (_signal, _context, { runId }) => {
    const job = (await GenerationJobManager.getJob(runId))!;
    const file = {
      file_id: 'background-chart',
      user: owner,
      conversationId: job.metadata.conversationId,
      messageId: runId,
      filename: 'chart.png',
      filepath: '/images/chart.png',
      bytes: 5,
      type: 'image/png',
      object: 'file' as const,
      embedded: false,
      usage: 1,
      source: FileSources.local,
      context: FileContext.execute_code_snapshot,
      metadata: { codeOutput: { messageId: runId, sha256: 'a'.repeat(64) } },
    };
    await mongoose.models.File.create(file);
    f.setFileWrites([Promise.resolve(file)]);
    return 'Here is the chart';
  });

  const made = await run();
  f.setFileWrites([]);
  f.setGenerate(async () => 'Nothing new');
  const after = await run(made.messageId);

  expect(after.conversationId).toBe(made.conversationId);
  expect(await list(made)).toMatchObject([{ file_id: 'background-chart', filename: 'chart.png' }]);
  expect(await list(after)).toEqual([]);
  expect(await list(made, String(new mongoose.Types.ObjectId()))).toBeNull();
  expect(f.errors).toEqual([]);
});

it.each([RetentionMode.ALL, RetentionMode.EPHEMERAL])(
  'captures %s retention before storing a new private background request',
  async (retentionMode) => {
    const retention = jest.spyOn(db, 'getConvoRetention');
    cleanup.push(async () => retention.mockRestore());
    const f = await fixture();
    f.config.interfaceConfig = {
      retentionMode,
      generalChatRetention: 2,
      temporaryChatRetention: 1,
    };
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'retained private', background: true });
    expect(created.status).toBe(202);
    expect(retention).not.toHaveBeenCalled();
    const row = await scoped(() =>
      storage.read({ userId: String(user._id), tenantId }, created.body.id),
    );
    expect(row?.expiredAt).toBeInstanceOf(Date);
    const hours = retentionMode === RetentionMode.ALL ? 2 : 1;
    expect(row!.expiredAt!.getTime() - row!.createdAt.getTime()).toBeGreaterThan(
      hours * 3_600_000 - 5000,
    );
    expect(row!.expiredAt!.getTime() - row!.createdAt.getTime()).toBeLessThanOrEqual(
      hours * 3_600_000,
    );
    expect(row?.isTemporary).toBe(retentionMode === RetentionMode.EPHEMERAL);
    await f.readUntil(created.body.id, 'completed');
    expect(f.errors).toEqual([]);
  },
);

it('inherits the existing temporary parent deadline instead of renewing its retention window', async () => {
  const retention = jest.spyOn(db, 'getConvoRetention');
  cleanup.push(async () => retention.mockRestore());
  const f = await fixture();
  f.config.interfaceConfig = {
    retentionMode: RetentionMode.ALL,
    generalChatRetention: 2,
    temporaryChatRetention: 1,
  };
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const expiredAt = new Date(Date.now() + 300_000);
  await scoped(() =>
    mongoose.models.Conversation.create({
      user: String(user._id),
      conversationId,
      expiredAt,
      isTemporary: true,
      endpoint: 'agents',
    }),
  );
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({
      model: 'agent',
      input: 'continued',
      background: true,
      previous_response_id: conversationId,
    });
  expect(created.status).toBe(202);
  expect(retention).toHaveBeenCalledTimes(1);
  expect(retention).toHaveBeenCalledWith(String(user._id), conversationId);
  expect(
    await scoped(() => storage.read({ userId: String(user._id), tenantId }, created.body.id)),
  ).toMatchObject({ expiredAt, isTemporary: true, conversationId });
  await f.readUntil(created.body.id, 'completed');
  expect(f.errors).toEqual([]);
});

it('rejects an expired or missing continuation before writing its private request', async () => {
  const f = await fixture();
  const conversationId = 'expired-response-parent';
  await scoped(() =>
    mongoose.models.Conversation.create({
      user: String(user._id),
      conversationId,
      expiredAt: new Date(Date.now() - 1),
      isTemporary: true,
      endpoint: 'agents',
    }),
  );
  const expired = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({
      model: 'agent',
      input: 'must not persist',
      background: true,
      previous_response_id: conversationId,
    });
  expect(expired.status).toBe(409);
  const missing = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({
      model: 'agent',
      input: 'also must not persist',
      background: true,
      previous_response_id: 'missing-parent',
    });
  expect(missing.status).toBeGreaterThanOrEqual(400);
  expect(await scoped(() => mongoose.models.StoredResponse.countDocuments({}))).toBe(0);
  expect(f.inputs).toHaveLength(0);
});

it('keeps expired output private and releases a drained provider even after TTL removes its row', async () => {
  const f = await fixture();
  let started!: () => void;
  let finish!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.setGenerate(async () => {
    started();
    await gate;
    return 'late private output';
  });
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'private', background: true });
  await running;
  const owner = { userId: String(user._id), tenantId };
  const record = (await scoped(() => storage.read(owner, created.body.id)))!;
  await scoped(() =>
    db.saveConvo(
      { userId: owner.userId, expiredAt: new Date(Date.now() - 1) },
      {
        conversationId: record.conversationId,
        endpoint: 'agents',
      },
    ),
  );
  expect(
    (
      await f.client
        .get(`/api/agents/v1/responses/${record.responseId}`)
        .auth(f.credential.key, { type: 'bearer' })
    ).status,
  ).toBe(404);
  await scoped(() => mongoose.models.StoredResponse.deleteOne({ responseId: record.responseId }));
  finish();
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await GenerationJobManager.getJob(record.responseId);
    if (job?.metadata.providerDrained && job.metadata.terminalPersistencePending !== true) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
    metadata: {
      providerDrained: true,
      terminalPersistencePending: false,
    },
  });
  expect(
    await scoped(() =>
      mongoose.models.StoredResponse.countDocuments({ responseId: record.responseId }),
    ),
  ).toBe(0);
  expect(f.errors).toEqual([]);
});

it('does not start a provider when expiry wins enrollment publication and releases that job', async () => {
  const f = await fixture();
  const publish = storage.publish.bind(storage);
  const interrupted = jest.spyOn(storage, 'publish').mockImplementationOnce(async (...args) => {
    const record = (await storage.read(args[0], args[1]))!;
    await db.saveConvo(
      { userId: record.userId, expiredAt: new Date(Date.now() - 1) },
      {
        conversationId: record.conversationId,
        endpoint: 'agents',
      },
    );
    return publish(...args);
  });
  try {
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'expired before start', background: true });
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await GenerationJobManager.getJob(created.body.id);
      if (job?.metadata.providerDrained && job.metadata.terminalPersistencePending === false) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(f.inputs).toHaveLength(0);
    expect(await GenerationJobManager.getJob(created.body.id)).toMatchObject({
      metadata: {
        providerDrained: true,
        terminalPersistencePending: false,
      },
    });
    expect(
      await scoped(() => storage.read({ userId: String(user._id), tenantId }, created.body.id)),
    ).toBeNull();
  } finally {
    interrupted.mockRestore();
  }
});

it('publishes terminal output when a concurrent read updates the review projection', async () => {
  const f = await fixture();
  const stageTerminal = storage.stageTerminal.bind(storage);
  const stage = jest.spyOn(storage, 'stageTerminal').mockImplementationOnce(async (...args) => {
    const observed = await f.client
      .get(`/api/agents/v1/responses/${args[1]}`)
      .auth(f.credential.key, { type: 'bearer' });
    expect(observed.body).toMatchObject({
      status: 'in_progress',
      recovery: 'execution_state_unavailable',
    });
    return stageTerminal(...args);
  });
  try {
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Finish despite polling', background: true, store: true });
    expect(created.status).toBe(202);
    const result = await f.readUntil(created.body.id, 'completed');
    expect(result.body.output[0].content[0].text).toBe('# Real Responses lifecycle');
    expect(f.inputs).toHaveLength(1);
    expect(f.errors).toEqual([]);
  } finally {
    stage.mockRestore();
  }
});

it('cancels the exact running response and waits for actual execution settlement', async () => {
  const f = await fixture();
  f.setGenerate(
    async (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      }),
  );
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Wait for Stop', background: true, store: true });
  await f.readUntil(created.body.id, 'in_progress');
  const cancelled = await f.client
    .post(`/api/agents/v1/responses/${created.body.id}/cancel`)
    .auth(f.credential.key, { type: 'bearer' })
    .send({});
  expect(cancelled.status).toBe(200);
  await f.readUntil(created.body.id, 'cancelled');
  expect(f.inputs).toHaveLength(1);
});

describe('a stopped run keeps its output', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** Writes with `write`, then works until it is stopped, as a provider in the middle of a call. */
  async function start(
    f: Fixture,
    write: (aggregator: ResponseAggregator) => void,
    interrupt?: (aggregator: ResponseAggregator) => void,
    request: object = {},
  ) {
    const written = Promise.withResolvers<void>();
    f.setGenerate(async (signal, _context, _execution, aggregator) => {
      write(aggregator);
      written.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            interrupt?.(aggregator);
            reject(new Error('stopped'));
          },
          { once: true },
        );
      });
    });
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({
        model: 'agent',
        input: 'Write until Stop',
        background: true,
        store: true,
        ...request,
      });
    await written.promise;
    return String(created.body.id);
  }
  const stop = (f: Fixture, id: string) =>
    f.client
      .post(`/api/agents/v1/responses/${id}/cancel`)
      .auth(f.credential.key, { type: 'bearer' })
      .send({});
  /** The canceller can end the response first, and the worker announces the reply after that. */
  const announced = async (f: Fixture) => {
    while (!f.announceReply.mock.calls.length) await new Promise((next) => setTimeout(next, 10));
    expect(f.announceReply).toHaveBeenCalledTimes(1);
  };
  /** The messages of every conversation, in the order they were asked and answered. */
  const rows = () =>
    scoped(async () => mongoose.models.Message.find({}).sort({ createdAt: 1, _id: 1 }).lean());
  const cut = (text: string) => ({
    type: 'message',
    role: 'assistant',
    status: 'incomplete',
    content: [{ type: 'output_text', text }],
  });

  it('returns the text so far, marked incomplete, and saves the turn for its owner', async () => {
    const f = await fixture();
    const id = await start(f, (aggregator) => aggregator.addText('Half an answer'));

    const cancelled = await stop(f, id);

    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      id,
      status: 'cancelled',
      error: null,
      usage: null,
      completed_at: expect.any(Number),
      output: [cut('Half an answer')],
    });
    expect((await f.readUntil(id, 'cancelled')).body).toEqual(cancelled.body);
    const turn = { user: String(user._id), tenantId };
    const saved = await rows();
    expect(saved).toMatchObject([
      { ...turn, isCreatedByUser: true, text: 'Write until Stop' },
      {
        ...turn,
        messageId: id,
        isCreatedByUser: false,
        text: 'Half an answer',
        unfinished: true,
        finish_reason: 'cancelled',
      },
    ]);
    expect(saved[1].parentMessageId).toBe(saved[0].messageId);
    await announced(f);
    expect(f.errors).toEqual([]);
  });

  it('never writes to a conversation with the same ID that another user owns', async () => {
    const f = await fixture();
    const id = await start(f, (aggregator) => aggregator.addText('Mine'));
    const owner = { userId: String(user._id), tenantId };
    const { conversationId } = (await scoped(() => storage.read(owner, id)))!;
    const other = String(new mongoose.Types.ObjectId());
    const theirs = { conversationId, user: other, title: 'Theirs', endpoint: 'agents' };
    await scoped(async () => mongoose.models.Conversation.create(theirs));

    await stop(f, id);

    expect((await rows()).map((row) => row.user)).toEqual([owner.userId, owner.userId]);
    const [kept] = await scoped(async () =>
      mongoose.models.Conversation.find({ user: other }).lean(),
    );
    expect(kept).toMatchObject({ title: 'Theirs', messages: [] });
  });

  it('gives a stopped temporary turn the deadline of a temporary chat', async () => {
    const f = await fixture();
    const id = await start(f, (aggregator) => aggregator.addText('Soon gone'), undefined, {
      isTemporary: true,
    });

    await stop(f, id);

    const saved = await rows();
    expect(saved.map((row) => row.text)).toEqual(['Write until Stop', 'Soon gone']);
    for (const { expiredAt } of saved) expect(expiredAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('does not bring back a conversation that was deleted while the run was working', async () => {
    const f = await fixture();
    f.setGenerate(async () => 'First');
    const first = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Begin', background: true, store: true });
    await f.readUntil(first.body.id, 'completed');
    const [{ conversationId }] = await rows();
    const id = await start(f, (aggregator) => aggregator.addText('Too late'), undefined, {
      previous_response_id: first.body.id,
    });

    await scoped(() => db.deleteConvos(String(user._id), { conversationId }));
    await stop(f, id);

    expect(await rows()).toEqual([]);
    expect(
      await scoped(async () => mongoose.models.Conversation.countDocuments({ conversationId })),
    ).toBe(0);
  });

  it('lists the files that were saved by then, and does not wait for the others', async () => {
    const f = await fixture();
    const chart = {
      file_id: 'chart',
      user: String(user._id),
      filename: 'chart.png',
      filepath: '/images/chart.png',
      bytes: 5,
      type: 'image/png',
      object: 'file' as const,
      embedded: false,
      usage: 1,
    };
    f.setFileWrites([Promise.resolve(chart), new Promise(() => {})]);
    const id = await start(f, (aggregator) => aggregator.addText('One chart so far'));

    const { body } = await stop(f, id);

    expect(body.output).toMatchObject([cut('One chart so far')]);
    expect((await rows())[1]).toMatchObject({ messageId: id, attachments: [chart] });
  });

  it('gives the next turn the question and the text so far, once each', async () => {
    const f = await fixture();
    const id = await start(f, (aggregator) => aggregator.addText('Half an answer'));
    await stop(f, id);
    f.setGenerate(async () => 'The rest');

    const next = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({
        model: 'agent',
        input: 'Go on',
        background: true,
        store: true,
        previous_response_id: id,
      });

    expect(next.status).toBe(202);
    await f.readUntil(next.body.id, 'completed');
    const owner = String(user._id);
    const reply = await scoped(() => db.getMessage({ user: owner, messageId: next.body.id }));
    const history = await scoped(() =>
      loadForegroundResponseHistory(
        {
          userId: owner,
          conversationId: reply!.conversationId,
          previousResponseId: next.body.id,
        },
        { getMessages: db.getMessages },
      ),
    );
    expect(history.map(({ text }) => text)).toEqual([
      'Write until Stop',
      'Half an answer',
      'Go on',
      'The rest',
    ]);
    expect(f.errors).toEqual([]);
  });

  it('returns the text when the canceller ends the response before the worker does', async () => {
    const f = await fixture();
    const held = Promise.withResolvers<void>();
    f.holdAfterSettle(() => held.promise);
    const worker = Promise.withResolvers<void>();
    f.observeExecution((execution) => worker.resolve(execution));
    const id = await start(f, (aggregator) => aggregator.addText('Only the worker has this'));
    try {
      const cancelled = await stop(f, id);
      expect(cancelled.body).toMatchObject({
        status: 'cancelled',
        output: [cut('Only the worker has this')],
      });
      expect((await rows()).map((row) => row.text)).toEqual([
        'Write until Stop',
        'Only the worker has this',
      ]);
    } finally {
      held.resolve();
    }
    await worker.promise;
    expect((await f.readUntil(id, 'cancelled')).body.output).toMatchObject([
      cut('Only the worker has this'),
    ]);
    expect(f.errors).toEqual([]);
  });

  it('keeps finished calls and leaves out the ones that were running or still open', async () => {
    const f = await fixture();
    const id = await start(
      f,
      (aggregator) => {
        aggregator.addText('Looking it up');
        aggregator.toolCalls.set('done', { id: 'done', name: 'search', arguments: '{}' });
        aggregator.toolOutputs.set('done', 'Found');
        aggregator.toolCalls.set('running', { id: 'running', name: 'search', arguments: '{}' });
        aggregator.toolCalls.set('open', { id: 'open', name: 'search', arguments: '{"q' });
      },
      // As the SDK answers a call that the Stop interrupts.
      (aggregator) => aggregator.toolOutputs.set('running', 'STOP. The run was stopped.'),
    );

    const { body } = await stop(f, id);

    expect(body.output).toEqual([
      expect.objectContaining({ type: 'function_call', call_id: 'done' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'done', output: 'Found' }),
      expect.objectContaining({ type: 'message', status: 'incomplete' }),
    ]);
    const [, reply] = await rows();
    const calls = reply.content.filter((part: { type: string }) => part.type === 'tool_call');
    expect(calls).toEqual([
      { type: 'tool_call', tool_call: expect.objectContaining({ id: 'done', output: 'Found' }) },
    ]);
  });

  it('keeps what a finished subagent did', async () => {
    const f = await fixture();
    const id = await start(f, (aggregator) => {
      aggregator.toolCalls.set('asked', { id: 'asked', name: 'subagent', arguments: '{}' });
      aggregator.toolOutputs.set('asked', 'Found');
      bufferSubagentUpdate(
        aggregator.subagents,
        {
          runId: 'run',
          subagentRunId: 'child',
          subagentType: 'agent_child',
          subagentKind: 'agent',
          subagentAgentId: 'agent_child',
          parentToolCallId: 'asked',
          phase: 'start',
          timestamp: '',
        },
        () => undefined,
      );
    });

    const { body } = await stop(f, id);

    expect(JSON.stringify(body)).not.toContain('agent_child');
    const [, reply] = await rows();
    expect(reply.content).toMatchObject([
      { tool_call: { id: 'asked', subagentIdentity: { subagentAgentId: 'agent_child' } } },
    ]);
  });

  it('stays empty when nothing was written', async () => {
    const f = await fixture();
    const prepare = jest.spyOn(storage, 'prepareTerminal');
    const id = await start(f, () => {});

    const { body } = await stop(f, id);

    expect(body).toMatchObject({ status: 'cancelled', output: [] });
    expect(prepare).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    expect(f.announceReply).not.toHaveBeenCalled();
    prepare.mockRestore();
  });

  it('keeps, saves and announces an answer that finished just after the Stop', async () => {
    const f = await fixture();
    const started = Promise.withResolvers<void>();
    f.setGenerate(async (signal) => {
      started.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return 'The whole answer';
    });
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Finish late', background: true, store: true });
    await started.promise;

    const { body } = await stop(f, created.body.id);

    expect(body).toMatchObject({ status: 'cancelled', output: [cut('The whole answer')] });
    expect((await rows())[1]).toMatchObject({ text: 'The whole answer', unfinished: true });
    await announced(f);
  });

  it('still cancels when the output cannot be saved', async () => {
    const f = await fixture();
    const prepare = jest
      .spyOn(storage, 'prepareTerminal')
      .mockRejectedValue(new Error('storage is down'));
    const id = await start(f, (aggregator) => aggregator.addText('Lost'));
    try {
      const cancelled = await stop(f, id);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toMatchObject({ status: 'cancelled', output: [] });
      expect(f.errors).toEqual([
        expect.objectContaining({ message: '[Responses API] Error keeping stopped output' }),
      ]);
      expect(await rows()).toEqual([]);
    } finally {
      prepare.mockRestore();
    }
  });

  describe('when saving the output takes too long', () => {
    async function hang() {
      const f = await fixture();
      f.config.endpoints!.agents!.remoteApi!.background!.stoppedOutputTimeoutMs = 100;
      const release = Promise.withResolvers<void>();
      const late = Promise.withResolvers<void>();
      const save = storage.prepareTerminal.bind(storage);
      const prepare = jest.spyOn(storage, 'prepareTerminal').mockImplementation(async (...args) => {
        await release.promise;
        return save(...args).finally(late.resolve);
      });
      const id = await start(f, (aggregator) => aggregator.addText('Slow'));
      return { f, id, release, late, prepare };
    }

    it('cancels without it once the limit is reached', async () => {
      const { f, id, release, late, prepare } = await hang();
      try {
        const cancelled = await stop(f, id);
        expect(cancelled.status).toBe(200);
        expect(cancelled.body).toMatchObject({ status: 'cancelled', output: [] });
        release.resolve();
        await late.promise;
        expect((await f.readUntil(id, 'cancelled')).body.output).toEqual([]);
        expect(await rows()).toEqual([]);
      } finally {
        release.resolve();
        prepare.mockRestore();
      }
    });

    it('ends with it when it lands while the response is being ended', async () => {
      const { f, id, release, late, prepare } = await hang();
      const end = storage.stageTerminal.bind(storage);
      const stage = jest.spyOn(storage, 'stageTerminal').mockImplementationOnce(async (...args) => {
        release.resolve();
        await late.promise;
        return end(...args);
      });
      try {
        const cancelled = await stop(f, id);
        expect(cancelled.status).toBe(200);
        expect((await f.readUntil(id, 'cancelled')).body.output).toMatchObject([cut('Slow')]);
        expect((await rows()).map((row) => row.text)).toEqual(['Write until Stop', 'Slow']);
      } finally {
        release.resolve();
        stage.mockRestore();
        prepare.mockRestore();
      }
    });
  });

  it('keeps what a run had written that failed, and says why it ended', async () => {
    const f = await fixture();
    f.setGenerate(async (_signal, _context, _execution, aggregator) => {
      aggregator.addText('Half an answer');
      throw new Error('provider failed');
    });
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Fail', background: true, store: true });

    const { body } = await f.readUntil(created.body.id, 'failed');
    expect(body.output).toMatchObject([
      { status: 'incomplete', content: [{ text: 'Half an answer' }] },
    ]);
    const saved = await rows();
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ text: 'Fail', isCreatedByUser: true });
    expect(saved[1]).toMatchObject({
      messageId: created.body.id,
      parentMessageId: saved[0].messageId,
      content: [
        { type: 'text', text: 'Half an answer' },
        { type: 'error', error: body.error.message },
      ],
      finish_reason: 'failed',
    });
    while (!f.announceReply.mock.calls.length) await new Promise((next) => setTimeout(next, 10));
    expect(f.announceReply).toHaveBeenCalledTimes(1);
  });

  const empty = () => new AgentRunBalanceError();
  it.each([
    ['a channel run', 'channel:0123456789abcdef', 'channel_run', empty, 'insufficient_quota'],
    ['a run with an ordinary key', 'channel:0123456789abcdef', undefined, empty, undefined],
    ['another caller’s run', 'caller-key', undefined, empty, undefined],
    [
      'a channel run whose error has no text to read',
      'channel:0123456789abcdef',
      'channel_run',
      () => Object.assign(new Error(), { message: 42 }),
      undefined,
    ],
  ] as const)(
    'stores why %s failed only where a channel words it',
    async (_case, name, kind, thrown, reason) => {
      const f = await fixture();
      const read = db.getAgentApiKeyById;
      if (kind)
        jest.spyOn(db, 'getAgentApiKeyById').mockImplementation(async (keyId, userId) => {
          const key = await read(keyId, userId);
          return key && { ...key, binding: { kind, id: 'channel/run' } };
        });
      f.setGenerate(async () => {
        throw thrown();
      });
      const created = await f.client
        .post('/api/agents/v1/responses')
        .auth(f.credential.key, { type: 'bearer' })
        .set('Idempotency-Key', name)
        .send({ model: 'agent', input: 'Fail', background: true, store: true });

      expect((await f.readUntil(created.body.id, 'failed')).body.reason).toBeUndefined();
      const owner = { userId: String(user._id), tenantId };
      const stored = await scoped(() => storage.read(owner, created.body.id));
      expect(JSON.parse(stored?.responseJSON ?? '{}').reason).toBe(reason);
    },
  );

  const beforePause: OutputItem[] = [
    {
      type: 'message',
      id: 'msg_before',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Before I go on', annotations: [], logprobs: [] }],
    },
    {
      type: 'function_call',
      id: 'fc_open',
      call_id: 'open',
      name: 'ask_user_question',
      arguments: '{}',
      status: 'completed',
    },
  ];

  it('keeps what a run had written before it paused for its owner', async () => {
    const f = await fixture();
    const { id } = await ownerPause(f.credential.id, undefined, beforePause, true);
    const paused = await rows();
    expect(paused[1]).toMatchObject({ messageId: id, finish_reason: 'in_progress' });

    const { body } = await stop(f, id);

    expect(body).toMatchObject({
      status: 'cancelled',
      output: [{ id: 'msg_before', status: 'completed', content: [{ text: 'Before I go on' }] }],
    });
    expect(body.output).toHaveLength(1);
    const saved = await rows();
    expect(saved).toHaveLength(2);
    expect(saved[0]).toEqual(paused[0]);
    expect(saved[1]).toMatchObject({
      messageId: id,
      parentMessageId: paused[1].parentMessageId,
      content: [{ type: 'text', text: 'Before I go on' }],
      unfinished: true,
      finish_reason: 'cancelled',
    });
    expect(saved[1].content).toHaveLength(1);
  });

  it('keeps what a run had written before it paused, if its process dies after it went on', async () => {
    const f = await fixture();
    const { id, owner } = await ownerPause(f.credential.id, undefined, beforePause, true);
    await GenerationJobManager.getJobStore().updateJob(id, {
      status: 'running',
      providerDrained: true,
    });

    await scoped(() => f.host.failResponse(owner, id));

    const { body } = await f.client
      .get(`/api/agents/v1/responses/${id}`)
      .auth(f.credential.key, { type: 'bearer' })
      .expect(200);
    expect(body).toMatchObject({
      status: 'failed',
      output: [{ content: [{ text: 'Before I go on' }] }],
    });
    const saved = await rows();
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({
      messageId: id,
      content: [
        { type: 'text', text: 'Before I go on' },
        { type: 'error', error: body.error.message },
      ],
      finish_reason: 'failed',
    });
  });

  it.each([
    ['ends', 'failed', 'review_expired'],
    ['can be stopped', 'cancelled', undefined],
  ] as const)('a pause %s after its deadline, with its job gone', async (_what, status, code) => {
    const f = await fixture();
    const { id, action } = await ownerPause(f.credential.id, undefined, beforePause, true);
    const get = () =>
      f.client
        .get(`/api/agents/v1/responses/${id}`)
        .auth(f.credential.key, { type: 'bearer' })
        .expect(200);
    const recover = f.host.sourceDispatchers.get('responses')!.recoverPending!;
    const clock = jest.spyOn(Date, 'now');
    try {
      expect((await get()).body).toMatchObject({ required_action: { kind: 'question' } });
      clock.mockReturnValue(action.expiresAt!);
      const { createdAt } = (await GenerationJobManager.getJob(id))!;
      await GenerationJobManager.expireApproval(id, action.actionId, createdAt);
      await jobStore.deleteJob(id, createdAt);

      if (status === 'cancelled') await stop(f, id);
      else await runAsSystem(() => recover(25, { found: false }));

      const { body } = await get();
      expect(body.status).toBe(status);
      expect(body.error?.code).toBe(code);
      expect(body.required_action).toBeUndefined();
      expect(body.recovery).toBeUndefined();
      expect(body.output).toMatchObject([{ content: [{ text: 'Before I go on' }] }]);
      expect((await rows())[1]).toMatchObject({
        messageId: id,
        content: [
          { type: 'text', text: 'Before I go on' },
          ...(code ? [{ type: 'error', error: body.error.message }] : []),
        ],
        finish_reason: status,
      });
      expect(f.errors).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

it('lets only the browser owner stop the exact response after provider settlement', async () => {
  GenerationJobManager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
  });
  const f = await fixture();
  let started!: () => void;
  const providerStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const drained = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.setGenerate(async (signal) => {
    started();
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await drained;
    throw new Error('cancelled');
  });
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Owner Stop', background: true, store: true });
  await providerStarted;
  const id = created.body.id;
  const exact = await GenerationJobManager.getJob(id);
  let settled = false;
  const stopping = f.client
    .post(`/api/agents/responses/${id}/cancel`)
    .send({})
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect((await scoped(() => storage.read({ userId: user.id, tenantId }, id)))?.status).toBe(
      'in_progress',
    );
    expect(await GenerationJobManager.getJob(id)).toMatchObject({
      createdAt: exact!.createdAt,
      metadata: {
        providerExecutionId: exact!.metadata.providerExecutionId,
        providerDrained: false,
      },
    });
  } finally {
    release();
  }
  const stopped = await stopping;
  expect(stopped.status).toBe(200);
  expect(stopped.headers['cache-control']).toBe('no-store');
  expect(stopped.body).toMatchObject({ id, status: 'cancelled' });
  expect(await GenerationJobManager.getJob(id)).toBeUndefined();
  expect(f.inputs).toHaveLength(1);
  await f.client.post(`/api/agents/responses/${id}/cancel`).send({}).expect(200);
});

it('denies browser cancellation for foreign owners, tenants, execution credentials, disabled policy and revoked source', async () => {
  const f = await fixture();
  const { id, owner } = await ownerPause(f.credential.id);
  const path = `/api/agents/responses/${id}/cancel`;
  for (const other of [
    new mongoose.models.User({ ...user.toObject(), _id: new mongoose.Types.ObjectId() }),
    new mongoose.models.User({ ...user.toObject(), tenantId: 'another-tenant' }),
  ]) {
    f.setBrowserUser(other);
    await f.client.post(path).send({}).expect(404);
  }
  f.setBrowserUser(undefined);
  await f.client.post(path).send({}).expect(401);
  f.setBrowserUser(user);
  for (const mode of ['trigger', 'key'] as const) {
    f.setBrowserMode(mode);
    await f.client.post(path).send({}).expect(401);
  }
  f.setBrowserMode('owner');
  f.config.endpoints!.agents!.remoteApi!.background!.enabled = false;
  await f.client.post(path).send({}).expect(404);
  f.config.endpoints!.agents!.remoteApi!.background!.enabled = true;
  await scoped(() => db.deleteAgentApiKey(f.credential.id, user._id));
  await f.client.post(path).send({}).expect(404);
  expect((await scoped(() => storage.read(owner, id)))?.cancellationRequestedAt).toBeUndefined();
  expect((await GenerationJobManager.getJob(id))?.status).toBe('requires_action');
  expect(f.inputs).toEqual([]);
});

it('does not let a new valid key resurrect an original revoked credential grant', async () => {
  const f = await fixture();
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Hello', background: true, store: true });
  await f.readUntil(created.body.id, 'completed');
  const replacement = await scoped(async () =>
    db.createAgentApiKey({ userId: user._id, name: 'replacement-test' }),
  );
  await scoped(async () => db.deleteAgentApiKey(f.credential.id, String(user._id)));
  const result = await f.client
    .get(`/api/agents/v1/responses/${created.body.id}`)
    .auth(replacement.key, { type: 'bearer' });
  expect(result.status).toBe(404);
  expect(result.body.error.code).toBe('response_not_found');
  expect(f.ordinaryRetrievals).toEqual([]);
});

it('preserves ordinary synchronous Responses and defaults background execution off when disabled', async () => {
  const f = await fixture();
  f.config.endpoints!.agents!.remoteApi!.background!.enabled = false;
  const ordinary = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Ordinary request' });
  expect(ordinary.status).toBe(200);
  expect(ordinary.body.status).toBe('completed');
  const denied = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Background request', background: true, store: true });
  expect(denied.status).toBe(403);
  expect(f.inputs).toHaveLength(1);
});

/**
 * Two servers that share only the database: `ran` executes the run, `other` is the one that is
 * left after it, or a second one beside it. The host under test acts as both.
 */
function servers() {
  const open = () => {
    const presence = createProcessPresence({
      publicationFloor: () => GenerationJobManager.publicationFloor(),
      renewProcessPresence: db.renewProcessPresence,
      hasLiveProcess: db.hasLiveProcess,
      isProcessGone: db.isProcessGone,
      listGoneProcesses: db.listGoneProcesses,
      removeGoneProcess: db.removeGoneProcess,
      onError: () => {},
      ttlMs: 1500,
      beatMs: 50,
    });
    cleanup.push(async () => presence.stop());
    return presence;
  };
  const ran = open();
  const other = open();
  return {
    ran,
    other,
    open,
    presence: {
      id: ran.id,
      isGone: other.isGone,
      canRecover: other.canRecover,
      onGone: other.onGone,
      start: () => {
        ran.start();
        other.start();
      },
    },
  };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server dies: it stops renewing, and its jobs are gone with its memory. */
async function kill(server: ReturnType<typeof servers>['ran'], responseId: string) {
  server.stop();
  await GenerationJobManager.getJobStore().deleteJob(responseId);
}

it('names a server for a run only once the record of that server is stored', async () => {
  let down = true;
  const presence = createProcessPresence({
    hasLiveProcess: db.hasLiveProcess,
    renewProcessPresence: async (processId, ttlMs) => {
      if (down) throw new Error('The database is away');
      return db.renewProcessPresence(processId, ttlMs);
    },
    isProcessGone: db.isProcessGone,
    listGoneProcesses: db.listGoneProcesses,
    removeGoneProcess: db.removeGoneProcess,
    onError: () => {},
  });
  cleanup.push(async () => presence.stop());
  expect(await presence.id()).toBeUndefined();
  down = false;
  const id = (await presence.id())!;
  // A grace into the future matches any stored row, however fresh.
  expect(await db.isProcessGone(id, -3_600_000)).toBe(true);
});

it('renews a record that has run out before a new run names it', async () => {
  const renewals: Array<Promise<boolean>> = [];
  const presence = createProcessPresence({
    renewProcessPresence: (...args) => {
      const renewal = db.renewProcessPresence(...args);
      renewals.push(renewal);
      return renewal;
    },
    hasLiveProcess: db.hasLiveProcess,
    isProcessGone: db.isProcessGone,
    listGoneProcesses: db.listGoneProcesses,
    removeGoneProcess: db.removeGoneProcess,
    onError: () => {},
    // No beat of its own comes in time, as after an outage.
    beatMs: 60_000,
  });
  cleanup.push(async () => presence.stop());
  const id = (await presence.id())!;
  // The first call also starts the beats, whose own renewal may still be on its way.
  await Promise.all(renewals);
  // Two hours pass at once, for the server and for its record.
  const later = performance.now() + 7_200_000;
  jest.spyOn(performance, 'now').mockReturnValue(later);
  await mongoose.models.ProcessPresence.updateOne(
    { _id: id },
    { expiresAt: new Date(Date.now() - 7_200_000) },
  );
  expect(await db.isProcessGone(id, 0)).toBe(true);

  expect(await presence.id()).toBe(id);

  expect(await db.isProcessGone(id, 0)).toBe(false);
});

it('ends nothing that a gone server left while it drains its own runs', async () => {
  let draining = true;
  const ended: string[] = [];
  const presence = createProcessPresence({
    renewProcessPresence: db.renewProcessPresence,
    hasLiveProcess: db.hasLiveProcess,
    isProcessGone: db.isProcessGone,
    listGoneProcesses: db.listGoneProcesses,
    removeGoneProcess: db.removeGoneProcess,
    onError: () => {},
    isDraining: () => draining,
    publicationFloor: () => new Date(),
    ttlMs: 500,
    beatMs: 50,
  });
  cleanup.push(async () => presence.stop());
  presence.onGone(async (processId) => {
    ended.push(processId);
    return false;
  });
  await db.renewProcessPresence('left-while-draining', -3_600_000);
  const preparedAt = new Date();
  const id = (await presence.id())!;
  await settle(900);
  expect(ended).not.toContain('left-while-draining');
  expect(await db.hasLiveProcess({ id, preparedAt }, 0)).toBe(true);

  draining = false;

  while (!ended.includes('left-while-draining')) await settle(50);
});

it('does not call a server gone when the database failed while it was asked', async () => {
  let away = false;
  let failing = false;
  const presence = createProcessPresence({
    hasLiveProcess: db.hasLiveProcess,
    renewProcessPresence: async (processId, ttlMs) => {
      if (away) throw new Error('The database is away');
      return db.renewProcessPresence(processId, ttlMs);
    },
    isProcessGone: async () => {
      if (failing) {
        away = true;
        await settle(200);
        away = false;
      }
      return true;
    },
    listGoneProcesses: db.listGoneProcesses,
    removeGoneProcess: db.removeGoneProcess,
    onError: () => {},
    ttlMs: 500,
    beatMs: 50,
  });
  cleanup.push(async () => presence.stop());
  presence.start();
  while (!(await presence.isGone('another'))) await settle(50);
  failing = true;
  expect(await presence.isGone('another')).toBe(false);
});

it('ends a background response once its server is gone, and never while it lives', async () => {
  const { ran, open, presence } = servers();
  const f = await fixture(undefined, undefined, '127.0.0.1', undefined, undefined, presence);
  let finish!: (text: string) => void;
  f.setGenerate(() => new Promise<string>((resolve) => (finish = resolve)));
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Long work', background: true, store: true })
    .expect(202);
  const id = created.body.id as string;
  const read = () =>
    f.client.get(`/api/agents/v1/responses/${id}`).auth(f.credential.key, { type: 'bearer' });

  // Well past a lease: the second server has looked, and the run's server still renews.
  await settle(3500);
  expect((await read()).body.status).toBe('in_progress');

  const runner = (await ran.id())!;
  expect(await presence.canRecover()).toBe(false);
  expect(await presence.canRecover(undefined, new Date(0))).toBe(true);
  expect(await presence.canRecover(runner)).toBe(false);
  await kill(ran, id);
  // A server that just started has not watched long enough to say so.
  expect(await open().isGone(runner)).toBe(false);
  // The second server judges after a lease, and after one more if a renewal of its own was late.
  while ((await read()).body.status === 'in_progress') await settle(50);
  const lost = await f.readUntil(id, 'failed');
  expect(lost.body.error).toMatchObject({
    code: 'execution_failed',
    message: 'The server stopped before the Agent finished this request.',
  });
  // Its record goes last, after what it left. A grace into the future matches any stored row.
  while (await db.isProcessGone(runner, -3_600_000)) await settle(50);
  expect(await presence.canRecover(runner)).toBe(true);
  finish('Nobody is left to hear this');
}, 30_000);

it.each([
  { proof: 'retained', stop: 'none', status: 'completed', personal: false },
  { proof: 'expired', stop: 'none', status: 'completed', personal: false },
  { proof: 'expired', stop: 'recorded', status: 'cancelled', personal: false },
  { proof: 'expired', stop: 'late', status: 'completed', personal: false },
  { proof: 'running', stop: 'late', status: 'completed', personal: false },
  { proof: 'expired', stop: 'none', status: 'completed', personal: true },
])(
  'recovers after the worker stops with Redis proof $proof, Stop $stop and personal key $personal',
  async ({ proof, stop, status, personal }) => {
    let alive = true;
    const presence = {
      id: async () => (alive ? 'worker' : 'survivor'),
      canRecover: async () => !alive,
      isGone: async () => !alive,
      start: () => {},
      onGone: () => {},
    };
    let getOwnerText: BackgroundResponsesHostDependencies['getOwnerText'];
    if (personal) {
      const previousKey = process.env.CREDS_KEY;
      process.env.CREDS_KEY = sharedKey;
      cleanup.push(async () => {
        if (previousKey === undefined) delete process.env.CREDS_KEY;
        else process.env.CREDS_KEY = previousKey;
      });
      const own = await createUserTextKeys({ store: db, getKey: () => sharedKey }).ensure(
        String(user._id),
      );
      const reader = createOwnerTextFactory('responses', db);
      const cipher = createUserTextCipher(derivePurposeKey(own, 'responses'));
      getOwnerText = (userId) => {
        const text = reader(userId);
        return (
          text && {
            seal: (value, binding) => cipher.seal(value, binding('v2')),
            unlock: (sealed) => text.unlock(sealed),
          }
        );
      };
    }
    const f = await fixture(
      undefined,
      undefined,
      '127.0.0.1',
      undefined,
      undefined,
      presence,
      getOwnerText,
    );
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.holdAfterSettle(() => {
      reached.resolve();
      return release.promise;
    });
    const secretData = 'c2VjcmV0LXBheWxvYWQ=';
    const input = personal
      ? [
          {
            role: 'user',
            content: [
              {
                type: 'input_file',
                filename: 'secret.txt',
                file_data: `data:text/plain;base64,${secretData}`,
              },
            ],
          },
        ]
      : 'Short work';
    const result = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input, background: true, store: true })
      .expect(202);
    const responseId = result.body.id as string;
    try {
      await reached.promise;
      if (personal) {
        const prepared = await mongoose.models.StoredResponse.collection.findOne({ responseId });
        expect(JSON.parse(prepared!.requestJSON).input.sealedFileInput).toMatch(/^v2:/);
        expect(JSON.stringify(prepared)).not.toMatch(
          /c2VjcmV0LXBheWxvYWQ|secret-payload|file_data|secret\.txt/,
        );
      }
      const redis = jest.spyOn(GenerationJobManager, 'isRedis', 'get').mockReturnValue(true);
      cleanup.push(async () => redis.mockRestore());
      if (proof === 'expired') await jobStore.deleteJob(responseId);
      if (stop === 'recorded')
        await scoped(() =>
          storage.requestCancellation(
            { userId: String(user._id), tenantId },
            responseId,
            Date.now(),
          ),
        );
      await mongoose.models.StoredResponse.collection.updateOne(
        { responseId },
        { $set: { updatedAt: new Date(Date.now() - 90_000) } },
      );
      const recover = f.host.sourceDispatchers.get('responses')!.recoverPending!;
      await runAsSystem(() => recover(25, { found: false }));
      const read = () =>
        scoped(() => storage.read({ userId: String(user._id), tenantId }, responseId));
      expect((await read())?.status).toBe('materializing');
      // A new Stop after the job disappeared must not change what a later sweep publishes.
      if (stop === 'late' && proof === 'expired')
        await scoped(() =>
          f.host.cancelResponse({ userId: String(user._id), tenantId }, responseId),
        );
      alive = false;
      if (proof === 'running') {
        // The worker died before recording its drain. Redis has not fenced the job yet.
        await jobStore.updateJob(responseId, { status: 'running', providerDrained: false });
        await scoped(() =>
          f.host.cancelResponse({ userId: String(user._id), tenantId }, responseId),
        );
        expect((await read())?.cancellationRequestedAt).toBeUndefined();
        await jobStore.deleteJob(responseId);
      }
      await Promise.all([1, 2].map(() => runAsSystem(() => recover(25, { found: false }))));
      const saved = await read();
      expect(saved?.status).toBe(status);
      const messages = await scoped(() =>
        db.getMessages({ user: String(user._id), conversationId: saved!.conversationId }),
      );
      expect(messages.map(({ text }) => text)).toEqual([
        personal ? JSON.stringify([{ type: 'text', text: '[File: secret.txt]' }]) : 'Short work',
        '# Real Responses lifecycle',
      ]);
      expect(messages[1].parentMessageId).toBe(messages[0].messageId);
      if (personal) {
        const stored = await mongoose.models.StoredResponse.collection.findOne({ responseId });
        expect(JSON.parse(stored!.requestJSON).input.sealedFileInput).toMatch(/^v2:/);
        expect(JSON.stringify(stored)).not.toMatch(
          /c2VjcmV0LXBheWxvYWQ|secret-payload|file_data|secret\.txt/,
        );
        const storedMessages = await mongoose.models.Message.collection
          .find({ conversationId: saved!.conversationId })
          .toArray();
        expect(JSON.stringify(storedMessages)).not.toMatch(
          /c2VjcmV0LXBheWxvYWQ|secret-payload|file_data/,
        );
      }
    } finally {
      release.resolve();
    }
  },
  30_000,
);

it('publishes the whole answer that a server had prepared before it died', async () => {
  const { ran, presence } = servers();
  const f = await fixture(undefined, undefined, '127.0.0.1', undefined, undefined, presence);
  let prepared!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (prepared = resolve));
  f.holdAfterSettle(() => {
    prepared();
    return new Promise<void>((resolve) => (release = resolve));
  });
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Short work', background: true, store: true })
    .expect(202);
  const id = created.body.id as string;
  await reached;
  await kill(ran, id);
  let response = created;
  for (let attempt = 0; attempt < 100 && response.body.status !== 'completed'; attempt++) {
    await settle(100);
    response = await f.client
      .get(`/api/agents/v1/responses/${id}`)
      .auth(f.credential.key, { type: 'bearer' });
  }
  expect(response.body).toMatchObject({ status: 'completed' });
  expect(response.body.output[0].content[0].text).toBe('# Real Responses lifecycle');
  release();
}, 30_000);

async function reserveUnstarted(credentialId: string, conversationId = 'delayed-conversation') {
  const result = await scoped(() =>
    storage.reserve({
      userId: String(user._id),
      tenantId,
      sourceKeyId: credentialId,
      responseId: 'resp_delayed_worker',
      requestKey: 'delayed-worker',
      fingerprint: 'request',
      agentId: 'agent',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: 'Delayed delivery',
        background: true,
        store: true,
      }),
      conversationId,
      parentMessageId: 'root',
    }),
  );
  if (!result.ok) throw new Error('Reservation failed');
  return result.record;
}

it('loads the journal once per poll and uses ordinary retrieval only for absent readable records', async () => {
  const f = await fixture();
  const record = await reserveUnstarted(f.credential.id);
  const read = jest.spyOn(storage, 'read');
  try {
    await f.client
      .get(`/api/agents/v1/responses/${record.responseId}`)
      .auth(f.credential.key, { type: 'bearer' })
      .expect(200);
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.ordinaryRetrievals).toEqual([]);
    read.mockClear();
    const ordinary = await f.client
      .get('/api/agents/v1/responses/resp_ordinary_fixture')
      .auth(f.credential.key, { type: 'bearer' })
      .expect(404);
    expect(ordinary.body.error.code).toBe('ordinary_response_not_found');
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.ordinaryRetrievals).toEqual(['resp_ordinary_fixture']);
  } finally {
    read.mockRestore();
  }
});

it('keeps journal outages out of the ordinary fallback and returns a safe retryable error', async () => {
  const f = await fixture();
  const read = jest
    .spyOn(storage, 'read')
    .mockRejectedValueOnce(new Error('private journal query'));
  try {
    const result = await f.client
      .get('/api/agents/v1/responses/resp_unavailable')
      .auth(f.credential.key, { type: 'bearer' })
      .expect(503);
    expect(result.body.error.code).toBe('response_service_unavailable');
    expect(JSON.stringify(result.body)).not.toContain('private journal query');
    expect(read).toHaveBeenCalledTimes(1);
    expect(f.ordinaryRetrievals).toEqual([]);
  } finally {
    read.mockRestore();
  }
});

it('cancels an unstarted response durably and prevents a delayed worker from starting the provider', async () => {
  const f = await fixture();
  const record = await reserveUnstarted(f.credential.id);
  await expect(scoped(() => f.host.retireResponse(record, record.responseId))).resolves.toBe(
    'stopped',
  );
  const retired = await f.client
    .get(`/api/agents/v1/responses/${record.responseId}`)
    .auth(f.credential.key, { type: 'bearer' });
  expect(retired.body.status).toBe('cancelled');
  const delayed = await f.client
    .post('/api/agents/v1/responses')
    .set('x-lc-response-worker', '1')
    .auth(mintBackgroundResponseWorkerToken(record, 'isolated-background-host-secret'), {
      type: 'bearer',
    })
    .send({});
  expect(delayed.status).toBe(409);
  expect(f.inputs).toHaveLength(0);
  expect((await scoped(() => storage.read(record, record.responseId)))?.status).toBe('cancelled');
});

it('does not turn a missing admitted job into a fabricated stop confirmation', async () => {
  const f = await fixture();
  const record = await reserveUnstarted(f.credential.id);
  await scoped(() =>
    storage.publish(record, record.responseId, record.revision, {
      status: 'in_progress',
      responseJSON: JSON.stringify({}),
      generationCreatedAt: 1234,
    }),
  );
  await expect(scoped(() => f.host.retireResponse(record, record.responseId))).resolves.toBe(
    'pending',
  );
  expect((await scoped(() => storage.read(record, record.responseId)))?.status).toBe('in_progress');
});

it('denies an idempotent POST replay through a replacement key after the original key is revoked', async () => {
  const f = await fixture();
  const body = { model: 'agent', input: 'Original credential output', background: true };
  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .set('Idempotency-Key', 'original-source')
    .send(body)
    .expect(202);
  await f.readUntil(created.body.id, 'completed');
  const replacement = await scoped(() =>
    db.createAgentApiKey({ userId: user._id, name: 'replacement' }),
  );
  await scoped(() => db.deleteAgentApiKey(f.credential.id, String(user._id)));
  const replay = await f.client
    .post('/api/agents/v1/responses')
    .auth(replacement.key, { type: 'bearer' })
    .set('Idempotency-Key', 'original-source')
    .send(body)
    .expect(403);
  expect(JSON.stringify(replay.body)).not.toContain('# Real Responses lifecycle');
  expect(f.inputs).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

it('reports a deterministic envelope depth error as a safe invalid request', async () => {
  const f = await fixture();
  let nested: Record<string, unknown> = {};
  for (let depth = 0; depth < 70; depth++) nested = { nested };
  const result = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({
      model: 'agent',
      input: 'Sensitive submitted input',
      background: true,
      metadata: nested,
    })
    .expect(400);
  expect(JSON.stringify(result.body)).not.toContain('Sensitive submitted input');
  expect(f.inputs).toEqual([]);
  expect(f.errors).toEqual([]);
});

it('preserves the native recovery marker when a retained paused execution is unavailable', async () => {
  const f = await fixture();
  const { owner, id } = await ownerPause(f.credential.id);
  const job = await GenerationJobManager.getJob(id);
  expect(job).toBeDefined();
  expect(await jobStore.deleteJob(id, job!.createdAt)).toBe(true);
  const view = await scoped(() => f.host.readInteractiveReview(owner, id));
  expect(view).toMatchObject({
    responseId: id,
    recovery: 'execution_state_unavailable',
    oauth: [],
  });
});

const concreteInterface = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;
if (concreteInterface) {
  it('executes through the capable listener bound only to a concrete interface', async () => {
    const f = await fixture(undefined, undefined, concreteInterface);
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Concrete listener', background: true })
      .expect(202);
    expect((await f.readUntil(created.body.id, 'completed')).body.output[0].content[0].text).toBe(
      '# Real Responses lifecycle',
    );
    expect(f.errors).toEqual([]);
  });
} else {
  it.skip('requires a concrete network interface for listener integration', () => {
    expect(concreteInterface).toBeDefined();
  });
}

it.each([undefined, null, ''])(
  'executes a trusted legacy tenantless owner with tenant %s',
  async (legacyTenant) => {
    tenantId = undefined;
    user = await runAsSystem(() =>
      mongoose.models.User.create({
        email: 'tenantless-response-host@example.test',
        role: 'USER',
        provider: 'local',
        tenantId: legacyTenant,
      }),
    );
    const f = await fixture();
    const created = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'Legacy tenantless owner', background: true })
      .expect(202);
    expect((await f.readUntil(created.body.id, 'completed')).body.output[0].content[0].text).toBe(
      '# Real Responses lifecycle',
    );
    expect(f.errors).toEqual([]);
  },
);

it.each(['unbound', 'queue-starting'] as const)(
  'rejects %s admission before reserving work and accepts after startup',
  async (phase) => {
    const body = { model: 'agent', input: 'startup request', background: true, store: true };
    const f = await fixture(undefined, undefined, '127.0.0.1', async (current, client, key) => {
      if (current !== phase) return;
      await client
        .post('/api/agents/v1/responses')
        .auth(key, { type: 'bearer' })
        .set('Idempotency-Key', 'startup-key')
        .send(body)
        .expect(503);
      await scoped(async () => {
        expect(await mongoose.models.StoredResponse.countDocuments({})).toBe(0);
        expect(await mongoose.models.AgentTriggerDelivery.countDocuments({})).toBe(0);
      });
    });
    const accepted = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .set('Idempotency-Key', 'startup-key')
      .send(body)
      .expect(202);
    await f.readUntil(accepted.body.id, 'completed');
    expect(f.inputs).toHaveLength(1);
    await f.stopQueue();
    await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .set('Idempotency-Key', 'after-stop')
      .send(body)
      .expect(503);
    expect(await scoped(() => mongoose.models.StoredResponse.countDocuments({}))).toBe(1);
    await f.client
      .get('/api/agents/v1/responses/' + accepted.body.id)
      .auth(f.credential.key, { type: 'bearer' })
      .expect(200);
  },
);

it('keeps owner reads available but denies interactive admission before queue readiness', async () => {
  const enqueue = jest.fn(async () => {});
  const validate = jest.fn(async () => true);
  const f = await fixture({ validate, enqueue });
  const { id, action, owner } = await ownerPause(f.credential.id);
  await f.stopQueue();
  const path = `/api/agents/responses/${id}/review`;
  const view = await f.client.get(path).expect(200);
  expect(view.body.pendingAction.actionId).toBe(action.actionId);
  expect(view.body.canSubmitDecision).toBe(false);
  const input = { actionId: action.actionId, answer: 'staging' };
  await f.client.post(path).send(input).expect(503);
  expect(await scoped(() => f.host.submitInteractiveReview(owner, id, input))).toMatchObject({
    ok: false,
    status: 503,
  });
  expect((await scoped(() => storage.read(owner, id)))?.resume).toBeUndefined();
  expect(validate).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

it.each(['shutdown', 'before-attach'] as const)(
  'recovers %s handoff without client replay or an Idempotency-Key',
  async (failure) => {
    const first = await fixture();
    if (failure === 'shutdown')
      first.setBeforeReservation(async () => {
        first.setBeforeReservation();
        await first.stopQueue();
      });
    const attach =
      failure === 'before-attach'
        ? jest.spyOn(storage, 'attachDelivery').mockRejectedValueOnce(new Error('lost attachment'))
        : undefined;
    const accepted = await first.client
      .post('/api/agents/v1/responses')
      .auth(first.credential.key, { type: 'bearer' })
      .send({ model: 'agent', input: 'durable shutdown request', background: true, store: true })
      .expect(202);
    const originalId = accepted.body.id;
    expect(await scoped(() => mongoose.models.AgentTriggerDelivery.countDocuments({}))).toBe(0);
    expect(
      await scoped(() => storage.read({ userId: String(user._id), tenantId }, originalId)),
    ).toMatchObject({
      dispatchOutbox: {
        kind: 'create',
        id: originalId,
        state: failure === 'before-attach' ? 'reserved' : 'pending',
      },
    });
    attach?.mockRestore();
    await first.stopQueue();
    const restarted = await fixture();
    await first.readUntil(originalId, 'completed');
    expect(first.inputs).toHaveLength(0);
    expect(restarted.inputs).toHaveLength(1);
    expect(await runAsSystem(() => mongoose.models.StoredResponse.countDocuments({}))).toBe(1);
    expect(await runAsSystem(() => mongoose.models.AgentTriggerDelivery.countDocuments({}))).toBe(
      1,
    );
  },
);

it('recovers a lost source acknowledgement after queue commit without another execution', async () => {
  const f = await fixture();
  const acknowledgement = jest
    .spyOn(storage, 'settleDispatch')
    .mockRejectedValueOnce(new Error('private acknowledgement unavailable'));
  const accepted = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'queue receipt race', background: true, store: true })
    .expect(202);
  acknowledgement.mockRestore();
  await runAsSystem(() =>
    f.host.sourceDispatchers.get('responses')!.recoverPending!(25, { found: false }),
  );
  await f.readUntil(accepted.body.id, 'completed');
  expect(f.inputs).toHaveLength(1);
  expect(await runAsSystem(() => mongoose.models.StoredResponse.countDocuments({}))).toBe(1);
  expect(await runAsSystem(() => mongoose.models.AgentTriggerDelivery.countDocuments({}))).toBe(1);
  expect(JSON.stringify(accepted.body)).not.toContain('private acknowledgement');
});

describe('run concurrency for background responses', () => {
  let slots: RunSlots;

  /** Slots the test user holds now, read by taking and returning one more. */
  async function held(): Promise<number> {
    const owner = String(user._id);
    const probe = await slots.acquire(owner, 'probe', 'probe', 1000, 60_000);
    await slots.release(owner, 'probe', 'probe');
    return probe.held - 1;
  }

  async function heldBecomes(count: number): Promise<void> {
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await held()) === count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`run slots never reached ${count}; holding ${await held()}`);
  }

  /** With `parkWorkers`, every worker is refused a slot, so its response stays queued. */
  async function limited({ parkWorkers = false } = {}) {
    slots = createRunSlots();
    const store = slots;
    const gated: RunSlots = {
      ...store,
      acquire: async (owner, id, holder, max, leaseMs) =>
        parkWorkers && id.startsWith('resp_')
          ? { ok: false, held: max }
          : store.acquire(owner, id, holder, max, leaseMs),
    };
    const errors: unknown[] = [];
    const f = await fixture(
      undefined,
      undefined,
      undefined,
      undefined,
      createAgentRunConcurrency({ slots: gated, max: '1', onError: (error) => errors.push(error) }),
    );
    const create = (input: string) =>
      f.client
        .post('/api/agents/v1/responses')
        .auth(f.credential.key, { type: 'bearer' })
        .send({ model: 'agent', input, background: true, store: true });
    return { f, create, errors };
  }

  it('holds one slot from admission through the worker run and frees it when the run completes', async () => {
    const { f, create, errors } = await limited();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.setGenerate(async () => {
      await finished;
      return '# Finished after a while';
    });

    const created = await create('long work');
    expect(created.status).toBe(202);
    await f.readUntil(created.body.id, 'in_progress');
    expect(await held()).toBe(1);
    const refused = await create('second run');
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('5');
    expect(refused.body.error).toMatchObject({
      type: 'rate_limit_error',
      code: 'concurrent_runs_exceeded',
    });

    finish();
    await f.readUntil(created.body.id, 'completed');
    await heldBecomes(0);
    expect(await held()).toBe(0);
    const next = await create('third run');
    expect(next.status).toBe(202);
    await f.readUntil(next.body.id, 'completed');
    await heldBecomes(0);
    expect(await held()).toBe(0);
    expect(f.inputs).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it('frees the slot of a running background response that is cancelled', async () => {
    const { f, create } = await limited();
    f.setGenerate(
      async (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        }),
    );
    const created = await create('Wait for Stop');
    await f.readUntil(created.body.id, 'in_progress');

    await f.client
      .post(`/api/agents/v1/responses/${created.body.id}/cancel`)
      .auth(f.credential.key, { type: 'bearer' })
      .send({})
      .expect(200);

    await f.readUntil(created.body.id, 'cancelled');
    await heldBecomes(0);
    expect(await held()).toBe(0);
  });

  it('frees the slot of a response whose worker is refused', async () => {
    const { f, create } = await limited();
    f.setWorkerGate((_req, res) => {
      res.status(403).json({ error: { code: 'refused' } });
    });
    const created = await create('refused work');
    expect(created.status).toBe(202);

    await f.readUntil(created.body.id, 'failed');

    await heldBecomes(0);
    expect(await held()).toBe(0);
    expect(f.inputs).toHaveLength(0);
  });

  it('frees the slot of a response cancelled straight after admission', async () => {
    const { f, create } = await limited();
    const created = await create('cancel me at once');
    expect(created.status).toBe(202);

    const cancelled = await f.client
      .post(`/api/agents/v1/responses/${created.body.id}/cancel`)
      .auth(f.credential.key, { type: 'bearer' })
      .send({});

    expect(cancelled.status).toBe(200);
    await f.readUntil(created.body.id, 'cancelled');
    await heldBecomes(0);
    expect(await held()).toBe(0);
  });

  it.each([
    [
      'the owner cancels it in the browser',
      async (f: Awaited<ReturnType<typeof fixture>>, id: string) => {
        await f.client.post(`/api/agents/responses/${id}/cancel`).send({}).expect(200);
      },
    ],
    [
      'a channel member stops it',
      async (f: Awaited<ReturnType<typeof fixture>>, id: string) => {
        const stopped = await f.host.cancelResponse({ userId: user.id, tenantId }, id);
        expect(stopped).toMatchObject({ ok: true, response: { status: 'cancelled' } });
      },
    ],
  ])('frees the slot of a queued response when %s', async (_case, cancel) => {
    const { f, create } = await limited({ parkWorkers: true });
    const created = await create('never picked up');
    expect(created.status).toBe(202);
    expect(await held()).toBe(1);

    await cancel(f, created.body.id);

    await f.readUntil(created.body.id, 'cancelled');
    expect(await held()).toBe(0);
    expect(f.inputs).toHaveLength(0);
  });

  it('does not give a replayed paused response a slot it gave up', async () => {
    const { f, create } = await limited();
    const body = { model: 'agent', input: 'Question', background: true, store: true };
    const { id } = await ownerPause(f.credential.id, { key: 'paused-replay', body });
    expect(await held()).toBe(0);

    const replay = await f.client
      .post('/api/agents/v1/responses')
      .auth(f.credential.key, { type: 'bearer' })
      .set('Idempotency-Key', 'paused-replay')
      .send(body);

    expect(replay.status).toBe(202);
    expect(replay.body).toMatchObject({ id, status: 'in_progress' });
    await heldBecomes(0);
    expect(await held()).toBe(0);
    const next = await create('a new run');
    expect(next.status).toBe(202);
    await f.readUntil(next.body.id, 'completed');
  });
});

it('fails a background response whose worker finds the owner out of balance, with insufficient_quota', async () => {
  const f = await fixture();
  const balance = createAgentRunBalance({
    getMultiplier: db.getMultiplier,
    reserveBalance: db.reserveBalance,
    renewBalanceReservation: db.renewBalanceReservation,
    takeBalanceReservation: db.takeBalanceReservation,
    releaseBalanceReservation: db.releaseBalanceReservation,
    logViolation: async () => undefined,
  });
  let modelCalled = false;
  f.setGenerate(async () => {
    await balance.admit({
      req: {},
      res: {},
      user: String(user._id),
      appConfig: { balance: { enabled: true } },
      agent: { model: 'gpt-4o-mini' },
      prompt: 'Spend credits I do not have',
    });
    modelCalled = true;
    return '# Should not run';
  });

  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Spend credits I do not have', background: true, store: true })
    .expect(202);
  const failed = await f.readUntil(created.body.id, 'failed');

  expect(failed.body.error).toEqual({
    type: 'insufficient_quota',
    code: 'insufficient_quota',
    message: 'Insufficient token balance for this request.',
  });
  expect(modelCalled).toBe(false);
});

it('fails a background response refused for an MCP server it needs, with its code and servers', async () => {
  const f = await fixture();
  const refused = [
    { server: 'warehouse', agentId: 'agent', status: 'mcp_reauth_required' as const },
  ];
  f.setGenerate(async () => {
    // As a strict run's tool load refuses, once its tools have loaded and before the model.
    throw new PreflightError(refused);
  });

  const created = await f.client
    .post('/api/agents/v1/responses')
    .auth(f.credential.key, { type: 'bearer' })
    .send({ model: 'agent', input: 'Query the warehouse', background: true, store: true })
    .expect(202);
  const failed = await f.readUntil(created.body.id, 'failed');

  expect(failed.body.error).toEqual({
    type: 'invalid_request',
    code: 'mcp_reauth_required',
    message: MCP_NOT_READY_MESSAGE,
  });
  expect(failed.body.mcp).toEqual(refused);
});
