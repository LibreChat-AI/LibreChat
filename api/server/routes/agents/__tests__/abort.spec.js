/**
 * Tests for the agent abort endpoint
 *
 * Tests the following fixes from PR #11462:
 * 1. Authorization check - only job owner can abort
 * 2. Early abort handling - skip save when no responseMessageId
 * 3. Partial response saving - save message before returning
 */

const express = require('express');
const request = require('supertest');

const mockLogger = {
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
};

const mockSaveMessage = jest.fn();
const mockHasPersistedPrivateText = jest.fn();
const mockGetPrivateMessageTexts = jest.fn();
const mockSaveConvo = jest.fn();
const mockGetMessages = jest.fn(async () => [{ _id: 'existing-anchor' }]);

const mockRecordScheduleOutcome = jest.fn();
const mockBeginScheduledStop = jest.fn();
const mockAcknowledgeScheduledStopPersistence = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: mockLogger,
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  isEnabled: jest.fn().mockReturnValue(false),
  isAgentTriggerRequest: jest.fn(() => false),
}));

jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  saveMessage: (...args) => mockSaveMessage(...args),
  getPersistedPrivateTextId: async (...args) =>
    (await mockHasPersistedPrivateText(...args)) ? 'protected-row-id' : null,
  getPrivateMessageTexts: (...args) => mockGetPrivateMessageTexts(...args),
  saveConvo: (...args) => mockSaveConvo(...args),
  getMessages: (...args) => mockGetMessages(...args),
}));

jest.mock('~/server/services/Schedules', () => ({
  recordScheduleOutcome: (...args) => mockRecordScheduleOutcome(...args),
  beginScheduledStop: (...args) => mockBeginScheduledStop(...args),
  acknowledgeScheduledStopPersistence: (...args) =>
    mockAcknowledgeScheduledStopPersistence(...args),
}));

jest.mock('~/server/middleware', () => {
  const middleware = {
    uaParser: (req, res, next) => next(),
    checkBan: (req, res, next) => next(),
    requireJwtAuth: (req, res, next) => {
      req.user = { id: 'test-user-123' };
      next();
    },
    moderateText: (req, res, next) => next(),
    agentEventUserLimiter: (req, res, next) => next(),
    agentRunLimiters: [],
    agentRunConcurrency: { admit: (req, res, next) => next(), run: (handler) => handler },
    messageIpLimiter: (req, res, next) => next(),
    configMiddleware: (req, res, next) => next(),
    messageUserLimiter: (req, res, next) => next(),
    requireTermsAcceptance: (req, res, next) => next(),
  };
  const strictRequests = new WeakSet();
  return {
    ...middleware,
    strictConfigMiddleware: (req, res, next) => {
      if (strictRequests.has(req)) return next();
      strictRequests.add(req);
      return middleware.configMiddleware(req, res, next);
    },
  };
});

// Mock the chat module - needs to be a router
jest.mock('~/server/routes/agents/chat', () => require('express').Router());

// Mock the v1 module - v1 is directly used as middleware
jest.mock('~/server/routes/agents/v1', () => ({
  v1: require('express').Router(),
}));
jest.mock('~/server/routes/agents/management', () => require('express').Router());

// Import after mocks
const agentRoutes = require('~/server/routes/agents/index');
const {
  isUnpersistedPreliminaryParent,
  GenerationJobManager: mockGenerationJobManager,
} = require('@librechat/api');

