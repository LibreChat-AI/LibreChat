const express = require('express');
const request = require('supertest');

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  sleep: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('../__test-utils__/playground'),
  handleArtifactEdit: jest.requireActual('../../../../packages/api/src/artifacts/edit')
    .handleArtifactEdit,
  prepareToolCallPreviews: jest.fn(() => (messages) => Promise.resolve(messages)),
  handleDeleteMessage: jest.requireActual('@librechat/api').handleDeleteMessage,
  createToolCallPartHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createSubagentAttachmentCallsHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createAcceptRatingHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createUpdateMessageWatermarkHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  rejectToolCallPreviewWrites: (_req, _res, next) => next(),
  withMessageToolCallPreviews: (_req, message) => message,
  withoutServerRecords: jest.fn((message) => message),
  createPrivateTextView: jest.fn(() => (_req, _res, next) => next()),
  createContentFilter: jest.fn(() => (_req, _res, next) => next()),
  unescapeLaTeX: jest.fn((value) => value),
  countTokens: jest.fn().mockResolvedValue(1),
  sendFeedbackScore: jest.fn().mockResolvedValue(undefined),
  traceIdForMessage: jest.fn((messageId) => `trace-${messageId}`),
  mergeQuotedTextForCount: jest.fn((text) => text),
  assertStoredMessageMutationAllowed: jest.fn(),
  assertChatMutationAllowed: jest.fn(),
  assertStoredMessageBranchAllowed: jest.fn(),
  mergeUserSubmittedPaths: (...lists) => [...new Set(lists.flat().filter(Boolean))],
  mergeUserSubmittedMessageFieldPaths: (...lists) => lists.flat().filter(Boolean),
  isContentFilterError: jest.fn(() => false),
  createConversationWriteGuard: jest.requireActual('../../../../packages/api/src/agents/guard')
    .createConversationWriteGuard,
  requireFeedbackEnabled: (req, res, next) => next(),
}));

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
  getConvo: jest.fn(),
  getMessage: jest.fn(),
  getMessages: jest.fn(),
  saveConvo: jest.fn(),
  saveMessage: jest.fn(),
  updateMessage: jest.fn(),
  deleteMessage: jest.fn(),
  getConvosQueried: jest.fn(),
  searchMessages: jest.fn(),
  getMessagesByCursor: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({
  isThreadActiveForOwner: jest.fn(),
}));

jest.mock('~/server/services/Artifacts/update', () => ({
  findAllArtifacts: jest.fn(),
  replaceArtifactContent: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => next(),
  validateMessageReq: (req, _res, next) => next(),
  configMiddleware: (req, _res, next) => next(),
  sendValidationResponse: jest.fn(),
  prepareMessageRequestValidation: jest.fn(),
}));

describe('message mutation policy for durable subagent threads', () => {
  let app;
  const db = require('~/models');

  beforeAll(() => {
    const messagesRouter = require('../messages');
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 'owner-user', tenantId: 'tenant-a' };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db.getConvo.mockResolvedValue({ subagentThread: {} });
    db.getMessage.mockResolvedValue({
      messageId: 'message-1',
      conversationId: 'child-conversation',
      isCreatedByUser: false,
      content: [],
    });
    db.getMessages.mockResolvedValue([
      {
        messageId: 'message-1',
        conversationId: 'child-conversation',
        isCreatedByUser: false,
        content: [],
      },
    ]);
  });

  it('blocks every transcript-affecting message route through one shared policy', async () => {
    const responses = await Promise.all([
      request(app)
        .post('/api/messages/child-conversation')
        .send({ messageId: 'new-message', text: 'write' }),
      request(app)
        .put('/api/messages/child-conversation/message-1')
        .send({ text: 'edit', model: 'gpt-5' }),
      request(app).delete('/api/messages/child-conversation/message-1'),
      request(app).post('/api/messages/branch').send({
        messageId: 'message-1',
        agentId: 'agent-1',
      }),
      request(app).post('/api/messages/artifact/message-1').send({
        index: 0,
        original: 'before',
        updated: 'after',
      }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([409, 409, 409, 409, 409]);
    const { CHILD_THREAD_READ_ONLY_ERROR } = jest.requireActual('@librechat/api');
    for (const response of responses.filter((_, index) => index !== 2)) {
      expect(response.body).toEqual({ error: CHILD_THREAD_READ_ONLY_ERROR });
    }
    expect(responses[2].body.code).toBe('agent_history_locked');
    expect(db.getConvo).toHaveBeenCalledTimes(5);
    expect(db.getConvo).toHaveBeenCalledWith('owner-user', 'child-conversation', {
      omitMessages: true,
    });
    const store = require('~/server/services/Endpoints/agents/subagentThreadStore');
    expect(store.isThreadActiveForOwner).toHaveBeenCalledWith(
      'owner-user',
      'child-conversation',
      'tenant-a',
    );
    expect(db.saveMessage).not.toHaveBeenCalled();
    expect(db.saveConvo).not.toHaveBeenCalled();
    expect(db.updateMessage).not.toHaveBeenCalled();
    expect(db.deleteMessage).not.toHaveBeenCalled();
  });

  it('authorizes edits against the message owner conversation, not a writable URL', async () => {
    db.getConvo.mockResolvedValue({ subagentThread: {} });
    db.getMessages.mockResolvedValue([
      {
        messageId: 'message-1',
        conversationId: 'child-conversation',
        isCreatedByUser: true,
        content: [],
      },
    ]);

    const response = await request(app)
      .put('/api/messages/ordinary-conversation/message-1')
      .send({ text: 'forged edit', model: 'gpt-5' });

    expect(response.status).toBe(404);
    expect(db.getConvo).not.toHaveBeenCalled();
    expect(db.updateMessage).not.toHaveBeenCalled();
  });
});
