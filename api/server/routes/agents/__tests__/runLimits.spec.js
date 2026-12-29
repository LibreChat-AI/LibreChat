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
  createRemoteTextRedaction: () => ({
    completions: mockStep('redact'),
    responses: mockStep('redact'),
    events: mockStep('redact'),
    message: jest.fn(),
  }),
  createContentFilter: () => (_req, _res, next) => next(),
  rejectImageArea: (_req, _res, next) => next(),
  createRunAdmission: (...args) => jest.requireActual('@librechat/api').createRunAdmission(...args),
  createRunIngress: (...args) => jest.requireActual('@librechat/api').createRunIngress(...args),
  createRunGrantReader: () => jest.fn(),
  createEventRowReader: () => jest.fn(),
  createTurnSignInReader: () => jest.fn(),
  createQueuedSessionReader: () => jest.fn(),
  createRunSignInSwitch: () => ({
    use: jest.fn(),
    client: jest.fn(),
    exchangeVia: (local) => local,
  }),
  createRemoteModeration: () => mockStep('moderation'),
  createStoredToolContinuation: () => mockStep('continue'),
  createStoredChatReader: () => mockStep('stored'),
  createChatContinuationCheck: () => (_req, _res, next) => next(),
  keyRunContext: (_req, _res, next) => next(),
  createOwnAccessContext: () => (_req, _res, next) => next(),
  restoreResponseToolSchemas: (_req, _res, next) => next(),
  reportLocatorTraversalFailure: jest.fn(),
}));
jest.mock('@librechat/data-schemas', () => ({ logger: { error: jest.fn() } }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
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
    strictConfigMiddleware: (req, _res, next) =>
      next(req.get('x-test-no-config') ? new Error('override lookup failed') : undefined),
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
const mockAgentCheck = (req, res, next) => {
  mockOrder.push('permission');
  if (req.get('x-test-deny')) return res.status(404).json({ error: 'denied' });
  next();
};
jest.mock('~/server/services/A2A', () => ({
  gate: (_req, _res, next) => next(),
  signIn: (authenticate) => authenticate,
  access: (...args) => mockAgentCheck(...args),
  card: mockStep('card'),
  read: (req, res, next) => (req.get('x-test-read') ? res.json({ read: true }) : next()),
  start: (_req, _res, next) => {
    mockOrder.push('start');
    next();
  },
  reply: (_req, res) => res.json({ ok: true }),
  missing: (_req, res) => res.status(404).json({}),
  fail: (error, _req, _res, next) => next(error),
}));
jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: (_req, _res, next) => next(),
  requireAgentKeyAuth: (req, _res, next) => {
    req.user = { id: req.get('x-test-user') };
    req.apiKeyId = req.get('x-test-key');
    next();
  },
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
const a2a = require('../a2a');

const paths = {
  completion: '/api/agents/v1/chat/completions',
  response: '/api/agents/v1/responses',
};

describe('agent run route limits', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agents/v1/responses', responses);
  app.use('/api/agents/v1', openai);
  app.use('/api/agents/a2a/v1', a2a);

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

  it.each(Object.entries(paths))(
    '%s replaces private details before anything else reads the request',
    async (_run, path) => {
      await post(path, { 'x-test-user': fresh('user') }).expect(200);
      expect(mockOrder[0]).toBe('redact');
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

  it.each([
    ['post', paths.completion],
    ['post', paths.response],
    ['post', '/api/agents/v1/events'],
    ['get', '/api/agents/v1/models'],
    ['get', '/api/agents/v1/responses/models'],
    ['post', '/api/agents/a2a/v1/agent'],
  ])(
    "%s %s does nothing while the caller's own configuration is unavailable",
    async (method, path) => {
      const headers = { 'x-test-user': fresh('user'), 'x-test-no-config': '1' };
      await request(app)[method](path).set(headers).send().expect(500);
      expect(mockOrder).toEqual([]);
    },
  );

  describe('a message of an A2A client', () => {
    const path = '/api/agents/a2a/v1/agent';

    it('passes the same checks in the same order as a response, after the agent is checked', async () => {
      await post(paths.response, { 'x-test-user': fresh('user') }).expect(200);
      /* `read` replaces private details in the message itself. */
      const apart = ['redact', 'permission', 'response'];
      const response = mockOrder.filter((step) => !apart.includes(step));
      mockOrder = [];

      await post(path, { 'x-test-user': fresh('user'), 'x-test-key': fresh('key') }).expect(200);

      expect(mockOrder).toEqual(['permission', ...response, 'start']);
      expect(response).toEqual(['output', 'moderation', 'continue']);
    });

    it('counts against the limit of its key, and a call that starts no run does not', async () => {
      const key = fresh('key');
      const send = (headers) =>
        post(path, { 'x-test-user': fresh('user'), 'x-test-key': key, ...headers });
      for (let read = 0; read < 5; read++) await send({ 'x-test-read': '1' }).expect(200);
      await send().expect(200);
      await send().expect(200);
      mockOrder = [];

      await send().expect(429);

      expect(mockOrder).toEqual(['permission']);
      await send({ 'x-test-read': '1' }).expect(200);
    });

    it('starts nothing for an agent that is not open to the caller', async () => {
      await post(path, { 'x-test-user': fresh('user'), 'x-test-deny': '1' }).expect(404);
      expect(mockOrder).toEqual(['permission']);
    });
  });
});
