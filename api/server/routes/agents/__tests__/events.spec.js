const express = require('express');
const request = require('supertest');

const mockEnqueueAgentTrigger = jest.fn();
const mockGetAgentTriggerDeliveryStatus = jest.fn();
const mockEnqueueEvent = jest.fn((_req, res) => res.status(202).json({ id: 'trigger-1' }));
const mockGetEvent = jest.fn((_req, res) => res.status(200).json({ status: 'succeeded' }));
const mockRegisterBinding = jest.fn((_req, res) => res.status(201).json({ id: 'evtbind-1' }));
const mockResolveBinding = jest.fn((_req, _res, next) => next());
let mockIngressDependencies;
const mockCreateAgentTriggerIngressHandlers = jest.fn((dependencies) => {
  mockIngressDependencies = dependencies;
  return {
    enqueueEvent: mockEnqueueEvent,
    getEvent: mockGetEvent,
  };
});

jest.mock('@librechat/api', () => ({
  keyRunContext: jest.requireActual('@librechat/api').keyRunContext,
  createOwnAccessContext: () => (_req, _res, next) => next(),
  admitChatCompletionOutputProtection:
    jest.requireActual('@librechat/api').admitChatCompletionOutputProtection,
  createAgentEventBindingHandlers: () => ({
    register: mockRegisterBinding,
    resolve: mockResolveBinding,
  }),
  createAgentTriggerIngressHandlers: mockCreateAgentTriggerIngressHandlers,
  createStoredChatReader: jest.requireActual('@librechat/api').createStoredChatReader,
  createChatContinuationCheck: jest.requireActual('@librechat/api').createChatContinuationCheck,
  createMessageFilterPii: () => (_req, _res, next) => next(),
  createContentFilter: jest.requireActual('@librechat/api').createContentFilter,
  createRemoteTextRedaction: jest.requireActual('@librechat/api').createRemoteTextRedaction,
  extractEventContent: jest.requireActual('@librechat/api').extractEventContent,
  rejectImageArea: (_req, _res, next) => next(),
  createRemoteModeration: () => (_req, _res, next) => next(),
  createRunAdmission: () => () => [],
  createRunIngress: jest.requireActual('@librechat/api').createRunIngress,
  createRunGrantReader: () => jest.fn(),
  createEventRowReader: () => jest.fn(),
  createTurnSignInReader: () => jest.fn(),
  createQueuedSessionReader: () => jest.fn(),
  createRunSignInSwitch: () => ({
    use: jest.fn(),
    client: jest.fn(),
    exchangeVia: (local) => local,
  }),
  createStoredToolContinuation: jest.fn(),
}));
jest.mock('~/server/services/Agents/balance', () => ({}));
jest.mock('~/server/services/Responses', () => ({ createBackgroundResponseHandlers: () => ({}) }));
jest.mock('~/server/controllers/agents/responses', () => ({}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/BackgroundSignIn', () => ({
  attach: (_req, _res, next) => next(),
}));
jest.mock('~/models', () => ({
  getAgent: jest.fn(),
  getConvo: jest.fn(),
  getMessages: jest.fn(),
  getAgentEventBinding: jest.fn(),
  reserveSubagentThread: jest.fn(),
  getUserTextKey: jest.fn(async () => null),
  addUserTextKey: jest.fn(async ({ sealedKey }) => sealedKey),
}));

jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: jest.fn(),
  ListModelsController: jest.fn(),
  GetModelController: jest.fn(),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: mockEnqueueAgentTrigger,
  getAgentTriggerDeliveryStatus: mockGetAgentTriggerDeliveryStatus,
}));

jest.mock('~/server/middleware', () => {
  const middleware = {
    checkBan: (req, res, next) =>
      req.user.id === 'user-1' && req.get('x-test-ban') ? res.sendStatus(403) : next(),
    agentEventUserLimiter: (_req, _res, next) => next(),
    agentRunLimiters: [],
    agentRunConcurrency: { admit: (_req, _res, next) => next(), run: (handler) => handler },
    configMiddleware: (req, _res, next) => {
      const policy = req.get('x-test-output-policy');
      if (policy) req.config = { config: { outputProtection: { version: 1, [policy]: {} } } };
      const action = req.get('x-test-filter');
      if (action) {
        const customPatterns = [{ id: 'address', label: 'address', regex: '[a-z]+@example\\.org' }];
        req.config = {
          filters: { messages: { pii: { action, starterPatterns: [], customPatterns } } },
        };
      }
      next();
    },
    requireTermsAcceptance: (_req, _res, next) => next(),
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

jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: (_req, _res, next) => next(),
  requireRemoteAgentAuth: (req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  },
  checkRemoteAgentsFeature: (_req, _res, next) => next(),
  checkAgentPermission: jest.requireActual('@librechat/api').createCheckRemoteAgentAccess({
    getAgent: require('~/models').getAgent,
    getEffectivePermissions: jest.fn(),
  }),
  checkAgentTriggerPermission: (_req, _res, next) => next(),
}));

