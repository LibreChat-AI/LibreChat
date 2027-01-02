/**
 * End-to-end admission-to-resume title tests driving real `AgentController` (request.js),
 * real `GenerationJobManager` (InMemoryJobStore + InMemoryEventTransport), real
 * `ResumeAgentController` (resume.js), real `createTitleTasks` (single-server and
 * two-server KeyvRedis Lua), real `generateAgentTitle` / `publishAgentTitle`, and real
 * `~/models` methods over `mongodb-memory-server`. No hand-constructed job metadata.
 */
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Keyv } = require('keyv');
const KeyvRedis = require('@keyv/redis').default;
const { Constants, ContentTypes } = require('librechat-data-provider');
const { asTurn } = require('../../../../test/helpers/turn');

const USER_ID = 'user-1';
const AGENT_ID = 'agent-1';
const ACTION_ID = 'action-1';

const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

const mockGetFiles = jest.fn();
const mockGetAgent = jest.fn();
const mockGetActions = jest.fn();
const mockGetUserMemories = jest.fn();
const mockGetRoleByName = jest.fn();
const mockCheckAndIncrementPendingRequest = jest.fn();
const mockDecrementPendingRequest = jest.fn();
const mockDeleteAgentCheckpoint = jest.fn();
const mockGetAgentCheckpointer = jest.fn();
const mockCleanupMCPRequestContextForReq = jest.fn();
const mockGetMCPRequestContext = jest.fn();
const mockDisposeClient = jest.fn();
const mockCheckPermission = jest.fn();
const mockCheckAccess = jest.fn();
const mockRecordScheduleOutcome = jest.fn();
const mockIsScheduleLive = jest.fn();
const mockClaimScheduleResume = jest.fn();
const mockReleaseScheduleResumeClaim = jest.fn();
const mockFinalizeScheduleResumeClaim = jest.fn();
const mockReleaseScheduleResumeFence = jest.fn();
const mockSettleAgentQueuedTurnExecutionAdmission = jest.fn();
const mockVerifyAgentQueuedTurnExecutionAdmission = jest.fn();

const titleTasksRef = { current: null };

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
  createHandoffStore: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  checkAndIncrementPendingRequest: (...args) => mockCheckAndIncrementPendingRequest(...args),
  decrementPendingRequest: (...args) => mockDecrementPendingRequest(...args),
  deleteAgentCheckpoint: (...args) => mockDeleteAgentCheckpoint(...args),
  getAgentCheckpointer: (...args) => mockGetAgentCheckpointer(...args),
  checkAccess: (...args) => mockCheckAccess(...args),
  isSteerPreemptSupported: jest.fn(() => true),
  isSteerTerminalContinuationSupported: jest.fn(() => false),
}));

jest.mock('~/cache/getLogStores', () => {
  const stores = new Map();
  return (key) => {
    if (!stores.has(key)) {
      const entries = new Map();
      stores.set(key, {
        get: async (k) => entries.get(k),
        set: async (k, v) => entries.set(k, v),
        delete: async (k) => entries.delete(k),
        clear: async () => entries.clear(),
      });
    }
    return stores.get(key);
  };
});

jest.mock('~/cache', () => ({
  logViolation: jest.fn(),
}));

