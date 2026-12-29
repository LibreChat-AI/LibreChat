/**
 * Full-wiring HITL checkpoint lifecycle e2e.
 *
 * Every HITL-specific component here is REAL: the `@librechat/agents` Run (driven by the
 * SDK's FakeChatModel scripted to call a gated tool), the PreToolUse approval hook +
 * `humanInTheLoop` wiring, the LazyMongoSaver over mongodb-memory-server, the
 * GenerationJobManager (in-memory services), and the production resume router/controller via
 * supertest. The fixture supplies request config and stubs unrelated middleware, client
 * initialization, message persistence adapters, request cleanup, and the concurrency gate.
 */
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { JSDOM } = require('jsdom');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { z } = require('zod');
const { tool } = require('@langchain/core/tools');
const { HumanMessage } = require('@langchain/core/messages');
const { Run, Providers, FakeChatModel } = require('@librechat/agents');
const { PermissionTypes, Permissions, outputProtectionSchema } = require('librechat-data-provider');
// Load the real transport and protocol without the browser barrel's Markdown dependencies.
jest.mock(
  '@librechat/chat',
  () => ({
    ...jest.requireActual('../../../../../packages/chat/src/core/transport/sse'),
    ...jest.requireActual('../../../../../packages/chat/src/core/transport/frames'),
    ...jest.requireActual('../../../../../packages/chat/src/core/protocol'),
  }),
  { virtual: true },
);
const {
  followFixedPause,
} = require('../../../../../client/src/components/Automations/fixed/stream');

let mockSchedule;
let mockMethods;
let mockSchedulesAccess = true;
const mockRole = async () => ({
  permissions: { [PermissionTypes.SCHEDULES]: { [Permissions.USE]: mockSchedulesAccess } },
});
jest.mock('~/server/services/Schedules', () => ({
  getLimits: (...args) => mockSchedule.getLimits(...args),
  claimScheduleResume: (...args) => mockSchedule.claimScheduleResume(...args),
  releaseScheduleResumeClaim: (...args) => mockSchedule.releaseScheduleResumeClaim(...args),
  finalizeScheduleResumeClaim: (...args) => mockSchedule.finalizeScheduleResumeClaim(...args),
  releaseScheduleResumeFence: (...args) => mockSchedule.releaseScheduleResumeFence(...args),
  isScheduleLive: (...args) => mockSchedule.isScheduleLive(...args),
  recordScheduleOutcome: (...args) => mockSchedule.recordScheduleOutcome(...args),
  beginFixedScheduleStop: (...args) => mockSchedule.beginFixedScheduleStop(...args),
  releaseFixedScheduleStop: (...args) => mockSchedule.releaseFixedScheduleStop(...args),
  bindFixedScheduleStop: (...args) => mockSchedule.bindFixedScheduleStop(...args),
  acknowledgeFixedScheduleStop: (...args) => mockSchedule.acknowledgeFixedScheduleStop(...args),
}));

const mockLogger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  generateCheckAccess: () => mockPass,
  checkAndIncrementPendingRequest: jest.fn(async () => ({ allowed: true })),
  decrementPendingRequest: jest.fn(async () => {}),
}));

jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: jest.fn(async (req, message) => message),
  getConvo: jest.fn(async () => null),
  getMessages: jest.fn(async () => []),
  admitFixedScheduleRun: (...args) => mockMethods.admitFixedScheduleRun(...args),
  declineFixedScheduleRun: (...args) => mockMethods.declineFixedScheduleRun(...args),
  claimFixedScheduleJob: (...args) => mockMethods.claimFixedScheduleJob(...args),
  bindFixedScheduleJob: (...args) => mockMethods.bindFixedScheduleJob(...args),
  getFixedScheduleJob: (...args) => mockMethods.getFixedScheduleJob(...args),
  findFixedScheduleOccurrence: (...args) => mockMethods.findFixedScheduleOccurrence(...args),
  findFixedSchedulePause: (...args) => mockMethods.findFixedSchedulePause(...args),
  getConvoOwnership: (...args) => mockMethods.getConvoOwnership(...args),
  listScheduleRunHistory: (...args) => mockMethods.listScheduleRunHistory(...args),
  getRoleByName: (...args) => mockRole(...args),
  getUserTextKey: (...args) => mockMethods.getUserTextKey(...args),
  addUserTextKey: (...args) => mockMethods.addUserTextKey(...args),
}));

jest.mock('~/server/cleanup', () => ({
  disposeClient: jest.fn(),
}));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: jest.fn(() => null),
  cleanupMCPRequestContextForReq: jest.fn(),
}));

const mockPass = (_req, _res, next) => next();
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => (req.user ? next() : res.sendStatus(401)),
  configMiddleware: mockPass,
  uaParser: mockPass,
  checkBan: mockPass,
  moderateText: mockPass,
  validateConvoAccess: mockPass,
  validateChatConvoAccess: mockPass,
  buildEndpointOption: mockPass,
  canAccessAgentFromBody: () => mockPass,
  requireTermsAcceptance: mockPass,
  messageIpLimiter: mockPass,
  strictConfigMiddleware: mockPass,
  messageUserLimiter: mockPass,
  loadReplayConfig: (req) =>
    jest.requireActual('@librechat/api').createReplayConfigLoader(async () => ({ config: {} }))(
      req,
    ),
  loadStreamKeepaliveMs: () => 0,
}));
jest.mock('~/server/middleware/validate/subagentThreadTurn', () => mockPass);
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/title', () => jest.fn());
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/routes/agents/v1', () => ({ v1: require('express').Router() }));
jest.mock('~/server/routes/agents/openai', () => require('express').Router());
jest.mock('~/server/routes/agents/responses', () => require('express').Router());
jest.mock('~/server/routes/agents/a2a', () => require('express').Router());
jest.mock('~/server/routes/agents/management', () => require('express').Router());
jest.mock('~/server/routes/agents/conversations', () => require('express').Router());
jest.mock('~/server/routes/agents/skills', () => require('express').Router());
jest.mock('~/server/services/Schedules/mcp', () => jest.fn());
jest.mock('~/server/services/Schedules/access', () => ({ resolveAgentFireAccess: jest.fn() }));
jest.mock('~/server/services/Schedules/consent', () => {
  const unused = jest.fn();
  return { consent: { handlers: { draft: unused, get: unused, confirm: unused, revoke: unused } } };
});
jest.mock('~/server/services/Responses', () => ({
  reviewBackgroundResponse: jest.fn(),
  submitBackgroundResponseReview: jest.fn(),
  cancelOwnerBackgroundResponse: jest.fn(),
}));
jest.mock('~/server/services/Agents/stop', () => {
  const stop = jest.requireActual('~/server/services/Agents/stop');
  return {
    ...stop,
    saveConvo: (...args) => mockMethods.saveConvo(...args),
    messages: {
      ...stop.messages,
      saveMessage: (...args) => mockMethods.saveMessage(...args),
      getMessages: (...args) => mockMethods.getMessages(...args),
    },
  };
});
jest.mock('~/server/controllers/agents/steer', () =>
  Object.assign(jest.fn(), {
    SteerDeliveryController: jest.fn(),
    SteerCancelController: jest.fn(),
    SteerArmController: jest.fn(),
  }),
);
jest.mock('~/server/controllers/agents/queuedTurns', () => ({
  AgentQueuedTurnEnqueueController: jest.fn(),
  AgentQueuedTurnEnqueueV2Controller: jest.fn(),
  AgentQueuedTurnListController: jest.fn(),
  AgentQueuedTurnCancelController: jest.fn(),
}));

