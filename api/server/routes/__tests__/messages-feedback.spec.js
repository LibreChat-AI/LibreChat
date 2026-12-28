const express = require('express');
const request = require('supertest');

jest.mock('@librechat/agents', () => ({
  sleep: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('../__test-utils__/playground'),
  prepareToolCallPreviews: jest.fn(() => (messages) => Promise.resolve(messages)),
  createToolCallPartHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createSubagentAttachmentCallsHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createAcceptRatingHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createUpdateMessageWatermarkHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  rejectToolCallPreviewWrites: (_req, _res, next) => next(),
  withMessageToolCallPreviews: (_req, message) => message,
  unescapeLaTeX: jest.fn((value) => value),
  countTokens: jest.fn().mockResolvedValue(10),
  createPrivateTextView: jest.fn(() => (_req, _res, next) => next()),
  createContentFilter: jest.fn(() => (req, res, next) => next()),
  exportBrowserFeedback: jest.fn().mockResolvedValue(undefined),
  createConversationWriteGuard: () => jest.fn().mockResolvedValue(false),
  requireFeedbackEnabled: jest.fn((req, res, next) => next()),
  applyForcedRetention: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
}));

jest.mock('~/models', () => ({
  saveConvo: jest.fn(),
  getMessage: jest.fn(),
  saveMessage: jest.fn(),
  getMessages: jest.fn(),
  updateMessage: jest.fn(),
  deleteMessages: jest.fn(),
  getConvosQueried: jest.fn(),
  searchMessages: jest.fn(),
  getMessagesByCursor: jest.fn(),
}));

jest.mock('~/server/services/Artifacts/update', () => ({
  findAllArtifacts: jest.fn(),
  replaceArtifactContent: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  validateMessageReq: (req, res, next) => next(),
  configMiddleware: (req, res, next) => next(),
  sendValidationResponse: jest.fn(),
  prepareMessageRequestValidation: jest.fn(),
}));

jest.mock('~/db/models', () => ({
  Message: {
    findOne: jest.fn(),
    find: jest.fn(),
    meiliSearch: jest.fn(),
  },
}));

