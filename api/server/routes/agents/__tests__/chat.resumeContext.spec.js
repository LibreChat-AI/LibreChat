const express = require('express');
const request = require('supertest');
const mockGetJob = jest.fn();
const mockFollowingMiddleware = jest.fn((_req, _res, next) => next());
const mockResume = jest.fn(async (req, res) => res.json(req.body));
const mockPass = (_req, _res, next) => next();
jest.mock('@librechat/api', () => ({
  createOwnerTextFactory: () => () => undefined,
  createImageAreaGate: jest.requireActual('@librechat/api').createImageAreaGate,
  bindViolationReporter: jest.requireActual('@librechat/api').bindViolationReporter,
  rejectClientOrigin: jest.requireActual('@librechat/api').rejectClientOrigin,
  createKeyRunResume: jest.requireActual('@librechat/api').createKeyRunResume,
  rejectSessionBudgetModeration: jest.requireActual('@librechat/api').rejectSessionBudgetModeration,
  createFixedPauseAccess: jest.requireActual('@librechat/api').createFixedPauseAccess,
  createFixedApprovalResolver: jest.requireActual('@librechat/api').createFixedApprovalResolver,
  admitAssistantRequest: (...args) =>
    jest.requireActual('@librechat/api').admitAssistantRequest(...args),
  createChatResumeContext: (...args) =>
    jest.requireActual('@librechat/api').createChatResumeContext(...args),
  getSafeErrorMetadata: (...args) =>
    jest.requireActual('@librechat/api').getSafeErrorMetadata(...args),
  GenerationJobManager: { getJob: (...args) => mockGetJob(...args) },
  validateChatMessageIds: (...args) => mockPass(...args),
  generateCheckAccess: () => mockPass,
  createMessageFilterPii: () => mockFollowingMiddleware,
  createOpenIDTokenRefresh: () => mockPass,
  createQueuedSessionMiddleware: () => mockPass,
}));
jest.mock('~/server/services/Files/strategies', () => ({ getStrategyFunctions: jest.fn() }));
jest.mock('~/server/services/Agents/host', () => ({ runSignIn: { client: jest.fn() } }));
jest.mock('~/server/services/BackgroundSignIn', () => ({
  attach: (_req, _res, next) => next(),
}));
jest.mock('~/server/services/MCP', () => ({ getAccessibleMCPServers: jest.fn() }));
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/middleware', () => ({
  moderateText: (...args) => mockPass(...args),
  validateConvoAccess: (...args) => mockPass(...args),
  validateChatConvoAccess: (...args) => mockPass(...args),
  buildEndpointOption: (...args) => mockPass(...args),
  canAccessAgentFromBody: () => mockPass,
}));
jest.mock(
  '~/server/middleware/validate/subagentThreadTurn',
  () =>
    (...args) =>
      mockPass(...args),
);
jest.mock('~/server/services/Endpoints/agents', () => ({ initializeClient: jest.fn() }));
jest.mock('~/server/services/Endpoints/agents/title', () => jest.fn());
jest.mock('~/models', () => ({ getFiles: jest.fn(), getRoleByName: jest.fn() }));
const mockAdmitResume = jest.fn((_req, _res, next) => next());
jest.mock('~/server/services/Agents/balance', () => ({
  admitResume:
    ({ resume }) =>
    (req, res, next) =>
      mockAdmitResume(req, res, () => resume(req, res, next)),
}));
jest.mock('~/server/controllers/agents/request', () => jest.fn());
jest.mock(
  '~/server/controllers/agents/resume',
  () =>
    (...args) =>
      mockResume(...args),
);
const router = require('../chat');
function fixture(config) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.config = config;
    next();
  });
  app.use(router);
  return app;
}
beforeEach(() => {
  jest.clearAllMocks();
});
it('blocks approval resume before reading a job when assistant protection is required', async () => {
  const config = {
    config: { outputProtection: { version: 1, assistantText: { timeoutMs: 5_000 } } },
  };
  await request(fixture(config))
    .post('/resume')
    .send({ conversationId: 'response', text: 'Resume the conversation' })
    .expect(400, {
      code: 'assistant_output_unsupported',
      error: 'content_filter_block',
      message: 'Start a regular text-only Agent turn to use assistant reply protection.',
    });
  expect(mockGetJob).not.toHaveBeenCalled();
  expect(mockFollowingMiddleware).not.toHaveBeenCalled();
  expect(mockResume).not.toHaveBeenCalled();
});

it('rejects Responses resume before endpoint reconstruction in the production router', async () => {
  mockGetJob.mockResolvedValue({ metadata: { endpoint: 'responses' } });
  await request(fixture())
    .post('/resume')
    .send({ conversationId: 'response' })
    .expect(404, { error: 'No paused generation for this conversation' });
  expect(mockFollowingMiddleware).not.toHaveBeenCalled();
  expect(mockResume).not.toHaveBeenCalled();
});
it('fails closed and redacts storage failures in the production router', async () => {
  mockGetJob.mockRejectedValue(new Error('private credential and query'));
  await request(fixture())
    .post('/resume')
    .send({ conversationId: 'conversation' })
    .expect(503, { error: 'resume_context_unavailable' });
  expect(mockFollowingMiddleware).not.toHaveBeenCalled();
  expect(mockResume).not.toHaveBeenCalled();
});
it('restores the pinned chat context before following middleware and the controller', async () => {
  mockGetJob.mockResolvedValue({
    metadata: {
      endpoint: 'agents',
      pendingAction: {
        resumeContext: { endpoint: 'agents', model_parameters: { temperature: 0.3 } },
      },
    },
  });
  await request(fixture())
    .post('/resume')
    .send({ conversationId: 'conversation', actionId: 'action', temperature: 1 })
    .expect(200, {
      conversationId: 'conversation',
      actionId: 'action',
      endpoint: 'agents',
      temperature: 0.3,
    });
  expect(mockFollowingMiddleware).toHaveBeenCalledTimes(1);
  expect(mockResume).toHaveBeenCalledTimes(1);
});
it('does not reach the controller when the balance refuses the resume', async () => {
  mockGetJob.mockResolvedValue({ metadata: { endpoint: 'agents' } });
  mockAdmitResume.mockImplementationOnce((_req, res) =>
    res.status(429).json({ code: 'token_balance' }),
  );
  await request(fixture())
    .post('/resume')
    .send({ conversationId: 'conversation', actionId: 'action' })
    .expect(429, { code: 'token_balance' });
  expect(mockResume).not.toHaveBeenCalled();
});