// Import after mocks — these are the REAL implementations.
const {
  GenerationJobManager,
  createStreamServices,
  buildPendingAction,
  getAgentCheckpointer,
  deleteAgentCheckpoint,
  buildHITLRunWiring,
  resolveToolApprovalPolicy,
  LIBRECHAT_CHECKPOINT_NAMESPACE_KEY,
  __resetCheckpointerForTests,
} = require('@librechat/api');
const {
  createMethods,
  createModels,
  tenantStorage,
  runAsSystem,
} = require('@librechat/data-schemas');
const {
  createChatResumeContext,
  createFixedApprovalResolver,
  createOwnerTextFactory,
  createFixedDrainRecorder,
  createSchedulesService,
  createSchedulesHandlers,
  registerFixedOccurrenceJob,
  authenticateFixedDispatch,
  createAgentTriggerExecutionHost,
  generateFixedScheduleToken,
  getAgentTriggerIdempotencyKey,
  prepareAgentTriggerDelivery,
  fireSchedule,
  DEFAULT_SCHEDULE_LIMITS,
  FIXED_APPROVAL_HEADER,
  FIXED_STREAM_HEADER,
  FIXED_STOP_HEADER,
  readChatTurnState,
} = require('@librechat/api');
const AgentController = require('~/server/controllers/agents/request');
const ResumeAgentController = require('~/server/controllers/agents/resume');
const agentsRouter = require('~/server/routes/agents');
const schedulesRouter = require('~/server/routes/schedules');
const canAccess = require('~/server/services/Schedules/pause');
const { getConvo, saveMessage } = require('~/models');
const { initializeClient } = require('~/server/services/Endpoints/agents');
const chatRouter = require('~/server/routes/agents/chat');

const USER_ID = '507f1f77bcf86cd799439011';
const MONGO_CFG = { type: 'mongo', ttl: 3600 };
const GATED_TOOL = 'guarded_echo';
const CANARY = 'sk-e2eSyntheticOnly0123456789';
const REPLY = `Done after approval: ${CANARY}`;
const TOOL_RESULT = `echo:${CANARY}`;

/** Side-effect counter: proves the gated tool runs exactly once across pause+resume. */
let toolExecutions = 0;
const guardedTool = tool(async ({ text }) => `echo:${text}`, {
  name: GATED_TOOL,
  description: 'Echoes text back, but requires human approval first.',
  schema: z.object({ text: z.string() }),
});
guardedTool.func = async ({ text }) => {
  toolExecutions += 1;
  return `echo:${text}`;
};

/** Build a REAL run with the HITL wiring + durable checkpointer attached (mirrors createRun). */
async function buildHitlRun({ saver, conversationId, responses, toolCalls, runId, model }) {
  const hitl = buildHITLRunWiring(
    resolveToolApprovalPolicy({ endpoint: { enabled: true, ask: [GATED_TOOL] } }),
    { userId: USER_ID, conversationId, appConfig: {} },
  );
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      llmConfig: {
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
        streaming: true,
        streamUsage: false,
      },
      instructions: 'You are a helpful assistant.',
      tools: [guardedTool],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    customHandlers: {},
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    ...(hitl && { humanInTheLoop: hitl.humanInTheLoop, hooks: hitl.hooks }),
  });
  run.Graph.overrideModel = model ?? new FakeChatModel({ responses, toolCalls });
  return run;
}

const runConfig = (conversationId, checkpointNamespace = '') => ({
  runName: 'AgentRun',
  configurable: {
    thread_id: conversationId,
    checkpoint_ns: '',
    [LIBRECHAT_CHECKPOINT_NAMESPACE_KEY]: checkpointNamespace,
    user_id: USER_ID,
  },
  streamMode: 'values',
  version: 'v2',
});

/** The servers of the current test. */
const servers = [];

/**
 * One server per test, on 127.0.0.1. Given an app, supertest opens a port on all addresses for
 * each request, and macOS may pick one that another program holds on 127.0.0.1. That program
 * then answers the request.
 */
async function serve(app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return server;
}

/** Poll until `predicate` returns true (the resume continuation is fire-and-forget). */
async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

/** Read the initial replay without closing the socket, then collect live frames and FINAL. */
function startSse(query) {
  const frames = [];
  let resolveSync;
  const sync = new Promise((resolve) => {
    resolveSync = resolve;
  });
  let raw = '';
  query.buffer(true).parse((res, callback) => {
    let pending = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      raw += chunk;
      pending += chunk;
      const blocks = pending.split('\n\n');
      pending = blocks.pop();
      for (const block of blocks) {
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (!data || !block.startsWith('event: ')) continue;
        const frame = JSON.parse(data.slice(6));
        frames.push(frame);
        if (frame.sync) resolveSync(frame);
      }
    });
    res.on('end', () => {
      if (!res.destroyed || res.complete) callback(null, frames);
    });
  });
  const done = query.timeout({ deadline: 12_000 }).then((res) => {
    if (res.status !== 200 || !frames[0]?.sync) throw new Error(`Missing SSE sync (${res.status})`);
    return { headers: res.headers, frames, raw };
  });
  // The foreground stays open; the test owns both sockets even if an assertion throws.
  done.catch(() => {});
  const initial = Promise.race([sync, done.then(() => frames[0])]);
  initial.catch(() => {});
  return { frames, done, sync: initial, abort: () => query.abort() };
}

async function checkpointCounts(conversationId) {
  const db = mongoose.connection.db;
  return {
    checkpoints: await db
      .collection('agent_checkpoints')
      .countDocuments({ thread_id: conversationId }),
    writes: await db
      .collection('agent_checkpoint_writes')
      .countDocuments({ thread_id: conversationId }),
  };
}

let mongoServer;
let saver;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  mockMethods = createMethods(mongoose);
  await mockMethods.ensureScheduleIndexes();
  /** A key for references is made only for a user who exists. */
  await mongoose.models.User.collection.insertOne({ _id: new mongoose.Types.ObjectId(USER_ID) });
  __resetCheckpointerForTests();
  saver = await getAgentCheckpointer(MONGO_CFG);

  const streams = createStreamServices();
  GenerationJobManager.configure({
    ...streams,
    cleanupOnComplete: false,
    recordFixedDrain: createFixedDrainRecorder(mockMethods.recordFixedScheduleDrain, {
      getJob: (id) => streams.jobStore.getJob(id),
      recordPause: mockMethods.recordFixedSchedulePause,
    }),
  });
  GenerationJobManager.initialize();
}, 60000);

