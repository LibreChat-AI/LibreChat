import { z } from 'zod';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { tool } from '@langchain/core/tools';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Run, Providers, Constants } from '@librechat/agents';
import { FakeChatModel } from '@langchain/core/utils/testing';
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import {
  createResponseStorage,
  tenantStorage,
  runAsSystem,
  createModels,
  createMethods,
} from '@librechat/data-schemas';
import {
  FileSources,
  channelConfigSchema,
  channelPreviewConfigSchema,
  Constants as ChatConstants,
} from 'librechat-data-provider';
import type { AppConfig, IRole, ResponseStorage } from '@librechat/data-schemas';
import type { BaseMessage } from '@langchain/core/messages';
import type { Agent } from 'librechat-data-provider';
import type { RunConfig } from '@librechat/agents';
import type { ResponseResumeValidationDependencies } from './resume';
import type { AgentExecutionEnrollment } from '../remote/lifecycle';
import type { ResponseExecutionRuntime } from './runtime';
import type { ReviewInterrupt } from '../hitl/interrupt';
import type { ServerRequest } from '~/types/http';
import type { createRun } from '../run';
import {
  buildAggregatedResponse,
  createAggregatorEventHandlers,
  createResponseAggregator,
  createResponseContext,
} from './service';
import {
  createBackgroundResponseWorkerAuth,
  mintResponseResumeWorkerToken,
  mintBackgroundResponseWorkerToken,
} from './worker';
import {
  createResponseCompletion,
  createResponseExecutionRelease,
  createResponseExecutionConfirmation,
} from './completion';
import {
  buildPendingAction,
  computeAgentRequestFingerprint,
  computeLegacyAgentRequestFingerprint,
} from '../hitl/policy';
import {
  getAgentCheckpointer,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} from '../checkpointer';
import { buildPendingBackgroundResponse, createBackgroundResponseService } from './background';
import { buildEffectiveToolApprovalPolicy, markToolApprovalAllowAlways } from '../hitl/allow';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createResponseResumeAdmission, createResponseResumeValidation } from './resume';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createAskUserQuestionTool } from '../hitl/askUserQuestionTool';
import { createChannelResponseProjection } from '~/channels/responses';
import { createResponseAccountingCollector } from './accounting';
import { NO_CHAT_PROJECT_CONTEXT_KEY } from '~/projects/context';
import { ContentFilterError } from '~/middleware/contentFilter';
import { createResponseDecisionSubmission } from './decision';
import { resolveToolApprovalResume } from '../hitl/resume';
import { enrollAgentExecution } from '../remote/lifecycle';
import { createResponseExecutionRuntime } from './runtime';
import { captureRunPendingAction } from '../hitl/capture';
import { cleanupResponseCheckpoint } from './checkpoint';
import { pausedOutput, stoppedOutput } from './segments';
import { createResponseRetirement } from './retirement';
import { createResponseDispatchOutbox } from './outbox';
import { buildHITLRunWiring } from '../hitl/runtime';
import { GenerationJobManagerClass } from '~/stream';
import { createAgentRunEnvelope } from '../envelope';
import { responsePrivateReasoning } from './types';
import { pauseResponseForReview } from './pause';
import { executeAgentRun } from '../remote/host';
import { createResponseReview } from './review';
import { createResponseTurn } from './turn';
import { REVIEW_EXPIRED } from './expiry';

let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
let manager: GenerationJobManagerClass;
const owner = { userId: '000000000000000000000012', tenantId: 'sdk-pause-tenant' };
const responseId = 'resp_sdk_pause';
const conversationId = 'd2a56ba6-7a13-4f8d-bf2c-8e4f46b40ec3';
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);
const checkpointer = { type: 'mongo' as const, ttl: 3600 };

function initializedReviewAgent(id: string): Parameters<typeof createRun>[0]['agents'][number] {
  return {
    id,
    name: id,
    description: null,
    created_at: 1,
    avatar: null,
    provider: 'openAI',
    model: 'fixture',
    model_parameters: {
      temperature: null,
      maxContextTokens: null,
      max_context_tokens: null,
      max_output_tokens: null,
      top_p: null,
      frequency_penalty: null,
      presence_penalty: null,
    },
  };
}

function sdkTurn(
  runtime: ResponseExecutionRuntime,
  payload: Parameters<typeof createResponseContext>[0],
) {
  return createResponseTurn({
    runtime,
    context: createResponseContext(payload, responseId),
    requestedStore: true,
    logger: { error: jest.fn() },
  });
}

