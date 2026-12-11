const express = require('express');
const request = require('supertest');

let mockOrder = [];
const mockStep = (name) => (_req, _res, next) => {
  mockOrder.push(name);
  next();
};
const mockRefuse = (name, header) => (req, res, next) => {
  mockOrder.push(name);
  if (req.get(header)) return res.status(429).json({ error: { code: name } });
  next();
};
const mockFinal = (name) =>
  jest.fn((_req, res) => {
    mockOrder.push(name);
    res.json({ ok: true });
  });
const mockConcurrency = {
  admit: mockRefuse('concurrency', 'x-test-busy'),
  run: jest.fn((handler) => async (req, res, next) => {
    mockOrder.push('run');
    await handler(req, res, next);
  }),
  transfer: jest.fn(),
  release: jest.fn(),
};
const mockCreateBackgroundHandlers = jest.fn((ordinary) => ({
  create: ordinary.create,
  retrieve: ordinary.retrieve,
  cancel: mockFinal('cancel'),
}));

jest.mock('@librechat/api', () => ({
  admitChatCompletionOutputProtection: mockStep('output'),
  admitResponsesOutputProtection: mockStep('output'),
  createAgentEventBindingHandlers: () => ({
    register: mockStep('bind'),
    resolve: mockStep('bind'),
  }),
  createAgentTriggerIngressHandlers: () => ({ enqueueEvent: jest.fn(), getEvent: jest.fn() }),
  createMessageFilterPii: () => mockStep('pii'),
  createStoredToolContinuation: () => mockStep('continue'),
  reportLocatorTraversalFailure: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('~/models', () => ({ getMessage: jest.fn() }));
jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: mockFinal('completion'),
  ListModelsController: jest.fn(),
  GetModelController: jest.fn(),
}));
jest.mock('~/server/controllers/agents/responses', () => ({
  createResponse: mockFinal('response'),
  getResponse: jest.fn(),
  listModels: jest.fn(),
}));
jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: jest.fn(),
  getAgentTriggerDeliveryStatus: jest.fn(),
}));
jest.mock('~/server/services/Responses', () => ({
  createBackgroundResponseHandlers: mockCreateBackgroundHandlers,
  authenticateBackgroundResponses: (auth) => auth,
}));
jest.mock('~/server/middleware', () => ({
  checkBan: (_req, _res, next) => next(),
  configMiddleware: (_req, _res, next) => next(),
  requireTermsAcceptance: (_req, _res, next) => next(),
  agentEventUserLimiter: (_req, _res, next) => next(),
  agentRunLimiters: [
    mockRefuse('user-rate', 'x-test-user-rate'),
    mockRefuse('key-rate', 'x-test-key-rate'),
  ],
  agentRunConcurrency: mockConcurrency,
}));
jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: (_req, _res, next) => next(),
  requireRemoteAgentAuth: (req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  },
  checkRemoteAgentsFeature: (_req, _res, next) => next(),
  checkAgentPermission: mockStep('permission'),
  checkAgentTriggerPermission: (_req, _res, next) => next(),
}));

const openai = require('../openai');
const responses = require('../responses');
/** Captured at load: the routers build their handlers once, before any test runs. */
const [backgroundArgs] = mockCreateBackgroundHandlers.mock.calls;

describe('agent run route limits', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents/v1/responses', responses);
  app.use('/api/agents/v1', openai);

  beforeEach(() => {
    mockOrder = [];
  });

  it('hands the shared concurrency gate to the background Responses handlers', () => {
    expect(backgroundArgs).toEqual([
      expect.objectContaining({ create: expect.any(Function) }),
      mockConcurrency,
    ]);
  });

  it.each([
    ['/api/agents/v1/chat/completions', 'completion'],
    ['/api/agents/v1/responses', 'response'],
  ])('%s checks rate, then permission, then concurrency, then runs', async (path, run) => {
    await request(app).post(path).send({}).expect(200);

    expect(mockOrder).toEqual(
      expect.arrayContaining(['user-rate', 'key-rate', 'permission', 'concurrency', 'run', run]),
    );
    const at = (step) => mockOrder.indexOf(step);
    expect(at('user-rate')).toBeLessThan(at('permission'));
    expect(at('key-rate')).toBeLessThan(at('permission'));
    expect(at('permission')).toBeLessThan(at('concurrency'));
    expect(at('concurrency')).toBeLessThan(at('run'));
    expect(at('run')).toBeLessThan(at(run));
  });

  it.each([
    ['/api/agents/v1/chat/completions', 'x-test-user-rate'],
    ['/api/agents/v1/chat/completions', 'x-test-key-rate'],
    ['/api/agents/v1/chat/completions', 'x-test-busy'],
    ['/api/agents/v1/responses', 'x-test-user-rate'],
    ['/api/agents/v1/responses', 'x-test-key-rate'],
    ['/api/agents/v1/responses', 'x-test-busy'],
  ])('%s starts nothing when %s refuses', async (path, header) => {
    await request(app).post(path).set(header, '1').send({}).expect(429);

    expect(mockOrder).not.toContain('run');
    expect(mockOrder).not.toContain('completion');
    expect(mockOrder).not.toContain('response');
  });
});