afterAll(async () => {
  await GenerationJobManager.destroy();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(() => {
  toolExecutions = 0;
  jest.clearAllMocks();
});

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

describe('HITL checkpoint lifecycle (full wiring)', () => {
  jest.setTimeout(30000);

  test('a clean turn (no tool gating triggered) persists NOTHING durable', async () => {
    const conversationId = `e2e-clean-${Date.now()}`;
    const run = await buildHitlRun({
      saver,
      conversationId,
      responses: ['Hello there!'],
      runId: 'resp-clean',
    });
    await run.processStream({ messages: [new HumanMessage('hi')] }, runConfig(conversationId));

    expect(run.getInterrupt?.()).toBeFalsy();
    expect(await checkpointCounts(conversationId)).toEqual({ checkpoints: 0, writes: 0 });
  });

  test('a turn that ERRORS before pausing persists NOTHING durable', async () => {
    const conversationId = `e2e-error-${Date.now()}`;
    const run = await buildHitlRun({
      saver,
      conversationId,
      responses: ['unused'],
      runId: 'resp-error',
    });
    class BoomModel extends FakeChatModel {
      // eslint-disable-next-line require-yield
      async *_streamResponseChunks() {
        throw new Error('model boom');
      }
    }
    run.Graph.overrideModel = new BoomModel({ responses: ['unused'] });

    await expect(
      run.processStream({ messages: [new HumanMessage('hi')] }, runConfig(conversationId)),
    ).rejects.toThrow('model boom');

    expect(await checkpointCounts(conversationId)).toEqual({ checkpoints: 0, writes: 0 });
  });

  test.each([
    ['policy off', undefined, undefined],
    ['B2 assistantText', 'assistantText', 'assistant_output_unsupported'],
    ['C2 toolText', 'toolText', 'tool_output_unsupported'],
  ])('%s: resume admission on a real paused checkpoint', async (_label, policy, code) => {
    const conversationId = `e2e-resume-${policy ?? 'control'}-${Date.now()}`;
    const responseMessageId = 'resp-pause-1';
    // Production creates the v2 generation before compiling/running the graph,
    // then scopes every checkpoint operation to that immutable generation.
    const job = await GenerationJobManager.createJob(conversationId, USER_ID, conversationId, {
      initialMetadata: { generationProtocolVersion: 2 },
    });
    const checkpointNamespace = job.metadata.checkpointNamespace;
    expect(checkpointNamespace).toEqual(expect.any(String));
    expect(checkpointNamespace).not.toBe(String(job.createdAt));

    // --- Turn 1: the model calls the gated tool → PreToolUse 'ask' → interrupt. ---
    const run = await buildHitlRun({
      saver,
      conversationId,
      responses: ['Let me run that.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: CANARY }, id: 'tc_1', type: 'tool_call' }],
      runId: responseMessageId,
    });
    await run.processStream(
      { messages: [new HumanMessage('run the guarded tool')] },
      runConfig(conversationId, checkpointNamespace),
    );

    const interrupt = run.getInterrupt();
    expect(interrupt?.payload?.type).toBe('tool_approval');
    expect(toolExecutions).toBe(0); // gated — must NOT have run pre-approval
    const paused = await checkpointCounts(conversationId);
    expect(paused.checkpoints).toBeGreaterThan(0); // the interrupt checkpoint is durable

    // --- Pause bookkeeping (mirrors AgentClient.handleRunInterrupt). ---
    await GenerationJobManager.updateMetadata(conversationId, {
      endpoint: 'agents',
      agent_id: 'agent-e2e',
      responseMessageId,
    });
    const pendingAction = buildPendingAction(interrupt.payload, {
      streamId: conversationId,
      conversationId,
      runId: responseMessageId,
      responseMessageId,
      ttlMs: 60_000,
    });
    expect(await GenerationJobManager.approvals.pause(conversationId, pendingAction)).toBe(true);

    // --- Turn 2: approve through the REAL controller; the thin client rebuilds a REAL run. ---
    const model = new FakeChatModel({ responses: [REPLY] });
    const provider = jest.spyOn(model, '_streamResponseChunks');
    const thinClient = {
      contentParts: [],
      artifactPromises: [],
      conversationId,
      responseMessageId,
      pendingApproval: null,
      async resumeCompletion({ resumeValue, abortController }) {
        const resumed = await buildHitlRun({
          saver,
          conversationId,
          model,
          runId: responseMessageId,
        });
        const content = await resumed.resume(resumeValue, {
          ...runConfig(conversationId, checkpointNamespace),
          signal: (abortController ?? new AbortController()).signal,
        });
        const reInterrupt = resumed.getInterrupt?.();
        if (reInterrupt?.payload) {
          this.pendingApproval = reInterrupt.payload;
        }
        this.contentParts.push(...content);
        return resumed;
      },
    };
    initializeClient.mockResolvedValue({ client: thinClient });

    const app = express();
    let config = { endpoints: { agents: { checkpointer: MONGO_CFG } }, interfaceConfig: {} };
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID };
      req.config = config;
      next();
    });
    app.use('/api/agents/chat', chatRouter);
    const server = await serve(app);
    const approve = () =>
      request(server)
        .post('/api/agents/chat/resume')
        .send({
          conversationId,
          actionId: pendingAction.actionId,
          agent_id: 'agent-e2e',
          endpoint: 'agents',
          decisions: [{ tool_call_id: 'tc_1', decision: 'approve' }],
        });

    const chunk = jest.fn();
    const done = jest.fn();
    const subscription = await GenerationJobManager.subscribe(conversationId, chunk, done);
    expect(subscription).not.toBeNull();

    if (policy) {
      const replay = () => GenerationJobManager.getResumeState(conversationId, job.createdAt);
      const before = structuredClone(await replay());
      expect(before?.pendingAction?.actionId).toBe(pendingAction.actionId);
      chunk.mockClear();
      config = {
        ...config,
        config: {
          outputProtection: outputProtectionSchema.parse({
            version: 1,
            [policy]: {
              timeoutMs: 5_000,
              starterPatterns: ['sk_prefix'],
            },
          }),
        },
      };

      await approve()
        .expect(400)
        .expect(({ body }) => {
          expect(body).toMatchObject({ code, error: 'content_filter_block' });
        });
      expect(initializeClient).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      expect(toolExecutions).toBe(0);
      expect(saveMessage).not.toHaveBeenCalled();
      expect(await replay()).toEqual(before);
      expect(chunk).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
      expect(await GenerationJobManager.getJobStatus(conversationId)).toBe('requires_action');
      expect(await checkpointCounts(conversationId)).toEqual(paused);

      // The same approval still works once protection is no longer required.
      delete config.config;
    }
    const response = await approve();

    // The ACK precedes the detached continuation and its terminal publication.
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('resuming');
    await waitFor(() => done.mock.calls.length > 0);
    expect(await GenerationJobManager.getJobStatus(conversationId)).toBe('complete');

    expect(initializeClient).toHaveBeenCalledTimes(1);
    expect(toolExecutions).toBe(1); // approved tool ran exactly ONCE across pause+resume
    expect(provider).toHaveBeenCalledTimes(1);
    expect(saveMessage).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(saveMessage.mock.calls[0][1].content);
    expect(saved).toContain(REPLY);
    expect(saved).toContain(TOOL_RESULT);
    expect(done).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(done.mock.calls[0][0])).toContain(REPLY);
    expect(JSON.stringify(done.mock.calls[0][0])).toContain(TOOL_RESULT);

    // Terminal state: the checkpoint was pruned by the REAL finalize path.
    await waitFor(async () => (await checkpointCounts(conversationId)).checkpoints === 0);
    expect(await checkpointCounts(conversationId)).toEqual({ checkpoints: 0, writes: 0 });
  });

  test.each([
    'complete',
    'lost-approval-reply',
    'recover-step-limit',
    'race-step-limit',
    'stop-paused',
    'stop-ack-failure',
    'stop-running',
  ])('only the owner can follow or stop the private checkpoint through HTTP: %s', fixedLifecycle);

  async function fixedLifecycle(mode) {
    const conversationId = randomUUID();
    const tenantId = `fixed-tenant-${mode}`;
    const recover = mode === 'recover-step-limit';
    const race = mode === 'race-step-limit';
    const stepLimit = recover || race;
    const owner = { userId: USER_ID, tenantId };
    const asOwner = (fn) => tenantStorage.run(owner, fn);
    const agentId = 'agent-e2e';
    const user = new mongoose.Types.ObjectId(USER_ID);
    const ref = {
      ...owner,
      conversationId,
      scheduleId: randomUUID(),
      scheduledFor: new Date(),
      agentId,
      deliveryKey: randomUUID(),
      anchorMessageId: randomUUID(),
      creator: randomUUID(),
      configRevision: 0,
    };
    let fixed;
    let agentAccess = 'ok';
    mockSchedule = createSchedulesService({
      methods: {
        ...mockMethods,
        getRoleByName: mockRole,
      },
      getAppConfig: async () => ({ interfaceConfig: { schedules: { fixed } } }),
      preflightMCP: async () => [],
      findUserById: async () => ({ _id: user, tenantId, role: 'USER' }),
      findBalance: async () => null,
      upsertBalance: async () => null,
      initializeNullBalance: async () => null,
      resolveAgentFireAccess: async () => agentAccess,
      getChatProjectGrant: async () => null,
      isUserDeleting: async () => false,
      enqueueAgentTrigger: async () => undefined,
      getTriggerDelivery: async () => null,
    });
    const entry = await asOwner(async () => {
      await mockMethods.saveConvo(
        { userId: USER_ID },
        { conversationId, endpoint: 'agents', agent_id: agentId },
      );
      await mockMethods.saveMessage(
        { userId: USER_ID },
        { conversationId, messageId: ref.anchorMessageId, text: 'Committed anchor' },
      );
      await mockMethods.createSchedule({
        id: ref.scheduleId,
        user,
        agent_id: agentId,
        name: 'Fixed chat',
        prompt: 'Run',
        cadence: { frequency: 'daily', hour: 8, minute: 0 },
        timezone: 'UTC',
        target: 'fixed',
        targetConversationId: conversationId,
      });
      expect(
        await mockMethods.reserveStartedRun({
          ...ref,
          user,
          firedAt: ref.scheduledFor,
          capacitySlot: 0,
          configRevision: 0,
          fixedScheduleTarget: conversationId,
        }),
      ).not.toHaveProperty('conflict');
      expect(await mockMethods.admitFixedScheduleRun(ref)).toBe(true);
      return registerFixedOccurrenceJob(
        ref,
        ref.anchorMessageId,
        mockMethods,
        GenerationJobManager,
      );
    });
    const { streamId, createdAt, checkpointNamespace } = entry;
    const responseMessageId = randomUUID();
    const userMessageId = randomUUID();
    const foreground = await asOwner(() =>
      GenerationJobManager.createJob(conversationId, USER_ID, conversationId),
    );
    const fgAction = buildPendingAction(
      { type: 'ask_user_question', question: 'Foreground?' },
      {
        streamId: conversationId,
        conversationId,
        runId: 'foreground',
        ttlMs: 60_000,
      },
    );
    expect(await GenerationJobManager.approvals.pause(conversationId, fgAction)).toBe(true);
    const foregroundRun = await buildHitlRun({
      saver,
      conversationId,
      responses: ['Foreground pause.'],
      runId: 'foreground',
      toolCalls: [
        { name: GATED_TOOL, args: { text: 'foreground' }, id: 'tc_fg', type: 'tool_call' },
      ],
    });
    await foregroundRun.processStream(
      { messages: [new HumanMessage('foreground')] },
      runConfig(conversationId, foreground.metadata.checkpointNamespace),
    );
    expect(foregroundRun.getInterrupt()).toBeTruthy();
    const foregroundCheckpoints = await checkpointCounts(conversationId);
    expect(foregroundCheckpoints.checkpoints).toBeGreaterThan(0);
    const run = await buildHitlRun({
      saver,
      conversationId,
      responses: ['Waiting.'],
      runId: responseMessageId,
      toolCalls: [{ name: GATED_TOOL, args: { text: 'fixed' }, id: 'tc_fixed', type: 'tool_call' }],
    });
    await run.processStream(
      { messages: [new HumanMessage('run fixed tool')] },
      runConfig(conversationId, checkpointNamespace),
    );
    expect(toolExecutions).toBe(0);
    const pendingAction = buildPendingAction(run.getInterrupt().payload, {
      streamId,
      conversationId,
      threadId: conversationId,
      runId: responseMessageId,
      responseMessageId,
      ttlMs: 60_000,
    });
    await GenerationJobManager.updateMetadata(
      streamId,
      {
        endpoint: 'agents',
        agent_id: agentId,
        responseMessageId,
        scheduleConfigRevision: 0,
        userMessage: {
          messageId: userMessageId,
          text: 'Run fixed tool',
          parentMessageId: ref.anchorMessageId,
        },
      },
      createdAt,
    );
    const first = (await GenerationJobManager.getJob(streamId)).metadata.providerExecutionId;
    expect(await GenerationJobManager.beginProviderExecution(streamId, createdAt, first)).toBe(
      true,
    );
    expect(
      await GenerationJobManager.approvals.pause(streamId, pendingAction, {
        expectedCreatedAt: createdAt,
        expectedProviderExecutionId: first,
        persistencePending: true,
      }),
    ).toBe(true);
    expect(
      await GenerationJobManager.approvals.finishPausePersistence(
        streamId,
        pendingAction.actionId,
        createdAt,
        first,
      ),
    ).toBe(true);
    expect(
      await GenerationJobManager.markProviderExecutionDrained(streamId, createdAt, first),
    ).toBe(true);

    const foreign = { userId: '507f1f77bcf86cd799439012', tenantId };
    const otherTenant = { ...owner, tenantId: 'other-tenant' };
    const privateText = 'Private replay text.';
    const hidden = 'private-provider-metadata';
    GenerationJobManager.setContentParts(
      streamId,
      [
        { type: 'text', text: privateText, hidden, streamId },
        { type: 'think', think: hidden },
      ],
      createdAt,
    );
    GenerationJobManager.setContentParts(
      conversationId,
      [{ type: 'text', text: 'Foreground replay text.' }],
      foreground.createdAt,
    );
    let releaseResume;
    const resumeGate = new Promise((resolve) => {
      releaseResume = resolve;
    });
    let continuation;
    let resumed;

    const initialize = jest.fn(async ({ req, checkpointNamespace: namespace }) => ({
      client: {
        contentParts: [],
        artifactPromises: [],
        async resumeCompletion({ resumeValue, abortController }) {
          expect(this.conversationId).toBe(conversationId);
          expect(this.checkpointNamespace).toBe(checkpointNamespace);
          expect(namespace).toBe(checkpointNamespace);
          expect(readChatTurnState(req).streamId).toBe(streamId);
          const live = await GenerationJobManager.getJob(streamId);
          expect(live.status).toBe('running');
          expect(live.metadata.providerExecutionStartedId).not.toBe(first);
          const occurrence = await mongoose.models.ScheduleRun.findOne({
            scheduleId: ref.scheduleId,
          })
            .select('+fixedResumeAttempt')
            .lean();
          expect(occurrence).toMatchObject({
            status: 'started',
            fixedResumeAttempt: live.metadata.providerExecutionStartedId,
          });
          if (mode === 'stop-running') {
            this.contentParts.push({ type: 'text', text: 'Private continuation.' });
            resumed = live.metadata.providerExecutionStartedId;
            await new Promise((resolve) => {
              if (abortController.signal.aborted) resolve();
              else abortController.signal.addEventListener('abort', resolve, { once: true });
            });
            return;
          }
          await resumeGate;
          const rebuilt = await buildHitlRun({
            saver,
            conversationId,
            responses: ['Done.'],
            runId: responseMessageId,
          });
          await rebuilt.resume(resumeValue, {
            ...runConfig(this.conversationId, namespace),
            signal: abortController.signal,
          });
          expect(rebuilt.getInterrupt()).toBeFalsy();
          await GenerationJobManager.emitChunk(
            streamId,
            {
              event: 'on_run_step',
              data: { streamId, raw: hidden },
            },
            { expectedCreatedAt: createdAt },
          );
          await GenerationJobManager.emitChunk(
            streamId,
            {
              event: 'on_message_delta',
              data: {
                streamId,
                delta: { content: { type: 'text', text: 'Live text.', hidden } },
              },
            },
            { expectedCreatedAt: createdAt },
          );
          this.stepLimitReached = stepLimit;
          this.contentParts.push({ type: 'text', text: 'Done.', hidden });
        },
      },
    }));
    const app = express();
    const jobs = GenerationJobManager;
    const settle = jest.spyOn(mockSchedule, 'recordScheduleOutcome');
    if (recover) settle.mockResolvedValue(false);
    if (race) {
      settle.mockImplementationOnce(async () => {
        expect(await mockSchedule.reconcileRetainedJobs()).toBeGreaterThan(0);
        return false;
      });
    }
    // The fixture supplies the authenticated principal before the real chat resume middleware.
    app.use(express.json(), (req, _res, next) => {
      const principal = {
        'Bearer owner': owner,
        'Bearer foreign': foreign,
        'Bearer other-tenant': otherTenant,
      }[req.get('authorization')];
      if (!principal) return next();
      req.user = { id: principal.userId, tenantId: principal.tenantId, role: 'USER' };
      req.config = {
        endpoints: { agents: { checkpointer: MONGO_CFG } },
        interfaceConfig: { schedules: { fixed: true, fixedDispatch: true } },
      };
      tenantStorage.run(principal, next);
    });
    const router = express.Router();
    router.use(
      createChatResumeContext({
        jobs,
        resolveFixed: createFixedApprovalResolver({
          getOwnerText: createOwnerTextFactory('schedules', mockMethods),
          canAccess,
          registry: mockMethods,
          jobs,
        }),
        onError: mockLogger.error,
      }),
    );
    router.post('/resume', (req, res, next) => {
      continuation = ResumeAgentController(req, res, next, initialize);
      return continuation.catch(next);
    });
    app.use('/api/agents/chat', router);
    app.use('/api/agents', agentsRouter);
    app.use('/api/schedules', schedulesRouter);
    const server = await serve(app);
    const history = await request(server)
      .get('/api/schedules/runs')
      .set('Authorization', 'Bearer owner');
    expect(history.status).toBe(200);
    expect(history.body.runs).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        status: 'requires_action',
        conversationId,
      }),
    ]);
    const issue = (auth = 'owner', id = history.body.runs[0].id) =>
      request(server).get(`/api/schedules/runs/${id}/pause`).set('Authorization', `Bearer ${auth}`);
    const stopPath = `/api/schedules/runs/${history.body.runs[0].id}/stop`;
    const issueStop = (auth = 'owner') =>
      request(server).get(stopPath).set('Authorization', `Bearer ${auth}`);
    const stop = (reference, auth = 'owner', data = { conversationId }) =>
      request(server)
        .post(stopPath)
        .set('Authorization', `Bearer ${auth}`)
        .set(FIXED_STOP_HEADER, reference)
        .send(data);
    expect((await issue()).status).toBe(404);
    expect((await issueStop()).status).toBe(200);
    fixed = true;
    expect((await issue('anonymous')).status).toBe(401);
    expect((await issue('foreign')).status).toBe(404);
    expect((await issue('other-tenant')).status).toBe(404);
    expect((await issue('owner', new mongoose.Types.ObjectId().toString())).status).toBe(404);
    const issued = await issue();
    expect(issued.status).toBe(200);
    expect(issued.headers['cache-control']).toBe('no-store');
    expect(issued.body).toEqual({
      conversationId,
      scheduledFor: ref.scheduledFor.toISOString(),
      agentId,
      generationCreatedAt: createdAt,
      actionId: pendingAction.actionId,
      expiresAt: pendingAction.expiresAt,
      payload: pendingAction.payload,
      approvalRef: expect.any(String),
      streamRef: expect.any(String),
    });
    const { approvalRef: token, streamRef: streamToken } = issued.body;
    expect(token).not.toBe(streamToken);
    const abort = await request(server)
      .post('/api/agents/chat/abort')
      .set('Authorization', 'Bearer owner')
      .set(FIXED_STREAM_HEADER, streamToken)
      .send({ streamId, conversationId, generationCreatedAt: createdAt });
    expect(abort.status).toBe(404);
    expect(abort.text).not.toContain(streamId);
    expect(await jobs.getJob(streamId)).toMatchObject({ status: 'requires_action', createdAt });
    for (const value of [streamId, ref.deliveryKey, checkpointNamespace, first]) {
      expect(issued.text).not.toContain(value);
      expect(history.text).not.toContain(value);
    }
    const reloaded = await issue();
    expect(reloaded.body).toEqual({
      ...issued.body,
      approvalRef: expect.any(String),
      streamRef: expect.any(String),
    });
    expect(reloaded.body.approvalRef).not.toBe(token);

    const issuedStop = await issueStop();
    expect(issuedStop.status).toBe(200);
    expect(issuedStop.headers['cache-control']).toBe('no-store');
    expect(issuedStop.body).toEqual({
      conversationId,
      paused: true,
      expiresAt: expect.any(Number),
      stopRef: expect.any(String),
    });
    const stopRef = issuedStop.body.stopRef;
    for (const denied of [
      await issueStop('foreign'),
      await issueStop('other-tenant'),
      await stop(stopRef, 'foreign'),
      await stop(stopRef, 'other-tenant'),
      await stop(streamToken),
      await stop(token),
      await stop(stopRef, 'owner', { conversationId, streamId }),
      await stop(stopRef, 'owner', { conversationId: streamId }),
      await request(server)
        .post('/api/agents/chat/abort')
        .set('Authorization', 'Bearer owner')
        .set(FIXED_STOP_HEADER, stopRef)
        .send({ conversationId }),
    ]) {
      expect(denied.status).toBe(404);
      expect(denied.text).not.toContain(streamId);
    }
    expect((await issueStop('anonymous')).status).toBe(401);
    const assertStopped = async (reference, expectedText, execution) => {
      if (mode === 'stop-ack-failure') {
        const ack = jest
          .spyOn(mockSchedule, 'acknowledgeFixedScheduleStop')
          .mockRejectedValueOnce(new Error('Mongo acknowledgement unavailable'));
        const stopped = await stop(reference);
        expect(stopped.status).toBe(503);
        const [attempt] = ack.mock.calls[0];
        expect(await asOwner(() => mockMethods.getFixedScheduleJob(ref, 'drain'))).toBeNull();
        const store = jobs.getJobStore();
        const { finalEvent } = await store.getJob(streamId);
        expect(JSON.parse(finalEvent)).toMatchObject({ final: true, aborted: true });
        expect(
          await asOwner(() =>
            mockMethods.acknowledgeFixedScheduleStop({
              ...attempt,
              attempt: randomUUID(),
            }),
          ),
        ).toBe(false);
        await asOwner(() =>
          mockMethods.recoverFixedScheduleStop({
            ...attempt,
            streamId,
            checkpointNamespace,
            providerExecutionId: randomUUID(),
          }),
        );
        await store.updateJob(
          streamId,
          {
            finalEvent: JSON.stringify({ final: true, reconcile: true, aborted: true }),
          },
          createdAt,
        );
        await mockSchedule.reconcileRetainedJobs();
        expect(await asOwner(() => mockMethods.getFixedScheduleJob(ref, 'drain'))).toBeNull();
        expect(await asOwner(() => mockMethods.getConvo(USER_ID, conversationId))).toMatchObject({
          conversationId,
        });
        expect(await asOwner(() => mockMethods.hasFixedScheduleHoldForUser(USER_ID))).toBe(true);
        await store.updateJob(streamId, { finalEvent }, createdAt);
        await mockSchedule.reconcileRetainedJobs();
        expect(ack).toHaveBeenCalledTimes(1);
      } else {
        const stopped = await stop(reference);
        expect(stopped.status).toBe(204);
        expect(stopped.text).toBe('');
      }
      expect((await stop(reference)).status).toBe(404);
      const settled = await asOwner(() =>
        mongoose.models.ScheduleRun.findOne({ scheduleId: ref.scheduleId })
          .select(
            '+fixedScheduleTarget +fixedDrainExecution +fixedStopAttempt +fixedStopAcknowledged +fixedStopExecution +capacitySlot',
          )
          .lean(),
      );
      expect(settled).toMatchObject({
        status: 'interrupted',
        conversationId,
        bookkept: true,
        fixedDrainExecution: execution,
        fixedStopExecution: execution,
        fixedStopAttempt: expect.any(String),
        fixedStopAcknowledged: settled.fixedStopAttempt,
      });
      expect(settled.fixedScheduleTarget).toBeUndefined();
      expect(settled.capacitySlot).toBeUndefined();
      const messages = await asOwner(() =>
        mockMethods.getMessages({ user: USER_ID, conversationId }),
      );
      expect(messages.map(({ messageId }) => messageId).sort()).toEqual(
        [ref.anchorMessageId, userMessageId, responseMessageId].sort(),
      );
      expect(messages.find(({ messageId }) => messageId === responseMessageId)).toMatchObject({
        conversationId,
        parentMessageId: userMessageId,
        unfinished: true,
        text: expectedText,
      });
      expect(await jobs.getJob(streamId)).toBeUndefined();
      expect(await jobs.getJob(conversationId)).toMatchObject({
        createdAt: foreground.createdAt,
        status: 'requires_action',
        metadata: { pendingAction: { actionId: fgAction.actionId } },
      });
      expect(await checkpointCounts(conversationId)).toEqual(foregroundCheckpoints);
    };

    const body = {
      conversationId,
      actionId: pendingAction.actionId,
      generationCreatedAt: createdAt,
      agent_id: agentId,
      endpoint: 'agents',
      decisions: [{ tool_call_id: 'tc_fixed', decision: 'approve' }],
    };
    const post = (data = body, auth = 'owner', reference = token) =>
      request(server)
        .post('/api/agents/chat/resume')
        .set('Authorization', `Bearer ${auth}`)
        .set(FIXED_APPROVAL_HEADER, reference)
        .send(data);
    for (const denied of [
      await post({ ...body, generationCreatedAt: createdAt - 1 }),
      await post(body, 'owner', streamToken),
      await post(body, 'owner', stopRef),
      await request(server)
        .post('/api/agents/chat/resume')
        .set('Authorization', 'Bearer owner')
        .set(FIXED_STREAM_HEADER, streamToken)
        .send({
          ...body,
          actionId: fgAction.actionId,
          generationCreatedAt: foreground.createdAt,
        }),
      await post({ ...body, actionId: fgAction.actionId }),
      await post({ ...body, userId: USER_ID, tenantId }, 'foreign'),
    ]) {
      expect(denied.status).toBe(409);
      expect(denied.body).toEqual({ code: 'FIXED_RESUME_TARGET_CHANGED' });
    }
    expect(initialize).not.toHaveBeenCalled();
    const raw = await request(server)
      .post('/api/agents/chat/resume')
      .set('Authorization', 'Bearer owner')
      .send({ ...body, conversationId: streamId });
    expect(raw.status).toBe(404);
    expect(raw.text).not.toContain(streamId);
    const foregroundPath = `/api/agents/chat/stream/${conversationId}?resume=true`;
    const privatePath = `/api/agents/chat/fixed/stream/${conversationId}`;
    const get = (path, reference, auth = 'owner') => {
      const query = request(server)
        .get(path)
        .set('Authorization', `Bearer ${auth}`)
        .set('x-librechat-generation-protocol', '2');
      return reference == null ? query : query.set(FIXED_STREAM_HEADER, reference);
    };
    for (const denied of [
      await get(privatePath),
      await get(privatePath, token),
      await get(privatePath, stopRef),
      await get(privatePath, 'malformed-reference'),
      await get(privatePath, streamToken, 'foreign'),
      await get(privatePath, streamToken, 'other-tenant'),
      await get(privatePath.replace(conversationId, randomUUID()), streamToken),
      await get(foregroundPath, streamToken),
      await get(foregroundPath).set(FIXED_APPROVAL_HEADER, token),
    ]) {
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual({ code: 'FIXED_STREAM_NOT_FOUND' });
    }
    expect((await get(privatePath, streamToken, 'anonymous')).status).toBe(401);
    for (const revoke of [
      () => {
        fixed = false;
        return () => {
          fixed = true;
        };
      },
      () => {
        mockSchedulesAccess = false;
        return () => {
          mockSchedulesAccess = true;
        };
      },
      () => {
        agentAccess = 'forbidden';
        return () => {
          agentAccess = 'ok';
        };
      },
    ]) {
      const restore = revoke();
      try {
        expect([403, 404]).toContain((await issue()).status);
        expect((await post()).status).toBe(409);
        expect((await get(privatePath, streamToken)).status).toBe(404);
      } finally {
        restore();
      }
    }
    const clock = jest.spyOn(Date, 'now').mockReturnValue(pendingAction.expiresAt);
    try {
      expect((await issue()).status).toBe(404);
      expect((await stop(stopRef)).status).toBe(404);
      expect((await post()).status).toBe(409);
      expect((await get(privatePath, streamToken)).status).toBe(404);
    } finally {
      clock.mockRestore();
    }

    for (const route of ['stream', 'fixed/stream']) {
      const denied = await get(
        `/api/agents/chat/${route}/${encodeURIComponent(streamId)}`,
        streamToken,
      );
      expect(denied.status).toBe(404);
      expect(denied.text).not.toContain(streamId);
    }

    if (mode === 'stop-paused' || mode === 'stop-ack-failure') {
      const privateStream = startSse(get(privatePath, streamToken));
      let reattached;
      try {
        await privateStream.sync;
        await assertStopped(stopRef, `${privateText} ${hidden}`, first);
        const stoppedStream = await privateStream.done;
        expect(stoppedStream.frames.at(-1)).toMatchObject({ final: true, aborted: true });
        expect(stoppedStream.raw).not.toContain(hidden);
        expect(stoppedStream.raw).not.toContain(streamId);
        expect((await post()).status).toBe(409);
        expect(initialize).not.toHaveBeenCalled();
      } finally {
        reattached?.abort();
        privateStream.abort();
      }
      return;
    }

    const origin = `http://127.0.0.1:${server.address().port}`;
    const dom = new JSDOM('', { url: origin });
    const originalXhr = global.XMLHttpRequest;
    global.XMLHttpRequest = dom.window.XMLHttpRequest;
    const fetch = global.fetch;
    const responses = [];
    const requests = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      const response = await fetch(new URL(url, origin), options);
      responses.push({ status: response.status, body: await response.clone().json() });
      return response;
    });
    const review = new AbortController();
    const follow = (pause, onText, onEnd) =>
      followFixedPause({
        pause,
        resolution: body.decisions,
        token: 'owner',
        controller: review,
        onText,
        onEnd,
      });
    const foregroundStream = startSse(get(foregroundPath));
    const privateStream = startSse(get(privatePath, streamToken));
    let reattached;
    try {
      const foregroundSync = await foregroundStream.sync;
      expect(foregroundSync.resumeState).toMatchObject({
        aggregatedContent: [{ type: 'text', text: 'Foreground replay text.' }],
        pendingAction: { actionId: fgAction.actionId },
      });
      expect(await privateStream.sync).toEqual({
        sync: true,
        resumeState: {
          conversationId,
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: privateText }],
        },
        pendingEvents: [],
      });
      // Hold a second attachment after replay preparation, then let the resume claim
      // invalidate the pause before the handler can send its prepared snapshot.
      let finishAttach;
      let notifyPrepared;
      const prepared = new Promise((resolve) => {
        notifyPrepared = resolve;
      });
      const attachGate = new Promise((resolve) => {
        finishAttach = resolve;
      });
      const subscribe = jobs.subscribeWithResume.bind(jobs);
      const spy = jest
        .spyOn(jobs, 'subscribeWithResume')
        .mockImplementationOnce(async (...args) => {
          const attachment = await subscribe(...args);
          notifyPrepared();
          await attachGate;
          return attachment;
        });
      const racing = get(privatePath, streamToken).timeout({ deadline: 5_000 });
      const denied = racing.then((res) => res);
      denied.catch(() => {});
      const output = [];
      const terminal = jest.fn();
      try {
        await Promise.race([
          prepared,
          denied.then(() => {
            throw new Error('Attachment was not prepared');
          }),
        ]);
        const deniedReview = new AbortController();
        await expect(
          followFixedPause({
            pause: { ...reloaded.body, streamRef: reloaded.body.approvalRef },
            resolution: body.decisions,
            token: 'owner',
            controller: deniedReview,
            onText: jest.fn(),
            onEnd: jest.fn(),
          }),
        ).rejects.toMatchObject({ response: { status: 404 } });
        expect(requests).not.toHaveBeenCalled();
        const resolve = jobs.approvals.resolve.bind(jobs.approvals);
        const lostReply =
          mode === 'lost-approval-reply'
            ? jest.spyOn(jobs.approvals, 'resolve').mockImplementationOnce(async (...args) => {
                expect(await resolve(...args)).toBe(true);
                throw new Error('Approval committed but the store reply was lost');
              })
            : undefined;
        try {
          await follow(reloaded.body, (text) => output.push(text), terminal);
          if (lostReply) expect(lostReply).toHaveBeenCalledTimes(1);
        } finally {
          lostReply?.mockRestore();
        }
      } finally {
        finishAttach();
        spy.mockRestore();
      }
      expect((await denied).body).toEqual({ code: 'FIXED_STREAM_NOT_FOUND' });
      expect((await denied).status).toBe(404);
      expect(requests).toHaveBeenCalledTimes(1);
      expect(requests).toHaveBeenCalledWith(
        '/api/agents/chat/resume',
        expect.objectContaining({
          headers: expect.objectContaining({
            [FIXED_APPROVAL_HEADER]: reloaded.body.approvalRef,
          }),
          body: expect.any(String),
        }),
      );
      expect(JSON.parse(requests.mock.calls[0][1].body)).toEqual({
        ...body,
        generationProtocolVersion: 2,
      });
      expect(responses).toEqual([
        {
          status: 200,
          body: { conversationId, status: 'resuming', generationProtocolVersion: 2 },
        },
      ]);
      // The old pause token no longer attaches even while the same generation is running.
      expect((await get(privatePath, streamToken)).status).toBe(404);
      expect((await issue()).status).toBe(404);
      expect((await stop(stopRef)).status).toBe(404);
      const livePath = `/api/schedules/runs/${history.body.runs[0].id}/stream`;
      if (mode === 'complete') {
        expect((await get(livePath, undefined, 'foreign')).status).toBe(404);
        expect((await get(livePath, undefined, 'other-tenant')).status).toBe(404);
        const loaded = startSse(get(livePath));
        try {
          expect((await loaded.sync).resumeState).toMatchObject({ conversationId });
        } finally {
          loaded.abort();
        }
        reattached = startSse(get(livePath));
        expect((await reattached.sync).resumeState).toMatchObject({ conversationId });
      }
      if (mode === 'stop-running') {
        await waitFor(() => resumed != null);
        expect(
          await asOwner(() =>
            mockMethods.updateScheduleById(ref.scheduleId, USER_ID, {
              name: 'Renamed during the run',
              enabled: false,
            }),
          ),
        ).toMatchObject({ configRevision: 1, enabled: false });
        const active = await issueStop();
        expect(active.status).toBe(200);
        expect(active.body.paused).toBe(false);
        await assertStopped(active.body.stopRef, 'Private continuation.', resumed);
        expect((await privateStream.done).frames.at(-1)).toMatchObject({
          final: true,
          aborted: true,
        });
        expect(foregroundStream.frames).toEqual([foregroundSync]);
        await continuation;
        return;
      }
      releaseResume();
      const sse = await privateStream.done;
      if (reattached) {
        const replay = await reattached.done;
        expect(replay.frames.at(-1)).toMatchObject({
          final: true,
          responseMessage: { content: [{ type: 'text', text: 'Done.' }] },
        });
        expect(replay.raw).not.toContain('Foreground replay text.');
        await continuation;
        expect((await get(livePath)).status).toBe(404);
      }
      expect(sse.headers['content-type']).toContain('text/event-stream');
      expect(sse.headers['x-librechat-generation-protocol']).toBe('2');
      expect(sse.frames.slice(1)).toEqual([
        {
          event: 'on_message_delta',
          data: { delta: { content: { type: 'text', text: 'Live text.' } } },
        },
        {
          final: true,
          generationProtocolVersion: 2,
          conversation: { conversationId },
          responseMessage: {
            conversationId,
            isCreatedByUser: false,
            ...(stepLimit && { unfinished: true }),
            content: [{ type: 'text', text: 'Done.' }],
          },
        },
      ]);
      for (const forbidden of [
        streamToken,
        streamId,
        checkpointNamespace,
        first,
        hidden,
        token,
        'Foreground replay text.',
      ]) {
        expect(sse.raw).not.toContain(forbidden);
      }
      await waitFor(() => terminal.mock.calls.length > 0);
      expect(terminal).toHaveBeenCalledWith(stepLimit ? 'interrupted' : 'complete');
      expect(output).toEqual([privateText, `${privateText}Live text.`, 'Done.']);
      expect(foregroundStream.frames).toEqual([foregroundSync]);
    } finally {
      review.abort();
      dom.window.close();
      global.XMLHttpRequest = originalXhr;
      requests.mockRestore();
      releaseResume();
      privateStream.abort();
      foregroundStream.abort();
    }
    await continuation;
    if (recover) {
      const store = jobs.getJobStore();
      const error = 'Scheduled run reached its tool call limit before completion';
      expect(await store.getJob(streamId)).toMatchObject({
        status: 'complete',
        providerDrained: true,
        scheduleOutcome: 'interrupted',
        scheduleOutcomeError: error,
      });
      expect(settle).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'interrupted', error }),
      );
      expect(
        await asOwner(() => mockMethods.listScheduleRunHistory(USER_ID, { limit: 10 })),
      ).toEqual([expect.objectContaining({ status: 'started' })]);
      settle.mockRestore();
      expect(await mockSchedule.reconcileRetainedJobs()).toBeGreaterThan(0);
    }
    expect((await get(privatePath, streamToken)).status).toBe(404);
    expect(toolExecutions).toBe(1);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(await asOwner(() => mockMethods.getFixedScheduleJob(ref))).toBeNull();
    expect(await jobs.getJob(streamId)).toBeUndefined();
    expect(await checkpointCounts(conversationId)).toEqual(foregroundCheckpoints);
    expect(await asOwner(() => mockMethods.listScheduleRunHistory(USER_ID, { limit: 10 }))).toEqual(
      [
        expect.objectContaining({
          scheduleId: ref.scheduleId,
          status: stepLimit ? 'interrupted' : 'success',
        }),
      ],
    );
    expect((await post()).status).toBe(409);
    expect(await jobs.getJob(conversationId)).toMatchObject({
      createdAt: foreground.createdAt,
      status: 'requires_action',
      metadata: { pendingAction: { actionId: fgAction.actionId } },
    });
  }

  test('an abandoned pause expires without deleting a replacement-scoped checkpoint', async () => {
    const conversationId = `e2e-expiry-${Date.now()}`;
    const run = await buildHitlRun({
      saver,
      conversationId,
      responses: ['Let me run that.'],
      toolCalls: [{ name: GATED_TOOL, args: { text: 'x' }, id: 'tc_exp', type: 'tool_call' }],
      runId: 'resp-expire',
    });
    await run.processStream({ messages: [new HumanMessage('run it')] }, runConfig(conversationId));
    const interrupt = run.getInterrupt();
    expect((await checkpointCounts(conversationId)).checkpoints).toBeGreaterThan(0);

    await GenerationJobManager.createJob(conversationId, USER_ID, conversationId);
    const pendingAction = buildPendingAction(interrupt.payload, {
      streamId: conversationId,
      conversationId,
      runId: 'resp-expire',
      responseMessageId: 'resp-expire',
      ttlMs: 60_000,
    });
    await GenerationJobManager.approvals.pause(conversationId, pendingAction);

    // Expiry finalizes the stream, while checkpoint cleanup remains TTL-scoped. A
    // thread-wide eager delete can race a replacement run on the same conversation.
    expect(await GenerationJobManager.expireApproval(conversationId, pendingAction.actionId)).toBe(
      true,
    );

    expect(await GenerationJobManager.getJobStatus(conversationId)).toBe('aborted');
    expect((await checkpointCounts(conversationId)).checkpoints).toBeGreaterThan(0);
    await deleteAgentCheckpoint(conversationId, MONGO_CFG);
    expect(await checkpointCounts(conversationId)).toEqual({ checkpoints: 0, writes: 0 });
  });
});