function stageSDKTurn(
  turn: ReturnType<typeof createResponseTurn>,
  input: Omit<
    Parameters<ReturnType<typeof createResponseTurn>['stage']>[0],
    'agents' | 'conversationId' | 'agentId' | 'agent' | 'messages' | 'parentMessageId' | 'request'
  > & { request: ServerRequest },
) {
  const methods = createMethods(mongoose);
  return turn.stage(
    {
      ...input,
      request: { ...input.request, body: { isTemporary: false } },
      agents: [],
      conversationId,
      agentId: input.response.model,
      agent: { id: input.response.model, name: 'SDK Test Agent' },
      messages: [],
      parentMessageId: 'original-user-message',
    },
    {
      saveConvo: methods.saveConvo,
      saveMessage: async (...args) => {
        const saved = await methods.saveMessage(...args);
        return saved ? { conversationId: saved.conversationId, messageId: saved.messageId } : null;
      },
      announceReply: async () => {},
      resolveTitle: () => null,
      traceFields: async () => ({ langfuseSampled: false }),
    },
  );
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  // Some tests set the clock to the deadline of a pause, an hour ahead. Mongoose reads a heartbeat
  // that old as a lost connection, unless heartbeats are this far apart.
  await mongoose.connect(mongo.getUri(), {
    autoIndex: false,
    heartbeatFrequencyMS: 3_600_000,
  });
  createModels(mongoose);
  storage = createResponseStorage(mongoose);
});
beforeEach(async () => {
  __resetCheckpointerForTests();
  await runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope?.deleteMany({});
    await mongoose.models.Conversation.deleteMany({ user: owner.userId, conversationId });
    await mongoose.models.Message.deleteMany({ user: owner.userId, conversationId });
  });
  manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
    cleanupOnComplete: false,
  });
  manager.initialize();
});
afterEach(async () => {
  await manager.destroy();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function reserveOriginal(requestKey = 'request') {
  return storage.reserve({
    ...owner,
    responseId,
    requestKey,
    fingerprint: 'request',
    agentId: 'agent',
    sourceKeyId: 'key',
    requestJSON: JSON.stringify({
      model: 'agent',
      input: 'Ask which environment.',
      background: true,
      store: true,
    }),
    conversationId,
    parentMessageId: 'root',
  });
}

async function setup(
  onEnrolled?: (execution: AgentExecutionEnrollment) => Promise<void>,
  processRun?: ResponseExecutionRuntime['processRun'],
  toolReviews = false,
  reviewedToolName = 'review_lookup',
  requestKey?: string,
) {
  const execution = await enrollAgentExecution(
    {
      runId: responseId,
      userId: owner.userId,
      conversationId,
      agentId: 'agent',
      protocol: 'responses',
      retainTerminalPersistence: true,
      isPrincipalActive: async () => true,
    },
    { manager },
  );
  await reserveOriginal(requestKey);
  if (onEnrolled) await onEnrolled(execution);
  else
    await storage.publish(owner, responseId, 0, {
      status: 'in_progress',
      responseJSON: '{}',
      generationCreatedAt: execution.createdAt,
    });
  await execution.beginProviderExecution();
  const job = (await manager.getJob(responseId))!;
  const saver = await getAgentCheckpointer(checkpointer);
  if (!saver || !job.metadata.checkpointNamespace) throw new Error('Missing real durable saver');
  const config = {
    configurable: {
      thread_id: conversationId,
      [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: job.metadata.checkpointNamespace,
    },
    version: 'v2' as const,
  };
  let modelCalls = 0;
  let toolExecutions = 0;
  const buildRun = async (
    customHandlers?: RunConfig['customHandlers'],
    remembered?: readonly string[],
  ) => {
    const wiring = toolReviews
      ? buildHITLRunWiring(
          buildEffectiveToolApprovalPolicy({ enabled: true, allowAlways: true }, [], remembered),
        )
      : undefined;
    const run = await Run.create({
      runId: responseId,
      skipCleanup: true,
      tokenCounter: () => 1,
      customHandlers,
      humanInTheLoop: { enabled: true },
      hooks: wiring?.hooks,
      interruptingToolNames: toolReviews ? [] : ['ask_user_question'],
      graphConfig: {
        type: 'standard',
        maxContextTokens: 100_000,
        llmConfig: { provider: Providers.OPENAI, streaming: false, streamUsage: false },
        compileOptions: { checkpointer: saver },
        tools: toolReviews
          ? [
              tool(
                async ({ value }) => {
                  toolExecutions++;
                  return value;
                },
                {
                  name: reviewedToolName,
                  description: 'A reviewed lookup',
                  schema: z.object({ value: z.string() }),
                },
              ),
            ]
          : [createAskUserQuestionTool()],
      },
    });
    if (!run.Graph) throw new Error('Missing SDK graph');
    const model = new FakeChatModel({});
    model._generate = async (messages: BaseMessage[]) => {
      modelCalls++;
      const answer = messages.find((message) => message.getType() === 'tool');
      if (toolReviews) {
        const results = messages.filter((message) => message.getType() === 'tool').length;
        return {
          generations: [
            {
              text: '',
              message:
                results < 2
                  ? new AIMessageChunk({
                      content: '',
                      tool_calls: [
                        {
                          id: `review-${results + 1}`,
                          name: reviewedToolName,
                          args: { value: `result-${results + 1}` },
                        },
                      ],
                    })
                  : new AIMessageChunk({ content: 'Both reviewed calls completed.' }),
            },
          ],
        };
      }
      const message = answer
        ? new AIMessageChunk({
            content: `Received ${String(answer.content)}`,
            usage_metadata: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          })
        : new AIMessageChunk({
            content: '',
            usage_metadata: { input_tokens: 7, output_tokens: 7, total_tokens: 14 },
            tool_calls: [
              {
                id: 'ask-environment',
                name: 'ask_user_question',
                args: { questions: [{ id: 'environment', question: 'Which environment?' }] },
              },
            ],
          });
      return {
        generations: [
          { message, text: typeof message.content === 'string' ? message.content : '' },
        ],
      };
    };
    run.Graph.overrideModel = model;
    return run;
  };
  const initialAggregator = createResponseAggregator();
  const run = await buildRun(createAggregatorEventHandlers(initialAggregator));
  const input = { messages: [new HumanMessage('Ask which environment.')] };
  if (processRun) await processRun(run, input, config);
  else await run.processStream(input, config);
  const record = (await storage.read(owner, responseId))!;
  const partial = buildPendingBackgroundResponse(record);
  let unfinishedWrites = 0;
  const deps = {
    storage,
    jobs: manager,
    buildAction: async (interrupt: ReviewInterrupt) =>
      buildPendingAction(interrupt.payload, {
        streamId: responseId,
        responseMessageId: responseId,
        conversationId,
        threadId: interrupt.threadId ?? conversationId,
        runId: interrupt.checkpointNs ?? responseId,
        interruptId: interrupt.interruptId,
        ttlMs: 60_000,
        projectContextKey: 'private-project-binding',
        resumeAgentIds: ['agent'],
        requestFingerprint: computeLegacyAgentRequestFingerprint(JSON.parse(record.requestJSON)),
        requestFingerprintV2: computeAgentRequestFingerprint(JSON.parse(record.requestJSON)),
        resumeContext: {
          discoveredToolNames: ['retained_lookup'],
          responseParentMessageId: 'original-user-message',
        },
      }),
    persistUnfinished: async () => {
      await mongoose.connection
        .db!.collection('sdk_unfinished_turns')
        .insertOne({ responseId, generationCreatedAt: execution.createdAt });
      unfinishedWrites++;
    },
  };
  return {
    run,
    buildRun,
    execution,
    record,
    partial,
    visibleOutputTokens: initialAggregator.usage.outputTokens,
    config,
    deps,
    modelCalls: () => modelCalls,
    toolExecutions: () => toolExecutions,
    unfinishedWrites: () => unfinishedWrites,
  };
}

it.each([
  'live',
  'write_failure',
  'owner_deleted',
  'conversation_deleted',
  'expired',
  'owner_deleted_missing_job',
] as const)('settles a real SDK pause under %s', (outcome) =>
  scoped(async () => {
    const failPersistence = outcome === 'write_failure';
    const privateReceipt = {
      id: 'rs_' + 'c'.repeat(32),
      encrypted_content: 'lc_reason_1.checkpoint-fixture',
    };
    let pausedNamespace: string | undefined;
    const reserved = await reserveOriginal();
    if (!reserved.ok) throw new Error('Reservation failed');
    const secret = 'runtime-pause-test-secret';
    const user = new mongoose.models.User({
      _id: owner.userId,
      tenantId: owner.tenantId,
      email: 'pause@example.test',
    });
    const errors: unknown[] = [];
    const complete = jest.fn(async () => 'must not complete');
    const order: string[] = [];
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const app = express();
    app.use(express.json());
    app.use(
      createBackgroundResponseWorkerAuth(
        {
          storage,
          signingSecret: () => secret,
          findUser: async () => user,
          authorize: async () => true,
          admitResume: async () => ({ ok: false, code: 'response_resume_unavailable' }),
          onError: (error) => {
            errors.push(error);
          },
        },
        (_req, res) => {
          res.status(401).end();
        },
      ),
    );
    app.post('/', async (req, res) => {
      try {
        (req as ServerRequest).config = {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          endpoints: { agents: { checkpointer } },
        };
        (req as ServerRequest).resolvedConversation = { conversationId, codeApprovalMode: 'ask' };
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: () => 'It failed.',
          getMessage: async () => null,
          jobs: manager,
        });
        expect(
          runtime.inputChain({
            messages: [{ messageId: 'original-user-message' }],
            parentMessageId: 'original-user-message',
          }).messages,
        ).toHaveLength(1);
        expect(await runtime.graphOptions()).toMatchObject({ hitlCapable: true });
        const f = await setup(
          async (execution) => {
            await runtime.hooks.onEnrolled!(execution);
          },
          (run, input, config) =>
            runtime.processRun(run, input, {
              ...config,
              configurable: {
                thread_id: 'wrong-thread',
                [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: 'wrong-owner-namespace',
              },
            }),
        );
        f.partial[responsePrivateReasoning] = [privateReceipt];
        await runtime
          .completeTurn(
            {
              run: f.run,
              execution: f.execution,
              agents: [],
              visibleOutputTokens: 0,
              buildPartial: () => f.partial,
              persistence: {
                saveConversation: async () => {
                  order.push('conversation');
                },
                saveInput: async () => {
                  order.push('input');
                },
                saveOutput: async (partial) => {
                  order.push('output');
                  if (failPersistence) throw new Error('Injected unfinished output failure');
                  await mongoose.connection.db!.collection('runtime_unfinished_turns').insertOne({
                    responseId,
                    epoch: f.execution.createdAt,
                    responseJSON: JSON.stringify(partial),
                  });
                },
                prepareStopped: async (stopped) =>
                  JSON.stringify({ status: stopped.status, output: stopped.output }),
              },
            },
            complete,
          )
          .catch(async (error) => {
            if (!failPersistence) throw error;
            await f.execution.settle(error);
            await runtime.hooks.afterSettle!(f.execution, error);
          });
        await f.execution.settle();
        pausedNamespace = (await manager.getJob(responseId))?.metadata.checkpointNamespace;
        if (f.execution.isPaused && outcome !== 'live') {
          const methods = createMethods(mongoose);
          if (outcome.startsWith('owner_deleted')) {
            await mongoose.models.User.updateOne(
              { _id: owner.userId },
              { $set: { tenantId: owner.tenantId, email: 'pause-owner@example.test' } },
              { upsert: true },
            );
            await methods.deleteUserById(owner.userId);
          } else if (outcome === 'conversation_deleted') {
            await methods.deleteConvos(owner.userId, { conversationId });
          } else {
            await methods.saveConvo(
              { userId: owner.userId, expiredAt: new Date(Date.now() - 1000) },
              { conversationId, endpoint: 'agents' },
            );
          }
          if (outcome === 'owner_deleted_missing_job')
            await manager.getJobStore().deleteJob(responseId, f.execution.createdAt);
        }
        if (f.execution.isPaused) await runtime.hooks.afterPause!(f.execution);
        else await runtime.hooks.afterSettle!(f.execution, undefined);
        expect(f.execution.isPaused).toBe(!failPersistence);
        expect(f.modelCalls()).toBe(1);
      } catch (error) {
        errors.push(error);
        if (!res.writableEnded) res.status(500).end();
      } finally {
        done();
      }
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(reserved.record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;
    expect(errors).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    expect(order).toEqual(['conversation', 'input', 'output']);
    const record = (await storage.read(owner, responseId))!;
    if (outcome !== 'live' && !failPersistence) {
      expect(record).toBeNull();
      const retainedJob = await manager.getJob(responseId);
      if (outcome === 'owner_deleted_missing_job') expect(retainedJob).toBeUndefined();
      else
        expect(retainedJob).toMatchObject({
          status: 'aborted',
          metadata: { providerDrained: true, terminalPersistencePending: false },
        });
      expect(
        await (await getAgentCheckpointer(checkpointer))!.getTuple({
          configurable: {
            thread_id: conversationId,
            [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: pausedNamespace,
          },
        }),
      ).toBeUndefined();
      return;
    }
    if (failPersistence) {
      expect(record.status).toBe('failed');
      expect(record.review).toBeUndefined();
      expect(record.pendingTerminal).toBeUndefined();
      const job = (await manager.getJob(responseId))!;
      expect(
        await (await getAgentCheckpointer(checkpointer))!.getTuple({
          configurable: {
            thread_id: conversationId,
            [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: job.metadata.checkpointNamespace,
          },
        }),
      ).toBeUndefined();
      return;
    }
    expect(record.status).toBe('requires_action');
    expect(record.pendingTerminal).toBeUndefined();
    expect(JSON.parse(record.review!.pendingActionJSON!)).toMatchObject({
      streamId: responseId,
      responseMessageId: responseId,
      conversationId,
      payload: { type: 'ask_user_question' },
      requestFingerprintV2: expect.any(String),
      resumeContext: { startedCodeApprovalMode: 'ask' },
    });
    const saved = await mongoose.connection
      .db!.collection('runtime_unfinished_turns')
      .findOne({ responseId, epoch: record.generationCreatedAt });
    expect(JSON.parse(saved!.responseJSON)).toMatchObject({
      id: responseId,
      status: 'in_progress',
    });
    expect(JSON.parse(record.responseJSON!).output).toEqual([]);
    const stopped = JSON.parse(record.review!.stoppedTurnJSON!);
    expect(stopped.status).toBe('cancelled');
    expect(stopped.output).toEqual(pausedOutput(record.review!.partialResponseJSON));
    expect(JSON.parse(record.review!.projectionJSON!).reasoning).toEqual([privateReceipt]);
    expect(record.review!.partialResponseJSON).not.toContain(privateReceipt.encrypted_content);
    expect(record.responseJSON).not.toContain(privateReceipt.encrypted_content);
  }),
);

it('captures a real SDK question interrupt and cancels its actual durable checkpoint safely', () =>
  scoped(async () => {
    const f = await setup();
    const interrupt = f.run.getInterrupt();
    expect(interrupt?.payload.type).toBe('ask_user_question');
    expect(interrupt?.checkpointId).toEqual(expect.any(String));
    expect({
      recordId: f.record.responseId,
      executionId: f.execution.runId,
      epoch: f.record.generationCreatedAt === f.execution.createdAt,
      metadata: (await manager.getJob(responseId))!.metadata,
      partialId: f.partial.id,
      partialModel: f.partial.model,
      thread: interrupt?.threadId,
    }).toMatchObject({
      recordId: responseId,
      executionId: responseId,
      epoch: true,
      metadata: {
        userId: owner.userId,
        tenantId: owner.tenantId,
        agent_id: 'agent',
        endpoint: 'responses',
        conversationId,
        checkpointNamespace: expect.stringContaining('lcg:v2:'),
      },
      partialId: responseId,
      partialModel: 'agent',
      thread: conversationId,
    });
    expect(await pauseResponseForReview({ ...f, checkpointer }, f.deps)).toBe(true);
    await f.execution.settle();
    expect(f.execution.isPaused).toBe(true);
    expect(f.unfinishedWrites()).toBe(1);
    const saved = (await storage.read(owner, responseId))!;
    expect(saved).toMatchObject({
      status: 'requires_action',
      review: {
        checkpointId: interrupt!.checkpointId,
        checkpointNs: interrupt!.checkpointNs ?? '',
        pendingActionJSON: expect.stringContaining('Which environment?'),
      },
    });
    expect(saved.responseJSON).not.toContain('Which environment?');
    expect(saved.responseJSON).not.toContain('private-project-binding');
    const retire = createResponseRetirement({
      storage,
      jobs: manager,
      cleanupCheckpoint: cleanupResponseCheckpoint,
    });
    expect(await retire(owner, responseId)).toBe('stopped');
    expect((await storage.read(owner, responseId))?.status).toBe('cancelled');
    const saver = await getAgentCheckpointer(checkpointer);
    expect(await saver!.getTuple(f.config)).toBeUndefined();
  }));

describe('a handoff before a pause', () => {
  const transfer = { id: 'handoff', name: 'lc_transfer_to_child', arguments: '{}' };
  const confirmed = [{ id: 'handoff', target: 'child', status: 'complete' }];
  const writer = { id: 'handoff', name: 'Writer', status: 'complete' };

  /** A channel run whose Agent handed over and then paused, through the runtime's own hooks. */
  async function pausedAfterHandoff() {
    /* A name lookup that never answers: saving the pause must not wait for it. */
    const lookup = jest.fn(() => new Promise<Map<string, string>>(() => {}));
    const reserved = await reserveOriginal('channel:run-1');
    if (!reserved.ok) throw new Error('Reservation failed');
    const secret = 'handoff-pause-test-secret';
    const user = new mongoose.models.User({ _id: owner.userId, tenantId: owner.tenantId });
    const errors: unknown[] = [];
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const app = express();
    app.use(express.json());
    app.use(
      createBackgroundResponseWorkerAuth(
        {
          storage,
          signingSecret: () => secret,
          findUser: async () => user,
          authorize: async () => true,
          admitResume: async () => ({ ok: false, code: 'response_resume_unavailable' }),
          onError: (error) => {
            errors.push(error);
          },
        },
        (_req, res) => {
          res.status(401).end();
        },
      ),
    );
    app.post('/', async (req, res) => {
      try {
        (req as ServerRequest).config = {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          endpoints: {
            agents: {
              checkpointer,
              channels: channelConfigSchema.parse({ preview: { intervalMs: 250 } }),
            },
          },
        };
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: () => 'It failed.',
          getMessage: async () => null,
          jobs: manager,
          getRemoteAgentNames: lookup,
        });
        runtime.inputChain({
          messages: [{ messageId: 'original-user-message' }],
          parentMessageId: 'original-user-message',
        });
        await runtime.graphOptions();
        let enrolled!: AgentExecutionEnrollment;
        const aggregator = createResponseAggregator();
        const f = await setup(
          async (execution) => {
            enrolled = execution;
            await runtime.hooks.onEnrolled!(execution);
          },
          (run, input, config) => {
            runtime.seedAggregator(aggregator);
            runtime.answerPreview?.(enrolled);
            aggregator.toolCalls.set(transfer.id, transfer);
            return runtime.processRun(
              {
                processStream: run.processStream.bind(run),
                resume: run.resume.bind(run),
                getHandoffOutcome: () => ({
                  executionId: 'execution',
                  entryAgentId: 'agent',
                  status: 'incomplete',
                  reason: 'interrupted',
                  transitions: [
                    {
                      id: 'transition',
                      depth: 0,
                      scope: 'conversation',
                      toolCallId: transfer.id,
                      sourceAgentId: 'agent',
                      targetAgentId: 'child',
                    },
                  ],
                }),
              },
              input,
              config,
            );
          },
          false,
          undefined,
          'channel:run-1',
        );
        await runtime.completeTurn(
          {
            run: f.run,
            execution: f.execution,
            agents: [],
            visibleOutputTokens: 0,
            buildPartial: () => ({
              ...f.partial,
              output: [
                {
                  type: 'function_call' as const,
                  id: 'call-item',
                  call_id: transfer.id,
                  name: transfer.name,
                  arguments: transfer.arguments,
                  status: 'completed' as const,
                },
                {
                  type: 'function_call_output' as const,
                  id: 'output-item',
                  call_id: transfer.id,
                  output: 'Handed over',
                  status: 'completed' as const,
                },
              ],
            }),
            persistence: {
              saveConversation: async () => {},
              saveInput: async () => {},
              saveOutput: async () => {},
            },
          },
          async () => {
            throw new Error('Expected a pause');
          },
        );
        await f.execution.settle();
        await runtime.hooks.afterPause!(f.execution);
      } catch (error) {
        errors.push(error);
        if (!res.writableEnded) res.status(500).end();
      } finally {
        done();
      }
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintBackgroundResponseWorkerToken(reserved.record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;
    expect(errors).toEqual([]);
    const paused = (await storage.read(owner, responseId))!;
    expect(paused.status).toBe('requires_action');
    expect(paused.channelHandoffs).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    return paused;
  }

  const retire = () =>
    createResponseRetirement({
      storage,
      jobs: manager,
      cleanupCheckpoint: cleanupResponseCheckpoint,
    });

  it('shows the channel of the waiting run the switch that happened', () =>
    scoped(async () => {
      const record = await pausedAfterHandoff();
      const review = createResponseReview({ jobs: manager, publicBaseURL: 'http://localhost/' });
      const service = createBackgroundResponseService({
        storage,
        authorize: async () => true,
        observe: review.observe,
        recoverTerminal: createResponseCompletion({
          storage,
          cleanupCheckpoint: cleanupResponseCheckpoint,
          confirmExecution: createResponseExecutionConfirmation(manager),
          releaseExecution: createResponseExecutionRelease(manager),
        }).finish,
        enqueue: async () => {
          throw new Error('Projection must not enqueue');
        },
        resolveContinuation: async () => {
          throw new Error('Projection must not rebuild history');
        },
        cancel: async () => {},
      });
      let visible = new Map([['child', 'Writer']]);
      const project = createChannelResponseProjection({
        storage,
        readResponse: service.retrieve,
        cancelResponse: service.cancel,
        getRemoteAgentNames: async () => visible,
      });
      const run = {
        tenantId: owner.tenantId,
        agentId: record.agentId,
        runId: 'run-1',
        receivedAt: Date.now(),
        principal: { userId: owner.userId, channelRevision: 'revision' },
        cancellationRequested: false,
        execution: {
          protocol: 'responses' as const,
          responseId,
          requestId: 'run-1',
          conversationId: record.conversationId,
          parentMessageId: record.parentMessageId,
        },
      } as Parameters<typeof project>[0];
      const shown = await project(run);
      expect(shown.snapshot.status).toBe('requires_action');
      expect(await shown.tasks?.()).toEqual([writer]);
      const anonymous = [{ id: 'handoff', name: 'Agent', status: 'complete' }];
      const untitled = channelPreviewConfigSchema.parse({ taskDisplayMode: 'off' });
      expect(await (await project(run, untitled)).tasks?.()).toEqual(anonymous);
      visible = new Map();
      expect(await (await project(run)).tasks?.()).toEqual(anonymous);
    }));

  it('keeps it when the owner stops the paused run', () =>
    scoped(async () => {
      await pausedAfterHandoff();
      expect(await retire()(owner, responseId)).toBe('stopped');
      const record = (await storage.read(owner, responseId))!;
      expect(record.status).toBe('cancelled');
      expect(record.channelHandoffs).toEqual(confirmed);
    }));

  it.each(['completed', 'cancelled'] as const)(
    'keeps it when the run that goes on ends %s without having restored its handoffs',
    (status) =>
      scoped(async () => {
        const paused = await pausedAfterHandoff();
        const reserved = await storage.reserveResume(
          owner,
          responseId,
          {
            generationCreatedAt: paused.generationCreatedAt!,
            intentId: 'handoff-intent',
            actionId: paused.review!.actionId,
            previousProviderExecutionId: paused.review!.providerExecutionId,
            providerExecutionId: 'handoff-provider',
            fingerprint: 'handoff-answer',
            decisionJSON: JSON.stringify({ answer: 'staging' }),
            resolutionJSON: JSON.stringify({ answer: 'staging' }),
          },
          Date.now(),
        );
        if (!reserved.ok) throw new Error('Missing resume intent');
        const admit = createResponseResumeAdmission({
          storage,
          jobs: manager,
          authorize: async () => true,
          validate: async () => ({ ok: true, provenance: {} }),
        });
        const user = new mongoose.models.User({ _id: owner.userId, tenantId: owner.tenantId });
        const errors: unknown[] = [];
        let began!: () => void;
        const working = new Promise<void>((resolve) => {
          began = resolve;
        });
        let done!: () => void;
        const finished = new Promise<void>((resolve) => {
          done = resolve;
        });
        const app = express();
        app.use(express.json());
        app.use(
          createBackgroundResponseWorkerAuth(
            {
              storage,
              signingSecret: () => 'handoff-resume-test-secret',
              findUser: async () => user,
              authorize: async () => true,
              admitResume: (record, _user, intentId) => admit(record, record.responseId, intentId),
              onError: (error) => {
                errors.push(error);
              },
            },
            (_req, res) => {
              res.status(401).end();
            },
          ),
        );
        app.post('/', async (req, res) => {
          (req as ServerRequest).config = {
            config: {},
            fileStrategy: FileSources.local,
            imageOutputType: 'png',
            endpoints: {
              agents: {
                checkpointer,
                channels: channelConfigSchema.parse({ preview: { intervalMs: 250 } }),
              },
            },
          };
          const runtime = createResponseExecutionRuntime(req, res, {
            describeFailure: () => 'It failed.',
            getMessage: async () => null,
            jobs: manager,
          });
          try {
            await executeAgentRun(
              {
                envelope: createAgentRunEnvelope({
                  protocol: 'responses',
                  requestId: responseId,
                  receivedAt: Date.now(),
                  principal: { id: owner.userId, tenantId: owner.tenantId },
                  payload: req.body,
                }),
                runId: responseId,
                conversationId,
                ...runtime.hooks,
                isPrincipalActive: async () => true,
                execute: async (execution) => {
                  const aggregator = createResponseAggregator();
                  runtime.seedAggregator(aggregator);
                  runtime.answerPreview?.(execution);
                  await runtime.processRun(
                    {
                      processStream: async () => undefined,
                      resume: async () => {
                        began();
                        if (status === 'cancelled')
                          await new Promise((resolve) =>
                            execution.signal.addEventListener('abort', resolve, { once: true }),
                          );
                        return undefined;
                      },
                      getHandoffOutcome: () => undefined,
                    },
                    { messages: [] },
                    { configurable: {}, version: 'v2' },
                  );
                  if (status === 'completed')
                    await runtime.completion!.prepare({
                      ...buildPendingBackgroundResponse(paused),
                      status,
                    });
                },
              },
              { manager },
            );
          } catch (error) {
            errors.push(error);
          } finally {
            done();
          }
        });
        await request(app)
          .post('/')
          .set('x-lc-response-worker', '1')
          .auth(mintResponseResumeWorkerToken(reserved.record, 'handoff-resume-test-secret'), {
            type: 'bearer',
          })
          .send({})
          .expect(202);
        await working;
        if (status === 'cancelled') expect(await retire()(owner, responseId)).toBe('stopped');
        await finished;
        expect(errors).toEqual([]);
        const ended = (await storage.read(owner, responseId))!;
        expect(ended.status).toBe(status);
        expect(ended.channelHandoffs).toEqual([expect.objectContaining({ status: 'complete' })]);
      }),
  );

  it('keeps it when the pause passes its deadline', () =>
    scoped(async () => {
      const record = await pausedAfterHandoff();
      jest.spyOn(Date, 'now').mockReturnValue(record.review!.expiresAt);
      try {
        await retire()(owner, responseId, undefined, { record, error: REVIEW_EXPIRED });
      } finally {
        jest.restoreAllMocks();
      }
      const ended = (await storage.read(owner, responseId))!;
      expect(ended.status).toBe('failed');
      expect(ended.channelHandoffs).toEqual(confirmed);
    }));
});

describe('the deadline of a pause', () => {
  /** Paused by the real SDK, with the parts of the host that read, stop and recover a response. */
  async function paused() {
    const f = await setup();
    expect(await pauseResponseForReview({ ...f, checkpointer }, f.deps)).toBe(true);
    await f.execution.settle();
    const { expiresAt } = (await storage.read(owner, responseId))!.review!;
    const clock = jest.spyOn(Date, 'now');
    const completion = createResponseCompletion({
      storage,
      cleanupCheckpoint: cleanupResponseCheckpoint,
      confirmExecution: createResponseExecutionConfirmation(manager),
      releaseExecution: createResponseExecutionRelease(manager),
    });
    const retire = createResponseRetirement({
      storage,
      jobs: manager,
      cleanupCheckpoint: cleanupResponseCheckpoint,
      recoverTerminal: completion.finish,
    });
    const errors: unknown[] = [];
    const outbox = createResponseDispatchOutbox({
      storage,
      create: { enqueue: async () => {}, deliveryKey: () => 'delivery' },
      authorize: async () => true,
      retire: (record) => retire(record, record.responseId),
      finish: completion.finish,
      expire: (record) =>
        retire(record, record.responseId, undefined, { record, error: REVIEW_EXPIRED }),
      onError: (error) => errors.push(error),
      isReady: () => true,
    });
    return {
      retire,
      errors,
      pass: () => clock.mockReturnValue(expiresAt),
      recover: () => outbox.recoverPending(10, { found: false }),
      checkpoint: async () => (await getAgentCheckpointer(checkpointer))!.getTuple(f.config),
    };
  }
  /** The job's own sweep ends it at the deadline, and removes it some time later. */
  const expireJob = async () => {
    const job = (await manager.getJob(responseId))!;
    expect(await manager.expireApproval(responseId, undefined, job.createdAt)).toBe(true);
  };
  const removeJob = async () => {
    const { createdAt } = (await manager.getJob(responseId))!;
    await manager.getJobStore().deleteJob(responseId, createdAt);
  };
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['still waits', async () => {}, true],
    ['has expired', expireJob, true],
    ['is gone', async () => (await expireJob(), await removeJob()), false],
  ] as const)('ends the response when its job %s', (_state, end, cleans) =>
    scoped(async () => {
      const f = await paused();
      expect(await f.recover()).toBe(0);
      expect((await storage.read(owner, responseId))?.status).toBe('requires_action');
      f.pass();
      await end();
      expect(await f.recover()).toBe(1);
      const record = (await storage.read(owner, responseId))!;
      expect(record.status).toBe('failed');
      expect(record.pendingTerminal).toBeUndefined();
      expect(JSON.parse(record.responseJSON!)).toMatchObject({
        id: responseId,
        status: 'failed',
        error: { code: 'review_expired' },
        completed_at: expect.any(Number),
      });
      // Without the job nobody knows the checkpoint's namespace, so its own expiry removes it.
      expect((await f.checkpoint()) == null).toBe(cleans);
      expect(await f.recover()).toBe(0);
      expect(f.errors).toEqual([]);
    }),
  );

  it('lets the owner stop the response after its job is gone', () =>
    scoped(async () => {
      const f = await paused();
      f.pass();
      await expireJob();
      await removeJob();
      expect(await f.retire(owner, responseId)).toBe('stopped');
      const record = (await storage.read(owner, responseId))!;
      expect(record.status).toBe('cancelled');
      expect(JSON.parse(record.responseJSON!).error).toBeNull();
    }));

  it('leaves a response whose job is gone before the deadline', () =>
    scoped(async () => {
      const f = await paused();
      await removeJob();
      expect(await f.retire(owner, responseId)).toBe('pending');
      expect((await storage.read(owner, responseId))?.status).toBe('requires_action');
    }));
});

it.each(['cleanup', 'stage'] as const)(
  'recovers a real SDK paused Stop after %s failure with default job cleanup',
  (failure) =>
    scoped(async () => {
      manager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
        eventTransport: new InMemoryEventTransport(),
      });
      const f = await setup();
      expect(
        await pauseResponseForReview({ ...f, visibleOutputTokens: 0, checkpointer }, f.deps),
      ).toBe(true);
      await f.execution.settle();
      let failing = true;
      const originalStage = storage.stageTerminal.bind(storage);
      if (failure === 'stage')
        jest.spyOn(storage, 'stageTerminal').mockImplementation(async (...args) => {
          if (failing) throw new Error('Injected paused cancellation stage failure');
          return originalStage(...args);
        });
      const cleanup = async (
        record: Parameters<typeof cleanupResponseCheckpoint>[0],
        namespace: string,
      ) => {
        if (failure === 'cleanup' && failing)
          throw new Error('Injected paused checkpoint cleanup failure');
        await cleanupResponseCheckpoint(record, namespace);
      };
      const freshRetirement = () => {
        const completion = createResponseCompletion({
          storage,
          cleanupCheckpoint: cleanup,
          confirmExecution: createResponseExecutionConfirmation(manager),
          releaseExecution: createResponseExecutionRelease(manager),
        });
        return createResponseRetirement({
          storage,
          jobs: manager,
          cleanupCheckpoint: cleanup,
          recoverTerminal: completion.finish,
        });
      };
      await expect(freshRetirement()(owner, responseId)).rejects.toThrow();
      const saved = (await storage.read(owner, responseId))!;
      expect(saved.status).toBe('requires_action');
      if (failure === 'stage') {
        expect(saved.pendingTerminal).toBeUndefined();
        expect(await manager.getJob(responseId)).toMatchObject({
          status: 'aborted',
          createdAt: f.execution.createdAt,
          metadata: { providerDrained: true, terminalPersistencePending: true },
        });
      } else {
        expect(saved.pendingTerminal?.status).toBe('cancelled');
        expect(await manager.getJob(responseId)).toMatchObject({
          status: 'aborted',
          createdAt: f.execution.createdAt,
          metadata: {
            providerExecutionId: saved.pendingTerminal!.providerExecutionId,
            providerDrained: true,
            terminalPersistencePending: true,
          },
        });
      }
      expect(await (await getAgentCheckpointer(checkpointer))!.getTuple(f.config)).toBeDefined();
      failing = false;
      expect(await freshRetirement()(owner, responseId)).toBe('stopped');
      const cancelled = (await storage.read(owner, responseId))!;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.pendingTerminal).toBeUndefined();
      expect(await manager.getJob(responseId)).toBeUndefined();
      expect(await (await getAgentCheckpointer(checkpointer))!.getTuple(f.config)).toBeUndefined();
      expect(f.modelCalls()).toBe(1);
    }),
);

it.each(['unchanged', 'environment', 'definition', 'workspace'] as const)(
  'checks the actual resumed native-code target before SDK tool effects (%s)',
  (change) =>
    scoped(async () => {
      const f = await setup(undefined, undefined, true, Constants.BASH_TOOL);
      const agent: Parameters<typeof createRun>[0]['agents'][number] = {
        id: 'agent',
        name: 'Code agent',
        description: null,
        created_at: 1,
        avatar: null,
        provider: 'openAI',
        model: 'fixture',
        model_parameters: {
          temperature: null,
          maxContextTokens: null,
          max_context_tokens: null,
          max_output_tokens: null,
          top_p: null,
          frequency_penalty: null,
          presence_penalty: null,
        },
        codeExecutionContext: {
          baseUrl: 'https://bridge.example/v1',
          codeSessionKey: 'private-session',
          executionProfile: 'stateful',
          statefulSessions: true,
          environmentId: 'environment-a',
          bridgeWorkerId: 'worker-a',
          codeWorkspace: {
            environmentId: 'environment-a',
            workspaceId: 'project-a',
            workspaceInstanceId: 'a'.repeat(64),
            operations: ['execute_command'],
            environment: { fingerprint: 'a'.repeat(64), actions: ['typecheck'] },
          },
        },
      };
      const buildAction = f.deps.buildAction;
      f.deps.buildAction = async (interrupt) =>
        captureRunPendingAction({
          run: f.run,
          payload: interrupt.payload,
          agents: [agent],
          resumeAgentIds: ['agent'],
          aliases: [],
          context: { ...(await buildAction(interrupt)), ttlMs: 60_000 },
        });
      expect(f.toolExecutions()).toBe(0);
      expect(
        await pauseResponseForReview({ ...f, visibleOutputTokens: 0, checkpointer }, f.deps),
      ).toBe(true);
      await f.execution.settle();
      const paused = (await storage.read(owner, responseId))!;
      const action = JSON.parse(paused.review!.pendingActionJSON!);
      expect(action.codeExecutionBinding?.targets).toHaveLength(1);
      expect(JSON.stringify(action.codeExecutionBinding)).not.toContain('private-session');
      const decisions = [{ tool_call_id: 'review-1', decision: 'approve' as const }];
      const mapped = resolveToolApprovalResume(action.payload, decisions);
      if (!('resumeValue' in mapped)) throw new Error('Missing native-code decision');
      const reserved = await storage.reserveResume(
        owner,
        responseId,
        {
          generationCreatedAt: f.execution.createdAt,
          intentId: 'native-code-intent',
          actionId: action.actionId,
          previousProviderExecutionId: paused.review!.providerExecutionId,
          providerExecutionId: 'native-code-provider',
          fingerprint: 'native-code-review',
          decisionJSON: JSON.stringify({ actionId: action.actionId, decisions }),
          resolutionJSON: JSON.stringify(mapped.resumeValue),
        },
        Date.now(),
      );
      if (!reserved.ok) throw new Error('Missing native-code resume intent');
      const original = agent.codeExecutionContext!;
      const rebuiltAgent = {
        ...agent,
        codeExecutionContext: {
          ...original,
          environmentId: change === 'environment' ? 'environment-b' : original.environmentId,
          codeWorkspace: {
            ...original.codeWorkspace!,
            workspaceInstanceId:
              change === 'workspace' ? 'b'.repeat(64) : original.codeWorkspace!.workspaceInstanceId,
            environment: {
              ...original.codeWorkspace!.environment!,
              fingerprint:
                change === 'definition'
                  ? 'b'.repeat(64)
                  : original.codeWorkspace!.environment!.fingerprint,
            },
          },
        },
      };
      const admit = createResponseResumeAdmission({
        storage,
        jobs: manager,
        authorize: async () => true,
        validate: async () => ({ ok: true, provenance: {} }),
      });
      const user = new mongoose.models.User({ _id: owner.userId, tenantId: owner.tenantId });
      const errors: string[] = [];
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const app = express();
      app.use(express.json());
      app.use(
        createBackgroundResponseWorkerAuth(
          {
            storage,
            signingSecret: () => 'native-code-test-secret',
            findUser: async () => user,
            authorize: async () => true,
            admitResume: (record, _user, intentId) => admit(record, record.responseId, intentId),
            onError: () => {
              errors.push('authentication');
            },
          },
          (_req, res) => {
            res.status(401).end();
          },
        ),
      );
      app.post('/', async (req, res) => {
        (req as ServerRequest).config = {
          config: {},
          fileStrategy: FileSources.local,
          imageOutputType: 'png',
          endpoints: { agents: { checkpointer } },
        };
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: () => 'It failed.',
          getMessage: async () => null,
          jobs: manager,
        });
        try {
          await executeAgentRun(
            {
              envelope: createAgentRunEnvelope({
                protocol: 'responses',
                requestId: responseId,
                receivedAt: Date.now(),
                principal: { id: owner.userId, tenantId: owner.tenantId },
                payload: req.body,
              }),
              runId: responseId,
              conversationId,
              ...runtime.hooks,
              isPrincipalActive: async () => true,
              execute: async (execution) => {
                expect(
                  (await runtime.graphOptions([rebuiltAgent])).reviewedToolApprovals?.decisions,
                ).toEqual(decisions);
                const rebuilt = await f.buildRun();
                await runtime.processRun(rebuilt, { messages: [] }, f.config);
                await runtime.completeTurn(
                  {
                    run: rebuilt,
                    execution,
                    agents: [rebuiltAgent],
                    buildPartial: () => f.partial,
                    visibleOutputTokens: 0,
                    persistence: {
                      saveConversation: async () => {},
                      saveInput: async () => {},
                      saveOutput: async () => {},
                    },
                  },
                  async () => {
                    throw new Error('Expected the second native-code review');
                  },
                );
              },
            },
            { manager },
          );
        } catch (error) {
          errors.push(error instanceof Error ? error.name : 'unexpected');
        } finally {
          finish();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintResponseResumeWorkerToken(reserved.record, 'native-code-test-secret'), {
          type: 'bearer',
        })
        .send({})
        .expect(202);
      await finished;
      expect(f.toolExecutions()).toBe(change === 'unchanged' ? 1 : 0);
      expect(f.modelCalls()).toBe(change === 'unchanged' ? 2 : 1);
      expect(errors).toEqual(
        change === 'unchanged' ? [] : ['CodeExecutionApprovalTargetChangedError'],
      );
      expect((await storage.read(owner, responseId))?.status).toBe(
        change === 'unchanged' ? 'requires_action' : 'failed',
      );
    }),
);

it('executes reviewed SDK tool calls once across two same-epoch pauses', () =>
  scoped(async () => {
    const f = await setup(undefined, undefined, true);
    let run = f.run;
    let record = f.record;
    let execution = f.execution;
    for (let round = 0; round < 2; round++) {
      expect(run.getInterrupt()?.payload.type).toBe('tool_approval');
      expect(f.toolExecutions()).toBe(round);
      if (round === 0) {
        expect(
          await pauseResponseForReview(
            { run, record, execution, partial: f.partial, visibleOutputTokens: 0, checkpointer },
            f.deps,
          ),
        ).toBe(true);
        await execution.settle();
      }
      record = (await storage.read(owner, responseId))!;
      const action = JSON.parse(record.review!.pendingActionJSON!);
      const decisions = [{ tool_call_id: `review-${round + 1}`, decision: 'approve' as const }];
      const mapped = resolveToolApprovalResume(action.payload, decisions);
      if (!('resumeValue' in mapped)) throw new Error('Missing SDK tool decision');
      const reserved = await storage.reserveResume(
        owner,
        responseId,
        {
          generationCreatedAt: execution.createdAt,
          intentId: `repeat-intent-${round}`,
          actionId: action.actionId,
          previousProviderExecutionId: record.review!.providerExecutionId,
          providerExecutionId: `repeat-provider-${round}`,
          fingerprint: `repeat-${round}`,
          decisionJSON: JSON.stringify({ actionId: action.actionId, decisions }),
          resolutionJSON: JSON.stringify(mapped.resumeValue),
        },
        Date.now(),
      );
      expect(reserved.ok).toBe(true);
      const admit = createResponseResumeAdmission({
        storage,
        jobs: manager,
        authorize: async () => true,
        validate: async () => ({ ok: true, provenance: {} }),
      });
      const admitted = await admit(owner, responseId, `repeat-intent-${round}`);
      if (!admitted.ok) throw new Error('Missing repeated SDK admission');
      record = admitted.record;
      run = await f.buildRun();
      const nextRun = run;
      await executeAgentRun(
        {
          envelope: createAgentRunEnvelope({
            protocol: 'responses',
            requestId: responseId,
            receivedAt: Date.now(),
            principal: { id: owner.userId, tenantId: owner.tenantId },
            payload: JSON.parse(record.requestJSON),
          }),
          runId: responseId,
          conversationId,
          isPrincipalActive: async () => true,
          retainTerminalPersistence: true,
          resume: {
            generationCreatedAt: f.execution.createdAt,
            providerExecutionId: record.resume!.providerExecutionId,
          },
          execute: async (currentExecution) => {
            execution = currentExecution;
            await nextRun.resume(mapped.resumeValue, {
              ...f.config,
              configurable: {
                ...f.config.configurable,
                checkpoint_id: record.review!.checkpointId,
                checkpoint_ns: record.review!.checkpointNs,
              },
            });
            if (nextRun.getInterrupt()) {
              expect(
                await pauseResponseForReview(
                  {
                    run: nextRun,
                    record,
                    execution: currentExecution,
                    partial: f.partial,
                    visibleOutputTokens: 0,
                    checkpointer,
                  },
                  f.deps,
                ),
              ).toBe(true);
            }
          },
        },
        { manager },
      );
      if (round === 0) {
        record = (await storage.read(owner, responseId))!;
        expect(record.status).toBe('requires_action');
        expect(record.generationCreatedAt).toBe(f.execution.createdAt);
      }
    }
    expect(f.toolExecutions()).toBe(2);
    expect(f.modelCalls()).toBe(3);
    await cleanupResponseCheckpoint(
      record,
      (await manager.getJob(responseId))!.metadata.checkpointNamespace!,
    );
  }));

it('rebuilds the pinned SDK graph from the captured Mongo checkpoint and consumes the answer once', () =>
  scoped(async () => {
    const f = await setup();
    expect(await pauseResponseForReview({ ...f, checkpointer }, f.deps)).toBe(true);
    await f.execution.settle();
    expect(f.modelCalls()).toBe(1);
    const paused = (await storage.read(owner, responseId))!;
    const reserved = await storage.reserveResume(
      owner,
      responseId,
      {
        generationCreatedAt: f.execution.createdAt,
        intentId: 'sdk-resume-intent',
        actionId: paused.review!.actionId,
        previousProviderExecutionId: paused.review!.providerExecutionId,
        providerExecutionId: 'sdk-resumed-provider',
        fingerprint: 'sdk-owner-answer',
        resolutionJSON: JSON.stringify({ answers: { environment: 'staging' } }),
      },
      Date.now(),
    );
    if (!reserved.ok) throw new Error('Failed to reserve SDK resume');
    const admit = createResponseResumeAdmission({
      storage,
      jobs: manager,
      authorize: async () => true,
      // The host's full graph/tool-binding validator is a separate production integration.
      validate: async () => ({ ok: true, provenance: {} }),
    });
    const admitted = await admit(owner, responseId, 'sdk-resume-intent');
    if (!admitted.ok) throw new Error('Failed to admit SDK resume');
    const envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: 'sdk-resume-http',
      receivedAt: Date.now(),
      principal: { id: owner.userId, tenantId: owner.tenantId },
      payload: JSON.parse(admitted.record.requestJSON),
    });
    let final: ReturnType<typeof buildAggregatedResponse> | undefined;
    const response = await executeAgentRun(
      {
        envelope,
        runId: responseId,
        conversationId,
        isPrincipalActive: async () => true,
        retainTerminalPersistence: true,
        resume: {
          generationCreatedAt: f.execution.createdAt,
          providerExecutionId: 'sdk-resumed-provider',
        },
        execute: async () => {
          const aggregator = createResponseAggregator();
          const rebuilt = await f.buildRun(createAggregatorEventHandlers(aggregator));
          await rebuilt.resume(JSON.parse(admitted.record.resume!.resolutionJSON), f.config);
          expect(rebuilt.getInterrupt()).toBeUndefined();
          final = {
            ...buildAggregatedResponse(
              createResponseContext(envelope.payload, responseId),
              aggregator,
            ),
            background: true,
            store: true,
          };
          return final;
        },
        afterSettle: async () => {
          if (!final) throw new Error('Missing resumed output');
          const current = (await storage.read(owner, responseId))!;
          await cleanupResponseCheckpoint(
            current,
            (await manager.getJob(responseId))!.metadata.checkpointNamespace!,
          );
          expect(
            (
              await storage.publish(owner, responseId, current.revision, {
                status: final.status,
                responseJSON: JSON.stringify(final),
                generationCreatedAt: f.execution.createdAt,
              })
            ).ok,
          ).toBe(true);
        },
      },
      { manager },
    );
    expect(f.modelCalls()).toBe(2);
    expect(response).toMatchObject({
      id: responseId,
      model: 'agent',
      status: 'completed',
      background: true,
      store: true,
    });
    expect(JSON.stringify(response.output)).toContain('staging');
    expect(await storage.read(owner, responseId)).toMatchObject({
      status: 'completed',
      generationCreatedAt: f.execution.createdAt,
      responseJSON: JSON.stringify(response),
    });
    expect(await manager.getJob(responseId)).toMatchObject({
      status: 'complete',
      createdAt: f.execution.createdAt,
      metadata: { providerExecutionId: 'sdk-resumed-provider', providerDrained: true },
    });
  }));

it('refuses a pause it cannot show before publishing a review action', () =>
  scoped(async () => {
    const f = await setup();
    const real = f.run.getInterrupt()!;
    await expect(
      pauseResponseForReview(
        {
          ...f,
          checkpointer,
          run: {
            getInterrupt: () => ({
              ...real,
              payload: JSON.parse('{"type":"unknown_question","id":"input-1"}'),
            }),
          },
        },
        f.deps,
      ),
    ).rejects.toThrow('Unsupported response interrupt');
    expect((await storage.read(owner, responseId))?.status).toBe('in_progress');
    expect(f.unfinishedWrites()).toBe(0);
    await f.execution.settle(new Error('Unsupported pause'));
  }));

it('refuses a missing durable checkpoint before publishing a review action', () =>
  scoped(async () => {
    const f = await setup();
    const real = f.run.getInterrupt()!;
    await expect(
      pauseResponseForReview(
        {
          ...f,
          checkpointer,
          run: { getInterrupt: () => ({ ...real, checkpointId: 'not-a-durable-checkpoint' }) },
        },
        f.deps,
      ),
    ).rejects.toThrow('Response interrupt checkpoint is unavailable');
    expect((await storage.read(owner, responseId))?.status).toBe('in_progress');
    expect(f.unfinishedWrites()).toBe(0);
    await f.execution.settle(new Error('Checkpoint unavailable'));
  }));

it.each([
  'completed',
  'aborted',
  'thrown',
  'added_eager',
  'added_lazy',
  'added_graph',
  'added_graph_config',
] as const)(
  'replays a real SDK checkpoint through authenticated HTTP and the actual runtime publisher (%s)',
  (mode) =>
    scoped(async () => {
      const f = await setup();
      const prefix = createResponseAggregator();
      prefix.addText('Before the checkpoint. ');
      prefix.toolCalls.set('ask-environment', {
        id: 'ask-environment',
        name: 'ask_user_question',
        arguments: JSON.stringify({
          questions: [{ id: 'environment', question: 'Which environment?' }],
        }),
      });
      const priorAccounting = createResponseAccountingCollector({
        quote: () => ({ amount: '0.1', basis: 'application_billing' }),
      });
      priorAccounting.record({ input_tokens: 7, output_tokens: 7 });
      const partial = {
        ...f.partial,
        output: buildAggregatedResponse({ responseId, model: 'agent', createdAt: 1 }, prefix)
          .output,
        usage: {
          input_tokens: 7,
          output_tokens: 7,
          total_tokens: 14,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
        accounting: priorAccounting.snapshot(),
      };
      expect(
        await pauseResponseForReview(
          { ...f, partial, visibleOutputTokens: 7, checkpointer },
          f.deps,
        ),
      ).toBe(true);
      await f.execution.settle();
      const paused = (await storage.read(owner, responseId))!;
      const reserved = await storage.reserveResume(
        owner,
        responseId,
        {
          generationCreatedAt: f.execution.createdAt,
          intentId: 'http-sdk-intent',
          actionId: paused.review!.actionId,
          previousProviderExecutionId: paused.review!.providerExecutionId,
          providerExecutionId: 'http-sdk-provider',
          fingerprint: 'owner-answer',
          decisionJSON: JSON.stringify({
            actionId: paused.review!.actionId,
            answers: { environment: 'staging' },
          }),
          resolutionJSON: JSON.stringify({ answers: { environment: 'staging' } }),
        },
        Date.now(),
      );
      if (!reserved.ok) throw new Error('Missing HTTP SDK intent');
      const admit = createResponseResumeAdmission({
        storage,
        jobs: manager,
        authorize: async () => true,
        validate: async () => ({ ok: true, provenance: {} }),
      });
      const secret = 'isolated-sdk-http-resume-secret';
      const user = new mongoose.models.User({
        _id: owner.userId,
        tenantId: owner.tenantId,
        email: 'sdk-resume@example.test',
      });
      const errors: unknown[] = [];
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const app = express();
      app.use(express.json());
      app.use(
        createBackgroundResponseWorkerAuth(
          {
            storage,
            signingSecret: () => secret,
            findUser: async () => user,
            authorize: async (record) => record.sourceKeyId === 'key',
            admitResume: (record, _user, intentId) => admit(record, responseId, intentId),
            onError: (error) => {
              errors.push(error);
            },
          },
          (_req, res) => {
            res.status(401).end();
          },
        ),
      );
      app.post('/', async (req, res) => {
        const runtime = createResponseExecutionRuntime(req, res, {
          describeFailure: () => 'It failed.',
          getMessage: async () => null,
          jobs: manager,
        });
        const turn = sdkTurn(runtime, req.body);
        expect(
          runtime.inputChain({
            messages: [{ messageId: 'fresh-duplicate-must-not-save' }],
            parentMessageId: 'fresh-duplicate-must-not-save',
          }),
        ).toEqual({
          messages: [],
          parentMessageId: 'original-user-message',
          lastStoredId: responseId,
        });
        expect(await runtime.graphOptions([])).toMatchObject({
          sessionStartSource: 'resume',
          discoveredToolNames: ['retained_lookup'],
          reviewedToolApprovals: { decisions: [] },
        });
        const envelope = createAgentRunEnvelope({
          protocol: 'responses',
          requestId: responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: req.body,
        });
        try {
          await executeAgentRun(
            {
              envelope,
              runId: responseId,
              conversationId,
              ...turn.hooks,
              isPrincipalActive: async () => true,
              execute: async (execution) => {
                if (mode === 'aborted') {
                  await manager.abortJob(responseId, { expectedCreatedAt: execution.createdAt });
                  return;
                }
                if (mode === 'thrown') throw new Error('Private resumed provider failure');
                if (mode.startsWith('added_')) {
                  const root = initializedReviewAgent('agent');
                  const child = initializedReviewAgent('added-child');
                  const expanded = {
                    ...root,
                    subagentAgentConfigs: mode === 'added_eager' ? [child] : undefined,
                    lazySubagentConfigs:
                      mode === 'added_lazy'
                        ? [{ ...child, configId: 'added-child', resolve: async () => child }]
                        : undefined,
                    subagentGraphMemberMetadata: mode === 'added_graph' ? [child] : undefined,
                    subagentGraphConfigs:
                      mode === 'added_graph_config'
                        ? [
                            {
                              definition: {
                                type: 'added-graph',
                                name: 'Added graph',
                                description: 'Added member',
                                agent_ids: ['added-child'],
                                edges: [],
                                entry_agent_id: 'added-child',
                                result_agent_id: 'added-child',
                              },
                              memberConfigs: [child],
                            },
                          ]
                        : undefined,
                  };
                  await runtime.graphOptions([expanded]);
                  throw new Error('Expanded graph reached execution');
                }
                const aggregator = createResponseAggregator();
                runtime.seedAggregator(aggregator);
                const rebuilt = await f.buildRun(createAggregatorEventHandlers(aggregator));
                await runtime.processRun(rebuilt, { messages: [] }, f.config);
                const accounting = createResponseAccountingCollector({
                  quote: () => ({ amount: '0.2', basis: 'application_billing' }),
                });
                accounting.record({
                  input_tokens: aggregator.usage.inputTokens,
                  output_tokens: aggregator.usage.outputTokens,
                });
                expect(runtime.visibleOutputTokens(aggregator.usage.outputTokens)).toBe(12);
                await stageSDKTurn(turn, {
                  request: req as ServerRequest,
                  run: rebuilt,
                  execution,
                  response: buildAggregatedResponse(
                    createResponseContext(envelope.payload, responseId),
                    aggregator,
                    undefined,
                    accounting.snapshot(),
                  ),
                  visibleOutputTokens: aggregator.usage.outputTokens,
                  transport: { type: 'json', response: res },
                });
              },
              onSettlementError: (error) => {
                errors.push(error);
              },
            },
            { manager },
          );
        } catch (error) {
          errors.push(error);
          if (!res.writableEnded) res.status(409).end();
        } finally {
          finish();
        }
      });
      await request(app)
        .post('/')
        .set('x-lc-response-worker', '1')
        .auth(mintResponseResumeWorkerToken(reserved.record, secret), { type: 'bearer' })
        .send({ answers: { environment: 'attacker override' }, model: 'wrong-agent' })
        .expect(202);
      await finished;
      if (mode === 'completed' || mode === 'aborted') expect(errors).toEqual([]);
      else {
        expect(errors).toHaveLength(1);
        expect((errors[0] as Error).message).toBe(
          mode === 'thrown'
            ? 'Private resumed provider failure'
            : 'Response resume participants changed',
        );
      }
      let status = 'failed';
      if (mode === 'completed') status = 'completed';
      else if (mode === 'aborted') status = 'cancelled';
      const complete = (await storage.read(owner, responseId))!;
      expect(complete).toMatchObject({
        status,
        generationCreatedAt: f.execution.createdAt,
      });
      const response = JSON.parse(complete.responseJSON!);
      expect(response).toMatchObject({
        id: responseId,
        model: 'agent',
        status,
        background: true,
        store: true,
      });
      if (mode === 'completed') {
        expect(JSON.stringify(response.output)).toContain('staging');
        expect(JSON.stringify(response.output)).not.toContain('attacker override');
        expect(JSON.stringify(response.output)).toContain('Before the checkpoint.');
        expect(
          response.output.filter((item: { type: string }) => item.type === 'function_call_output'),
        ).toHaveLength(1);
        expect(response.usage).toMatchObject({
          input_tokens: 12,
          output_tokens: 12,
          total_tokens: 24,
        });
        expect(response.accounting).toMatchObject({ status: 'available', amount: '0.3' });
        expect(f.modelCalls()).toBe(2);
      } else {
        expect(response.output).toEqual(
          mode === 'aborted' ? stoppedOutput(partial.output) : partial.output,
        );
        expect(response.usage).toEqual(partial.usage);
        expect(response.accounting).toEqual(partial.accounting);
        expect(response.required_action).toBeUndefined();
        expect(JSON.stringify(response)).not.toContain('Private resumed provider failure');
        expect(f.modelCalls()).toBe(1);
        expect(f.toolExecutions()).toBe(0);
      }
      expect(await (await getAgentCheckpointer(checkpointer))!.getTuple(f.config)).toBeUndefined();
    }),
);

it('uses production validation for a real retained question and rejects changed graph, project, access and checkpoint', () =>
  scoped(async () => {
    const f = await setup();
    const requestBody = JSON.parse(f.record.requestJSON);
    const buildAction = f.deps.buildAction;
    f.deps.buildAction = async (interrupt) => ({
      ...(await buildAction(interrupt)),
      projectContextKey: NO_CHAT_PROJECT_CONTEXT_KEY,
      requestFingerprint: computeLegacyAgentRequestFingerprint(requestBody),
      requestFingerprintV2: computeAgentRequestFingerprint(requestBody),
    });
    expect(await pauseResponseForReview({ ...f, checkpointer }, f.deps)).toBe(true);
    await f.execution.settle();
    await mongoose.models.User.create({
      _id: owner.userId,
      tenantId: owner.tenantId,
      role: 'USER',
      email: 'resume-validation@example.test',
    });
    const methods = createMethods(mongoose);
    const leanUser = await methods.findUser({ _id: owner.userId });
    expect(leanUser?._id.toString()).toBe(owner.userId);
    expect(leanUser?.id).toBeUndefined();
    const agent: Agent = {
      id: 'agent',
      name: 'Agent',
      description: null,
      created_at: 1,
      avatar: null,
      provider: 'openAI',
      model: 'fixture',
      model_parameters: {
        temperature: null,
        maxContextTokens: null,
        max_context_tokens: null,
        max_output_tokens: null,
        top_p: null,
        frequency_penalty: null,
        presence_penalty: null,
      },
      tools: ['ask_user_question'],
    };
    const config: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: { agents: { checkpointer } },
    };
    let allowed = true;
    let messages: Awaited<
      ReturnType<ResponseResumeValidationDependencies['content']['getMessages']>
    > = [];
    let projectId: string | null = null;
    const validation = createResponseResumeValidation({
      jobs: manager,
      findUser: (userId) => methods.findUser({ _id: userId }),
      getConfig: async (currentUser) => {
        expect(currentUser.id).toBe(owner.userId);
        return config;
      },
      projects: {
        getConvo: async () => ({
          conversationId,
          user: owner.userId,
          tenantId: owner.tenantId,
          chatProjectId: projectId,
        }),
        getChatProjectGrant: async () => ({
          project: {
            name: 'Changed',
            user: owner.userId,
            conversationCount: 0,
            instructions: 'changed',
            contextRevision: 1,
            file_ids: [],
            tenantId: owner.tenantId,
          },
          owner: true,
          permissions: 15,
        }),
        getProjectFiles: async () => [],
      },
      content: {
        getAgentCheckpointer,
        getAgent: async () => agent,
        canAccessAgent: async (_agent, currentUser) =>
          allowed && currentUser.id === owner.userId && currentUser.tenantId === owner.tenantId,
        checkAccess: async () => true,
        getMessages: async () => messages,
        getFiles: async () => [],
        getActions: async () => [],
        getUserMemories: async () => [],
        getRoleByName: async () => ({ name: 'USER', permissions: {} }) as IRole,
        openActionMetadata: async ({ metadata }) => metadata,
      },
    });
    const paused = (await storage.read(owner, responseId))!;
    const action = JSON.parse(paused.review!.pendingActionJSON!);
    const job = (await manager.getJob(responseId))!;
    const decision = { actionId: action.actionId, answers: { environment: 'staging' } };
    const input = {
      record: paused,
      job,
      action,
      decision,
      resolution: { type: 'ask_user_question' as const, value: { answers: decision.answers } },
    };
    expect(await validation.validateDecision(input)).toBe(true);
    const pattern = { id: 'project', label: 'Project', regex: 'TOPSECRET' };
    config.filters = {
      messages: { pii: { action: 'block', starterPatterns: [], customPatterns: [pattern] } },
    };
    const asked = {
      messageId: 'original-user-message',
      parentMessageId: String(ChatConstants.NO_PARENT),
      text: 'Ask which environment.',
      isCreatedByUser: true,
    };
    // With content rules, an answer is only accepted when the message that started the run is read.
    await expect(validation.validateDecision(input)).rejects.toThrow('completely inspected');
    messages = [asked];
    expect(await validation.validateDecision(input)).toBe(true);
    const answers = { environment: 'TOPSECRET' };
    const refused = { decision: { ...decision, answers }, resolution: { ...input.resolution } };
    refused.resolution.value = { answers };
    await expect(validation.validateDecision({ ...input, ...refused })).rejects.toThrow(
      ContentFilterError,
    );
    messages = [{ ...asked, text: 'About TOPSECRET' }];
    await expect(validation.validateDecision(input)).rejects.toThrow(ContentFilterError);
    config.filters = undefined;
    allowed = false;
    expect(await validation.validateDecision(input)).toBe(false);
    allowed = true;
    projectId = 'changed';
    expect(await validation.validateDecision(input)).toBe(false);
    projectId = null;
    expect(
      await validation.validateDecision({
        ...input,
        action: { ...action, requestFingerprintV2: 'changed' },
      }),
    ).toBe(false);
    const enqueued: string[] = [];
    const submit = createResponseDecisionSubmission({
      storage,
      jobs: manager,
      authorize: async () => config,
      hold: async () => ({ ok: true, release: async () => undefined }),
      validate: validation.validateDecision,
      enqueue: async (record) => {
        enqueued.push(record.resume!.intentId);
      },
    });
    const submitted = await submit(owner, responseId, decision);
    expect(submitted.ok).toBe(true);
    expect(enqueued).toHaveLength(1);
    const admit = createResponseResumeAdmission({
      storage,
      jobs: manager,
      authorize: async () => true,
      validate: validation.validateResume,
    });
    const admitted = await admit(owner, responseId, enqueued[0]);
    expect(admitted.ok).toBe(true);
    const current = (await storage.read(owner, responseId))!;
    const rebuilt = await f.buildRun();
    await executeAgentRun(
      {
        envelope: createAgentRunEnvelope({
          protocol: 'responses',
          requestId: responseId,
          receivedAt: Date.now(),
          principal: { id: owner.userId, tenantId: owner.tenantId },
          payload: requestBody,
        }),
        runId: responseId,
        conversationId,
        isPrincipalActive: async () => true,
        retainTerminalPersistence: true,
        resume: {
          generationCreatedAt: job.createdAt,
          providerExecutionId: current.resume!.providerExecutionId,
        },
        execute: async () =>
          rebuilt.resume(JSON.parse(current.resume!.resolutionJSON), {
            ...f.config,
            configurable: {
              ...f.config.configurable,
              checkpoint_id: current.review!.checkpointId,
              checkpoint_ns: current.review!.checkpointNs,
            },
          }),
      },
      { manager },
    );
    expect(f.modelCalls()).toBe(2);
    await cleanupResponseCheckpoint(current, job.metadata.checkpointNamespace!);
    expect(await validation.validateResume(current, (await manager.getJob(responseId))!)).toEqual({
      ok: false,
    });
    expect(f.modelCalls()).toBe(2);
  }));

it('does not expose a resumable action when unfinished-turn persistence fails', () =>
  scoped(async () => {
    const f = await setup();
    const failure = new Error('private unfinished-turn storage failure');
    await expect(
      pauseResponseForReview(
        { ...f, checkpointer },
        {
          ...f.deps,
          persistUnfinished: async () => {
            throw failure;
          },
        },
      ),
    ).rejects.toBe(failure);
    await f.execution.settle(failure);
    expect(f.execution.isPaused).toBe(false);
    const record = (await storage.read(owner, responseId))!;
    expect(record.review).toBeUndefined();
    expect(record.status).toBe('in_progress');
    const job = (await manager.getJob(responseId))!;
    expect(job).toMatchObject({ status: 'error', metadata: { providerDrained: true } });
    expect(JSON.stringify(job)).not.toContain(failure.message);
  }));

it('persists a session approval before compiling the resumed SDK graph and avoids a second same-tool pause', () =>
  scoped(async () => {
    const policy = { enabled: true, allowAlways: true };
    const methods = createMethods(mongoose);
    await mongoose.models.Conversation.deleteMany({ user: owner.userId, conversationId });
    await mongoose.models.Conversation.create({
      user: owner.userId,
      conversationId,
      endpoint: 'agents',
    });
    const f = await setup(undefined, undefined, true);
    const buildAction = f.deps.buildAction;
    f.deps.buildAction = async (interrupt) => {
      const action = await buildAction(interrupt);
      if (action.payload.type !== 'tool_approval') throw new Error('Expected tool approval');
      return { ...action, payload: markToolApprovalAllowAlways(action.payload, { policy }) };
    };
    await pauseResponseForReview({ ...f, checkpointer }, f.deps);
    await f.execution.settle();
    const paused = (await storage.read(owner, responseId))!;
    const action = JSON.parse(paused.review!.pendingActionJSON!);
    const decisions = [
      { tool_call_id: 'review-1', decision: 'approve' as const, scope: 'session' as const },
    ];
    const mapped = resolveToolApprovalResume(action.payload, decisions);
    if (!('resumeValue' in mapped)) throw new Error('Missing reviewed resolution');
    const reserved = await storage.reserveResume(
      owner,
      responseId,
      {
        generationCreatedAt: f.execution.createdAt,
        intentId: 'session-intent',
        actionId: action.actionId,
        previousProviderExecutionId: paused.review!.providerExecutionId,
        providerExecutionId: 'session-provider',
        fingerprint: 'session',
        decisionJSON: JSON.stringify({ actionId: action.actionId, decisions }),
        resolutionJSON: JSON.stringify(mapped.resumeValue),
      },
      Date.now(),
    );
    if (!reserved.ok) throw new Error('Missing session reservation');
    const admit = createResponseResumeAdmission({
      storage,
      jobs: manager,
      authorize: async () => true,
      validate: async () => ({ ok: true, provenance: {} }),
    });
    const secret = 'session-sdk-secret';
    const user = new mongoose.models.User({ _id: owner.userId, tenantId: owner.tenantId });
    const errors: unknown[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = express();
    app.use(express.json());
    app.use(
      createBackgroundResponseWorkerAuth(
        {
          storage,
          signingSecret: () => secret,
          findUser: async () => user,
          authorize: async () => true,
          admitResume: (record, _user, intentId) => admit(record, responseId, intentId),
          onError: (error) => {
            errors.push(error);
          },
        },
        (_req, res) => {
          res.status(401).end();
        },
      ),
    );
    app.post('/', async (req, res) => {
      (req as ServerRequest).config = {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'png',
        endpoints: { agents: { checkpointer, toolApproval: policy } },
      };
      const writes = jest.fn(methods.addConvoToolApprovalAllows);
      const runtime = createResponseExecutionRuntime(req, res, {
        describeFailure: () => 'It failed.',
        getMessage: async () => null,
        jobs: manager,
        addConvoToolApprovalAllows: writes,
      });
      const turn = sdkTurn(runtime, req.body);
      try {
        await expect(runtime.graphOptions([])).rejects.toThrow(
          'Response remembered approval ownership unavailable',
        );
        expect(writes).not.toHaveBeenCalled();
        await executeAgentRun(
          {
            envelope: createAgentRunEnvelope({
              protocol: 'responses',
              requestId: responseId,
              receivedAt: Date.now(),
              principal: { id: owner.userId, tenantId: owner.tenantId },
              payload: req.body,
            }),
            runId: responseId,
            conversationId,
            ...turn.hooks,
            isPrincipalActive: async () => true,
            execute: async (execution) => {
              await expect(
                runtime.graphOptions([initializedReviewAgent('added-child')]),
              ).rejects.toThrow('Response resume participants changed');
              expect(writes).not.toHaveBeenCalled();
              const options = await runtime.graphOptions([]);
              expect(writes).toHaveBeenCalledTimes(1);
              expect(options.toolApprovalAllows).toEqual(['review_lookup']);
              // No loaded conversation snapshot is fabricated to carry the remembered policy.
              expect((req as ServerRequest).resolvedConversation).toBeUndefined();
              const saved = await methods.getConvo(owner.userId, conversationId);
              expect(saved?.toolApprovalAllows).toEqual(['review_lookup']);
              const aggregator = createResponseAggregator();
              runtime.seedAggregator(aggregator);
              const rebuilt = await f.buildRun(
                createAggregatorEventHandlers(aggregator),
                options.toolApprovalAllows,
              );
              await runtime.processRun(rebuilt, { messages: [] }, f.config);
              expect(rebuilt.getInterrupt()).toBeUndefined();
              await stageSDKTurn(turn, {
                request: req as ServerRequest,
                run: rebuilt,
                execution,
                response: buildAggregatedResponse(
                  createResponseContext(req.body, responseId),
                  aggregator,
                ),
                visibleOutputTokens: aggregator.usage.outputTokens,
                transport: { type: 'json', response: res },
              });
            },
          },
          { manager },
        );
      } catch (error) {
        errors.push(error);
        if (!res.writableEnded) res.status(500).end();
      } finally {
        finish();
      }
    });
    await request(app)
      .post('/')
      .set('x-lc-response-worker', '1')
      .auth(mintResponseResumeWorkerToken(reserved.record, secret), { type: 'bearer' })
      .send({})
      .expect(202);
    await finished;
    expect(errors).toEqual([]);
    expect(f.toolExecutions()).toBe(2);
    expect(f.modelCalls()).toBe(3);
    expect((await storage.read(owner, responseId))?.status).toBe('completed');
  }));

it.each([
  { kind: 'missing', ids: undefined },
  { kind: 'duplicate', ids: ['agent', 'agent'] },
  { kind: 'empty', ids: ['agent', ''] },
  { kind: 'foreign', ids: ['other-agent'] },
])('rejects an incomplete private participant witness before pause persistence: $kind', ({ ids }) =>
  scoped(async () => {
    const f = await setup();
    const buildAction = f.deps.buildAction;
    f.deps.buildAction = async (interrupt) => ({
      ...(await buildAction(interrupt)),
      resumeAgentIds: ids,
    });
    await expect(pauseResponseForReview({ ...f, checkpointer }, f.deps)).rejects.toThrow(
      'Response review action identity changed',
    );
    expect(f.unfinishedWrites()).toBe(0);
    expect((await storage.read(owner, responseId))?.status).toBe('in_progress');
    await f.execution.settle(new Error('Invalid private witness'));
  }),
);

it.each(['before_commit', 'after_commit'] as const)(
  'reconciles an ambiguous SDK pause publication %s without repeating provider work',
  (failure) =>
    scoped(async () => {
      const f = await setup();
      const original = storage.publishReview.bind(storage);
      const publish = jest.spyOn(storage, 'publishReview');
      publish.mockImplementationOnce(async (...args) => {
        if (failure === 'after_commit') expect((await original(...args)).ok).toBe(true);
        throw new Error('Injected lost database acknowledgement');
      });
      expect(await pauseResponseForReview({ ...f, checkpointer }, f.deps)).toBe(true);
      await f.execution.settle();
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
      expect(f.unfinishedWrites()).toBe(1);
      expect(f.modelCalls()).toBe(1);
      expect(f.execution.isPaused).toBe(true);
      const saved = (await storage.read(owner, responseId))!;
      expect(saved.status).toBe('requires_action');
      expect(saved.review).toEqual(publish.mock.calls[0][4]);
      expect(saved.revision).toBe(f.record.revision + 1);
    }),
);

it.each(['cancelled', 'erased', 'replaced', 'outage'] as const)(
  'does not reconcile an ambiguous SDK pause after %s',
  (failure) =>
    scoped(async () => {
      const f = await setup();
      const original = storage.publishReview.bind(storage);
      const publish = jest.spyOn(storage, 'publishReview');
      publish.mockImplementationOnce(async (...args) => {
        if (failure !== 'outage') expect((await original(...args)).ok).toBe(true);
        if (failure === 'cancelled')
          await storage.requestCancellation(owner, responseId, Date.now());
        if (failure === 'erased') await mongoose.models.StoredResponse.deleteOne({ responseId });
        if (failure === 'replaced')
          await mongoose.models.StoredResponse.updateOne(
            { responseId },
            { $set: { 'review.actionId': 'newer-action' } },
          );
        throw new Error('Injected ambiguous publication');
      });
      if (failure === 'outage')
        publish.mockImplementation(async () => {
          throw new Error('Injected persistent database outage');
        });
      await expect(pauseResponseForReview({ ...f, checkpointer }, f.deps)).rejects.toThrow();
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
      expect(f.unfinishedWrites()).toBe(1);
      expect(f.modelCalls()).toBe(1);
      const saved = await storage.read(owner, responseId);
      if (failure === 'erased') expect(saved).toBeNull();
      if (failure === 'cancelled') expect(saved?.cancellationRequestedAt).toBeDefined();
      if (failure === 'replaced') expect(saved?.review?.actionId).toBe('newer-action');
      if (failure === 'outage') expect(saved?.review).toBeUndefined();
    }),
);