describe('Agent Abort Endpoint', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.config = { endpoints: { agents: { checkpointer: { type: 'memory' } } } };
      next();
    });
    app.use('/api/agents', agentRoutes);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSaveMessage.mockReset();
    mockSaveMessage.mockImplementation(async (_context, message) => message);
    mockHasPersistedPrivateText.mockReset();
    mockHasPersistedPrivateText.mockResolvedValue(true);
    mockGetPrivateMessageTexts.mockReset();
    mockGetPrivateMessageTexts.mockResolvedValue([]);
    mockSaveConvo.mockReset();
    mockSaveConvo.mockResolvedValue({});
    mockRecordScheduleOutcome.mockReset();
    mockRecordScheduleOutcome.mockResolvedValue(true);
    mockBeginScheduledStop.mockReset();
    mockBeginScheduledStop.mockResolvedValue(true);
    mockAcknowledgeScheduledStopPersistence.mockReset();
    mockAcknowledgeScheduledStopPersistence.mockResolvedValue(undefined);
  });

  describe('POST /chat/abort', () => {
    beforeEach(() => {
      jest.spyOn(mockGenerationJobManager, 'getJob').mockReset();
      jest.spyOn(mockGenerationJobManager, 'abortJob').mockReset();
      jest.spyOn(mockGenerationJobManager, 'getActiveJobIdsForUser').mockReset();
    });
    afterEach(() => jest.restoreAllMocks());

    describe('Authorization', () => {
      it("should return 403 when user tries to abort another user's job", async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'other-user-456' },
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(403);
        expect(response.body).toEqual({ error: 'Unauthorized', generationProtocolVersion: 1 });
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Unauthorized abort attempt'),
        );
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
      });

      it('should allow abort when user owns the job', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: null,
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          success: true,
          aborted: jobStreamId,
          generationProtocolVersion: 1,
        });
        expect(response.headers['x-librechat-generation-protocol']).toBe('1');
        expect(mockGenerationJobManager.abortJob).toHaveBeenCalledWith(
          jobStreamId,
          expect.objectContaining({ transformAbortContent: expect.any(Function) }),
        );
      });

      it('should refuse to abort a background child job, which its task store owns', async () => {
        const jobStreamId = 'child-thread-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: {
            userId: 'test-user-123',
            subagentTaskId: 'task-1',
            subagentParentConversationId: 'parent-1',
          },
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ code: 'CHILD_THREAD_READ_ONLY' });
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
        expect(mockSaveMessage).not.toHaveBeenCalled();
        expect(mockSaveConvo).not.toHaveBeenCalled();
      });

      it("should answer 403, not 409, for another user's background child job", async () => {
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'other-user-456', subagentTaskId: 'task-1' },
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'child-thread-123' });

        expect(response.status).toBe(403);
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
      });

      it('should fail closed when job has no userId metadata', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: {},
        });

        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: null,
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(403);
        expect(response.body).toEqual({ error: 'Unauthorized', generationProtocolVersion: 1 });
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
      });
    });

    describe('Early Abort Handling', () => {
      it('should skip message saving when responseMessageId is missing (early abort)', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });

        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            // No responseMessageId - early abort before generation started
            conversationId: jobStreamId,
          },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: jobStreamId, generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).not.toHaveBeenCalled();
      });

      it('should skip message saving when userMessage is missing', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: {
            // No userMessage
            responseMessageId: 'response-msg-123',
            conversationId: jobStreamId,
          },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).not.toHaveBeenCalled();
      });

      it('should skip message saving when abort content is only an OAuth prompt', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: jobStreamId,
          },
          content: [
            {
              type: 'tool_call',
              tool_call: {
                type: 'tool_call',
                id: 'oauth-call-1',
                name: 'oauth_mcp_Google-Workspace',
                args: '',
                auth: 'https://auth.example.com/oauth',
              },
            },
          ],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).not.toHaveBeenCalled();
      });

      it('persists a created empty turn before FINAL so interrupt-and-send clears the parent fence', async () => {
        const jobStreamId = 'test-stream-123';
        const userMessageId = 'user-msg-123';
        const preliminaryResponseId = `${userMessageId}_`;
        const persistedMessages = new Map();

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });

        const abortResult = {
          success: true,
          jobData: {
            createdEventEmitted: true,
            userMessage: {
              messageId: userMessageId,
              parentMessageId: 'older-response',
              conversationId: jobStreamId,
              text: 'Stop before the first model token.',
            },
            responseMessageId: preliminaryResponseId,
            conversationId: jobStreamId,
            endpoint: 'agents',
            sender: 'TestAgent',
            model: 'agent-1',
          },
          content: [],
          text: '',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });
        mockSaveMessage.mockImplementation(async (_context, message) => {
          persistedMessages.set(message.messageId, message);
          return message;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: jobStreamId, generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).toHaveBeenNthCalledWith(
          1,
          expect.anything(),
          expect.objectContaining({
            messageId: userMessageId,
            conversationId: jobStreamId,
            isCreatedByUser: true,
          }),
          expect.objectContaining({ context: expect.stringContaining('user prerequisite') }),
        );
        expect(mockSaveMessage).toHaveBeenNthCalledWith(
          2,
          expect.anything(),
          expect.objectContaining({
            messageId: preliminaryResponseId,
            parentMessageId: userMessageId,
            conversationId: jobStreamId,
            content: [],
            text: '',
            unfinished: true,
            isCreatedByUser: false,
          }),
          expect.objectContaining({ context: expect.stringContaining('abort endpoint') }),
        );

        /** The row renders nothing, so a dot raised for it names a reply the user can never
         * open and no acknowledgement could clear. */
        expect(mockSaveConvo).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ stampReply: true }),
        );

        /** This is the exact server-side fence hit by the queued submission
         * after the abort FINAL. It must observe the row written above rather
         * than reject the drain solely because the stable id ends in `_`. */
        await expect(
          isUnpersistedPreliminaryParent({
            userId: 'test-user-123',
            conversationId: jobStreamId,
            parentMessageId: preliminaryResponseId,
            getMessages: async (filter) =>
              persistedMessages.has(filter.messageId)
                ? [{ _id: `persisted:${filter.messageId}` }]
                : [],
          }),
        ).resolves.toBe(false);
      });

      /** A compaction's `userMessage` is the persisted leaf projected for
       *  identity only (`projectCompactionAnchor`), so upserting it would
       *  erase a user leaf's text or turn an assistant leaf into an empty
       *  user row: Stop writes only the aborted response. */
      it('skips the anchor prerequisite when an aborted compaction persists its row', async () => {
        const jobStreamId = 'test-stream-compact';
        const anchorId = 'persisted-leaf-1';
        const compactionRowId = 'compaction-response-1';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });

        const abortResult = {
          success: true,
          jobData: {
            compact: true,
            createdEventEmitted: true,
            userMessage: {
              messageId: anchorId,
              parentMessageId: 'older-response',
              conversationId: jobStreamId,
              text: '',
            },
            responseMessageId: compactionRowId,
            conversationId: jobStreamId,
            endpoint: 'agents',
            sender: 'TestAgent',
            model: 'agent-1',
          },
          content: [
            {
              type: 'error',
              error: JSON.stringify({ type: 'compaction_failed' }),
              initiatedBy: 'user',
            },
          ],
          text: '',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: jobStreamId, generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).toHaveBeenCalledTimes(1);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            messageId: compactionRowId,
            parentMessageId: anchorId,
            unfinished: false,
            isCreatedByUser: false,
          }),
          expect.objectContaining({ requireParent: true }),
        );
      });

      /** Stop can win the race before the branch loaded, so the projected
       *  anchor names a row that was never written: a response persisted
       *  there would be orphaned on reload. */
      it('persists nothing when the compaction anchor was never written', async () => {
        mockGetMessages.mockResolvedValueOnce([]);
        const jobStreamId = 'test-stream-compact-unanchored';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });

        const abortResult = {
          success: true,
          jobData: {
            compact: true,
            createdEventEmitted: true,
            userMessage: {
              messageId: 'never-persisted-leaf',
              parentMessageId: 'older-response',
              conversationId: jobStreamId,
              text: '',
            },
            responseMessageId: 'compaction-response-2',
            conversationId: jobStreamId,
            endpoint: 'agents',
            sender: 'TestAgent',
            model: 'agent-1',
          },
          content: [
            {
              type: 'error',
              error: JSON.stringify({ type: 'compaction_failed' }),
              initiatedBy: 'user',
            },
          ],
          text: '',
        };
        let beforePublishError;
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          try {
            await options.beforePublish(abortResult);
          } catch (error) {
            /** The manager catches this failure and publishes a
             *  reconciliation frame instead of the normal FINAL. */
            beforePublishError = error;
          }
          return abortResult;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: jobStreamId, generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).not.toHaveBeenCalled();
        expect(beforePublishError).toBeInstanceOf(Error);
        expect(beforePublishError.message).toContain('anchor unavailable');
      });
    });

    describe('Partial Response Saving', () => {
      it('does not overwrite a persisted protected user sidecar while stopping a run', async () => {
        const conversationId = 'test-stream-123';
        const userMessageId = 'protected-user-msg';
        const privacyRevision = 'protected-revision';
        const text = 'Email [EMAIL_1_protected]';
        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: userMessageId, privacyRevision, text },
            responseMessageId: 'protected-response',
            conversationId,
            endpoint: 'agents',
          },
          content: [{ type: 'text', text: 'Partial answer' }],
          text: 'Partial answer',
        };
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        const response = await request(app).post('/api/agents/chat/abort').send({ conversationId });

        expect(response.status).toBe(200);
        expect(mockHasPersistedPrivateText).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'test-user-123',
            messageId: userMessageId,
            conversationId,
            privacyRevision,
            text,
          }),
        );
        expect(mockSaveMessage).toHaveBeenCalledTimes(1);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ messageId: 'protected-response', isCreatedByUser: false }),
          expect.anything(),
        );
      });

      it('recovers an older revisionless job from its exact protected row without unsetting it', async () => {
        const conversationId = 'test-stream-revisionless';
        const userMessageId = 'protected-user';
        const text = `Email [EMAIL_1_${'a'.repeat(32)}]`;
        const abortResult = {
          success: true,
          jobData: {
            createdEventEmitted: true,
            userMessage: { messageId: userMessageId, text },
            responseMessageId: 'protected-response',
            conversationId,
            endpoint: 'agents',
          },
          finalEvent: { requestMessage: { messageId: userMessageId, text } },
          content: [],
          text: '',
        };
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.abortJob.mockImplementation(async (_id, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });
        mockSaveMessage.mockImplementationOnce(async (_ctx, message, metadata) => {
          expect(metadata.insertOnly).toBe(true);
          return { ...message, _id: 'protected-parent', privacyRevision: 'recovered-revision' };
        });

        const response = await request(app).post('/api/agents/chat/abort').send({ conversationId });
        expect(response.status).toBe(200);
        expect(mockGetPrivateMessageTexts).not.toHaveBeenCalled();
        expect(mockHasPersistedPrivateText).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'test-user-123',
            conversationId,
            messageId: userMessageId,
            privacyRevision: 'recovered-revision',
            text,
          }),
        );
        expect(abortResult.finalEvent.requestMessage.privacyRevision).toBe('recovered-revision');
        expect(mockSaveMessage).toHaveBeenCalledTimes(2);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ messageId: 'protected-response' }),
          expect.anything(),
        );
      });

      it('should save partial response when both userMessage and responseMessageId exist', async () => {
        const jobStreamId = 'test-stream-123';
        const userMessageId = 'user-msg-123';
        const responseMessageId = 'response-msg-456';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: userMessageId },
            responseMessageId,
            conversationId: jobStreamId,
            sender: 'TestAgent',
            endpoint: 'anthropic',
            iconURL: 'https://example.com/spec-icon.png',
            model: 'claude-3',
            userSubmittedPaths: ['/content/0/tool_call/args'],
            userSubmittedMessageFieldPaths: [
              { path: '/content/0/tool_call/output', field: 'decision_response' },
            ],
          },
          content: [{ type: 'text', text: 'Partial response...' }],
          text: 'Partial response...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            messageId: responseMessageId,
            parentMessageId: userMessageId,
            conversationId: jobStreamId,
            content: [{ type: 'text', text: 'Partial response...' }],
            text: 'Partial response...',
            sender: 'TestAgent',
            endpoint: 'anthropic',
            iconURL: 'https://example.com/spec-icon.png',
            model: 'claude-3',
            unfinished: true,
            error: false,
            isCreatedByUser: false,
            userSubmittedPaths: ['/content/0/tool_call/args'],
            userSubmittedMessageFieldPaths: [
              { path: '/content/0/tool_call/output', field: 'decision_response' },
            ],
            user: 'test-user-123',
          }),
          expect.objectContaining({
            context: 'api/server/routes/agents/index.js - abort endpoint',
          }),
        );
      });

      it('carries the context meta the run published onto the stopped response', async () => {
        const contextMeta = {
          calibrationRatio: 1.2,
          encoding: 'claude',
          fading: { v: 1, budgetTokens: 50_000, masked: true },
          fadingTiers: [{ agentId: 'agent-a', v: 1, budgetTokens: 50_000, masked: true }],
        };
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: 'test-stream-123',
            contextMeta,
          },
          content: [{ type: 'text', text: 'Partial response...' }],
          text: 'Partial response...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'test-stream-123' });

        expect(response.status).toBe(200);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ messageId: 'response-msg-456', contextMeta }),
          expect.objectContaining({
            context: 'api/server/routes/agents/index.js - abort endpoint',
          }),
        );
      });

      it('unsets context meta on the stopped response when the job has none', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: 'test-stream-123',
          },
          content: [{ type: 'text', text: 'Partial response...' }],
          text: 'Partial response...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'test-stream-123' });

        const [, savedResponse] = mockSaveMessage.mock.calls.find(
          ([, message]) => message.messageId === 'response-msg-456',
        );
        expect(savedResponse.contextMeta).toBeNull();
      });

      it('stamps the aborted reply through an upsert so an early stop still lights the dot', async () => {
        const jobStreamId = 'test-stream-123';
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: jobStreamId,
            endpoint: 'anthropic',
            model: 'claude-3',
          },
          content: [{ type: 'text', text: 'Partial response...' }],
          text: 'Partial response...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });
        mockSaveMessage.mockImplementation(async (_context, message) => ({
          ...message,
          _id: `oid-${message.messageId}`,
        }));
        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(mockSaveConvo).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            conversationId: jobStreamId,
            endpoint: 'anthropic',
            model: 'claude-3',
          }),
          expect.objectContaining({
            stampReply: true,
            replyMessageId: 'response-msg-456',
            /* Without these `saveConvo` reloads the whole history inside the abort barrier. */
            appendMessageIds: ['oid-user-msg-123', 'oid-response-msg-456'],
          }),
        );
      });

      it('saves the aborted partial as temporary from job metadata, not the request body', async () => {
        const jobStreamId = 'test-stream-123';
        const expiredAt = new Date('2030-01-01T00:00:00.000Z');

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        // The job was a temporary chat; the stop button posts only conversationId.
        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: jobStreamId,
            isTemporary: true,
            retentionExpiresAt: expiredAt.toISOString(),
          },
          content: [{ type: 'text', text: 'Partial...' }],
          text: 'Partial...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          await options.beforePublish(abortResult);
          return abortResult;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId }); // no isTemporary in body

        expect(response.status).toBe(200);
        expect(mockSaveMessage).toHaveBeenCalledWith(
          expect.objectContaining({ isTemporary: true, expiredAt }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('stamps a paused ask_user_question via transformAbortContent, before the final SSE emits', async () => {
        const jobStreamId = 'test-stream-123';
        const question = { question: 'Deploy where?', options: [{ label: 'Prod', value: 'prod' }] };

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: {
            userId: 'test-user-123',
            pendingAction: { payload: { type: 'ask_user_question', question } },
          },
        });

        // abortJob applies the transform; capture it and echo the transformed
        // content back as the result, mirroring the real (Redis) reconstruction
        // where the ask tool_call arrives with empty args.
        let capturedTransform;
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          capturedTransform = options?.transformAbortContent;
          const rawContent = [
            { type: 'tool_call', tool_call: { id: 'tc1', name: 'ask_user_question', args: '' } },
          ];
          const content = capturedTransform
            ? capturedTransform(rawContent, {
                pendingAction: { payload: { type: 'ask_user_question', question } },
              })
            : rawContent;
          const result = {
            success: true,
            jobData: {
              userMessage: { messageId: 'user-msg-123' },
              responseMessageId: 'response-msg-456',
              conversationId: jobStreamId,
            },
            content,
            text: '',
          };
          await options?.beforePublish?.(result);
          return result;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        expect(capturedTransform).toEqual(expect.any(Function));
        // The saved (and, in prod, emitted) content carries the stamped args.
        // saveMessage(reqLike, responseMessage, opts) — the message is arg #2.
        const savedMessage = mockSaveMessage.mock.calls
          .map(([, message]) => message)
          .find((message) => message.isCreatedByUser === false);
        const askPart = savedMessage.content.find(
          (p) => p?.tool_call?.name === 'ask_user_question',
        );
        expect(JSON.parse(askPart.tool_call.args)).toMatchObject({ question: 'Deploy where?' });
      });

      it('preserves an accepted ask answer when abort wins during resume reconstruction', async () => {
        const jobStreamId = 'test-stream-123';
        const question = { question: 'Deploy where?', options: [{ label: 'Prod', value: 'prod' }] };

        // The route reads the still-paused snapshot before resume wins. The
        // manager must supply the newer, terminal-claim snapshot to the
        // transform rather than letting this initial read go stale.
        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });

        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          const rawContent = [
            { type: 'tool_call', tool_call: { id: 'tc1', name: 'ask_user_question', args: '' } },
          ];
          const content = options.transformAbortContent(rawContent, {
            resolvedAskUserQuestions: [
              {
                request: question,
                output: 'prod',
                toolCallId: 'tc1',
              },
            ],
          });
          const result = {
            success: true,
            jobData: {
              userMessage: { messageId: 'user-msg-123' },
              responseMessageId: 'response-msg-456',
              conversationId: jobStreamId,
            },
            content,
            text: '',
          };
          await options.beforePublish(result);
          return result;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        const savedMessage = mockSaveMessage.mock.calls
          .map(([, message]) => message)
          .find((message) => message.isCreatedByUser === false);
        const askPart = savedMessage.content.find(
          (part) => part?.tool_call?.name === 'ask_user_question',
        );
        expect(JSON.parse(askPart.tool_call.args)).toEqual(question);
        expect(askPart.tool_call.output).toBe('prod');
        expect(askPart.tool_call.progress).toBe(1);
      });

      it('does not stamp an ID-less legacy answer onto a later pending ask', async () => {
        const jobStreamId = 'test-stream-123';
        const priorQuestion = { question: 'Which environment?' };
        const currentQuestion = { question: 'Approve deployment?' };

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          const rawContent = [
            {
              type: 'tool_call',
              tool_call: {
                id: 'legacy-call',
                name: 'ask_user_question',
                args: JSON.stringify(priorQuestion),
                output: 'staging',
              },
            },
            {
              type: 'tool_call',
              tool_call: { id: 'current-call', name: 'ask_user_question', args: '' },
            },
          ];
          const content = options.transformAbortContent(rawContent, {
            resolvedAskUserQuestions: [{ request: priorQuestion, output: 'staging' }],
            pendingAction: {
              payload: {
                type: 'ask_user_question',
                question: currentQuestion,
                tool_call_id: 'current-call',
              },
            },
          });
          const result = {
            success: true,
            jobData: {
              userMessage: { messageId: 'user-msg-123' },
              responseMessageId: 'response-msg-456',
              conversationId: jobStreamId,
            },
            content,
            text: '',
          };
          await options.beforePublish(result);
          return result;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        const savedMessage = mockSaveMessage.mock.calls
          .map(([, message]) => message)
          .find((message) => message.isCreatedByUser === false);
        const [priorAsk, currentAsk] = savedMessage.content;
        expect(priorAsk.tool_call.output).toBe('staging');
        expect(JSON.parse(priorAsk.tool_call.args)).toEqual(priorQuestion);
        expect(currentAsk.tool_call.output).toBeUndefined();
        expect(JSON.parse(currentAsk.tool_call.args)).toEqual(currentQuestion);
      });

      it('reconstructs an exact-ID prior answer alongside a later pending ask', async () => {
        const jobStreamId = 'test-stream-123';
        const priorQuestion = { question: 'Which environment?' };
        const currentQuestion = { question: 'Approve deployment?' };

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          const rawContent = [
            {
              type: 'tool_call',
              tool_call: { id: 'prior-call', name: 'ask_user_question', args: '' },
            },
            {
              type: 'tool_call',
              tool_call: { id: 'current-call', name: 'ask_user_question', args: '' },
            },
          ];
          const content = options.transformAbortContent(rawContent, {
            resolvedAskUserQuestions: [
              {
                request: priorQuestion,
                output: 'staging',
                toolCallId: 'prior-call',
              },
            ],
            pendingAction: {
              payload: {
                type: 'ask_user_question',
                question: currentQuestion,
                tool_call_id: 'current-call',
              },
            },
          });
          const result = {
            success: true,
            jobData: {
              userMessage: { messageId: 'user-msg-123' },
              responseMessageId: 'response-msg-456',
              conversationId: jobStreamId,
            },
            content,
            text: '',
          };
          await options.beforePublish(result);
          return result;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        const savedMessage = mockSaveMessage.mock.calls
          .map(([, message]) => message)
          .find((message) => message.isCreatedByUser === false);
        const [priorAsk, currentAsk] = savedMessage.content;
        expect(priorAsk.tool_call.output).toBe('staging');
        expect(JSON.parse(priorAsk.tool_call.args)).toEqual(priorQuestion);
        expect(currentAsk.tool_call.output).toBeUndefined();
        expect(JSON.parse(currentAsk.tool_call.args)).toEqual(currentQuestion);
      });

      it('reconstructs an ID-less prior answer while a later tool approval is pending', async () => {
        const jobStreamId = 'test-stream-123';
        const priorQuestion = { question: 'Which environment?' };

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          const rawContent = [
            {
              type: 'tool_call',
              tool_call: { id: 'legacy-call', name: 'ask_user_question', args: '' },
            },
          ];
          const content = options.transformAbortContent(rawContent, {
            resolvedAskUserQuestions: [{ request: priorQuestion, output: 'staging' }],
            pendingAction: {
              payload: {
                type: 'tool_approval',
                action_requests: [{ tool_call_id: 'tool-1' }],
                review_configs: [],
              },
            },
          });
          const result = {
            success: true,
            jobData: {
              userMessage: { messageId: 'user-msg-123' },
              responseMessageId: 'response-msg-456',
              conversationId: jobStreamId,
            },
            content,
            text: '',
          };
          await options.beforePublish(result);
          return result;
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: jobStreamId });

        expect(response.status).toBe(200);
        const savedMessage = mockSaveMessage.mock.calls
          .map(([, message]) => message)
          .find((message) => message.isCreatedByUser === false);
        const [priorAsk] = savedMessage.content;
        expect(priorAsk.tool_call.output).toBe('staging');
        expect(JSON.parse(priorAsk.tool_call.args)).toEqual(priorQuestion);
      });

      it('should handle saveMessage errors gracefully', async () => {
        const jobStreamId = 'test-stream-123';

        mockGenerationJobManager.getJob.mockResolvedValue({
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });

        const abortResult = {
          success: true,
          jobData: {
            userMessage: { messageId: 'user-msg-123' },
            responseMessageId: 'response-msg-456',
            conversationId: jobStreamId,
          },
          content: [{ type: 'text', text: 'Partial response...' }],
          text: 'Partial response...',
        };
        mockGenerationJobManager.abortJob.mockImplementation(async (_streamId, options) => {
          try {
            await options.beforePublish(abortResult);
          } catch {
            return { ...abortResult, persistenceFailed: true };
          }
          return abortResult;
        });

        mockSaveMessage.mockRejectedValue(new Error('Database error'));

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: jobStreamId, generationProtocolVersion: 2 });

        // Should still return success even if save fails
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          success: true,
          aborted: jobStreamId,
          persistenceFailed: true,
          generationProtocolVersion: 2,
        });
        expect(response.headers['x-librechat-generation-protocol']).toBe('2');
      });
    });

    describe('Job Not Found', () => {
      it('should reject an unfenced new-placeholder abort when paused and running jobs exist', async () => {
        mockGenerationJobManager.getJob
          .mockResolvedValueOnce({
            status: 'requires_action',
            metadata: { userId: 'test-user-123' },
          })
          .mockResolvedValueOnce({
            status: 'running',
            metadata: { userId: 'test-user-123' },
          });
        mockGenerationJobManager.getActiveJobIdsForUser.mockResolvedValue([
          'paused-stream',
          'running-stream',
        ]);
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: null,
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'new' });

        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          code: 'AMBIGUOUS_ACTIVE_RUN',
          generationProtocolVersion: 1,
        });
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
      });

      it('should abort an unambiguous paused fallback job', async () => {
        mockGenerationJobManager.getJob.mockResolvedValueOnce({
          status: 'requires_action',
          metadata: { userId: 'test-user-123' },
        });
        mockGenerationJobManager.getActiveJobIdsForUser.mockResolvedValue(['paused-stream']);
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: null,
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'new' });

        expect(response.status).toBe(200);
        expect(response.body).toEqual({
          success: true,
          aborted: 'paused-stream',
          generationProtocolVersion: 1,
        });
        expect(mockGenerationJobManager.abortJob).toHaveBeenCalledWith(
          'paused-stream',
          expect.objectContaining({ transformAbortContent: expect.any(Function) }),
        );
      });

      it('should return 404 when job is not found', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue(null);
        mockGenerationJobManager.getActiveJobIdsForUser.mockResolvedValue([]);

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .send({ conversationId: 'non-existent-job' });

        expect(response.status).toBe(404);
        expect(response.body).toEqual({
          error: 'Job not found',
          streamId: 'non-existent-job',
          generationProtocolVersion: 1,
        });
      });
    });

    describe('Scheduled Stop persistence protocol', () => {
      const scheduledJob = {
        status: 'running',
        createdAt: 111,
        metadata: {
          userId: 'test-user-123',
          generationProtocolVersion: 2,
          scheduleId: 's1',
          scheduledFor: '2026-01-01T00:00:00.000Z',
          conversationId: 'conv-1',
        },
      };

      it('stamps the Stop before signalling abort, then acknowledges after persistence', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue(scheduledJob);
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: { conversationId: 'conv-1' },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: 'conv-1', generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockBeginScheduledStop).toHaveBeenCalledWith({
          scheduleId: 's1',
          scheduledFor: '2026-01-01T00:00:00.000Z',
        });
        // Stamp BEFORE the abort signal; acknowledgement AFTER it (persistence done).
        expect(mockBeginScheduledStop.mock.invocationCallOrder[0]).toBeLessThan(
          mockGenerationJobManager.abortJob.mock.invocationCallOrder[0],
        );
        // The ack also carries a terminal outcome to re-drive: the owner calls
        // recordScheduleOutcome once, and if that call's Stop barrier deferred (slow
        // beforePublish), nothing would settle the run where no reconciler is armed.
        expect(mockAcknowledgeScheduledStopPersistence).toHaveBeenCalledWith(
          expect.objectContaining({
            scheduleId: 's1',
            scheduledFor: '2026-01-01T00:00:00.000Z',
            settle: expect.objectContaining({ status: 'interrupted' }),
          }),
        );
        expect(mockGenerationJobManager.abortJob.mock.invocationCallOrder[0]).toBeLessThan(
          mockAcknowledgeScheduledStopPersistence.mock.invocationCallOrder[0],
        );
      });

      it('returns STOP_IN_PROGRESS and never signals a second abort when a Stop is already live', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue(scheduledJob);
        mockBeginScheduledStop.mockResolvedValue('in_progress');

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: 'conv-1', generationProtocolVersion: 2 });

        expect(response.status).toBe(409);
        expect(response.body.code).toBe('STOP_IN_PROGRESS');
        expect(mockGenerationJobManager.abortJob).not.toHaveBeenCalled();
        expect(mockAcknowledgeScheduledStopPersistence).not.toHaveBeenCalled();
      });

      it('does NOT acknowledge when the abort persistence failed (run stays preserved)', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue(scheduledJob);
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          persistenceFailed: true,
          jobData: { conversationId: 'conv-1' },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: 'conv-1', generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(response.body.persistenceFailed).toBe(true);
        expect(mockBeginScheduledStop).toHaveBeenCalled();
        expect(mockAcknowledgeScheduledStopPersistence).not.toHaveBeenCalled();
      });

      it('does not re-drive settlement for a PAUSED job, which settles explicitly', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue({
          ...scheduledJob,
          status: 'requires_action',
        });
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: { conversationId: 'conv-1' },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: 'conv-1', generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        const ack = mockAcknowledgeScheduledStopPersistence.mock.calls[0][0];
        expect(ack.settle).toBeUndefined();
        // The paused path records its own outcome explicitly.
        expect(mockRecordScheduleOutcome).toHaveBeenCalled();
      });

      it('leaves non-scheduled aborts untouched by the Stop protocol', async () => {
        mockGenerationJobManager.getJob.mockResolvedValue({
          status: 'running',
          createdAt: 1,
          metadata: { userId: 'test-user-123', generationProtocolVersion: 2 },
        });
        mockGenerationJobManager.abortJob.mockResolvedValue({
          success: true,
          jobData: { conversationId: 'conv-x' },
          content: [],
          text: '',
        });

        const response = await request(app)
          .post('/api/agents/chat/abort')
          .set('X-LibreChat-Generation-Protocol', '2')
          .send({ conversationId: 'conv-x', generationProtocolVersion: 2 });

        expect(response.status).toBe(200);
        expect(mockBeginScheduledStop).not.toHaveBeenCalled();
        expect(mockAcknowledgeScheduledStopPersistence).not.toHaveBeenCalled();
      });
    });
  });

  describe('New chat abort by clientRequestId', () => {
    const { GenerationJobManager: jobs, deriveNewConversationId } =
      jest.requireActual('@librechat/api');
    const userId = 'test-user-123';

    beforeAll(() => jobs.initialize());
    afterAll(() => jobs.destroy());

    it('aborts the exact derived new-chat job without stopping another active chat', async () => {
      const clientRequestId = 'req-new-chat-1';
      const derivedId = deriveNewConversationId(userId, clientRequestId);
      const claim = await jobs.claimGeneration(userId, clientRequestId, derivedId, derivedId, 2);
      await jobs.createJob(derivedId, userId, derivedId, {
        idempotencyClientRequestId: clientRequestId,
        idempotencyClaimToken: claim.existing.claimToken,
        initialMetadata: { generationProtocolVersion: 2 },
      });
      const other = await jobs.createJob('another-chat', userId, 'another-chat');

      const response = await request(app)
        .post('/api/agents/chat/abort')
        .set('X-LibreChat-Generation-Protocol', '2')
        .send({ clientRequestId });

      expect(response.status).toBe(200);
      expect(response.headers['x-librechat-generation-protocol']).toBe('2');
      expect(response.body).toMatchObject({
        success: true,
        aborted: derivedId,
        generationProtocolVersion: 2,
      });
      const active = await jobs.getActiveJobIdsForUser(userId);
      expect(active).toContain(other.streamId);
      expect(active).not.toContain(derivedId);
    });

    it('fences an unstarted new-chat request before job creation without cancelling another chat', async () => {
      const clientRequestId = 'req-new-chat-early';
      const derivedId = deriveNewConversationId(userId, clientRequestId);
      await jobs.createJob('saved-chat', userId, 'saved-chat');

      const response = await request(app)
        .post('/api/agents/chat/abort')
        .set('X-LibreChat-Generation-Protocol', '2')
        .send({ clientRequestId });

      expect(response.status).toBe(200);
      expect(response.headers['x-librechat-generation-protocol']).toBe('2');
      expect(response.body).toEqual({ success: true, fenced: true, generationProtocolVersion: 2 });
      await expect(
        jobs.claimGeneration(userId, clientRequestId, derivedId, derivedId),
      ).resolves.toMatchObject({
        claimed: false,
        existing: { recoveryFence: true },
      });
      expect((await jobs.getJob('saved-chat')).status).toBe('running');
    });

    it('forwards the retry hint and legacy protocol when a claim cannot be fenced', async () => {
      const clientRequestId = 'legacy-request';
      const streamId = deriveNewConversationId(userId, clientRequestId);
      await jobs
        .getJobStore()
        .claimIdempotencyKey(
          `{${userId}:${clientRequestId}}`,
          { streamId, conversationId: streamId, claimedAt: Date.now() },
          1200,
        );

      const response = await request(app).post('/api/agents/chat/abort').send({ clientRequestId });

      expect(response.status).toBe(409);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.headers['x-librechat-generation-protocol']).toBe('1');
      expect(response.body).toEqual({ code: 'STOP_IN_PROGRESS', generationProtocolVersion: 1 });
    });

    it('rejects malformed clientRequestId values with 400', async () => {
      const response = await request(app)
        .post('/api/agents/chat/abort')
        .set('X-LibreChat-Generation-Protocol', '2')
        .send({ clientRequestId: 'bad id with spaces!' });

      expect(response.status).toBe(400);
      expect(response.headers['x-librechat-generation-protocol']).toBe('2');
      expect(response.body).toEqual({ code: 'INVALID_ABORT_TARGET', generationProtocolVersion: 2 });
    });
  });
});
