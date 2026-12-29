import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { FileSources, PermissionBits, a2aServingSchema } from 'librechat-data-provider';
import {
  ClientFactory,
  JsonRpcTransportFactory,
  DefaultAgentCardResolver,
} from '@a2a-js/sdk/client';
import {
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createResponseTasks,
  createResponseStorage,
} from '@librechat/data-schemas';
import type { AppConfig, IUser, ResponseStorage } from '@librechat/data-schemas';
import type { A2AServingConfig, Agents } from 'librechat-data-provider';
import type { StoredResponseRecord } from '@librechat/data-schemas';
import type { RequestHandler, Request, Response } from 'express';
import type { Client } from '@a2a-js/sdk/client';
import type { Server } from 'node:http';
import type { AgentTriggerDeliveryPersistence } from '~/agents/triggers/service';
import type { AgentExecutionEnrollment } from '~/agents/remote/lifecycle';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { A2AFetch } from '../fetch';
import {
  createResponseContext,
  convertInputToMessages,
  buildAggregatedResponse,
  createResponseAggregator,
} from '~/agents/responses/service';
import {
  createAgentTriggerService,
  createAgentTriggerProducerBinding,
} from '~/agents/triggers/service';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createResponseExecutionRuntime } from '~/agents/responses/runtime';
import { buildResponseInputChain } from '~/agents/responses/persistence';
import { createBackgroundResponsesHost } from '~/agents/responses/host';
import { createRemoteAgentKeyAuth } from '~/middleware/remoteAgentAuth';
import { createRemoteRunFailure } from '~/agents/failures/remote';
import { createCheckpointNamespace } from '~/stream/checkpoints';
import { createRequireApiKeyAuth } from '~/apiKeys/middleware';
import { createResponseTurn } from '~/agents/responses/turn';
import { createAgentRunEnvelope } from '~/agents/envelope';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createRemoteTextRedaction } from '~/protection';
import { executeAgentRun } from '~/agents/remote/host';
import { selfOriginFromAddress } from '~/app/origin';
import { GenerationJobManager } from '~/stream';
import { createA2AServer } from './handler';

const TENANT = 'a2a-serving-test';

/** What an agent holds that no caller may ever read. */
export const SECRETS = {
  instructions: 'secret-instructions',
  provider: 'secret-provider',
  model: 'secret-model',
  tools: ['secret-tool_mcp_secret-server'],
  tool_resources: { file_search: { file_ids: ['secret-file'] } },
  authorName: 'secret-author',
};

export interface RunControls {
  signal: AbortSignal;
  record: StoredResponseRecord;
  /** Publishes the answer so far, as a run does. */
  write: (text: string) => void;
  /** Pauses for a person, as the runtime does. */
  pause: (payload: Agents.PendingAction['payload'], ttlMs?: number) => Promise<{ paused: true }>;
}

export type Generate = (controls: RunControls) => Promise<string | { paused: true }>;

let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
let storage: ResponseStorage;
const cleanup: Array<() => Promise<void> | void> = [];

export const scoped = <T>(work: () => Promise<T>, tenantId = TENANT): Promise<T> =>
  tenantStorage.run({ tenantId }, work);

export async function startDatabase(): Promise<void> {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  storage = createResponseStorage(mongoose);
}

/** Counts what is asked of the database until it is told to stop. */
export function countQueries(): { stop: () => string[] } {
  const queries: string[] = [];
  mongoose.set('debug', (collection: string, method: string) => {
    queries.push(`${collection}.${method}`);
  });
  return {
    stop: () => {
      mongoose.set('debug', false);
      return queries;
    },
  };
}

export async function stopDatabase(): Promise<void> {
  await mongoose.disconnect();
  await mongo?.stop();
}

export async function reset(): Promise<void> {
  while (cleanup.length) await cleanup.pop()!();
  await GenerationJobManager.destroy();
  await runAsSystem(async () => {
    const names = [
      'StoredResponse',
      'ResponseScope',
      'AgentTriggerDelivery',
      'AgentTriggerLaneSequence',
      'AgentTriggerUserPurge',
      'AgentApiKey',
      'Conversation',
      'Message',
      'User',
    ];
    await Promise.all(names.map((name) => mongoose.models[name].deleteMany({})));
  });
}

