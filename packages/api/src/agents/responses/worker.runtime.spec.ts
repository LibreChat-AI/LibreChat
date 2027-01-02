import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  createResponseStorage,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import {
  Constants,
  FileSources,
  PermissionBits,
  channelConfigSchema,
  channelPreviewConfigSchema,
} from 'librechat-data-provider';
import type { StoredResponseRecord, ResponseStorage, IUser } from '@librechat/data-schemas';
import type { RequestHandler, Request, Response } from 'express';
import type { RunStreamConfig } from '@librechat/agents';
import type { RemoteAgentWiring, RemoteRequest } from '../remote/express';
import type { BackgroundResponseWorkerDependencies } from './worker';
import type { Response as ResponsesBody } from './types';
import type { ServerRequest } from '~/types/http';
import {
  createBackgroundResponseWorkerAuth,
  mintBackgroundResponseWorkerToken,
  getBackgroundResponseWorkerRecord,
  mintResponseResumeWorkerToken,
} from './worker';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import {
  createResponseContext,
  convertInputToMessages,
  createResponseAggregator,
  buildAggregatedResponse,
} from './service';
import { buildPendingBackgroundResponse, createBackgroundResponseService } from './background';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createResponsePersistence, loadForegroundResponseHistory } from './foreground';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { findMCPRequestContext, getMCPRequestContext } from '~/mcp/request';
import { createChannelResponseProjection } from '~/channels/responses';
import { openSharedText } from '~/protection/private/keys.helper';
import { createKeyRunRecorder, keyRunContext } from '../keyRuns';
import { createRemoteAgentExecutor } from '../remote/executor';
import { createRemoteRunFailure } from '../failures/remote';
import { createResponseExecutionRuntime } from './runtime';
import { enrollAgentExecution } from '../remote/lifecycle';
import { createRemoteAgentPorts } from '../remote/express';
import { createResponseResumeAdmission } from './resume';
import { createResponseRetirement } from './retirement';
import { formatResponseMessages } from './continuation';
import { buildResponseInputChain } from './persistence';
import { createResponseReasoning } from './reasoning';
import { createAgentRunEnvelope } from '../envelope';
import { buildPendingAction } from '../hitl/policy';
import { executeAgentRun } from '../remote/host';
import { incompleteResponse } from './segments';
import { GenerationJobManager } from '~/stream';
import { createResponseTurn } from './turn';
import { getBanIp } from '~/middleware/ban';
import * as helpers from '~/index';

const failure = createRemoteRunFailure({
  logger: { error: jest.fn(), debug: jest.fn() },
  source: '[Test]',
  responseId: 'resp_1',
  protectionEnabled: false,
});

// Load the compiled entry as a suite dependency, outside the settlement test's deadline.
const compiled = jest.requireActual<{
  createStoredForegroundResponseReader: typeof import('./stored').createStoredForegroundResponseReader;
  createBackgroundResponsesHost: typeof import('./host').createBackgroundResponsesHost;
}>('@librechat/api');

let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
const secret = 'isolated-response-worker-test-secret';
const owner = { userId: '000000000000000000000001', tenantId: 'worker-test' };
const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId: owner.tenantId }, work);
let record: StoredResponseRecord;
let user: IUser;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  storage = createResponseStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await mongoose.models.User.deleteMany({ _id: owner.userId });
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope?.deleteMany({});
    await mongoose.models.Message.deleteMany({});
    await mongoose.models.Conversation.deleteMany({});
    await mongoose.models.AgentKeyRun.deleteMany({});
  });
  user = new mongoose.models.User({
    _id: owner.userId,
    tenantId: owner.tenantId,
    email: 'worker@example.test',
  });
  await scope(async () => {
    const result = await storage.reserve({
      ...owner,
      responseId: 'resp_worker',
      requestKey: 'request',
      fingerprint: 'fingerprint',
      agentId: 'agent',
      sourceKeyId: 'original-key',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: 'Saved input',
        instructions: 'Saved instructions',
        store: true,
        background: true,
      }),
      conversationId: '1cb257b0-56a6-40a6-b096-cd6e05f26963',
      parentMessageId: String(Constants.NO_PARENT),
    });
    if (!result.ok) throw new Error('Reservation failed');
    record = result.record;
  });
});

function fixture(
  handler?: RequestHandler,
  admitResume?: BackgroundResponseWorkerDependencies['admitResume'],
) {
  let authorized = true;
  const errors: unknown[] = [];
  const app = express();
  app.use(express.json());
  app.use(
    createBackgroundResponseWorkerAuth(
      {
        storage,
        signingSecret: () => secret,
        findUser: async (id) => (id === owner.userId ? user : null),
        authorize: async (stored) => authorized && stored.sourceKeyId === 'original-key',
        admitResume,
        onError: (error) => {
          errors.push(error);
        },
      },
      (_req, res) => {
        res.status(418).json({ ordinaryAuth: true });
      },
    ),
  );
  app.all(
    /.*/,
    handler ??
      ((req, res) => {
        res.json({
          responseId: getBackgroundResponseWorkerRecord(req)?.responseId,
          body: req.body,
          userId: req.user && 'id' in req.user ? req.user.id : undefined,
        });
      }),
  );
  return {
    app,
    errors,
    revoke: () => {
      authorized = false;
    },
  };
}

it('accepts only a response-bound server token and restores the exact persisted request', async () => {
  const { app } = fixture();
  const response = await request(app)
    .post('/')
    .set('x-lc-response-worker', '1')
    .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
    .send({ model: 'attacker-agent', input: 'tampered', instructions: 'override' });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    responseId: record.responseId,
    userId: owner.userId,
    body: { model: 'agent', input: 'Saved input', instructions: 'Saved instructions' },
  });
});

it('exempts only verified workers from the IP check while preserving the ban principal', async () => {
  const { app } = fixture((req, res) => {
    expect(req.ip).toBeDefined();
    expect(getBanIp(req)).toBeUndefined();
    expect((req as ServerRequest).user?.id).toBe(owner.userId);
    res.sendStatus(204);
  });
  await request(app)
    .post('/')
    .set('x-lc-response-worker', '1')
    .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
    .expect(204);
  await request(app)
    .post('/')
    .set('x-lc-response-worker', '1')
    .auth('forged-worker-token', { type: 'bearer' })
    .expect(401);
});

it('preserves ordinary remote authentication when there is no worker marker', async () => {
  const { app } = fixture();
  const response = await request(app).post('/').auth('ordinary-token', { type: 'bearer' }).send({});
  expect(response.status).toBe(418);
  expect(response.body).toEqual({ ordinaryAuth: true });
});

it('does not accept another JWT purpose or a forged worker token', async () => {
  const { app } = fixture();
  for (const token of [
    jwt.sign({ id: owner.userId, scope: 'agent_trigger' }, secret),
    mintBackgroundResponseWorkerToken(record, 'different-secret'),
  ]) {
    const response = await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(token, { type: 'bearer' })
      .send({});
    expect(response.status).toBe(401);
    expect(response.body).not.toHaveProperty('responseId');
  }
});

it('rechecks original key authority rather than letting the worker token outlive revocation', async () => {
  const { app, revoke } = fixture();
  const token = mintBackgroundResponseWorkerToken(record, secret);
  revoke();
  const response = await request(app)
    .post('/')
    .set('x-lc-response-worker', '1')
    .auth(token, { type: 'bearer' })
    .send({});
  expect(response.status).toBe(401);
});

it('cannot use a worker token to read/cancel another response through a different route', async () => {
  const { app } = fixture();
  const token = mintBackgroundResponseWorkerToken(record, secret);
  for (const path of ['/resp_other/cancel', '/resp_other/execute']) {
    expect(
      (
        await request(app)
          .post(path)
          .set('x-lc-response-worker', '1')
          .auth(token, { type: 'bearer' })
          .send({})
      ).status,
    ).toBe(401);
  }
  expect(
    (await request(app).get('/').set('x-lc-response-worker', '1').auth(token, { type: 'bearer' }))
      .status,
  ).toBe(401);
});

it('does not accept a stale token after the original key reference changes', async () => {
  const { app } = fixture();
  const token = mintBackgroundResponseWorkerToken(
    { ...record, sourceKeyId: 'different-key' },
    secret,
  );
  expect(
    (
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
        .send({})
    ).status,
  ).toBe(401);
});