test('signed fixed fire admits and replays one private controller job without touching the foreground epoch', async () => {
  const tenantId = 'dispatch-tenant';
  const owner = { userId: USER_ID, tenantId };
  const asOwner = (fn) => tenantStorage.run(owner, fn);
  const conversationId = randomUUID();
  const anchor = randomUUID();
  const agentId = 'agent-fixed-dispatch';
  let scheduleId;
  const scheduleApp = express();
  scheduleApp.use(express.json());
  const scheduledFor = new Date();
  const user = new mongoose.Types.ObjectId(USER_ID);
  const limits = { ...DEFAULT_SCHEDULE_LIMITS, fixed: true, fixedDispatch: true };
  let prepared;
  await mockMethods.ensureAgentTriggerDeliveryIndexes();
  mockSchedule = createSchedulesService({
    methods: { ...mockMethods, getRoleByName: mockRole },
    getAppConfig: async () => ({
      interfaceConfig: { schedules: { fixed: true, fixedDispatch: true } },
    }),
    preflightMCP: async () => [],
    findUserById: async () => ({ _id: user, tenantId, role: 'USER' }),
    findBalance: async () => null,
    upsertBalance: async () => null,
    initializeNullBalance: async () => null,
    resolveAgentFireAccess: async () => 'ok',
    getChatProjectGrant: async () => null,
    isUserDeleting: async () => false,
    enqueueAgentTrigger: async () => {},
    getTriggerDelivery: async () => null,
  });
  let settled;
  const record = mockSchedule.recordScheduleOutcome;
  mockSchedule.recordScheduleOutcome = async (input) => {
    settled = await record(input);
    return settled;
  };
  await asOwner(async () => {
    await mockMethods.saveConvo(
      { userId: USER_ID },
      { conversationId, endpoint: 'agents', agent_id: agentId },
    );
    await mockMethods.saveMessage(
      { userId: USER_ID },
      { conversationId, messageId: anchor, text: 'Committed reply', isCreatedByUser: false },
    );
    const handlers = createSchedulesHandlers({
      methods: mockMethods,
      getLimits: mockSchedule.getLimits,
      canViewAgent: async () => true,
      isUserDeleting: async () => false,
      preflightMCP: async () => [],
      deleteSchedule: mockSchedule.deleteScheduleForOwner,
    });
    const ownerHandler = (handler) => (req, res) => {
      req.user = { id: USER_ID, tenantId, role: 'USER' };
      return asOwner(() => handler(req, res));
    };
    scheduleApp.post('/api/schedules', ownerHandler(handlers.createSchedule));
    scheduleApp.delete('/api/schedules/:id', ownerHandler(handlers.deleteSchedule));
    const payload = {
      clientRequestId: randomUUID(),
      agent_id: agentId,
      name: 'Fixed',
      prompt: 'Run the digest',
      target: 'fixed',
      targetConversationId: conversationId,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'UTC',
    };
    const unavailable = await request(scheduleApp)
      .post('/api/schedules')
      .send({
        ...payload,
        targetConversationId: randomUUID(),
      });
    expect(unavailable.status).toBe(400);
    expect(unavailable.body).toEqual({ code: 'fixed_schedule_target_unavailable' });
    const created = await request(scheduleApp).post('/api/schedules').send(payload);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ target: 'fixed', targetConversationId: conversationId });
    scheduleId = created.body.id;
    const replay = await request(scheduleApp).post('/api/schedules').send(payload);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(scheduleId);
    const schedule = await mockMethods.getScheduleById(scheduleId, USER_ID);
    expect(schedule.nextRunAt).toBeInstanceOf(Date);
    const result = await fireSchedule(
      {
        methods: mockMethods,
        getLimits: async () => limits,
        getUserContext: async () => ({ id: USER_ID, tenantId, role: 'USER' }),
        runInTenantContext: (_user, fn) => asOwner(fn),
        isGloballyDisabled: async () => false,
        agentAccess: async () => 'ok',
        hasScheduleAccess: async () => true,
        isOwnerDeleting: async () => false,
        isTermsBlocked: async () => false,
        isOutOfBalance: async () => false,
        preflightMCP: async () => [],
        resolveFiles: async () => [],
        withGlobalCapacitySlot: async (_limit, claim) => claim(3),
        enqueueTrigger: async (envelope, options) => {
          prepared = prepareAgentTriggerDelivery(envelope, options);
          await runAsSystem(() => mockMethods.enqueueAgentTriggerDelivery(prepared));
        },
      },
      schedule,
      limits,
      scheduledFor,
    );
    expect(result).toEqual({ fired: true, conversationId });
  });
  const claim = (workerCapabilities) =>
    runAsSystem(() =>
      mockMethods.claimNextAgentTriggerDelivery({
        workerId: 'dispatch-test',
        claimToken: randomUUID(),
        now: new Date(),
        leaseUntil: new Date(Date.now() + 60_000),
        workerCapabilities,
      }),
    );
  expect(await claim([])).toBeNull();
  const delivery = await claim(['fixed_schedule_v1']);
  expect(delivery).toMatchObject({
    deliveryKey: prepared.deliveryKey,
    requiredWorkerCapability: 'fixed_schedule_v1',
  });
  const jobs = GenerationJobManager;
  const foreground = await asOwner(() => jobs.createJob(conversationId, USER_ID, conversationId));

  const release = Promise.withResolvers();
  const initialized = Promise.withResolvers();
  const initialize = jest.fn(async (input) => {
    initialized.resolve(input);
    await release.promise;
    throw new Error('Test stops after admission');
  });
  const app = express();
  app.use(express.json());
  app.post(
    '/api/agents/chat/fixed/dispatch',
    (req, _res, next) => {
      req.user = { id: USER_ID, tenantId, role: 'USER' };
      req.config = {};
      asOwner(next);
    },
    authenticateFixedDispatch,
    (req, res, next) => {
      req.body.endpointOption = { endpoint: 'agents', agent_id: agentId };
      return AgentController(req, res, next, initialize, null);
    },
  );
  const server = await serve(app);
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'local-fixed-dispatch-test';
  let posted;
  const send = (payload, headers) =>
    request(server).post('/api/agents/chat/fixed/dispatch').set(headers).send(payload);
  const host = createAgentTriggerExecutionHost({
    getBaseUrl: (options) => {
      expect(options).toEqual({ localOnly: true });
      return 'http://localhost';
    },
    mintToken: (principal, _envelope, digest) => generateFixedScheduleToken(principal, digest),
    fetch: async (url, init) => {
      expect(new URL(url).pathname).toBe('/api/agents/chat/fixed/dispatch');
      posted = { payload: JSON.parse(init.body), headers: init.headers };
      const response = await send(posted.payload, posted.headers);
      return new Response(JSON.stringify(response.body), { status: response.status });
    },
  });
  const dispatch = () =>
    host.dispatch(delivery.envelope, {
      requiredWorkerCapability: delivery.requiredWorkerCapability,
    });
  try {
    await expect(dispatch()).rejects.toMatchObject({ status: 409, code: 'PARENT_NOT_READY' });
    expect(initialize).not.toHaveBeenCalled();
    expect(await jobs.getJob(conversationId)).toMatchObject({
      createdAt: foreground.createdAt,
      status: 'running',
    });
    await jobs.completeJob(conversationId, undefined, foreground.createdAt);
    const receipt = await dispatch();
    expect(receipt).toEqual({
      mode: 'fire',
      status: 'started',
      conversationId,
      generationCreatedAt: expect.any(Number),
    });
    const ref = {
      ...owner,
      scheduleId,
      scheduledFor,
      conversationId,
      deliveryKey: getAgentTriggerIdempotencyKey(delivery.envelope),
    };
    const entry = await asOwner(() => mockMethods.getFixedScheduleJob(ref));
    expect(entry).toMatchObject({
      anchorMessageId: anchor,
      createdAt: receipt.generationCreatedAt,
    });
    expect(entry.streamId).toMatch(/^fixed-schedule:/);
    expect(readChatTurnState((await initialized.promise).req).streamId).toBe(entry.streamId);
    const readsBeforeReplay = getConvo.mock.calls.length;
    expect(await dispatch()).toEqual({ ...receipt, status: 'resumed' });
    expect(getConvo).toHaveBeenCalledTimes(readsBeforeReplay);
    expect(
      (await send({ ...posted.payload, parentMessageId: randomUUID() }, posted.headers)).status,
    ).toBe(404);
    expect((await send(posted.payload, {})).status).toBe(404);
    expect(await jobs.getJob(conversationId)).toMatchObject({ createdAt: foreground.createdAt });
    expect(initialize).toHaveBeenCalledTimes(1);
    release.resolve();
    await waitFor(() => settled === true);
    expect(await jobs.getJob(entry.streamId)).toBeUndefined();
    expect(await dispatch()).toEqual({ ...receipt, status: 'resumed' });
    expect(await asOwner(() => mockMethods.listScheduleRunHistory(USER_ID, { limit: 10 }))).toEqual(
      [expect.objectContaining({ scheduleId, status: 'error' })],
    );
    const deleted = await request(scheduleApp).delete(`/api/schedules/${scheduleId}`);
    expect(deleted.status).toBe(200);
    expect(await asOwner(() => mockMethods.getScheduleById(scheduleId, USER_ID))).toBeNull();
    expect(
      await asOwner(() => mockMethods.getConvoOwnership(USER_ID, conversationId)),
    ).not.toBeNull();
    expect(await jobs.getJob(conversationId)).toMatchObject({ createdAt: foreground.createdAt });
  } finally {
    release.resolve();
    if (oldSecret == null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  }
});
