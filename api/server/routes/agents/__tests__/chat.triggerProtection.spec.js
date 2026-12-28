const express = require('express');
const passport = require('passport');
const request = require('supertest');
const { logger, getProtectedTelemetryScope } = require('@librechat/data-schemas');
const { ErrorTypes, outputProtectionSchema } = require('librechat-data-provider');
const {
  AgentTriggerExecutionError,
  GenerationJobManager,
  createAgentTriggerEnvelope,
  createAgentTriggerExecutionHost,
  generateAgentTriggerToken,
  generateShortLivedToken,
  isTriggered,
  isScheduleFireRequest,
} = require('@librechat/api');

const owner = { _id: 'trigger-owner', tenantId: 'tenant-1', role: 'USER', termsAccepted: true };
const conversationId = '4ee6ebd1-bd4d-48ba-8e00-372ee9d15c1c';
const canary = 'synthetic-trigger@example.test';
const mockReadConfig = jest.fn();
const mockGetUser = jest.fn();
const mockPass = (_req, _res, next) => next();

jest.mock('~/server/services/Config', () => ({
  getAppConfig: (...args) => mockReadConfig(...args),
}));
jest.mock('~/models', () => ({
  getUserById: (...args) => mockGetUser(...args),
  getRoleByName: jest.fn(async () => ({ permissions: { AGENTS: { USE: true } } })),
  saveMessage: jest.fn(),
}));
jest.mock('~/cache/getLogStores', () => jest.fn());
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: jest.requireActual('~/server/middleware/requireJwtAuth'),
  requireTermsAcceptance: jest.requireActual('~/server/middleware/requireJwtAuth')
    .requireTermsAcceptance,
  strictConfigMiddleware: jest.requireActual('~/server/middleware/config/app')
    .strictConfigMiddleware,
  uaParser: mockPass,
  checkBan: mockPass,
  moderateText: mockPass,
  messageIpLimiter: mockPass,
  messageUserLimiter: mockPass,
  validateConvoAccess: mockPass,
  validateChatConvoAccess: mockPass,
  canAccessAgentFromBody: () => mockPass,
  buildEndpointOption: jest.fn((...args) => mockPass(...args)),
}));
jest.mock(
  '~/server/middleware/validate/subagentThreadTurn',
  () =>
    (...args) =>
      mockPass(...args),
);
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/title', () => ({ generateTitle: jest.fn() }));
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/controllers/agents/request', () => jest.fn());
jest.mock('~/server/controllers/agents/resume', () => jest.fn());
jest.mock('~/server/services/Agents/balance', () => ({
  admitResume: ({ resume }) => resume,
}));
jest.mock('~/server/controllers/agents/steer', () =>
  Object.assign(mockPass, {
    SteerDeliveryController: mockPass,
    SteerCancelController: mockPass,
    SteerArmController: mockPass,
  }),
);
jest.mock('~/server/controllers/agents/queuedTurns', () => ({
  AgentQueuedTurnEnqueueController: mockPass,
  AgentQueuedTurnEnqueueV2Controller: mockPass,
  AgentQueuedTurnListController: mockPass,
  AgentQueuedTurnCancelController: mockPass,
}));
jest.mock('~/server/services/Agents/stop', () => ({}));
jest.mock('~/server/services/Responses', () => ({
  reviewBackgroundResponse: mockPass,
  submitBackgroundResponseReview: mockPass,
  cancelOwnerBackgroundResponse: mockPass,
}));
jest.mock('../openai', () => require('express').Router());
jest.mock('../responses', () => require('express').Router());
jest.mock('../a2a', () => require('express').Router());
jest.mock('../management', () => require('express').Router());
jest.mock('../conversations', () => require('express').Router());
jest.mock('../skills', () => require('express').Router());
jest.mock('../files', () => require('express').Router());
jest.mock('../v1', () => ({ v1: require('express').Router() }));

const jwtLogin = require('~/strategies/jwtStrategy');
const agents = require('../index');
const controller = require('~/server/controllers/agents/request');
const { buildEndpointOption } = require('~/server/middleware');
const { saveMessage } = require('~/models');

const app = express();
app.use(express.json());
app.use(passport.initialize());
app.use('/api/agents', agents);

beforeAll(() => passport.use(jwtLogin()));
afterAll(() => passport.unuse('jwt'));

beforeEach(() => {
  mockGetUser.mockImplementation(async (id) => (id === owner._id ? { ...owner } : null));
  mockReadConfig.mockResolvedValue({});
  controller.mockImplementation((req, res) =>
    res.json({
      status: 'started',
      streamId: req.body.conversationId ?? req.body.newConversationId,
      conversationId: req.body.conversationId ?? req.body.newConversationId,
    }),
  );
});
afterEach(() => jest.restoreAllMocks());

