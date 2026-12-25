const express = require('express');
const request = require('supertest');

const mockOrder = [];
const mockGetMessage = jest.fn();
jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/models', () => ({ getMessage: mockGetMessage }));
let mockOutputProtection;
jest.mock('~/server/controllers/agents/responses', () => ({
  createResponse: (req, res) => {
    mockOrder.push('create');
    if (req.body.stream) {
      return res.type('text/event-stream').send('event: response.completed\ndata: {}\n\n');
    }
    res.json({ status: 'completed' });
  },
  getResponse: (req, res) => res.json({ id: req.params.id }),
  listModels: (_req, res) => res.json({ object: 'list', data: [] }),
}));
jest.mock('~/server/controllers/agents/openai', () => ({
  OpenAIChatCompletionController: jest.fn(),
}));
jest.mock('~/server/services/Responses', () => ({
  createBackgroundResponseHandlers: ({ create, retrieve }) => ({
    create,
    retrieve,
    cancel: (req, res) => res.json({ id: req.params.id, status: 'cancelled' }),
  }),
  authenticateBackgroundResponses: (ordinaryAuth) => ordinaryAuth,
}));
jest.mock('~/server/middleware', () => {
  const middleware = {
    checkBan: (req, res, next) => {
      mockOrder.push('ban');
      return req.get('x-test-ban') ? res.sendStatus(403) : next();
    },
    requireTermsAcceptance: (_req, _res, next) => {
      mockOrder.push('terms');
      next();
    },
    configMiddleware: (req, _res, next) => {
      req.config = { config: { outputProtection: mockOutputProtection } };
      mockOrder.push('config');
      next();
    },
  };
  const strictRequests = new WeakSet();
  return {
    ...middleware,
    /** Run limits have their own route spec; here they pass every request through. */
    agentRunLimiters: [],
    agentRunConcurrency: { admit: (_req, _res, next) => next(), run: (handler) => handler },
    strictConfigMiddleware: (req, res, next) => {
      if (strictRequests.has(req)) return next();
      strictRequests.add(req);
      return middleware.configMiddleware(req, res, next);
    },
  };
});
jest.mock('../middleware', () => ({
  preAuthTenantMiddleware: (_req, _res, next) => {
    mockOrder.push('tenant');
    next();
  },
  requireRemoteAgentAuth: (req, res, next) => {
    mockOrder.push('auth');
    if (req.headers.authorization !== 'Bearer fixture') return res.sendStatus(401);
    req.user = { id: 'fixture' };
    next();
  },
  checkRemoteAgentsFeature: (_req, _res, next) => {
    mockOrder.push('feature');
    next();
  },
  checkAgentPermission: (_req, _res, next) => {
    mockOrder.push('agent');
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/responses', require('../responses'));
beforeEach(() => {
  mockOrder.length = 0;
  mockGetMessage.mockClear();
  mockOutputProtection = undefined;
});

it.each([false, true])('retains ordinary create routing and SSE=%s', async (stream) => {
  const result = await request(app)
    .post('/responses')
    .auth('fixture', { type: 'bearer' })
    .send({ model: 'agent', input: 'hello', stream });
  expect(result.status).toBe(200);
  expect(mockOrder).toEqual([
    'tenant',
    'auth',
    'ban',
    'terms',
    'config',
    'feature',
    'agent',
    'create',
  ]);
  if (stream) expect(result.headers['content-type']).toContain('text/event-stream');
  else expect(result.body.status).toBe('completed');
});

it('keeps model listing ahead of the response ID route', async () => {
  const result = await request(app).get('/responses/models').auth('fixture', { type: 'bearer' });
  expect(result.body).toEqual({ object: 'list', data: [] });
});

it('routes retrieval and cancellation through the background host after authentication', async () => {
  const retrieved = await request(app)
    .get('/responses/resp_exact')
    .auth('fixture', { type: 'bearer' });
  expect(retrieved.body).toEqual({ id: 'resp_exact' });
  const cancelled = await request(app)
    .post('/responses/resp_exact/cancel')
    .auth('fixture', { type: 'bearer' });
  expect(cancelled.body).toEqual({ id: 'resp_exact', status: 'cancelled' });
});

it.each(['get', 'post'])('rejects unauthenticated %s before response dispatch', async (method) => {
  const path = method === 'get' ? '/responses/resp_exact' : '/responses/resp_exact/cancel';
  await request(app)[method](path).expect(401);
  expect(mockOrder).toEqual(['tenant', 'auth']);
});

it('rejects a banned caller before creating a response', async () => {
  await request(app)
    .post('/responses')
    .auth('fixture', { type: 'bearer' })
    .set('x-test-ban', '1')
    .send({ model: 'agent', input: 'hello' })
    .expect(403);
  expect(mockOrder).toEqual(['tenant', 'auth', 'ban']);
});

describe.each([
  ['assistantText', 'assistant_output_unsupported'],
  ['toolText', 'tool_output_unsupported'],
])('required %s policy', (policy, code) => {
  beforeEach(() => {
    mockOutputProtection = { version: 1, [policy]: { timeoutMs: 5000 } };
  });

  it.each([
    ['foreground JSON', { stream: false }],
    ['foreground SSE', { stream: true }],
    ['stored foreground', { store: true }],
    ['stored continuation', { store: true, previous_response_id: 'resp_fixture' }],
    ['background creation', { background: true }],
    ['background continuation', { background: true, previous_response_id: 'resp_fixture' }],
  ])('refuses %s before Agent lookup or dispatch', async (_mode, options) => {
    const result = await request(app)
      .post('/responses')
      .auth('fixture', { type: 'bearer' })
      .send({ model: 'agent', input: 'hello', ...options })
      .expect(400)
      .expect('Content-Type', /application\/json/);
    expect(result.body).toEqual({
      error: { type: 'invalid_request', code, message: expect.any(String), param: null },
    });
    expect(mockOrder).toEqual(['tenant', 'auth', 'ban', 'terms', 'config', 'feature']);
    expect(mockGetMessage).not.toHaveBeenCalled();
  });

  it('does not replace authentication, reads, or cancellation', async () => {
    await request(app).post('/responses').send({ model: 'agent', input: 'hello' }).expect(401);
    await request(app).get('/responses/models').auth('fixture', { type: 'bearer' }).expect(200);
    await request(app).get('/responses/resp_exact').auth('fixture', { type: 'bearer' }).expect(200);
    await request(app)
      .post('/responses/resp_exact/cancel')
      .auth('fixture', { type: 'bearer' })
      .expect(200);
    expect(mockOrder).not.toContain('agent');
  });
});