const router = require('../openai');

describe('Remote Agents event routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents/v1', router);

  beforeEach(() => {
    mockEnqueueEvent.mockClear();
    mockGetEvent.mockClear();
    mockRegisterBinding.mockClear();
    mockResolveBinding.mockClear();
  });

  it.each([
    ['assistantText', 'assistant_output_unsupported'],
    ['toolText', 'tool_output_unsupported'],
  ])('rejects required %s before mounted agent lookup', async (policy, code) => {
    const response = await request(app)
      .post('/api/agents/v1/chat/completions')
      .set('x-test-output-policy', policy)
      .send({ model: 'missing-agent', messages: [{ role: 'user', content: 'Hello' }] });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe(code);
    expect(require('~/models').getAgent).not.toHaveBeenCalled();
    expect(
      require('~/server/controllers/agents/openai').OpenAIChatCompletionController,
    ).not.toHaveBeenCalled();
  });

  it('retains agent lookup when output protection is off', async () => {
    const { getAgent } = require('~/models');
    getAgent.mockClear();
    const response = await request(app)
      .post('/api/agents/v1/chat/completions')
      .send({ model: 'missing-agent', messages: [{ role: 'user', content: 'Hello' }] });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('model_not_found');
    expect(getAgent).toHaveBeenCalledTimes(1);
  });

  it('blocks banned principals before event admission', async () => {
    await request(app).post('/api/agents/v1/events').set('x-test-ban', '1').send({}).expect(403);
    expect(mockEnqueueEvent).not.toHaveBeenCalled();
  });

  it('registers a source-bound child actor thread', async () => {
    const response = await request(app)
      .post('/api/agents/v1/events/bindings')
      .send({ target: { agentId: 'agent-1' } });

    expect(response.status).toBe(201);
    expect(mockRegisterBinding).toHaveBeenCalledTimes(1);
  });

  it('wires durable event admission to the trigger service', async () => {
    const response = await request(app)
      .post('/api/agents/v1/events')
      .send({
        target: { agentId: 'agent-1' },
      });

    expect(response.status).toBe(202);
    expect(mockIngressDependencies).toEqual({
      enqueue: mockEnqueueAgentTrigger,
      getDeliveryStatus: mockGetAgentTriggerDeliveryStatus,
    });
    expect(mockEnqueueEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['input', { input: 'Write to ada@example.org' }, ['block']],
    [
      'a payload value',
      { input: 'Go', event: { payload: { from: [{ mail: 'ada@example.org' }] } } },
    ],
    ['a payload name', { input: 'Go', event: { payload: { 'ada@example.org': true } } }],
  ])(
    'refuses an event whose %s a filter blocks, before anything is stored',
    async (_name, body, actions = ['block', 'redact']) => {
      for (const action of actions) {
        const response = await request(app)
          .post('/api/agents/v1/events')
          .set('x-test-filter', action)
          .send(body);
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ error: 'content_filter_block', source: 'message' });
        expect(JSON.stringify(response.body)).not.toContain('ada@');
      }
      expect(mockResolveBinding).not.toHaveBeenCalled();
      expect(mockEnqueueEvent).not.toHaveBeenCalled();
    },
  );

  it('admits an event with the address in its input replaced', async () => {
    const response = await request(app)
      .post('/api/agents/v1/events')
      .set('x-test-filter', 'redact')
      .send({ input: 'Write to ada@example.org' });
    expect(response.status).toBe(202);
    expect(response.headers['x-librechat-redactions']).toBe('1');
    const [[stored]] = mockEnqueueEvent.mock.calls;
    expect(stored.body.input).toMatch(/^Write to \[CUSTOM_1_[a-p]{16}\]$/);
  });

  it('admits an event that no filter blocks', async () => {
    const send = (action, input) =>
      request(app).post('/api/agents/v1/events').set('x-test-filter', action).send({ input });
    expect((await send('audit', 'Write to ada@example.org')).status).toBe(202);
    expect((await send('block', 'Nothing to find')).status).toBe(202);
  });

  it('wires owner-scoped event status reads to the ingress handler', async () => {
    const response = await request(app).get('/api/agents/v1/events/trigger-1');

    expect(response.status).toBe(200);
    expect(mockGetEvent).toHaveBeenCalledTimes(1);
  });
});