describe('PUT /:conversationId/:messageId/feedback', () => {
  let app;
  const {
    exportBrowserFeedback,
    requireFeedbackEnabled,
    applyForcedRetention,
  } = require('@librechat/api');
  const { getAppConfig } = require('~/server/services/Config');
  const { updateMessage } = require('~/models');

  beforeAll(() => {
    const messagesRouter = require('../messages');

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 'user-1' };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    requireFeedbackEnabled.mockImplementation((req, res, next) => next());
    updateMessage.mockImplementation((userId, { messageId, feedback }) =>
      Promise.resolve({
        messageId,
        conversationId: 'conversation-1',
        endpoint: 'openAI',
        langfuseSampled: true,
        langfuseDestinationIds: ['destination-1'],
        langfuseCentralTraceExportEnabled: false,
        feedback,
      }),
    );
  });

  it('persists validated feedback and removes unknown fields', async () => {
    const feedback = {
      rating: 'thumbsDown',
      tag: 'inaccurate',
      text: 'The answer is incorrect',
      ignored: 'value',
    };

    const response = await request(app)
      .put('/api/messages/conversation-1/message-1/feedback')
      .send({ feedback });

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith(
      'user-1',
      {
        messageId: 'message-1',
        feedback: {
          rating: 'thumbsDown',
          tag: 'inaccurate',
          text: 'The answer is incorrect',
        },
      },
      { context: 'updateFeedback' },
    );
    expect(exportBrowserFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      expect.objectContaining({
        langfuseSampled: true,
        langfuseDestinationIds: ['destination-1'],
        langfuseCentralTraceExportEnabled: false,
        feedback: {
          rating: 'thumbsDown',
          tag: 'inaccurate',
          text: 'The answer is incorrect',
        },
      }),
      getAppConfig,
      undefined,
      expect.any(Function),
    );
    expect(applyForcedRetention.mock.invocationCallOrder[0]).toBeLessThan(
      exportBrowserFeedback.mock.invocationCallOrder[0],
    );
    expect(response.body).not.toHaveProperty('langfuseCentralTraceExportEnabled');
  });

  it('passes a temporary message to the scorer as temporary', async () => {
    updateMessage.mockImplementationOnce((userId, { messageId, feedback }) =>
      Promise.resolve({
        messageId,
        conversationId: 'conversation-1',
        endpoint: 'agents',
        isTemporary: true,
        feedback,
      }),
    );

    const deadline = new Date(Date.now() + 60_000);
    applyForcedRetention.mockResolvedValueOnce(deadline);
    const response = await request(app)
      .put('/api/messages/conversation-1/message-1/feedback')
      .send({ feedback: { rating: 'thumbsDown', tag: 'other' } });

    expect(response.status).toBe(200);
    expect(exportBrowserFeedback).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ isTemporary: true }),
      getAppConfig,
      deadline,
      expect.any(Function),
    );
  });

  it('passes the stored run identity of a failed turn', async () => {
    updateMessage.mockImplementationOnce((userId, { messageId, feedback }) =>
      Promise.resolve({
        messageId,
        conversationId: 'conversation-1',
        endpoint: 'agents',
        langfuseSampled: true,
        langfuseDestinationIds: ['destination-1'],
        langfuseCentralTraceExportEnabled: false,
        langfuseRunId: 'run-1',
        feedback,
      }),
    );

    const response = await request(app)
      .put('/api/messages/conversation-1/user-1_/feedback')
      .send({ feedback: { rating: 'thumbsDown', tag: 'other' } });

    expect(response.status).toBe(200);
    expect(exportBrowserFeedback).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ langfuseRunId: 'run-1', messageId: 'user-1_' }),
      getAppConfig,
      undefined,
      expect.any(Function),
    );
  });

  it.each([
    ['an object tag', { rating: 'thumbsDown', tag: { key: 'inaccurate' } }],
    ['a tag for the opposite rating', { rating: 'thumbsUp', tag: 'inaccurate' }],
    ['oversized text', { rating: 'thumbsDown', tag: 'other', text: 'x'.repeat(1025) }],
  ])('rejects %s before persistence or export', async (_name, feedback) => {
    const response = await request(app)
      .put('/api/messages/conversation-1/message-1/feedback')
      .send({ feedback });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Invalid feedback' });
    expect(updateMessage).not.toHaveBeenCalled();
    expect(exportBrowserFeedback).not.toHaveBeenCalled();
  });

  it('gates the route on the shared feedback-enabled middleware', async () => {
    requireFeedbackEnabled.mockImplementationOnce((req, res) =>
      res.status(403).json({ error: 'Feedback is disabled' }),
    );

    const response = await request(app)
      .put('/api/messages/conversation-1/message-1/feedback')
      .send({ feedback: { rating: 'thumbsUp', tag: 'accurate_reliable' } });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'Feedback is disabled' });
    expect(updateMessage).not.toHaveBeenCalled();
    expect(exportBrowserFeedback).not.toHaveBeenCalled();
  });

  it('returns saved feedback without waiting for the export', async () => {
    let finish;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    exportBrowserFeedback.mockReturnValueOnce(pending);
    try {
      const feedback = { rating: 'thumbsUp', tag: 'accurate_reliable' };
      const response = await request(app)
        .put('/api/messages/conversation-1/message-1/feedback')
        .send({ feedback });
      expect(response.status).toBe(200);
      expect(response.body.feedback).toEqual(feedback);
      expect(exportBrowserFeedback).toHaveBeenCalledTimes(1);
    } finally {
      finish();
    }
  });

  it('preserves clearing feedback', async () => {
    const response = await request(app)
      .put('/api/messages/conversation-1/message-1/feedback')
      .send({});

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith(
      'user-1',
      { messageId: 'message-1', feedback: null },
      { context: 'updateFeedback' },
    );
  });
});