describe('background Responses execution handoff', () => {
  it.each(['completed', 'cancelled', 'publication_failure', 'lost_finalizer'] as const)(
    'retains exact terminal proof until Responses publication with default cleanup (%s)',
    async (outcome) => {
      GenerationJobManager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
        eventTransport: new InMemoryEventTransport(),
      });
      const errors: unknown[] = [];
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      if (outcome === 'publication_failure')
        jest
          .spyOn(storage, 'finishTerminal')
          .mockRejectedValueOnce(new Error('Injected Mongo publication failure'));
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        try {
          await executeAgentRun({
            envelope: createAgentRunEnvelope({
              protocol: 'responses',
              requestId: record.responseId,
              receivedAt: Date.now(),
              principal: { id: owner.userId, tenantId: owner.tenantId },
              payload: req.body,
            }),
            runId: record.responseId,
            conversationId: record.conversationId,
            ...runtime.hooks,
            ...(outcome === 'lost_finalizer'
              ? {
                  afterSettle: async () => {
                    throw new Error('Injected request-process loss after provider drain');
                  },
                }
              : {}),
            isPrincipalActive: async () => true,
            execute: async (execution) => {
              if (outcome === 'cancelled') {
                await GenerationJobManager.abortJob(record.responseId, {
                  expectedCreatedAt: execution.createdAt,
                });
              }
              await runtime.completion!.prepare({
                ...buildPendingBackgroundResponse(record),
                status: 'completed',
                output: [],
              });
            },
            onSettlementError: (error) => {
              errors.push(error);
            },
          });
        } finally {
          finish();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({})
        .expect(202);
      await finished;
      let saved = (await scope(() => storage.read(owner, record.responseId)))!;
      if (outcome === 'publication_failure' || outcome === 'lost_finalizer') {
        expect(errors).toHaveLength(1);
        if (outcome === 'lost_finalizer') {
          expect(saved.preparedTerminal).toBeDefined();
          expect(saved.pendingTerminal).toBeUndefined();
        } else expect(saved.pendingTerminal).toBeDefined();
        await GenerationJobManager.getJobStore().updateJob(
          record.responseId,
          { terminalPersistenceStartedAt: Date.now() - 60_000 },
          saved.generationCreatedAt,
        );
        expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
          createdAt: saved.generationCreatedAt,
          status: 'complete',
          metadata: { providerDrained: true, terminalPersistencePending: true },
        });
        // A fresh completion instance resumes only the persisted receipt, never the provider.
        saved = await scope(() =>
          createResponseCompletion({
            storage,
            cleanupCheckpoint: async () => {},
            confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
            releaseExecution: createResponseExecutionRelease(GenerationJobManager),
          }).finish(saved),
        );
      } else expect(errors).toEqual([]);
      expect(saved.status).toBe(outcome === 'cancelled' ? 'cancelled' : 'completed');
      expect(saved.pendingTerminal).toBeUndefined();
      expect(await GenerationJobManager.getJob(record.responseId)).toBeUndefined();
    },
  );
  it.each(['finished', 'shutdown'] as const)(
    'keeps one MCP context for the run after the 202 and closes its connections once (%s)',
    async (outcome) => {
      GenerationJobManager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
        eventTransport: new InMemoryEventTransport(),
      });
      const disconnect = jest.fn(async () => undefined);
      let begin!: () => void;
      const working = new Promise<void>((resolve) => {
        begin = resolve;
      });
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        try {
          await executeAgentRun({
            envelope: createAgentRunEnvelope({
              protocol: 'responses',
              requestId: record.responseId,
              receivedAt: Date.now(),
              principal: { id: owner.userId, tenantId: owner.tenantId },
              payload: req.body,
            }),
            runId: record.responseId,
            conversationId: record.conversationId,
            ...runtime.hooks,
            isPrincipalActive: async () => true,
            execute: async (execution) => {
              expect(res.writableEnded).toBe(true);
              const context = getMCPRequestContext(req, res);
              expect(context).toBeDefined();
              expect(getMCPRequestContext(req, res)).toBe(context);
              context?.connections.set('run', { disconnect });
              begin();
              if (outcome === 'shutdown') {
                await new Promise((resolve) =>
                  execution.signal.addEventListener('abort', resolve, { once: true }),
                );
              }
              expect(disconnect).not.toHaveBeenCalled();
            },
          });
        } finally {
          finish();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({})
        .expect(202);
      await working;
      if (outcome === 'shutdown') await GenerationJobManager.destroy({ settlementBudgetMs: 5000 });
      await finished;
      expect(disconnect).toHaveBeenCalledTimes(1);
    },
  );

  it('records a run refused after its 202 as failed, on the one request it was admitted with', async () => {
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
    });
    // The run asks for its owner before it starts.
    await runAsSystem(() => mongoose.models.User.insertMany([user]));
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const loadTools = jest.fn();
    const ports = createRemoteAgentPorts({
      db: createMethods(mongoose),
      keyRuns: createKeyRunRecorder(createMethods(mongoose)),
      loadToolDefinitions: loadTools,
      balance: { takeDecision: async () => undefined },
    } as unknown as RemoteAgentWiring);
    let admitted: object | undefined;
    const { app } = fixture((req, res, next) =>
      keyRunContext(req as RemoteRequest, res, async () => {
        admitted = req;
        try {
          const { user: caller, body } = req as RemoteRequest;
          const envelope = createAgentRunEnvelope({
            protocol: 'responses',
            requestId: record.responseId,
            receivedAt: Date.now(),
            principal: caller,
            payload: body,
          });
          const http = { req: req as RemoteRequest, res };
          await createRemoteAgentExecutor(ports.deps, {
            ...helpers,
            admitRemoteAgentRun: async (_run, services) => {
              expect(res.writableEnded).toBe(true);
              const context = getMCPRequestContext(req, res);
              expect(context).toBeDefined();
              await services.loadToolDefinitions({} as never);
              const [loaded] = loadTools.mock.calls[0];
              expect(loaded.req).toBe(req);
              expect(getMCPRequestContext(loaded.req, loaded.res)).toBe(context);
              return { ok: false, error: { code: 'agent_not_found' } };
            },
          }).responses(envelope, ports.responses(envelope, http));
        } catch (error) {
          next(error);
        } finally {
          finish();
        }
      }),
    );
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;

    expect(loadTools).toHaveBeenCalledTimes(1);
    expect(findMCPRequestContext(admitted)).toBeUndefined();
    const runs = await runAsSystem(() => mongoose.models.AgentKeyRun.find({}).lean());
    expect(runs).toEqual([
      expect.objectContaining({
        runId: record.responseId,
        keyId: 'original-key',
        background: true,
        state: 'failed',
      }),
    ]);
  });

  it('publishes a safe failure when a required background projection preparation fails', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const errors: unknown[] = [];
    const saveMessage = jest.fn(async () => null);
    const prepare = jest.spyOn(storage, 'prepareTerminal');
    const { app } = fixture(async (req, res) => {
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
      });
      const turn = createResponseTurn({
        runtime,
        context: createResponseContext(req.body, record.responseId),
        requestedStore: true,
        logger: { error: jest.fn() },
      });
      try {
        await executeAgentRun({
          envelope: createAgentRunEnvelope({
            protocol: 'responses',
            requestId: record.responseId,
            receivedAt: Date.now(),
            principal: { id: owner.userId, tenantId: owner.tenantId },
            payload: req.body,
          }),
          runId: record.responseId,
          conversationId: record.conversationId,
          connection: runtime.connection,
          ...turn.hooks,
          isPrincipalActive: async () => true,
          execute: async (execution) => {
            await turn.stage(
              {
                run: { getInterrupt: () => undefined },
                execution,
                agents: [],
                request: { user: { id: owner.userId }, body: { isTemporary: false } },
                response: { ...buildPendingBackgroundResponse(record), status: 'completed' },
                conversationId: record.conversationId,
                agentId: record.agentId,
                agent: { id: record.agentId },
                messages: [],
                parentMessageId: record.parentMessageId,
                transport: { type: 'json', response: res },
              },
              {
                saveConvo: async () => ({ message: 'private database failure' }),
                saveMessage,
                announceReply: async () => {},
                resolveTitle: () => null,
                traceFields: async () => {
                  throw new Error('private database failure');
                },
              },
            );
          },
          onSettlementError: (error) => {
            errors.push(error);
          },
        });
      } catch (error) {
        expect(error).toMatchObject({ code: 'response_storage_unavailable' });
      } finally {
        finish();
      }
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'response_storage_unavailable' });
    expect(saveMessage).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    const saved = (await scope(() => storage.read(owner, record.responseId)))!;
    expect(saved.status).toBe('failed');
    expect(saved.preparedTerminal).toBeUndefined();
    expect(saved.pendingTerminal).toBeUndefined();
    expect(JSON.parse(saved.responseJSON!)).toMatchObject({
      status: 'failed',
      output: [],
      error: {
        code: 'execution_failed',
        message: 'Response storage is unavailable. Please try again.',
      },
    });
    expect(saved.responseJSON).not.toContain('private database failure');
    expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
      status: 'error',
      metadata: { providerDrained: true, terminalPersistencePending: false },
    });
  });

  it('keeps memory-checkpointer background calls on the ordinary SDK stream with interactive host installed', async () => {
    const processStream = jest.fn(async () => undefined);
    const resume = jest.fn(async () => undefined);
    const { app } = fixture(
      async (req, res) => {
        (req as ServerRequest).config = {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          endpoints: { agents: { checkpointer: { type: 'memory' } } },
        };
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        expect(await runtime.graphOptions()).toEqual({ hitlCapable: false });
        await runtime.processRun({ processStream, resume }, { messages: [] }, { version: 'v2' });
        res.json({ ordinary: true });
      },
      async () => ({ ok: false, code: 'response_resume_unavailable' }),
    );
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(200, { ordinary: true });
    expect(processStream).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });
  it('publishes the answer so far only for a channel run whose preview is on', async () => {
    const update = jest.spyOn(GenerationJobManager, 'updateMetadata').mockResolvedValue(undefined);
    const channel = await scope(async () => {
      const result = await storage.reserve({
        ...owner,
        responseId: 'resp_channel',
        requestKey: 'channel:run-1',
        fingerprint: 'fingerprint',
        agentId: 'agent',
        sourceKeyId: 'original-key',
        requestJSON: record.requestJSON,
        conversationId: '2cb257b0-56a6-40a6-b096-cd6e05f26963',
        parentMessageId: String(Constants.NO_PARENT),
      });
      if (!result.ok) throw new Error('Reservation failed');
      return result.record;
    });
    const seen: Array<boolean> = [];
    let mode: 'auto' | 'off' = 'auto';
    let taskDisplayMode: 'plan' | 'off' = 'plan';
    const viewers = new Set<string>();
    const { app } = fixture(async (req, res) => {
      (req as ServerRequest).config = {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          agents: {
            channels: channelConfigSchema.parse({
              preview: { mode, taskDisplayMode, intervalMs: 250 },
            }),
          },
        },
      };
      const preview = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
        getRemoteAgentNames: async (targets, tenant, viewer) => {
          viewers.add([targets.join(','), tenant, viewer.userId, mode, taskDisplayMode].join('/'));
          return new Map([['child', 'Writer']]);
        },
      }).answerPreview?.({ createdAt: 5 });
      seen.push(preview != null);
      preview?.update([
        { type: 'text', text: 'Partial' },
        { type: 'tool_call', tool_call: { id: 'tc', name: 'lc_transfer_to_child', args: '{}' } },
      ]);
      if (preview) await new Promise((resolve) => setTimeout(resolve, 500));
      preview?.close();
      res.json({ ok: true });
    });
    try {
      for (const stored of [record, channel]) {
        await request(app)
          .post('/')
          .set('x-lc-response-worker', '1')
          .auth(mintBackgroundResponseWorkerToken(stored, secret), { type: 'bearer' })
          .send({})
          .expect(200);
      }
      expect(update).toHaveBeenLastCalledWith(
        'resp_channel',
        expect.objectContaining({
          preview: 'Partial',
          previewLength: 7,
          previewTasks: [{ id: 'tc', name: 'Writer', status: 'in_progress' }],
        }),
        5,
      );
      taskDisplayMode = 'off';
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(channel, secret), { type: 'bearer' })
        .send({})
        .expect(200);
      mode = 'off';
      taskDisplayMode = 'plan';
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(channel, secret), { type: 'bearer' })
        .send({})
        .expect(200);
      expect(seen).toEqual([false, true, true, false]);
      expect(viewers).toEqual(new Set([`child/${owner.tenantId}/${owner.userId}/auto/plan`]));
      expect(new Set(update.mock.calls.map(([id]) => id))).toEqual(new Set(['resp_channel']));
    } finally {
      update.mockRestore();
    }
  });
  it('marks only a worker-admitted run as background, whatever the caller sends', async () => {
    let admitted: boolean | undefined;
    const { app } = fixture(async (req, res) => {
      admitted = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
      }).background;
      res.json({ ok: true });
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(200, { ok: true });
    expect(admitted).toBe(true);

    const direct = express();
    direct.use(express.json());
    direct.post('/', (req, res) => {
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
      });
      res.json({
        background: runtime.background,
        tools: runtime.toolContext({ createdAt: 1 }),
      });
    });
    await request(direct)
      .post('/')
      .send({ background: true })
      .expect(200, { background: false, tools: { streamId: null } });
  });
  it('does not enable interactive execution from caller fields without an installed resume validator', async () => {
    const { app } = fixture(async (req, res) => {
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
      });
      expect(await runtime.graphOptions()).toEqual({ hitlCapable: false });
      res.json({ ok: true });
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({ interactive: true, hitlCapable: true })
      .expect(200, { ok: true });
  });
  beforeEach(() => {
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
      eventTransport: new InMemoryEventTransport(),
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
  });
  afterEach(async () => {
    await GenerationJobManager.destroy();
  });

  async function prepareResume() {
    await scope(async () => {
      const execution = await enrollAgentExecution({
        runId: record.responseId,
        userId: owner.userId,
        agentId: record.agentId,
        conversationId: record.conversationId,
        protocol: 'responses',
        retainTerminalPersistence: true,
        isPrincipalActive: async () => true,
      });
      await storage.publish(owner, record.responseId, 0, {
        status: 'in_progress',
        generationCreatedAt: execution.createdAt,
        responseJSON: JSON.stringify(buildPendingBackgroundResponse(record)),
      });
      await execution.beginProviderExecution();
      const job = (await GenerationJobManager.getJob(record.responseId))!;
      const action = buildPendingAction(
        { type: 'ask_user_question', question: { question: 'Which environment?' } },
        {
          streamId: record.responseId,
          responseMessageId: record.responseId,
          conversationId: record.conversationId,
          threadId: record.conversationId,
          ttlMs: 60_000,
          interruptId: 'interrupt-one',
        },
      );
      await execution.pauseForReview(action, async () => {
        const result = await storage.publishReview(
          owner,
          record.responseId,
          { execution: (await storage.read(owner, record.responseId))! },
          execution.createdAt,
          {
            actionId: action.actionId,
            providerExecutionId: job.metadata.providerExecutionId!,
            expiresAt: action.expiresAt!,
            partialResponseJSON: '{}',
            pendingActionJSON: JSON.stringify(action),
            checkpointId: 'checkpoint-exact',
            checkpointNs: '',
            checkpointConfigJSON: JSON.stringify({
              type: 'mongo',
              checkpointCollectionName: 'worker_checkpoints',
              checkpointWritesCollectionName: 'worker_checkpoint_writes',
            }),
          },
          JSON.stringify({ ...buildPendingBackgroundResponse(record), status: 'requires_action' }),
        );
        if (!result.ok) throw new Error('Pause failed');
      });
      await execution.settle();
      const result = await storage.reserveResume(
        owner,
        record.responseId,
        {
          generationCreatedAt: execution.createdAt,
          intentId: 'intent-one',
          actionId: action.actionId,
          previousProviderExecutionId: job.metadata.providerExecutionId!,
          providerExecutionId: 'resume-provider',
          fingerprint: 'answer',
          resolutionJSON: '{"answer":"staging"}',
          decisionJSON: JSON.stringify({ actionId: action.actionId, answer: 'staging' }),
        },
        Date.now(),
      );
      if (!result.ok) throw new Error('Resume reservation failed');
      record = result.record;
    });
  }

  it('rejects resume-purpose tokens when no capable admission validator is installed', async () => {
    await prepareResume();
    const { app } = fixture();
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintResponseResumeWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(401);
    expect((await scope(() => storage.read(owner, record.responseId)))?.status).toBe(
      'requires_action',
    );
  });

  it('rejects a saved resume worker token after original authority revocation without admission or provider effects', async () => {
    await prepareResume();
    const handler = jest.fn((_req: Request, res: Response) => {
      res.status(200).end();
    });
    const admit = jest.fn(async () => ({
      ok: false as const,
      code: 'response_resume_unavailable' as const,
    }));
    const { app, revoke } = fixture(handler, admit);
    const token = mintResponseResumeWorkerToken(record, secret);
    revoke();

    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(401);

    expect(admit).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
      status: 'requires_action',
      createdAt: record.generationCreatedAt,
      metadata: { providerExecutionId: record.review!.providerExecutionId },
    });
    const retained = await scope(() => storage.read(owner, record.responseId));
    expect(retained?.status).toBe('requires_action');
    expect(retained?.resume).toEqual(record.resume);
  });

  it('never lets an initial-purpose delivery replace an already-paused response', async () => {
    await prepareResume();
    const handler = jest.fn((_req: Request, res: Response) => {
      res.status(200).end();
    });
    const { app } = fixture(handler);
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(409, { code: 'RUN_ALREADY_ADMITTED' });
    expect(handler).not.toHaveBeenCalled();
    expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
      status: 'requires_action',
      createdAt: record.generationCreatedAt,
      metadata: { providerExecutionId: record.review!.providerExecutionId },
    });
  });

  it('binds resume tokens to the exact saved intent, epoch and selected provider', async () => {
    await prepareResume();
    const admit = jest.fn(async () => ({
      ok: false as const,
      code: 'response_resume_unavailable' as const,
    }));
    const { app } = fixture(undefined, admit);
    for (const changed of [
      { ...record, generationCreatedAt: record.generationCreatedAt! + 1 },
      { ...record, resume: { ...record.resume!, intentId: 'other-intent' } },
      { ...record, resume: { ...record.resume!, providerExecutionId: 'other-provider' } },
    ]) {
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintResponseResumeWorkerToken(changed, secret), { type: 'bearer' })
        .send({})
        .expect(401);
    }
    expect(admit).not.toHaveBeenCalled();
  });

  it.each([
    ['a new run', false],
    ['a resumed run', true],
  ])(
    'ends the stored response of %s whose envelope is for another caller, and starts nothing',
    async (_name, resumed) => {
      GenerationJobManager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
        eventTransport: new InMemoryEventTransport(),
      });
      if (resumed) await prepareResume();
      const admit = createResponseResumeAdmission({
        storage,
        jobs: GenerationJobManager,
        authorize: async () => true,
        validate: async () => ({ ok: true, provenance: {} }),
      });
      const open = jest.fn();
      const before: (string | undefined)[] = [];
      const ports = createRemoteAgentPorts({
        db: createMethods(mongoose),
        keyRuns: { open },
      } as unknown as RemoteAgentWiring);
      const { app } = fixture(
        async (req, res) => {
          before.push((await storage.read(owner, record.responseId))?.status);
          const envelope = createAgentRunEnvelope({
            protocol: 'responses',
            requestId: record.responseId,
            receivedAt: Date.now(),
            principal: { id: 'another-user', tenantId: owner.tenantId },
            payload: req.body,
          });
          const http = { req: req as RemoteRequest, res };
          await createRemoteAgentExecutor(ports.deps)
            .responses(envelope, ports.responses(envelope, http))
            .catch(() => res.status(500).end());
        },
        (saved, _user, intentId) => admit(saved, saved.responseId, intentId),
      );
      const mint = resumed ? mintResponseResumeWorkerToken : mintBackgroundResponseWorkerToken;
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mint(record, secret), { type: 'bearer' })
        .send({})
        .expect(500);

      expect(before).toEqual([resumed ? 'in_progress' : 'queued']);
      expect(open).not.toHaveBeenCalled();
      const saved = await scope(() => storage.read(owner, record.responseId));
      expect(saved?.status).toBe('cancelled');
      expect(JSON.parse(saved?.responseJSON ?? '{}')).toMatchObject({ status: 'cancelled' });
      expect(await GenerationJobManager.getJob(record.responseId)).toBeUndefined();
    },
  );

  it('resumes through HTTP using only the saved decision and publishes after the owning segment settles', async () => {
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
    });
    await prepareResume();
    const originalEpoch = record.generationCreatedAt;
    const admit = createResponseResumeAdmission({
      storage,
      jobs: GenerationJobManager,
      authorize: async () => true,
      validate: async () => ({ ok: true, provenance: {} }),
    });
    const processStream = jest.fn(async () => undefined);
    const resume = jest.fn(async (value: unknown, config: RunStreamConfig) => {
      expect(value).toEqual({ answer: 'staging' });
      expect(config.configurable).toMatchObject({
        thread_id: record.conversationId,
        checkpoint_id: 'checkpoint-exact',
        checkpoint_ns: '',
        private_option: 'preserved',
      });
      return undefined;
    });
    const files: unknown[] = [];
    const getMessage = jest.fn(async () => ({
      messageId: record.responseId,
      attachments: [{ file_id: 'before' }, { file_id: 'after', bytes: 1 }],
    }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const { app } = fixture(
      async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage,
          jobs: GenerationJobManager,
        });
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: record.responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: req.body,
        });
        try {
          await executeAgentRun({
            envelope,
            runId: runtime.responseId,
            conversationId: record.conversationId,
            ...runtime.hooks,
            isPrincipalActive: async () => true,
            execute: async () => {
              await runtime.processRun(
                { processStream, resume },
                { messages: [] },
                {
                  configurable: {
                    thread_id: 'tampered',
                    checkpoint_id: 'wrong',
                    private_option: 'preserved',
                  },
                  version: 'v2',
                },
              );
              files.push(await runtime.composeFiles([]));
              files.push(await runtime.composeFiles([{ file_id: 'after', bytes: 2 }]));
              await gate;
              await runtime.completion!.prepare({
                ...buildPendingBackgroundResponse(record),
                status: 'completed',
                output: [],
              });
            },
            afterSettle: async (execution, error) => {
              await runtime.hooks.afterSettle?.(execution, error);
              done();
            },
          });
        } catch {
          if (!res.writableEnded) res.status(409).json({ error: 'resume_conflict' });
        }
      },
      (saved, _user, intentId) => admit(saved, saved.responseId, intentId),
    );
    const token = mintResponseResumeWorkerToken(record, secret);
    const send = () =>
      request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
        .send({ resume: { answer: 'attacker answer' }, model: 'wrong' });
    await send().expect(202);
    await send().expect(202);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(processStream).not.toHaveBeenCalled();
    // The reply keeps the files it paused with; only new ones need the two put together.
    expect(files).toEqual([undefined, [{ file_id: 'before' }, { file_id: 'after', bytes: 2 }]]);
    expect(getMessage).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledWith({
      user: owner.userId,
      messageId: record.responseId,
    });
    release();
    await finished;
    expect(await scope(() => storage.read(owner, record.responseId))).toMatchObject({
      status: 'completed',
      generationCreatedAt: originalEpoch,
    });
    expect(await GenerationJobManager.getJob(record.responseId)).toBeUndefined();
  });

  it.each([false, true])(
    'keeps final output private until drain and recovers canonical materialization (outage=%s)',
    async (materializationOutage) => {
      let markPrepared!: () => void;
      let failPreparation!: (error: unknown) => void;
      let executionError: unknown;
      const settlementErrors: unknown[] = [];
      const preparation = new Promise<void>((resolve, reject) => {
        markPrepared = resolve;
        failPreparation = reject;
      });
      preparation.catch(() => {});
      let release!: () => void;
      const trailingWrite = new Promise<void>((resolve) => {
        release = resolve;
      });
      let settled!: () => void;
      const finished = new Promise<void>((resolve) => {
        settled = resolve;
      });
      const prepare = storage.prepareTerminal.bind(storage);
      const prepareWithConcurrentProgress = jest
        .spyOn(storage, 'prepareTerminal')
        .mockImplementationOnce(async (...args) => {
          for (let step = 0; step < 30; step++) {
            const current = (await storage.read(owner, record.responseId))!;
            const projected = await storage.publish(owner, current.responseId, current.revision, {
              status: 'in_progress',
              responseJSON: JSON.stringify({
                ...buildPendingBackgroundResponse(current),
                status: 'in_progress',
                metadata: { progress: step },
              }),
            });
            expect(projected.ok).toBe(true);
          }
          const result = await prepare(...args);
          markPrepared();
          return result;
        });
      const agent = {
        id: record.agentId,
        model: 'claude',
        provider: 'anthropic',
        endpoint: 'anthropic',
      };
      const signed = {
        type: 'thinking',
        thinking: 'private background reasoning',
        signature: 'fixture-signature',
      };
      const privateReplay = () =>
        createResponseReasoning(owner, agent, [agent], openSharedText('a3'.repeat(32)), {
          store: true,
          includeEncrypted: false,
        });
      let starts = 0;
      const announce = jest.fn(async () => {
        expect((await storage.read(owner, record.responseId))?.status).toBe('completed');
        expect(
          await mongoose.models.Message.findOne({
            user: owner.userId,
            messageId: record.responseId,
          }),
        ).not.toBeNull();
      });
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        const turn = createResponseTurn({
          runtime,
          context: createResponseContext(req.body, record.responseId),
          requestedStore: true,
          logger: { error: jest.fn() },
        });
        const methods = createMethods(mongoose);
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: record.responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: req.body,
        });
        try {
          await executeAgentRun({
            envelope,
            runId: runtime.responseId,
            conversationId: record.conversationId,
            connection: runtime.connection,
            ...turn.hooks,
            isPrincipalActive: async () => true,
            onSettlementError: (error) => {
              settlementErrors.push(error);
            },
            execute: async (execution) => {
              starts++;
              execution.track(trailingWrite);
              const response: ResponsesBody = {
                ...buildPendingBackgroundResponse(record),
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    status: 'completed',
                    id: 'message',
                    content: [
                      {
                        type: 'output_text',
                        text: '# Exact final answer',
                        annotations: [],
                        logprobs: [],
                      },
                    ],
                  },
                ],
              };
              const state = privateReplay();
              state.capture(
                { content: [signed, { type: 'text', text: '# Exact final answer' }] },
                { langgraph_node: 'agent=' + agent.id },
              );
              state.append(response);
              await turn.stage(
                {
                  run: { getInterrupt: () => undefined },
                  execution,
                  agents: [],
                  request: { user: { id: owner.userId }, body: {} },
                  conversationId: record.conversationId,
                  agentId: record.agentId,
                  agent: { id: record.agentId },
                  ...buildResponseInputChain(
                    convertInputToMessages(JSON.parse(record.requestJSON).input),
                    record.parentMessageId,
                  ),
                  transport: { type: 'json', response: res },
                  response,
                },
                {
                  saveConvo: methods.saveConvo,
                  saveMessage: async (...args) => {
                    const saved = await methods.saveMessage(...args);
                    return saved
                      ? { messageId: saved.messageId, conversationId: saved.conversationId }
                      : null;
                  },
                  announceReply: announce,
                  resolveTitle: () => null,
                  traceFields: async () => ({ langfuseSampled: false }),
                },
              );
            },
          });
        } catch (error) {
          executionError = error;
          failPreparation(error);
          if (!res.writableEnded) res.status(409).json({ code: 'failed' });
        } finally {
          settled();
        }
      });
      const token = mintBackgroundResponseWorkerToken(record, secret);
      const first = await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(token, { type: 'bearer' })
        .send({});
      expect(first.status).toBe(202);
      try {
        await preparation;
        expect(announce).not.toHaveBeenCalled();
        expect(
          await scope(() =>
            mongoose.models.Message.findOne({
              user: owner.userId,
              messageId: record.responseId,
            }).lean(),
          ),
        ).toBeNull();
        const recovery = createResponseCompletion({
          storage,
          cleanupCheckpoint: async () => {},
          confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
          releaseExecution: createResponseExecutionRelease(GenerationJobManager),
        });
        const service = createBackgroundResponseService({
          storage,
          authorize: async () => true,
          resolveContinuation: async () => ({
            conversationId: record.conversationId,
            parentMessageId: record.parentMessageId,
          }),
          enqueue: async () => {
            throw new Error('Prepared work must not be enqueued again');
          },
          observe: async () => {
            throw new Error('Prepared work must go to its completion owner');
          },
          recoverTerminal: recovery.finish,
          cancel: async () => {},
        });
        const visible = await scope(() => service.retrieve(owner, record.responseId));
        expect(visible).toMatchObject({ ok: true, response: { status: 'in_progress' } });
        expect(JSON.stringify(visible)).not.toContain('# Exact final answer');
        const beforeDrain = (await scope(() => storage.read(owner, record.responseId)))!;
        expect(beforeDrain.preparedTerminal?.turnJSON).toContain('lc_reason_1.');
        expect(beforeDrain.preparedTerminal?.responseJSON).not.toMatch(
          /lc_reason_1|fixture-signature|private background reasoning/,
        );
        expect(beforeDrain.pendingTerminal).toBeUndefined();
        expect((await scope(async () => storage.read(owner, record.responseId)))?.status).toBe(
          'materializing',
        );
        const duplicate = await request(app)
          .post('/')
          .set('x-lc-response-worker', '1')
          .auth(token, { type: 'bearer' })
          .send({});
        expect(duplicate.status).toBe(409);
        expect(duplicate.body.code).toBe('RUN_ALREADY_ADMITTED');
        expect(starts).toBe(1);
        if (materializationOutage) {
          jest
            .spyOn(mongoose.models.Conversation, 'findOneAndUpdate')
            .mockImplementationOnce(() => {
              throw new Error('Canonical materialization temporarily unavailable');
            });
        }
      } finally {
        release();
      }
      await finished;
      if (materializationOutage) {
        expect(settlementErrors).toHaveLength(1);
        const pending = (await scope(() => storage.read(owner, record.responseId)))!;
        expect(pending.status).toBe('materializing');
        expect(pending.pendingTerminal?.status).toBe('completed');
        expect(pending.pendingTerminal?.responseJSON).toContain('# Exact final answer');
        // The messages are stored before the chat, so no chat shows them yet.
        expect(
          await scope(() => mongoose.models.Conversation.countDocuments({ user: owner.userId })),
        ).toBe(0);
        expect(announce).not.toHaveBeenCalled();
        const recovery = createResponseCompletion({
          storage,
          cleanupCheckpoint: async () => {},
          confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
          releaseExecution: createResponseExecutionRelease(GenerationJobManager),
        });
        const recovered = await scope(() => recovery.finish(pending));
        await scope(() => recovery.finish(recovered));
      }
      if (materializationOutage)
        expect(executionError).toMatchObject({
          message: 'Canonical materialization temporarily unavailable',
        });
      else expect(executionError).toBeUndefined();
      expect(announce).toHaveBeenCalledTimes(materializationOutage ? 0 : 1);
      const committedMessage = await scope(() =>
        mongoose.models.Message.findOne({
          user: owner.userId,
          messageId: record.responseId,
        }).lean(),
      );
      expect(committedMessage).toMatchObject({
        text: '# Exact final answer',
        finish_reason: 'stop',
        unfinished: false,
      });
      expect(
        await scope(() => mongoose.models.Message.countDocuments({ user: owner.userId })),
      ).toBe(2);
      const saved = await scope(async () => storage.read(owner, record.responseId));
      expect(prepareWithConcurrentProgress).toHaveBeenCalledTimes(1);
      prepareWithConcurrentProgress.mockRestore();
      await scope(() =>
        mongoose.models.User.updateOne(
          { _id: owner.userId },
          { $set: { tenantId: owner.tenantId, email: 'worker@example.test', provider: 'local' } },
          { upsert: true },
        ),
      );
      const history = await scope(() =>
        loadForegroundResponseHistory(
          {
            conversationId: record.conversationId,
            userId: owner.userId,
            previousResponseId: record.responseId,
          },
          createMethods(mongoose),
        ),
      );
      const restored = formatResponseMessages(history, new Set(), true).messages;
      privateReplay().restore(restored, history, [], record.responseId);
      expect(restored[restored.length - 1]?.content).toEqual([
        signed,
        { type: 'text', text: '# Exact final answer' },
      ]);
      expect(saved?.responseJSON).not.toMatch(
        /lc_reason_1|fixture-signature|private background reasoning/,
      );
      expect(saved?.status).toBe('completed');
      expect(saved?.preparedTerminal).toBeUndefined();
      expect(JSON.parse(saved!.responseJSON!).output[0].content[0].text).toBe(
        '# Exact final answer',
      );
    },
  );

  it('recovers runtime terminal publication failure without executing the provider again', async () => {
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const errors: unknown[] = [];
    let starts = 0;
    const publication = jest
      .spyOn(storage, 'finishTerminal')
      .mockRejectedValueOnce(new Error('terminal publication unavailable'));
    const { app } = fixture(async (req, res) => {
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
      });
      const envelope = createAgentRunEnvelope({
        protocol: 'responses',
        requestId: record.responseId,
        receivedAt: Date.now(),
        principal: { id: owner.userId, tenantId: owner.tenantId },
        payload: req.body,
      });
      try {
        await executeAgentRun({
          envelope,
          runId: runtime.responseId,
          conversationId: record.conversationId,
          ...runtime.hooks,
          isPrincipalActive: async () => true,
          execute: async () => {
            starts++;
            await runtime.completion!.prepare({
              ...buildPendingBackgroundResponse(record),
              status: 'completed',
              metadata: { marker: 'exact-runtime-result' },
            });
          },
          onSettlementError: (error) => {
            errors.push(error);
          },
        });
      } finally {
        done();
      }
    });
    const send = () =>
      request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({});
    await send().expect(202);
    await finished;
    expect(errors).toHaveLength(1);
    const pending = (await scope(() => storage.read(owner, record.responseId)))!;
    expect(pending.status).toBe('in_progress');
    expect(JSON.parse(pending.pendingTerminal!.responseJSON).metadata.marker).toBe(
      'exact-runtime-result',
    );
    await send().expect(409);
    const recovered = await scope(() =>
      createResponseCompletion({
        storage,
        cleanupCheckpoint: async () => {},
        confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
        releaseExecution: createResponseExecutionRelease(GenerationJobManager),
      }).finish(pending),
    );
    expect(recovered.status).toBe('completed');
    expect(JSON.parse(recovered.responseJSON!).metadata.marker).toBe('exact-runtime-result');
    expect(recovered.pendingTerminal).toBeUndefined();
    expect(starts).toBe(1);
    publication.mockRestore();
  });

  it.each([
    ['owner', 'enrollment'],
    ['conversation', 'enrollment'],
    ['expiry', 'enrollment'],
    ['owner', 'settlement'],
    ['conversation', 'settlement'],
    ['expiry', 'settlement'],
  ] as const)(
    'releases the exact runtime after %s retirement during %s without restoring private output',
    async (kind, phase) => {
      const errors: unknown[] = [];
      let starts = 0;
      let done!: () => void;
      const finished = new Promise<void>((resolve) => {
        done = resolve;
      });
      const retire = async () => {
        const methods = createMethods(mongoose);
        if (kind === 'owner') {
          await mongoose.models.User.updateOne(
            { _id: owner.userId },
            { $set: { tenantId: owner.tenantId, email: 'retired-worker@example.test' } },
            { upsert: true },
          );
          await methods.deleteUserById(owner.userId);
        } else if (kind === 'conversation')
          await methods.deleteConvos(owner.userId, { conversationId: record.conversationId });
        else
          await methods.saveConvo(
            { userId: owner.userId, expiredAt: new Date(Date.now() - 1000) },
            { conversationId: record.conversationId, endpoint: 'agents' },
          );
      };
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        try {
          await executeAgentRun({
            envelope: createAgentRunEnvelope({
              protocol: 'responses',
              requestId: record.responseId,
              receivedAt: Date.now(),
              principal: { id: owner.userId, tenantId: owner.tenantId },
              payload: req.body,
            }),
            runId: record.responseId,
            conversationId: record.conversationId,
            ...runtime.hooks,
            onEnrolled: async (execution) => {
              if (phase === 'enrollment') await retire();
              await runtime.hooks.onEnrolled!(execution);
            },
            isPrincipalActive: async () => true,
            execute: async () => {
              starts++;
              await retire();
              await runtime.completion!.prepare({
                ...buildPendingBackgroundResponse(record),
                status: 'completed',
                output: [],
              });
            },
            onSettlementError: (error) => {
              errors.push(error);
            },
          });
        } catch (error) {
          errors.push(error);
          if (!res.writableEnded) res.status(409).json({ error: 'execution_unavailable' });
        } finally {
          done();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({})
        .expect(phase === 'enrollment' ? 409 : 202);
      await finished;
      expect(starts).toBe(phase === 'enrollment' ? 0 : 1);
      expect(errors).toHaveLength(phase === 'enrollment' ? 1 : 0);
      expect(await scope(() => storage.read(owner, record.responseId))).toBeNull();
      expect(await GenerationJobManager.getJob(record.responseId)).toMatchObject({
        status: phase === 'enrollment' ? 'error' : 'complete',
        metadata: { providerDrained: true, terminalPersistencePending: false },
      });
    },
  );

  it.each(['before enrollment', 'during publication'])(
    'honors queued cancellation %s without provider work',
    async (phase) => {
      if (phase === 'before enrollment') {
        await scope(async () => storage.requestCancellation(owner, record.responseId, Date.now()));
      } else {
        const publish = storage.publish.bind(storage);
        jest.spyOn(storage, 'publish').mockImplementationOnce(async (...args) => {
          await storage.requestCancellation(owner, record.responseId, Date.now());
          return publish(...args);
        });
      }
      let settled!: () => void;
      const finished = new Promise<void>((resolve) => {
        settled = resolve;
      });
      let starts = 0;
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: record.responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: req.body,
        });
        await executeAgentRun({
          envelope,
          runId: runtime.responseId,
          conversationId: record.conversationId,
          connection: runtime.connection,
          ...runtime.hooks,
          isPrincipalActive: async () => true,
          execute: async () => {
            starts++;
          },
          handleExecutionError: () => {
            if (!res.writableEnded) res.status(409).json({ code: 'cancelled' });
          },
        });
        settled();
      });
      const response = await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({});
      expect(response.status).toBe(202);
      await finished;
      expect(starts).toBe(0);
      expect((await scope(async () => storage.read(owner, record.responseId)))?.status).toBe(
        'cancelled',
      );
    },
  );

  it.each([
    ['completed', 'stop'],
    ['completed', 'error'],
    ['incomplete', 'stop'],
    ['incomplete', 'error'],
  ] as const)(
    'does not publish a candidate that is %s after %s wins settlement',
    async (candidate, mode) => {
      let done!: () => void;
      const finished = new Promise<void>((resolve) => {
        done = resolve;
      });
      const errors: unknown[] = [];
      const { app } = fixture(async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: record.responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: req.body,
        });
        try {
          await executeAgentRun({
            envelope,
            runId: runtime.responseId,
            conversationId: record.conversationId,
            ...runtime.hooks,
            isPrincipalActive: async () => true,
            execute: async (execution) => {
              const response = {
                ...buildPendingBackgroundResponse(record),
                status: candidate,
                incomplete_details:
                  candidate === 'incomplete' ? { reason: 'max_tool_calls' as const } : null,
                output: [
                  {
                    type: 'message' as const,
                    role: 'assistant' as const,
                    status: 'completed' as const,
                    id: 'candidate-message',
                    content: [
                      {
                        type: 'output_text' as const,
                        text: 'Candidate answer',
                        annotations: [],
                        logprobs: [],
                      },
                    ],
                  },
                ],
              };
              const methods = createMethods(mongoose);
              const persistence = createResponsePersistence(
                {
                  request: { user: { id: owner.userId }, body: {} },
                  conversationId: record.conversationId,
                  agentId: record.agentId,
                  agent: { id: record.agentId },
                  ...buildResponseInputChain(
                    convertInputToMessages(JSON.parse(record.requestJSON).input),
                    record.parentMessageId,
                  ),
                },
                {
                  saveConvo: methods.saveConvo,
                  saveMessage: async (...args) => {
                    const saved = await methods.saveMessage(...args);
                    return saved
                      ? { messageId: saved.messageId, conversationId: saved.conversationId }
                      : null;
                  },
                  announceReply: async () => {},
                  resolveTitle: () => null,
                  traceFields: async () => ({ langfuseSampled: false }),
                },
              );
              await runtime.completion!.prepare(response, await persistence.prepare(response));
              expect(
                await mongoose.models.Message.findOne({
                  user: owner.userId,
                  messageId: record.responseId,
                }),
              ).toBeNull();
              if (mode === 'stop')
                await GenerationJobManager.abortJob(runtime.responseId, {
                  expectedCreatedAt: execution.createdAt,
                });
              if (mode === 'error') throw new Error('private provider diagnostics');
            },
            onSettlementError: (error) => {
              errors.push(error);
            },
          });
        } catch {
          /* The execution failure is represented by the canonical safe response. */
        } finally {
          done();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
        .send({})
        .expect(202);
      await finished;
      expect(errors).toEqual([]);
      const saved = (await scope(() => storage.read(owner, record.responseId)))!;
      expect(saved.status).toBe(mode === 'stop' ? 'cancelled' : 'failed');
      expect(saved.responseJSON).not.toContain('private provider diagnostics');
      expect(JSON.parse(saved.responseJSON!).incomplete_details).toBeNull();
      expect(saved.pendingTerminal).toBeUndefined();
      const readApp = express();
      const methods = createMethods(mongoose);
      readApp.use((req, _res, next) => {
        Object.assign(req, { user });
        tenantStorage.run(owner, next);
      });
      // Exercise the compiled host and its actual foreground fallback over committed history.
      const readHost = compiled.createBackgroundResponsesHost({
        balance: {
          holdDecision: async () => ({ ok: true, release: async () => undefined }),
          releaseDecision: async () => undefined,
        },
        isQueueReady: () => false,
        storage,
        jobs: GenerationJobManager,
        findUser: async () => user,
        getKey: async () => ({}),
        getRole: async () =>
          new mongoose.models.Role({ name: 'USER', permissions: { REMOTE_AGENTS: { USE: true } } }),
        getConfig: async () => ({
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
        }),
        isPrincipalActive: async () => true,
        getAgentPermissions: async () => PermissionBits.VIEW,
        getMessage: methods.getMessage,
        getConvoRetention: methods.getConvoRetention,
        enqueue: async () => {
          throw new Error('Retrieval must not enqueue another provider');
        },
        signingSecret: () => secret,
        onError: (error) => {
          errors.push(error);
        },
      });
      const readHandlers = readHost.handlers({
        create: (_req, res) => {
          res.sendStatus(500);
        },
        retrieve: compiled.createStoredForegroundResponseReader({
          ...methods,
          logger: { error: jest.fn() },
        }),
      });
      readApp.get('/:id', readHandlers.retrieve);
      const read = await request(readApp)
        .get('/' + record.responseId)
        .expect(200);
      expect(read.body.status).toBe(saved.status);
      expect(read.body.background).toBe(true);
      expect(read.body.error).toEqual(JSON.parse(saved.responseJSON!).error);
      expect(JSON.stringify(read.body)).not.toContain('private provider diagnostics');

      await scope(() => mongoose.models.ResponseScope.updateMany({}, { $set: { closed: true } }));
      await request(readApp)
        .get('/' + record.responseId)
        .expect(404);
      await scope(() =>
        mongoose.models.StoredResponse.deleteOne({ responseId: record.responseId }),
      );
      await request(readApp)
        .get('/' + record.responseId)
        .expect(404);

      expect(
        await scope(() =>
          mongoose.models.Message.findOne({
            user: owner.userId,
            messageId: record.responseId,
          }).lean(),
        ),
      ).toMatchObject({
        text: 'Candidate answer',
        finish_reason: mode === 'stop' ? 'cancelled' : 'failed',
        unfinished: mode === 'stop',
      });
    },
  );
});

