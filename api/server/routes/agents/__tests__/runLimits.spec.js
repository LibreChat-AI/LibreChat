const express = require('express');
const request = require('supertest');

/** Steps the routes run, in order, for the request under test. */
let mockOrder = [];
const mockStep = (name) => (_req, _res, next) => {
  mockOrder.push(name);
  next();
};
/** Held-open runs, released by the test so a slot stays taken while it checks the limit. */
const mockHolds = new Map();
const mockRun = (name) =>
  jest.fn(async (req, res) => {
    mockOrder.push(name);
    const hold = req.get('x-test-hold');
    if (hold) await new Promise((resolve) => mockHolds.set(hold, resolve));
    res.json({ ok: true });
  });
const mockCreateBackgroundHandlers = jest.fn((ordinary) => ({
  create: ordinary.create,
  retrieve: ordinary.retrieve,
  cancel: jest.fn(),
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
  createRemoteModeration: () => mockStep('moderation'),
  createStoredToolContinuation: () => mockStep('continue'),
  createStoredChatReader: () => mockStep('stored'),
  keyRunContext: (_req, _res, next) => next(),
  restoreResponseToolSchemas: (_req, _res, next) => next(),
  reportLocatorTraversalFailure: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('~/server/services/BackgroundSignIn', () => ({
  attach: (_req, _res, next) => next(),
}));
jest.mock('~/models', () => ({ getMessage: jest.fn() }));
jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: mockRun('completion'),
  ListModelsController: jest.fn(),
  GetModelController: jest.fn(),
}));
jest.mock('~/server/controllers/agents/responses', () => ({
  createResponse: mockRun('response'),
  getResponse: jest.fn(),
  listModels: jest.fn(),
}));
jest.mock('~/server/services/Agents/triggers', () => ({
  enqueueAgentTrigger: jest.fn(),
  getAgentTriggerDeliveryStatus: jest.fn(),
}));
jest.mock('~/server/services/Agents/balance', () => ({
  admitBackground: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/Responses', () => ({
  createBackgroundResponseHandlers: mockCreateBackgroundHandlers,
  authenticateBackgroundResponses: (auth) => auth,
}));
/** The real limiters and gate, in memory, with small limits: 3 runs per user, 2 per key, 1 at a time. */
jest.mock('~/server/middleware', () => {
  const { createRunSlots, createAgentRunConcurrency, createAgentRunRateLimiters } =
    jest.requireActual('@librechat/api');
  return {
    checkBan: (_req, _res, next) => next(),
    configMiddleware: (_req, _res, next) => next(),
    requireTermsAcceptance: (_req, _res, next) => next(),
    agentEventUserLimiter: (_req, _res, next) => next(),
    agentRunLimiters: createAgentRunRateLimiters({
      user: { max: '3', window: '1' },
      key: { max: '2', window: '1' },
    }),
    agentRunConcurrency: createAgentRunConcurrency({
      slots: createRunSlots(),
      max: '1',
      onError: jest.fn(),
    }),
  };
});
jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: (_req, _res, next) => next(),
  requireRemoteAgentAuth: (req, _res, next) => {
    req.user = { id: req.get('x-test-user') };
    const key = req.get('x-test-key');
    if (key) req.apiKeyId = key;
    next();
  },
  checkRemoteAgentsFeature: (_req, _res, next) => next(),
  checkAgentPermission: (req, res, next) => {
    mockOrder.push('permission');
    if (req.get('x-test-deny')) return res.status(403).json({ error: 'denied' });
    next();
  },
  checkAgentTriggerPermission: (_req, _res, next) => next(),
}));

const openai = require('../openai');
const responses = require('../responses');

const paths = {
  completion: '/api/agents/v1/chat/completions',
  response: '/api/agents/v1/responses',
};

describe('agent run route limits', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents/v1/responses', responses);
  app.use('/api/agents/v1', openai);

  /** Each test takes its own users and keys, so the shared rate windows never overlap. */
  let id = 0;
  const fresh = (name) => `${name}-${++id}`;
  const post = (path, headers) => request(app).post(path).set(headers).send({});

  async function started(hold) {
    for (let attempt = 0; attempt < 200 && !mockHolds.has(hold); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(mockHolds.has(hold)).toBe(true);
  }

  beforeEach(() => {
    mockOrder = [];
  });

  it.each(Object.entries(paths))(
    '%s limits each user across keys with a 429 and Retry-After, before any other check',
    async (_run, path) => {
      const user = fresh('user');
      for (let run = 0; run < 3; run++) {
        await post(path, { 'x-test-user': user, 'x-test-key': fresh('key') }).expect(200);
      }
      mockOrder = [];

      const refused = await post(path, { 'x-test-user': user, 'x-test-key': fresh('key') });

      expect(refused.status).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(refused.body.error).toMatchObject({ code: 'rate_limit_exceeded' });
      expect(mockOrder).toEqual([]);
    },
  );

  it.each(Object.entries(paths))('%s limits each key across users', async (_run, path) => {
    const key = fresh('key');
    await post(path, { 'x-test-user': fresh('user'), 'x-test-key': key }).expect(200);
    await post(path, { 'x-test-user': fresh('user'), 'x-test-key': key }).expect(200);

    const refused = await post(path, { 'x-test-user': fresh('user'), 'x-test-key': key });

    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({ code: 'rate_limit_exceeded' });
  });

  it.each(Object.entries(paths))(
    '%s refuses a second run in flight after permission, and frees the slot when the run ends',
    async (run, path) => {
      const user = fresh('user');
      const hold = fresh('hold');
      const first = post(path, { 'x-test-user': user, 'x-test-hold': hold }).then((r) => r);
      await started(hold);
      mockOrder = [];

      const busy = await post(path, { 'x-test-user': user });

      expect(busy.status).toBe(429);
      expect(busy.headers['retry-after']).toBe('5');
      expect(busy.body.error).toMatchObject({ code: 'concurrent_runs_exceeded' });
      expect(mockOrder).not.toContain(run);
      expect(mockOrder.slice(-2)).toEqual(['permission', 'moderation']);
      mockHolds.get(hold)();
      expect((await first).status).toBe(200);
      mockOrder = [];

      await post(path, { 'x-test-user': user }).expect(200);
      expect(mockOrder.at(-1)).toBe(run);
    },
  );

  it.each(Object.entries(paths))(
    '%s takes no slot for a run its permission check refuses',
    async (run, path) => {
      const user = fresh('user');
      await post(path, { 'x-test-user': user, 'x-test-deny': '1' }).expect(403);
      mockOrder = [];

      await post(path, { 'x-test-user': user }).expect(200);

      expect(mockOrder.at(-1)).toBe(run);
    },
  );
});