function delivery(mode) {
  const results = [];
  const host = createAgentTriggerExecutionHost({
    getBaseUrl: () => 'http://localhost:3080',
    mintToken: (principal) => generateAgentTriggerToken(principal.userId),
    fetch: async (url, init) => {
      const result = await request(app)
        .post(new URL(url).pathname)
        .set(init.headers)
        .send(init.body);
      results.push(result);
      return new Response(result.text, { status: result.status, headers: result.headers });
    },
  });
  return {
    results,
    dispatch: () =>
      host.dispatch(
        createAgentTriggerEnvelope({
          mode,
          requestId: 'request-1',
          deliveryId: 'delivery-1',
          receivedAt: 1_000,
          principal: { id: owner._id, tenantId: owner.tenantId },
          target: { agentId: 'agent-1', conversationId, parentMessageId: 'assistant-1' },
          ...(mode === 'fire' && { run: { conversationId } }),
          event: {
            id: 'event-1',
            type: 'resource.ready',
            occurredAt: 1_000,
            source: { id: 'webhook-1', type: 'webhook' },
          },
          input: canary,
        }),
      ),
  };
}

describe.each(['fire', 'continue'])('non-schedule %s output protection', (mode) => {
  it.each([
    ['assistantText', ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED],
    ['toolText', ErrorTypes.TOOL_OUTPUT_UNSUPPORTED],
  ])('refuses required %s under the signed delivery owner policy', async (policy, code) => {
    const outputProtection = outputProtectionSchema.parse({
      version: 1,
      [policy]: { timeoutMs: 5_000, starterPatterns: ['sk_prefix'] },
    });
    mockReadConfig.mockImplementation(async ({ userId, tenantId, failClosed }) =>
      userId === owner._id && tenantId === owner.tenantId && failClosed
        ? { config: { outputProtection } }
        : {},
    );
    const createJob = jest.spyOn(GenerationJobManager, 'createJob');
    const { dispatch, results } = delivery(mode);
    const outcome = dispatch();
    await expect(outcome).rejects.toBeInstanceOf(AgentTriggerExecutionError);
    await expect(outcome).rejects.toMatchObject({
      mode,
      code,
      certainty: 'definite',
      retryable: false,
      status: 400,
      message: `Agent trigger ${mode} was rejected (400): ${ErrorTypes.CONTENT_FILTER_BLOCK}`,
    });
    expect(results).toHaveLength(1);
    expect(results[0].body).toMatchObject({ code, error: ErrorTypes.CONTENT_FILTER_BLOCK });
    expect(results[0].body).not.toHaveProperty('streamId');
    expect(results[0].text).not.toContain(canary);
    expect(mockReadConfig).toHaveBeenCalledTimes(1);
    expect(buildEndpointOption).not.toHaveBeenCalled();
    expect(controller).not.toHaveBeenCalled();
    expect(createJob).not.toHaveBeenCalled();
    expect(saveMessage).not.toHaveBeenCalled();

    const replay = await request(app)
      .get(`/api/agents/chat/stream/${conversationId}?resume=true`)
      .set('Authorization', `Bearer ${generateShortLivedToken(owner._id)}`)
      .expect(404);
    expect(replay.body.error).toBe('Stream not found');
    expect(replay.text).not.toContain(canary);
    for (const level of ['debug', 'info', 'warn', 'error']) {
      expect(JSON.stringify(logger[level].mock.calls)).not.toContain(canary);
    }
  });

  it('reaches the controller with telemetry withheld even when output protection is off', async () => {
    const controllerScope = jest.fn(() => getProtectedTelemetryScope());
    controller.mockImplementation((req, res) => {
      controllerScope();
      res.json({ status: 'started', streamId: conversationId, conversationId });
    });
    const { dispatch } = delivery(mode);
    await expect(dispatch()).resolves.toMatchObject({ mode, status: 'started', conversationId });
    expect(buildEndpointOption).toHaveBeenCalledTimes(1);
    expect(controller).toHaveBeenCalledTimes(1);
    expect(controllerScope.mock.results[0].value).toBeDefined();
    const [req] = controller.mock.calls[0];
    expect(isTriggered(req)).toBe(true);
    expect(isScheduleFireRequest(req)).toBe(false);
    expect(req.user).toMatchObject({ id: owner._id, tenantId: owner.tenantId });
    expect(req.body).toMatchObject(
      mode === 'fire'
        ? {
            text: canary,
            newConversationId: conversationId,
            agentTrigger: { deliveryId: 'delivery-1' },
          }
        : { text: canary, conversationId, agentEvent: { id: 'event-1' } },
    );
  });
});