export const createUser = (name: string, tenantId = TENANT): Promise<IUser> =>
  scoped(
    async () =>
      mongoose.models.User.create({
        name: `secret-name-${name}`,
        email: `${name}@secret.test`,
        role: 'USER',
        provider: 'local',
        tenantId,
      }),
    tenantId,
  );

export const createKey = (user: IUser, name = 'key'): Promise<{ id: string; key: string }> =>
  scoped(() => db.createAgentApiKey({ userId: user._id, name }), user.tenantId);

export const revokeKey = (user: IUser, id: string): Promise<unknown> =>
  scoped(() => db.deleteAgentApiKey(id, user._id), user.tenantId);

/** Gives a user another role. Only `USER` may use agents from outside. */
export const changeRole = (user: IUser, role: string): Promise<unknown> =>
  scoped(() => db.updateUser(String(user._id), { role }), user.tenantId);

/** A real server: routes, sign-in, durable queue, worker re-entry and storage. Only the model is not. */
export async function serve(options: Partial<A2AServingConfig> = {}) {
  GenerationJobManager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
    cleanupOnComplete: false,
  });
  GenerationJobManager.initialize();
  const a2a = a2aServingSchema.parse({ enabled: true, streamIntervalMs: 100, ...options });
  const background = {
    enabled: true,
    acknowledgementTimeoutMs: 1000,
    stoppedOutputTimeoutMs: 2000,
  };
  const config: AppConfig = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: { agents: { remoteApi: { background, a2a } } },
  };
  const errors: unknown[] = [];
  const decisions: StoredResponseRecord[] = [];
  const agents = new Map(
    ['agent', 'other', 'private', 'runtime'].map((id) => [
      id,
      {
        id,
        _id: new mongoose.Types.ObjectId(),
        name: `Agent ${id}`,
        description: 'Answers questions',
        conversation_starters: ['What can you do?'],
        versions: [{ ...SECRETS }, { ...SECRETS }],
        ...SECRETS,
        ...(id === 'runtime' ? { sdk_runtime: { id: 'remote', protocolVersion: 1 as const } } : {}),
      },
    ]),
  );
  const bitsOf = (agentId: string) => (agentId === 'private' ? 0 : PermissionBits.VIEW);
  const state: { generate: Generate; refuse?: number; runs: string[] } = {
    generate: async () => 'The answer',
    runs: [],
  };
  const onError = (error: unknown) => void errors.push(error);
  const producer = createAgentTriggerProducerBinding();
  const host = createBackgroundResponsesHost({
    storage,
    onError,
    jobs: GenerationJobManager,
    publicBaseURL: 'https://chat.example',
    balance: {
      holdDecision: async () => ({ ok: true, release: async () => undefined }),
      releaseDecision: async () => undefined,
    },
    decisions: {
      validate: async () => true,
      enqueue: async (record) => void decisions.push(record),
    },
    findUser: (id) => db.findUser({ _id: id }),
    getKey: db.getAgentApiKeyById,
    getRole: async (name) =>
      new mongoose.models.Role({
        name,
        permissions: { REMOTE_AGENTS: { USE: name === 'USER' } },
      }),
    getConfig: async () => config,
    getDeploymentConfig: async () => config,
    isPrincipalActive: async () => true,
    getAgentPermissions: async (agentId) => bitsOf(agentId),
    getMessage: db.getMessage,
    getConvoRetention: db.getConvoRetention,
    enqueue: producer.enqueue,
    isQueueReady: producer.isReady,
    signingSecret: () => 'a2a-serving-secret',
  });

  async function execute(req: Request, res: Response): Promise<void> {
    const { id: userId, tenantId } = (req as ApiKeyAuthRequest).user!;
    const envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: 'worker-request',
      receivedAt: Date.now(),
      principal: { id: userId, tenantId },
      payload: req.body,
    });
    const failure = createRemoteRunFailure({
      logger: { error: (...args: unknown[]) => onError(args), debug: () => undefined },
      source: '[Test]',
      responseId: 'resp_1',
      protectionEnabled: false,
    });
    const runtime = createResponseExecutionRuntime(req, res, {
      describeFailure: (error) => failure.describe(error, []),
      getMessage: db.getMessage,
      jobs: GenerationJobManager,
    });
    const { conversationId, parentMessageId } = await runtime.resolveContinuation(envelope);
    const turn = createResponseTurn({
      runtime,
      context: createResponseContext(envelope.payload, runtime.responseId),
      requestedStore: true,
      logger: { error: (message, metadata) => onError({ message, metadata }) },
    });
    await executeAgentRun({
      envelope,
      runId: runtime.responseId,
      conversationId,
      connection: runtime.connection,
      ...turn.hooks,
      captureTerminalOutcome: true,
      isPrincipalActive: async () => true,
      onSettlementError: onError,
      handleExecutionError: () => {
        if (!res.writableEnded) res.status(409).json({ error: { code: 'execution_failed' } });
      },
      execute: async (execution) => {
        const aggregator = createResponseAggregator();
        const agentId = envelope.payload.model;
        const input = {
          agents: [],
          agentId,
          conversationId,
          fileWrites: [],
          agent: { id: agentId, name: 'secret-agent-name' },
          request: { user: (req as ApiKeyAuthRequest).user!, config, body: {} },
          ...runtime.inputChain(
            buildResponseInputChain(
              convertInputToMessages(envelope.payload.input),
              parentMessageId,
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
          announceReply: async () => undefined,
          resolveTitle: () => 'secret-title',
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
        state.runs.push(JSON.stringify(envelope.payload));
        const owner = { userId, tenantId };
        const record = (await storage.read(owner, runtime.responseId))!;
        const preview = runtime.answerPreview?.(execution);
        const text = await state.generate({
          record,
          signal: execution.signal,
          write: (value) => preview?.update([{ type: 'text', text: value }]),
          pause: (payload, ttlMs) => pause(execution, record, payload, ttlMs),
        });
        preview?.close();
        if (typeof text !== 'string') return;
        aggregator.addText(text);
        await turn.stage(
          {
            ...input,
            execution,
            run: { getInterrupt: () => undefined, getRunMessages: () => [] },
            response: buildAggregatedResponse(
              createResponseContext(envelope.payload, runtime.responseId),
              aggregator,
            ),
            transport: { type: 'json', response: res },
          },
          deps,
        );
      },
    });
  }

  const handlers = host.handlers({
    create: execute,
    retrieve: (_req, res) => void res.status(404).json({}),
  });
  const authenticate = createRequireApiKeyAuth({
    validateAgentApiKey: db.validateAgentApiKey,
    findUser: db.findUser,
    isPrincipalActive: async () => true,
    enrollmentRequired: () => false,
  });
  const getBaseConfig = async () => config;
  const app = express();
  const server: Server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const origin = selfOriginFromAddress(server.address())!;
  const redaction = createRemoteTextRedaction({
    getFilters: () => config.filters,
    getLegacyPii: () => undefined,
    getKey: () => 'ab'.repeat(32),
    store: db,
  });
  const a2aServer = createA2AServer({
    origin,
    onError,
    getBaseConfig,
    appOrigin: 'https://chat.example/',
    redact: redaction.message,
    jobs: GenerationJobManager,
    tasks: createResponseTasks(mongoose),
    responses: { ...host.responses, submit: host.submitInteractiveReview },
    getAgent: async ({ id }) => agents.get(id) ?? null,
    getEffectivePermissions: async ({ resourceId }) => {
      const agent = [...agents.values()].find(({ _id }) => _id.equals(String(resourceId)));
      return agent ? bitsOf(agent.id) : 0;
    },
  });
  const refuse: RequestHandler = (_req, res, next) => {
    if (!state.refuse) return next();
    res.status(state.refuse).json({
      error: { message: 'secret-refusal', code: 'content_policy_violation' },
    });
  };
  const run = a2aServer as unknown as Record<keyof typeof a2aServer, RequestHandler>;
  const router = express.Router();
  router.use(run.gate);
  router.use(
    a2aServer.signIn(
      createRemoteAgentKeyAuth({
        apiKeyMiddleware: authenticate as RequestHandler,
        getAppConfig: getBaseConfig,
      }),
    ) as RequestHandler,
  );
  const configure: RequestHandler = (req, _res, next) => {
    Object.assign(req, { config });
    next();
  };
  router.use(configure);
  router.get('/:agentId/agent-card.json', run.access, run.card);
  router.post('/:agentId', run.access, run.read, refuse, run.start, run.reply);
  router.use(run.missing);
  app.use(express.json());
  app.use('/api/agents/a2a/v1', router);
  const worker = express.Router();
  worker.use(configure);
  worker.post('/', host.authenticate(authenticate as RequestHandler), handlers.create);
  app.use(
    '/api/agents/v1/responses',
    (_req, _res, next) => tenantStorage.run({ tenantId: TENANT }, async () => next()),
    worker,
  );

  host.initialize(server.address());
  const methods: AgentTriggerDeliveryPersistence = {
    ...db,
    getAgentTriggerDeliveryBatch: (delivery) =>
      db.getAgentTriggerDeliveryBatch({
        id: delivery.id,
        batchMemberIds: delivery.batchMemberIds?.map(
          (id) => new mongoose.Types.ObjectId(String(id)),
        ),
      }),
  };
  const service = createAgentTriggerService({
    methods,
    sourceDispatchers: host.sourceDispatchers,
    deliveryOptions: { tickMs: 10 },
  });
  producer.bind(service);
  await service.initialize({ address: server.address() });
  cleanup.push(async () => {
    await service.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = (agentId = 'agent') => `${origin}/api/agents/a2a/v1/${agentId}`;
  const withKey = (key: string): A2AFetch =>
    Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${key}`);
        return fetch(input, { ...init, headers });
      },
      { preconnect: () => undefined },
    );
  return {
    host,
    state,
    config,
    errors,
    address,
    decisions,
    /** The protocol's own client, from the card on. */
    async connect(key: string, agentId?: string): Promise<Client> {
      const fetchImpl = withKey(key);
      const card = await new DefaultAgentCardResolver({ fetchImpl }).resolve(
        `${address(agentId)}/agent-card.json`,
        '',
      );
      return new ClientFactory({
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
      }).createFromAgentCard(card);
    },
    async call(key: string | undefined, body: unknown, agentId?: string, headers = {}) {
      const response = await fetch(address(agentId), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'a2a-version': '1.0',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    },
    /** Gives a stored answer the files that a tool made. */
    attach: (messageId: string, attachments: object[]) =>
      runAsSystem(async () => mongoose.models.Message.updateOne({ messageId }, { attachments })),
    /** What every server does from time to time: end pauses whose time is over. */
    sweep: () =>
      runAsSystem(() =>
        host.sourceDispatchers.get('responses')!.recoverPending!(25, { found: false }),
      ),
    readRecords: () => runAsSystem(async () => mongoose.models.StoredResponse.find().lean()),
  };
}

async function pause(
  execution: AgentExecutionEnrollment,
  record: StoredResponseRecord,
  payload: Agents.PendingAction['payload'],
  ttlMs = 60_000,
): Promise<{ paused: true }> {
  const { responseId, conversationId } = record;
  const job = await GenerationJobManager.getJob(responseId);
  const action = buildPendingAction(payload, {
    ttlMs,
    conversationId,
    runId: responseId,
    streamId: responseId,
    threadId: conversationId,
    responseMessageId: responseId,
  });
  await GenerationJobManager.getJobStore().updateJob(responseId, {
    checkpointNamespace: createCheckpointNamespace(record.userId, record.tenantId),
  });
  const paused = await execution.pauseForReview(action, async () => {
    const current = (await storage.read(record, responseId))!;
    const published = await storage.publishReview(
      record,
      responseId,
      { execution: current },
      execution.createdAt,
      {
        actionId: action.actionId,
        providerExecutionId: job!.metadata.providerExecutionId!,
        expiresAt: action.expiresAt!,
        pendingActionJSON: JSON.stringify(action),
        partialResponseJSON: current.responseJSON!,
        checkpointConfigJSON: JSON.stringify({
          type: 'mongo',
          checkpointCollectionName: 'a2a_checkpoints',
          checkpointWritesCollectionName: 'a2a_checkpoint_writes',
        }),
      },
      current.responseJSON!,
    );
    if (!published.ok) throw new Error('The pause was not stored');
  });
  if (!paused) throw new Error('The run did not pause');
  return { paused: true };
}