describe('a handoff in a channel answer that ends before any text', () => {
  /** Runs a channel response whose Agent hands over and then ends early, through the same turn
   *  hooks and Stop owner as the server. */
  async function handedOver(ending: 'stop_first' | 'stop' | 'failed' | 'cut_off', written = '') {
    /* A name lookup that never answers: saving how the run ended must not wait for it. */
    const lookup = jest.fn(() => new Promise<Map<string, string>>(() => {}));
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
    });
    const channel = await scope(async () => {
      const result = await storage.reserve({
        ...owner,
        responseId: 'resp_handoff',
        requestKey: 'channel:run-1',
        fingerprint: 'fingerprint',
        agentId: 'agent',
        sourceKeyId: 'original-key',
        requestJSON: record.requestJSON,
        conversationId: '3cb257b0-56a6-40a6-b096-cd6e05f26963',
        parentMessageId: String(Constants.NO_PARENT),
      });
      if (!result.ok) throw new Error('Reservation failed');
      return result.record;
    });
    const methods = createMethods(mongoose);
    let handed!: () => void;
    const transferred = new Promise<void>((resolve) => {
      handed = resolve;
    });
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const errors: unknown[] = [];
    const { app } = fixture(async (req, res) => {
      (req as ServerRequest).config = {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: {
          agents: {
            channels: channelConfigSchema.parse({ preview: { intervalMs: 250 } }),
            remoteApi: {
              background: {
                enabled: true,
                acknowledgementTimeoutMs: 1000,
                stoppedOutputTimeoutMs: 100,
              },
            },
          },
        },
      };
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: (error) => failure.describe(error, []),
        getMessage: async () => null,
        jobs: GenerationJobManager,
        getRemoteAgentNames: lookup,
      });
      const context = createResponseContext(req.body, channel.responseId);
      const turn = createResponseTurn({
        runtime,
        context,
        requestedStore: true,
        logger: { error: jest.fn() },
      });
      const persistence = {
        saveConvo: methods.saveConvo,
        saveMessage: async (...args: Parameters<typeof methods.saveMessage>) => {
          const saved = await methods.saveMessage(...args);
          return saved
            ? { messageId: saved.messageId, conversationId: saved.conversationId }
            : null;
        },
        announceReply: async () => {},
        resolveTitle: () => null,
        traceFields: async () => ({ langfuseSampled: false }),
      };
      const aggregator = createResponseAggregator();
      const turnInput = {
        request: { user: { id: owner.userId }, body: {} },
        conversationId: channel.conversationId,
        agentId: channel.agentId,
        agent: { id: channel.agentId },
        agents: [],
        ...buildResponseInputChain(
          convertInputToMessages(JSON.parse(channel.requestJSON).input),
          channel.parentMessageId,
        ),
      };
      try {
        await executeAgentRun({
          envelope: createAgentRunEnvelope({
            protocol: 'responses',
            requestId: channel.responseId,
            receivedAt: Date.now(),
            principal: { id: owner.userId, tenantId: owner.tenantId },
            payload: req.body,
          }),
          runId: channel.responseId,
          conversationId: channel.conversationId,
          ...turn.hooks,
          afterSettle: async (execution, error) => {
            if (ending === 'stop_first') await ended;
            return turn.hooks.afterSettle(execution, error);
          },
          isPrincipalActive: async () => true,
          onSettlementError: (error) => {
            errors.push(error);
          },
          execute: async (execution) => {
            runtime.seedAggregator(aggregator);
            turn.open(
              {
                ...turnInput,
                written: () => buildAggregatedResponse(context, aggregator),
              },
              persistence,
            );
            runtime.answerPreview?.(execution);
            await runtime.processRun(
              {
                processStream: async () => {
                  aggregator.toolCalls.set('handoff', {
                    id: 'handoff',
                    name: 'lc_transfer_to_child',
                    arguments: '{}',
                  });
                  if (written) aggregator.addText(written);
                  handed();
                  if (ending === 'failed') throw new Error('The target model failed');
                  if (ending === 'cut_off') return undefined;
                  await new Promise((resolve) =>
                    execution.signal.addEventListener('abort', resolve, { once: true }),
                  );
                  return undefined;
                },
                resume: async () => undefined,
                getHandoffOutcome: () => ({
                  executionId: 'execution',
                  entryAgentId: 'agent',
                  status: 'incomplete',
                  reason: 'aborted',
                  transitions: [
                    {
                      id: 'transition',
                      depth: 0,
                      scope: 'conversation',
                      toolCallId: 'handoff',
                      sourceAgentId: 'agent',
                      targetAgentId: 'child',
                    },
                  ],
                }),
              },
              { messages: [] },
              { configurable: {}, version: 'v2' },
            );
            if (ending !== 'cut_off') return;
            await turn.stage(
              {
                ...turnInput,
                run: { getInterrupt: () => undefined },
                execution,
                transport: { type: 'json', response: res },
                response: incompleteResponse(
                  buildAggregatedResponse(context, aggregator),
                  'length',
                ),
              },
              persistence,
            );
          },
        });
      } catch {
        /* The stored response says how the run ended. */
      } finally {
        done();
      }
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(channel, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await transferred;
    if (ending === 'stop' || ending === 'stop_first') {
      const retire = createResponseRetirement({
        storage,
        jobs: GenerationJobManager,
        cleanupCheckpoint: async () => {},
      });
      expect(await scope(() => retire(owner, channel.responseId))).toBe('stopped');
    }
    end();
    await finished;
    expect(errors).toEqual([]);
    const saved = (await scope(() => storage.read(owner, channel.responseId)))!;
    const chat = { user: owner.userId, conversationId: channel.conversationId };
    expect(lookup).not.toHaveBeenCalled();
    return {
      card: () => scope(() => card(saved, lookup)),
      saved,
      response: JSON.parse(saved.responseJSON!) as ResponsesBody,
      messages: await scope(() => mongoose.models.Message.find(chat).lean()),
    };
  }
  const confirmed = [{ id: 'handoff', target: 'child', status: 'complete' }];

  /** The task cards a channel reads of the ended response. */
  async function card(saved: StoredResponseRecord, lookup: () => Promise<Map<string, string>>) {
    const service = createBackgroundResponseService({
      storage,
      authorize: async () => true,
      observe: async () => null,
      recoverTerminal: createResponseCompletion({
        storage,
        cleanupCheckpoint: async () => {},
        confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
        releaseExecution: createResponseExecutionRelease(GenerationJobManager),
      }).finish,
      enqueue: async () => {
        throw new Error('Projection must not enqueue');
      },
      resolveContinuation: async () => {
        throw new Error('Projection must not rebuild history');
      },
      cancel: async () => {},
    });
    const project = createChannelResponseProjection({
      storage,
      readResponse: service.retrieve,
      cancelResponse: service.cancel,
      getRemoteAgentNames: lookup,
    });
    const run = {
      tenantId: owner.tenantId,
      agentId: saved.agentId,
      runId: 'run-1',
      receivedAt: Date.now(),
      principal: { userId: owner.userId, channelRevision: 'revision' },
      cancellationRequested: false,
      execution: {
        protocol: 'responses' as const,
        responseId: saved.responseId,
        requestId: 'run-1',
        conversationId: saved.conversationId,
        parentMessageId: saved.parentMessageId,
      },
    } as Parameters<typeof project>[0];
    const result = await project(run, channelPreviewConfigSchema.parse({ intervalMs: 250 }));
    return result.tasks?.();
  }
  const done = [{ id: 'handoff', name: 'Agent', status: 'complete' }];

  it.each(['stop_first', 'stop'] as const)(
    'keeps the written answer and the handoff after a Stop while a name lookup hangs (%s)',
    async (ending) => {
      const { saved, response, messages, card } = await handedOver(ending, 'Half an answer');
      expect(saved.status).toBe('cancelled');
      expect(saved.channelHandoffs).toEqual(confirmed);
      expect(JSON.stringify(response.output)).toContain('Half an answer');
      expect(JSON.stringify(messages)).toContain('Half an answer');
      expect(await card()).toEqual(done);
    },
  );

  it.each(['stop_first', 'stop'] as const)(
    'keeps the handoff and stores no reply after a Stop (%s)',
    async (ending) => {
      const { saved, response, messages } = await handedOver(ending);
      expect(saved.status).toBe('cancelled');
      expect(saved.channelHandoffs).toEqual(confirmed);
      expect(response).toMatchObject({ status: 'cancelled', output: [], error: null });
      expect(messages).toEqual([]);
    },
  );

  it('keeps the handoff of a run that failed', async () => {
    const { saved, response, card } = await handedOver('failed');
    expect(await card()).toEqual(done);
    expect(saved.status).toBe('failed');
    expect(saved.channelHandoffs).toEqual(confirmed);
    expect(response.output).toEqual([]);
  });

  it('keeps the handoff of an answer that was cut off', async () => {
    const { saved, response } = await handedOver('cut_off');
    expect(saved.status).toBe('incomplete');
    expect(saved.channelHandoffs).toEqual(confirmed);
    expect(response.output).toEqual([]);
  });
});