jest.mock('~/models', () => {
  const actual = jest.requireActual('~/models');
  return {
    ...actual,
    getFiles: (...args) => mockGetFiles(...args),
    getProjectFiles: jest.fn().mockResolvedValue([]),
    getChatProjectGrant: jest.fn().mockResolvedValue(null),
    getAgent: (...args) => mockGetAgent(...args),
    getActions: (...args) => mockGetActions(...args),
    getUserMemories: (...args) => mockGetUserMemories(...args),
    getRoleByName: (...args) => mockGetRoleByName(...args),
    getPersistedPrivateTextId: jest.fn().mockResolvedValue(null),
    isAgentTriggerPrincipalActive: jest.fn().mockResolvedValue(true),
    isSubagentOwnerAdmissible: jest.fn().mockResolvedValue(true),
    getAgentTriggerDelivery: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock('~/server/cleanup', () => ({
  disposeClient: (...args) => mockDisposeClient(...args),
}));

jest.mock('~/server/middleware', () => ({
  handleAbortError: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/server/services/PermissionService', () => ({
  checkPermission: (...args) => mockCheckPermission(...args),
}));

jest.mock('~/server/services/MCPRequestContext', () => ({
  getMCPRequestContext: (...args) => mockGetMCPRequestContext(...args),
  cleanupMCPRequestContextForReq: (...args) => mockCleanupMCPRequestContextForReq(...args),
}));

jest.mock('~/server/services/Endpoints/agents/eventChildLease', () => ({
  acquireEventChildGenerationLease: jest.fn().mockResolvedValue({ acquired: true }),
}));

jest.mock('~/server/services/Endpoints/agents/titles', () => ({
  titleTasks: {
    admit: (...args) => titleTasksRef.current.admit(...args),
    cancel: (...args) => titleTasksRef.current.cancel(...args),
  },
  titleStreamHandler: jest.fn(),
  configureTitleStream: jest.fn(),
}));

jest.mock('~/server/services/Events/settle', () => jest.fn().mockResolvedValue(true));

jest.mock('~/server/services/Events/subject', () => ({
  check: jest.fn().mockResolvedValue({ allowed: true }),
  settle: jest.fn().mockResolvedValue(true),
  fenceGeneration: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/server/services/Events/resumed', () => {
  const settle = jest.fn().mockResolvedValue(undefined);
  settle.resumed = jest.fn().mockResolvedValue(undefined);
  return settle;
});

jest.mock('~/server/services/Schedules', () => ({
  recordScheduleOutcome: (...args) => mockRecordScheduleOutcome(...args),
  isScheduleLive: (...args) => mockIsScheduleLive(...args),
  claimScheduleResume: (...args) => mockClaimScheduleResume(...args),
  releaseScheduleResumeClaim: (...args) => mockReleaseScheduleResumeClaim(...args),
  finalizeScheduleResumeClaim: (...args) => mockFinalizeScheduleResumeClaim(...args),
  releaseScheduleResumeFence: (...args) => mockReleaseScheduleResumeFence(...args),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  settleAgentQueuedTurnExecutionAdmission: (...args) =>
    mockSettleAgentQueuedTurnExecutionAdmission(...args),
  verifyAgentQueuedTurnExecutionAdmission: (...args) =>
    mockVerifyAgentQueuedTurnExecutionAdmission(...args),
}));

jest.mock('~/server/services/ChannelAuthority', () => {
  throw new Error('Ordinary chat must not import channel Responses authority');
});

const { createModels } = require('@librechat/data-schemas');
const {
  GenerationJobManager,
  createStreamServices,
  createTitleTasks,
  createKeyvTitleMarkers,
  generateAgentTitle,
  publishAgentTitle,
  getConversationWriteContext,
  TitleStream,
  InMemoryEventTransport,
  buildPendingAction,
  CLAIM_TITLE_MARKER_LUA,
  RedisJobStore,
} = require('@librechat/api');
const db = require('~/models');
const AgentController = require('../request');
const ResumeAgentController = require('../resume');

const waitFor = async (predicate, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
};

function createFakeRedisStore() {
  const store = new Map();
  let clock = Date.now();
  const isAlive = (entry) => entry != null && (entry.expiresAt == null || entry.expiresAt > clock);
  const removeKeys = (keys) => {
    let removed = 0;
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      if (store.delete(k)) removed += 1;
    }
    return removed;
  };
  const client = {
    isOpen: true,
    isReady: true,
    on: jest.fn(() => client),
    connect: jest.fn(async () => client),
    get: jest.fn(async (k) => {
      const entry = store.get(k);
      if (!isAlive(entry)) {
        store.delete(k);
        return null;
      }
      return entry.value;
    }),
    set: jest.fn(async (k, v, opts) => {
      const px = opts?.PX;
      store.set(k, { value: v, expiresAt: typeof px === 'number' ? clock + px : null });
      return 'OK';
    }),
    del: jest.fn(async (k) => removeKeys(k)),
    unlink: jest.fn(async (k) => removeKeys(k)),
    eval: jest.fn(async (script, { keys, arguments: args }) => {
      if (script !== CLAIM_TITLE_MARKER_LUA) throw new Error('unexpected script');
      const [key] = keys;
      const [payload, ttlStr, nowStr] = args;
      const now = Number(nowStr);
      const entry = store.get(key);
      if (isAlive(entry)) {
        try {
          const parsed = JSON.parse(entry.value);
          const aliveKey =
            parsed.expires == null || typeof parsed.expires !== 'number' || parsed.expires > now;
          const aliveMarker =
            parsed.value != null &&
            typeof parsed.value === 'object' &&
            typeof parsed.value.expiresAt === 'number' &&
            parsed.value.expiresAt > now;
          if (aliveKey && aliveMarker) return 0;
        } catch {
          return 0;
        }
      }
      store.set(key, { value: payload, expiresAt: clock + Number(ttlStr) });
      return 1;
    }),
  };
  return {
    client,
    store,
    expireAll: () => {
      const expired = Date.now() - 1;
      for (const [k, entry] of store.entries()) {
        try {
          const parsed = JSON.parse(entry.value);
          if (
            parsed &&
            typeof parsed === 'object' &&
            parsed.value &&
            typeof parsed.value === 'object'
          ) {
            parsed.expires = expired;
            parsed.value.expiresAt = expired;
            store.set(k, { value: JSON.stringify(parsed), expiresAt: entry.expiresAt });
          }
        } catch {
          store.delete(k);
        }
      }
    },
    makeKeyv: () => {
      const adapter = new KeyvRedis(client);
      const cache = new Keyv({ store: adapter, namespace: 'TITLE_TASKS' });
      adapter.namespace = 'test';
      adapter.keyPrefixSeparator = '::';
      return cache;
    },
  };
}

function makeTitleTasks({ markers } = {}) {
  const transport = new InMemoryEventTransport();
  const stream = new TitleStream(transport);
  const cache = new Map();
  const keyv = markers ?? createKeyvTitleMarkers(() => new Keyv({ namespace: 'TITLE_TASKS' }));
  return {
    markers: keyv,
    tasks: createTitleTasks({
      saveConvo: db.saveConvo,
      getConvoTitleState: db.getConvoTitleState,
      markers: keyv,
      cache: { set: async (k, v) => cache.set(k, v) },
      stream,
      logger: mockLogger,
    }),
  };
}

function createRealAddTitle() {
  const titleCache = new Map();
  const deps = {
    saveConvo: db.saveConvo,
    getConvo: db.getConvo,
    titleCache: {
      get: async (k) => titleCache.get(k),
      set: async (k, v) => titleCache.set(k, v),
      delete: async (k) => titleCache.delete(k),
    },
    logger: mockLogger,
    env: {},
  };
  const addTitle = (req, params) => publishAgentTitle(deps, req, params);
  addTitle.generateTitle = (req, params) => generateAgentTitle(deps, req, params);
  return addTitle;
}

describe('resumed approval turns and title fencing / original turn metadata', () => {
  let mongo;
  let endpointAgent;

  async function seedDueConversation(conversationId, fields = {}) {
    await db.saveConvo(
      { userId: USER_ID, titleDue: true },
      { conversationId, endpoint: 'agents', model: endpointAgent.model, ...fields },
      { context: 'resumeTitle.spec.js - seed due conversation' },
    );
  }

  async function readStoredState(conversationId) {
    const [rawConvo, publicConvo, messages] = await Promise.all([
      mongoose.models.Conversation.findOne({ user: USER_ID, conversationId })
        .select('+titleDue')
        .lean(),
      db.getConvo(USER_ID, conversationId),
      db.getMessages({ user: USER_ID, conversationId }),
    ]);
    return { rawConvo, publicConvo, messages };
  }

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    createModels(mongoose);
    await mongoose.connect(mongo.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    await Promise.all([
      mongoose.models.Conversation.deleteMany({}),
      mongoose.models.Message.deleteMany({}),
    ]);
    GenerationJobManager.configure(createStreamServices({ useRedis: false }));
    GenerationJobManager.initialize();
    endpointAgent = {
      _id: 'mongo-agent-1',
      id: AGENT_ID,
      provider: 'openAI',
      model: 'gpt-test',
      instructions: 'Help.',
      model_parameters: {},
      tools: [],
      edges: [],
    };
    mockCheckAndIncrementPendingRequest.mockResolvedValue({ allowed: true });
    mockDecrementPendingRequest.mockResolvedValue(undefined);
    mockDeleteAgentCheckpoint.mockResolvedValue(undefined);
    mockGetAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({ checkpoint: { id: 'cp-1' } }),
    });
    mockCheckAccess.mockResolvedValue(true);
    mockCheckPermission.mockResolvedValue(true);
    mockGetAgent.mockResolvedValue(endpointAgent);
    mockGetActions.mockResolvedValue([]);
    mockGetUserMemories.mockResolvedValue([]);
    mockGetFiles.mockResolvedValue([]);
    mockGetRoleByName.mockResolvedValue({ permissions: {} });
    mockRecordScheduleOutcome.mockResolvedValue(undefined);
    mockIsScheduleLive.mockResolvedValue(true);
    mockClaimScheduleResume.mockResolvedValue({ claimed: true });
    mockReleaseScheduleResumeClaim.mockResolvedValue(undefined);
    mockFinalizeScheduleResumeClaim.mockResolvedValue(undefined);
    mockReleaseScheduleResumeFence.mockResolvedValue(undefined);
    mockSettleAgentQueuedTurnExecutionAdmission.mockResolvedValue(undefined);
    mockVerifyAgentQueuedTurnExecutionAdmission.mockResolvedValue(true);
  });

  afterEach(async () => {
    await GenerationJobManager.destroy();
  });

  /**
   * Drives REAL `AgentController` admission -> pause -> REAL `ResumeAgentController` approval
   * over the real `GenerationJobManager` (`InMemoryJobStore`) and real `~/models` over MongoDB.
   */
  async function admitPauseAndResume({
    conversationId,
    startBody,
    startTurn,
    titleTiming = 'final',
    resumedTitle = 'Resumed Generated Title',
    generateTitle,
    addTitle = createRealAddTitle(),
    onBeforePauseFinish,
  }) {
    const pendingAction = buildPendingAction(
      {
        type: 'tool_approval',
        action_requests: [{ tool_call_id: 'tc1', name: 'run_tool', arguments: {} }],
        review_configs: [{ tool_call_id: 'tc1', allowed_decisions: ['approve', 'reject'] }],
      },
      {
        streamId: conversationId,
        conversationId,
        runId: 'resp-1',
        responseMessageId: 'resp-1',
        actionId: ACTION_ID,
        ttlMs: 60_000,
      },
    );

    let resolvedConvoId = conversationId;
    let startReq;
    const startClient = {
      options: { agent: endpointAgent, titleConvo: true },
      contentParts: [],
      pendingApproval: null,
      skipSaveUserMessage: false,
      skipSaveConvo: false,
      getSaveOptions: () => ({ endpoint: 'agents' }),
      exposePendingApproval: jest.fn(async () => {
        if (onBeforePauseFinish) await onBeforePauseFinish(resolvedConvoId);
      }),
      saveMessageToDatabase: jest.fn(async (msg, _opts, userId) => {
        const ctx = getConversationWriteContext(startReq);
        const savedMessage = await db.saveMessage(
          ctx,
          { ...msg, user: userId ?? USER_ID },
          { context: 'resumeTitle.spec.js - paused user message' },
        );
        const savedConvo = await db.saveConvo(
          ctx,
          {
            conversationId: resolvedConvoId,
            endpoint: 'agents',
            model: endpointAgent.model,
          },
          {
            context: 'resumeTitle.spec.js - paused user convo',
            appendMessageIds: savedMessage?._id ? [savedMessage._id] : [],
          },
        );
        return { message: savedMessage, conversation: savedConvo };
      }),
      sendMessage: jest.fn(async (_text, opts) => {
        resolvedConvoId = opts.conversationId || resolvedConvoId;
        const userMessage = {
          messageId: startBody.messageId || randomUUID(),
          parentMessageId: startBody.parentMessageId ?? Constants.NO_PARENT,
          conversationId: resolvedConvoId,
          text: startBody.text ?? '',
          isCreatedByUser: true,
        };
        const respId = opts.preallocatedResponseMessageId || randomUUID();
        opts.onStart(userMessage, respId);
        const liveJob = await GenerationJobManager.getJob(resolvedConvoId);
        await GenerationJobManager.approvals.pause(
          resolvedConvoId,
          {
            ...pendingAction,
            streamId: resolvedConvoId,
            conversationId: resolvedConvoId,
            runId: respId,
            responseMessageId: respId,
          },
          { expectedCreatedAt: liveJob?.createdAt, persistencePending: true },
        );
        startClient.jobCreatedAt = liveJob?.createdAt;
        startClient.pendingApproval = { actionId: ACTION_ID };
        const response = {
          messageId: respId,
          parentMessageId: userMessage.messageId,
          conversationId: resolvedConvoId,
          content: [{ type: ContentTypes.TEXT, text: 'Need approval.' }],
          text: '',
        };
        await opts.beforeResponsePersistence(response);
        const currentConvo = await db.getConvo(USER_ID, resolvedConvoId);
        response.databasePromise = Promise.resolve({
          persistenceSkipped: true,
          conversation: currentConvo ?? { conversationId: resolvedConvoId },
        });
        return response;
      }),
    };

    const resumeClient = {
      options: { agent: endpointAgent, titleConvo: true },
      contentParts: [],
      artifactPromises: [],
      pendingApproval: null,
      titleConvo: jest.fn(async () => resumedTitle),
      resumeCompletion: jest.fn(async () => {
        resumeClient.contentParts.push({ type: ContentTypes.TEXT, text: 'Approved answer.' });
      }),
    };

    let pauseSettled;
    const pauseDone = new Promise((r) => {
      pauseSettled = r;
    });
    let resumeSettled;
    const resumeDone = new Promise((r) => {
      resumeSettled = r;
    });
    let phase = 'start';
    mockDecrementPendingRequest.mockImplementation(async () => {
      if (phase === 'start') pauseSettled();
      else resumeSettled();
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: USER_ID, role: 'USER' };
      req.config = {
        interfaceConfig: {},
        endpoints: {
          all: { titleTiming },
          agents: {
            checkpointer: { type: 'mongo' },
            toolApproval: { enabled: true },
          },
        },
      };
      req.body.endpointOption = {
        endpoint: 'agents',
        agent_id: AGENT_ID,
        modelOptions: { model: 'gpt-test' },
        model_parameters: {},
        agent: Promise.resolve(endpointAgent),
      };
      if (phase === 'start') {
        startReq = req;
        if (startTurn) {
          Object.assign(req, startTurn);
        }
      }
      next();
    });
    app.post('/start', (req, res, next) =>
      AgentController(
        req,
        res,
        next,
        jest.fn().mockResolvedValue({ client: startClient }),
        generateTitle ?? addTitle.generateTitle,
      ),
    );
    app.post('/resume', (req, res, next) =>
      ResumeAgentController(
        req,
        res,
        next,
        jest.fn().mockResolvedValue({ client: resumeClient }),
        addTitle,
      ),
    );

    const startRes = await request(app)
      .post('/start')
      .send({
        conversationId,
        agent_id: AGENT_ID,
        endpoint: 'agents',
        ...startBody,
      });
    expect(startRes.status).toBe(200);
    resolvedConvoId = startRes.body.conversationId || resolvedConvoId;
    await pauseDone;
    if (mockLogger.error.mock.calls.length > 0) {
      const formatted = mockLogger.error.mock.calls.map((args) =>
        args.map((a) => (a instanceof Error ? a.stack || a.message : a)),
      );
      throw new Error(`AgentController logged error before pause: ${JSON.stringify(formatted)}`);
    }

    const pausedJob = await waitFor(async () => {
      const j = await GenerationJobManager.getJob(resolvedConvoId);
      return j?.status === 'requires_action' ? j : null;
    });

    phase = 'resume';
    const resumeRes = await request(app)
      .post('/resume')
      .send({
        conversationId: resolvedConvoId,
        actionId: ACTION_ID,
        agent_id: AGENT_ID,
        endpoint: 'agents',
        decisions: [{ tool_call_id: 'tc1', decision: 'approve' }],
      });
    expect(resumeRes.status).toBe(200);
    await resumeDone;

    const finalJob = await waitFor(async () => {
      const j = await GenerationJobManager.getJob(resolvedConvoId);
      if (j == null) return { status: 'complete' };
      return j.status !== 'requires_action' && j.status !== 'running' ? j : null;
    });
    expect(mockLogger.error).not.toHaveBeenCalled();

    return {
      conversationId: resolvedConvoId,
      startRes,
      pausedJob,
      resumeRes,
      finalJob,
      resumeClient,
    };
  }

  describe('Point 1: resumed retry respects live title attempt marker (single server and Redis)', () => {
    it('does not call the title model on a resumed retry while Turn 1 title is still running on the same server', async () => {
      const conversationId = randomUUID();
      const { tasks } = makeTitleTasks();
      titleTasksRef.current = tasks;

      await seedDueConversation(conversationId);

      // Turn 1's title call is still running in-flight on this server.
      let finishTurn1Title;
      const turn1TitleGate = new Promise((r) => {
        finishTurn1Title = r;
      });
      const turn1Attempt = await tasks.admit({
        userId: USER_ID,
        conversationId,
        ctx: { userId: USER_ID },
      });
      const turn1Run = turn1Attempt.run({
        timeoutMs: 10_000,
        generate: async () => turn1TitleGate,
      });

      try {
        const { startRes } = await admitPauseAndResume({
          conversationId,
          startBody: {
            text: 'Follow-up that pauses for approval',
            parentMessageId: 'turn1-resp',
          },
          resumedTitle: 'Duplicate Resumed Title',
        });

        expect(startRes.body.titlePending).toBeUndefined();
        const midRun = await readStoredState(conversationId);
        expect(midRun.rawConvo.title).toBe('New Chat');
        expect(midRun.rawConvo.titleDue).toBe(true);
        expect(midRun.publicConvo).not.toHaveProperty('titleDue');
        expect(midRun.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              isCreatedByUser: true,
              text: 'Follow-up that pauses for approval',
            }),
            expect.objectContaining({
              isCreatedByUser: false,
              unfinished: false,
              content: [{ type: ContentTypes.TEXT, text: 'Approved answer.' }],
            }),
          ]),
        );
      } finally {
        finishTurn1Title('Turn 1 Real Title');
        await turn1Run;
      }

      const settled = await readStoredState(conversationId);
      expect(settled.rawConvo.title).toBe('Turn 1 Real Title');
      expect(settled.rawConvo.titleDue).toBeUndefined();
      expect(settled.publicConvo.title).toBe('Turn 1 Real Title');
      expect(settled.publicConvo).not.toHaveProperty('titleDue');
    });

    it('does not call the title model on Server B while Server A holds a live Redis marker, and retries once expired', async () => {
      const conversationId = randomUUID();
      const redis = createFakeRedisStore();
      const keyvA = redis.makeKeyv();
      const keyvB = redis.makeKeyv();
      const serverA = makeTitleTasks({
        markers: createKeyvTitleMarkers(() => keyvA),
      });
      const serverB = makeTitleTasks({
        markers: createKeyvTitleMarkers(() => keyvB),
      });

      await seedDueConversation(conversationId);

      // Server A holds a live title attempt in Redis.
      const serverAAttempt = await serverA.tasks.admit({
        userId: USER_ID,
        conversationId,
        ctx: { userId: USER_ID },
      });

      // Server B handles follow-up -> pause -> resume while Server A's attempt is still alive.
      titleTasksRef.current = serverB.tasks;

      try {
        await admitPauseAndResume({
          conversationId,
          startBody: {
            text: 'Follow-up on Server B while Server A runs title',
            parentMessageId: 'turn1-resp',
          },
          resumedTitle: 'Server B Title',
        });

        expect(redis.client.eval).toHaveBeenCalled();
        const blocked = await readStoredState(conversationId);
        expect(blocked.rawConvo.title).toBe('New Chat');
        expect(blocked.rawConvo.titleDue).toBe(true);
        expect(blocked.publicConvo).not.toHaveProperty('titleDue');
        expect(blocked.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              isCreatedByUser: true,
              text: 'Follow-up on Server B while Server A runs title',
            }),
            expect.objectContaining({
              isCreatedByUser: false,
              unfinished: false,
              content: [{ type: ContentTypes.TEXT, text: 'Approved answer.' }],
            }),
          ]),
        );

        // Server A's marker expires without settling; a later resumed turn on Server B claims and titles once.
        redis.expireAll();

        await admitPauseAndResume({
          conversationId,
          startBody: {
            text: 'Later follow-up on Server B after Server A marker expired',
            parentMessageId: 'turn2-resp',
          },
          resumedTitle: 'Server B Title',
        });
      } finally {
        await serverAAttempt.release();
      }

      const retried = await readStoredState(conversationId);
      expect(retried.rawConvo.title).toBe('Server B Title');
      expect(retried.rawConvo.titleDue).toBeUndefined();
      expect(retried.publicConvo.title).toBe('Server B Title');
      expect(retried.publicConvo).not.toHaveProperty('titleDue');
      expect(retried.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            isCreatedByUser: true,
            text: 'Follow-up on Server B while Server A runs title',
          }),
          expect.objectContaining({
            isCreatedByUser: true,
            text: 'Later follow-up on Server B after Server A marker expired',
          }),
        ]),
      );
    });

    it('releases a paused first turn title attempt before exposing approval so resumed first turn succeeds', async () => {
      const { tasks, markers } = makeTitleTasks();
      titleTasksRef.current = tasks;

      let markerBeforeApprove = 'not-checked';
      let storedBeforeApprove;
      const { conversationId } = await admitPauseAndResume({
        conversationId: Constants.NEW_CONVO,
        startBody: {
          conversationId: Constants.NEW_CONVO,
          text: 'First turn that pauses on approval',
          parentMessageId: Constants.NO_PARENT,
        },
        titleTiming: 'final',
        resumedTitle: 'First Turn Resumed Title',
        onBeforePauseFinish: async (cid) => {
          markerBeforeApprove = await markers.get(`${USER_ID}:${cid}`);
          storedBeforeApprove = await readStoredState(cid);
        },
      });

      expect(markerBeforeApprove).toBeUndefined();
      expect(storedBeforeApprove.rawConvo.title).toBe('New Chat');
      expect(storedBeforeApprove.rawConvo.titleDue).toBe(true);
      expect(storedBeforeApprove.publicConvo).not.toHaveProperty('titleDue');

      const settled = await readStoredState(conversationId);
      expect(settled.rawConvo.title).toBe('First Turn Resumed Title');
      expect(settled.rawConvo.titleDue).toBeUndefined();
      expect(settled.publicConvo.title).toBe('First Turn Resumed Title');
      expect(settled.publicConvo).not.toHaveProperty('titleDue');
      expect(settled.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            isCreatedByUser: true,
            text: 'First turn that pauses on approval',
          }),
          expect.objectContaining({
            isCreatedByUser: false,
            unfinished: false,
            content: [{ type: ContentTypes.TEXT, text: 'Approved answer.' }],
          }),
        ]),
      );
    });

    it('releases a paused admitted retry attempt before exposing approval so its own resume claims and titles once', async () => {
      const conversationId = randomUUID();
      const { tasks, markers } = makeTitleTasks();
      titleTasksRef.current = tasks;

      await seedDueConversation(conversationId);

      let markerBeforeApprove = 'not-checked';
      let storedBeforeApprove;
      const { startRes } = await admitPauseAndResume({
        conversationId,
        startBody: {
          text: 'Retry turn that pauses for approval',
          parentMessageId: 'turn1-err',
        },
        resumedTitle: 'Retried After Pause Title',
        onBeforePauseFinish: async (cid) => {
          markerBeforeApprove = await markers.get(`${USER_ID}:${cid}`);
          storedBeforeApprove = await readStoredState(cid);
        },
      });

      expect(startRes.body.titlePending).toBe(true);
      expect(markerBeforeApprove).toBeUndefined();
      expect(storedBeforeApprove.rawConvo.title).toBe('New Chat');
      expect(storedBeforeApprove.rawConvo.titleDue).toBe(true);

      const settled = await readStoredState(conversationId);
      expect(settled.rawConvo.title).toBe('Retried After Pause Title');
      expect(settled.rawConvo.titleDue).toBeUndefined();
      expect(settled.publicConvo.title).toBe('Retried After Pause Title');
      expect(settled.publicConvo).not.toHaveProperty('titleDue');
      expect(settled.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            isCreatedByUser: true,
            text: 'Retry turn that pauses for approval',
          }),
          expect.objectContaining({
            isCreatedByUser: false,
            unfinished: false,
            content: [{ type: ContentTypes.TEXT, text: 'Approved answer.' }],
          }),
        ]),
      );
    });
  });

  describe('Point 2: original turn flags survive real admission -> GenerationJobManager -> resume', () => {
    it.each([
      [
        'Continue (isContinued: true)',
        { isContinued: true, text: 'Continue prompt' },
        undefined,
        false,
      ],
      ['Compact (compact: true)', { compact: true, text: '' }, undefined, false],
      [
        'Edited content (editedContent)',
        {
          editedContent: { index: 0, type: ContentTypes.TEXT, text: 'Edited reply' },
          text: 'Original prompt',
        },
        undefined,
        false,
      ],
      [
        'Triggered turn (subscription)',
        {
          text: 'Subscription prompt',
          clientRequestId: 'sub-delivery-1',
          agentEvent: {
            id: 'evt-1',
            type: 'github.issue',
            occurredAt: Date.now(),
            source: { type: 'subscription', id: 'sub-1' },
          },
        },
        asTurn({
          triggered: true,
          body: {
            agentEvent: {
              id: 'evt-1',
              type: 'github.issue',
              occurredAt: Date.now(),
              source: { type: 'subscription', id: 'sub-1' },
            },
          },
        }),
        false,
      ],
      [
        'Own queued turn (agent.queued-turn)',
        {
          text: 'User queued prompt',
          clientRequestId: 'queued-delivery-1',
          agentContinuationAdmission: { source: 'agent-queued-turn', sourceId: 'q-1' },
          agentEvent: {
            id: 'evt-q-1',
            type: 'agent.queued-turn',
            occurredAt: Date.now(),
            source: { type: 'internal', id: 'agent-queued-turn' },
          },
        },
        asTurn({
          triggered: true,
          body: {
            agentContinuationAdmission: { source: 'agent-queued-turn', sourceId: 'q-1' },
          },
        }),
        true,
      ],
    ])(
      '%s through real admission and resume',
      async (_label, bodyExtra, startTurn, shouldTitle) => {
        const conversationId = randomUUID();
        const { tasks } = makeTitleTasks();
        titleTasksRef.current = tasks;

        await seedDueConversation(conversationId);

        const { pausedJob } = await admitPauseAndResume({
          conversationId,
          startBody: {
            parentMessageId: 'turn1-resp',
            ...bodyExtra,
          },
          startTurn,
          resumedTitle: 'Retried Title',
        });

        if (bodyExtra.compact === true) {
          expect(pausedJob.metadata.compact).toBe(true);
        }
        if (bodyExtra.isContinued === true) {
          expect(pausedJob.metadata.isContinued).toBe(true);
        }

        const stored = await readStoredState(conversationId);
        expect(stored.publicConvo).not.toHaveProperty('titleDue');
        if (shouldTitle) {
          expect(stored.rawConvo.title).toBe('Retried Title');
          expect(stored.rawConvo.titleDue).toBeUndefined();
          expect(stored.publicConvo.title).toBe('Retried Title');
        } else {
          expect(stored.rawConvo.title).toBe('New Chat');
          expect(stored.rawConvo.titleDue).toBe(true);
          expect(stored.publicConvo.title).toBe('New Chat');
        }
        expect(stored.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              isCreatedByUser: false,
              unfinished: false,
              content: [{ type: ContentTypes.TEXT, text: 'Approved answer.' }],
            }),
          ]),
        );
      },
    );

    it('preserves isContinued and compact across RedisJobStore serialization and deserialization', async () => {
      const hashStore = new Map();
      const fakeRedis = {
        defineCommand: jest.fn(),
        hset: jest.fn(async (key, ...args) => {
          const map = hashStore.get(key) ?? {};
          for (let i = 0; i < args.length; i += 2) {
            map[args[i]] = args[i + 1];
          }
          hashStore.set(key, map);
          return args.length / 2;
        }),
        hgetall: jest.fn(async (key) => hashStore.get(key) ?? {}),
      };
      const store = new RedisJobStore(fakeRedis);
      const serialized = store.serializeJob({
        streamId: 's-1',
        userId: USER_ID,
        status: 'requires_action',
        createdAt: 1000,
        isContinued: true,
        compact: true,
      });
      const restored = store.deserializeJob(serialized, 's-1');
      expect(restored.isContinued).toBe(true);
      expect(restored.compact).toBe(true);
    });
  });
});