describe('a response somebody else publishes before its worker does', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Runs one background response and holds the worker at the step where it has read its
   *  prepared result and not yet finished it, until `meanwhile` is done. */
  async function held(
    meanwhile: (service: ReturnType<typeof createBackgroundResponseService>) => Promise<void>,
    trailingWrite?: () => Promise<void>,
  ) {
    GenerationJobManager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
    });
    const methods = createMethods(mongoose);
    const reader = createResponseCompletion({
      storage,
      cleanupCheckpoint: async () => {},
      confirmExecution: createResponseExecutionConfirmation(GenerationJobManager),
      releaseExecution: createResponseExecutionRelease(GenerationJobManager),
    });
    const service = createBackgroundResponseService({
      storage,
      authorize: async () => true,
      resolveContinuation: async () => ({
        conversationId: record.conversationId,
        parentMessageId: record.parentMessageId,
      }),
      enqueue: async () => {},
      observe: async () => null,
      recoverTerminal: reader.finish,
      cancel: async () => {},
    });
    const read = storage.read.bind(storage);
    let settling = false;
    let paused = false;
    jest.spyOn(storage, 'read').mockImplementation(async (...args) => {
      const found = await read(...args);
      if (settling && !paused && found?.preparedTerminal) {
        paused = true;
        await meanwhile(service);
      }
      return found;
    });
    const stamps: string[] = [];
    const settlementErrors: unknown[] = [];
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const { app } = fixture((req, res) =>
      keyRunContext(req as RemoteRequest, res, async () => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: (error) => failure.describe(error, []),
          getMessage: async () => null,
          jobs: GenerationJobManager,
        });
        const turn = createResponseTurn({
          runtime,
          context: createResponseContext(req.body, record.responseId),
          requestedStore: true,
          logger: { error: jest.fn() },
        });
        try {
          await executeAgentRun({
            envelope: createAgentRunEnvelope({
              protocol: 'responses',
              requestId: record.responseId,
              receivedAt: Date.now(),
              principal: { id: owner.userId, tenantId: owner.tenantId },
              payload: req.body,
            }),
            runId: runtime.responseId,
            conversationId: record.conversationId,
            record: createKeyRunRecorder(methods).open(req, {
              runId: record.responseId,
              agentId: record.agentId,
              entry: 'responses',
              background: true,
            }),
            ...turn.hooks,
            beforeSettle: (execution, error) => {
              turn.beforeSettle(execution, error);
              settling = true;
            },
            isPrincipalActive: async () => true,
            onSettlementError: (error) => {
              settlementErrors.push(error);
            },
            execute: async (execution) => {
              if (trailingWrite) execution.track(trailingWrite());
              const response: ResponsesBody = {
                ...buildPendingBackgroundResponse(record),
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    status: 'completed',
                    id: 'message',
                    content: [
                      { type: 'output_text', text: 'Answer', annotations: [], logprobs: [] },
                    ],
                  },
                ],
              };
              await turn.stage(
                {
                  run: { getInterrupt: () => undefined },
                  execution,
                  agents: [],
                  request: { user: { id: owner.userId }, body: {} },
                  conversationId: record.conversationId,
                  agentId: record.agentId,
                  agent: { id: record.agentId },
                  ...buildResponseInputChain(
                    convertInputToMessages(JSON.parse(record.requestJSON).input),
                    record.parentMessageId,
                  ),
                  transport: { type: 'json', response: res },
                  response,
                },
                {
                  saveConvo: methods.saveConvo,
                  saveMessage: async (...args) => {
                    const saved = await methods.saveMessage(...args);
                    return saved
                      ? { messageId: saved.messageId, conversationId: saved.conversationId }
                      : null;
                  },
                  announceReply: (announcement) =>
                    helpers.announceReply(
                      {
                        stampConvoLastResponse: (userId, conversationId, messageId) => {
                          stamps.push(messageId);
                          return methods.stampConvoLastResponse(userId, conversationId, messageId);
                        },
                      },
                      announcement,
                    ),
                  resolveTitle: () => null,
                  traceFields: async () => ({ langfuseSampled: false }),
                },
              );
            },
          });
        } catch {
          /* The run record and the stored response say how it ended. */
        } finally {
          done();
        }
      }),
    );
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;
    const [run] = await runAsSystem(() => mongoose.models.AgentKeyRun.find({}).lean());
    return {
      paused,
      stamps,
      settlementErrors,
      run: run as unknown as { state: string; reason?: string },
      saved: (await scope(() => read(owner, record.responseId)))!,
      conversation: await scope(() =>
        mongoose.models.Conversation.findOne({
          user: owner.userId,
          conversationId: record.conversationId,
        }).lean<{ lastResponseMessageId?: string }>(),
      ),
    };
  }

  it('takes the reply a GET has just published as its own success', async () => {
    let seen: unknown;
    const result = await held(async (service) => {
      seen = await service.retrieve(owner, record.responseId);
    });
    expect(seen).toMatchObject({ ok: true, response: { status: 'completed' } });
    expect(result.paused).toBe(true);
    expect(result.settlementErrors).toEqual([]);
    expect(result.run).toMatchObject({ state: 'succeeded' });
    expect(result.stamps).toEqual([record.responseId]);
    expect(result.conversation?.lastResponseMessageId).toBe(record.responseId);
    expect(result.saved.status).toBe('completed');
  });

  it('records a reply that a Stop ended first as cancelled', async () => {
    const result = await held(async (service) => {
      await service.cancel(owner, record.responseId);
    });
    expect(result.paused).toBe(true);
    expect(result.saved.status).toBe('cancelled');
    expect(result.run).toMatchObject({ state: 'cancelled' });
    expect(result.settlementErrors).toEqual([]);
    expect(result.stamps).toEqual([record.responseId]);
  });

  it('records a reply that was published as failed as failed, and still announces it', async () => {
    const result = await held(
      async (service) => {
        await service.retrieve(owner, record.responseId);
      },
      async () => {
        throw new Error('A trailing write failed');
      },
    );
    expect(result.paused).toBe(true);
    expect(result.saved.status).toBe('failed');
    expect(result.run).toMatchObject({ state: 'failed' });
    expect(result.stamps).toEqual([record.responseId]);
  });

  it('still fails a reply whose job is gone while nobody published it', async () => {
    const result = await held(async () => {
      await GenerationJobManager.getJobStore().deleteJob(record.responseId);
    });
    expect(result.paused).toBe(true);
    expect(result.saved.preparedTerminal).toBeDefined();
    expect(result.run).toMatchObject({ state: 'failed', reason: 'run_failed' });
    expect(result.settlementErrors).toEqual([
      expect.objectContaining({ message: 'Background response terminal publication is pending' }),
    ]);
    expect(result.stamps).toEqual([]);
  });
});
