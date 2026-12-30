const express = require('express');
const request = require('supertest');
const { ContentTypes, RetentionMode } = require('librechat-data-provider');

jest.mock('@librechat/api', () => ({
  createOwnerTextFactory: () => () => undefined,
  ...jest.requireActual('../__test-utils__/playground'),
  handleArtifactEdit: jest.requireActual('../../../../packages/api/src/artifacts/edit')
    .handleArtifactEdit,
  prepareToolCallPreviews: jest.fn(() => (messages) => Promise.resolve(messages)),
  createToolCallPartHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createSubagentAttachmentCallsHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createAcceptRatingHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  rejectToolCallPreviewWrites: (_req, _res, next) => next(),
  withMessageToolCallPreviews: (_req, message) => message,
  createPrivateTextView: jest.fn(() => (_req, _res, next) => next()),
  stripPrivateMessageFields: jest.requireActual(
    '../../../../packages/api/src/protection/private/view',
  ).stripPrivateMessageFields,
  unescapeLaTeX: jest.fn((value) => value),
  countTokens: jest.fn().mockResolvedValue(10),
  ...jest.requireActual('../../../../packages/api/src/middleware/contentFilter'),
  requirePlayground: jest.requireActual('@librechat/api').requirePlayground,
  playgroundHandler: jest.requireActual('@librechat/api').playgroundHandler,
  GenerationJobManager: { getCleanupBlockingJobIdsForConversations: async () => [] },
  sendFeedbackScore: jest.fn().mockResolvedValue(undefined),
  traceIdForMessage: jest.fn((messageId) => `trace-${messageId}`),
  mergeQuotedTextForCount: jest.fn((text) => text),
  ...jest.requireActual('../../../../packages/api/src/protection/messageMutations'),
  extractFeedbackContent: jest.requireActual(
    '../../../../packages/api/src/protection/adapters/submissions',
  ).extractFeedbackContent,
  assertStoredMessageBranchAllowed: jest.fn(),
  mergeUserSubmittedPaths: (...lists) => [...new Set(lists.flat().filter(Boolean))],
  mergeUserSubmittedMessageFieldPaths: (...lists) => lists.flat().filter(Boolean),
  createConversationWriteGuard: () => jest.fn().mockResolvedValue(false),
  requireFeedbackEnabled: (req, res, next) => next(),
  applyForcedRetention: jest.fn(),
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

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({}));

jest.mock('~/models', () => ({
  acquireResourceLock: async () => true,
  renewResourceLock: async () => true,
  releaseResourceLock: async () => true,
  changePlayground: async (_scope, change) => change,
  stampForcedRetention: jest.fn(),
  saveConvo: jest.fn(),
  getConvo: jest.fn(),
  getMessage: jest.fn(),
  saveMessage: async (_ctx, message) => message,
  getMessages: jest.fn(),
  getFiles: jest.fn().mockResolvedValue([]),
  updateMessage: jest.fn(),
  deleteMessages: jest.fn(),
}));

jest.mock('~/server/services/Artifacts/update', () =>
  jest.requireActual('../../../../packages/api/src/artifacts/update'),
);

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  validateMessageReq: (req, res, next) => next(),
  configMiddleware: jest.fn((req, res, next) => next()),
  sendValidationResponse: jest.fn(),
  canReadActiveJobConversation: jest.fn().mockResolvedValue(false),
  prepareMessageRequestValidation: jest.fn(),
}));

/**
 * The route's job is to hand the edited message to the retention helper. Whether it writes is
 * decided by the retention mode (`packages/api/src/conversations/retention.spec.ts`), and which
 * deadline it writes comes from the stored row (`stampForcedRetention` in
 * `packages/data-schemas/src/methods/conversation.spec.ts`).
 */
describe('stored message writes', () => {
  let app;
  const { configMiddleware } = require('~/server/middleware');
  const { getMessage, getMessages, stampForcedRetention, updateMessage } = require('~/models');
  const { countTokens, applyForcedRetention } = require('@librechat/api');

  const userId = 'user-1';
  const conversationId = 'conversation-1';
  const messageId = 'message-1';
  const interfaceConfig = { retentionMode: RetentionMode.EPHEMERAL, temporaryChatRetention: 1 };

  const expectRestamp = (ctx) =>
    expect(applyForcedRetention).toHaveBeenCalledWith(
      { stampForcedRetention },
      { ctx: expect.objectContaining(ctx), conversationId, messageId },
    );

  beforeAll(() => {
    const messagesRouter = require('../messages');

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: userId };
      req.config = { interfaceConfig };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    configMiddleware.mockImplementation((req, res, next) => next());
    updateMessage.mockImplementation((authenticatedUserId, payload) =>
      Promise.resolve({
        messageId: payload.messageId,
        conversationId,
        text: payload.text,
        content: payload.content,
        tokenCount: payload.tokenCount,
      }),
    );
  });

  const messageFilter = { pii: { starterPatterns: ['sk_prefix'] } };
  const messages = { pii: { starterPatterns: ['sk_prefix', 'email_address'] } };
  const feedback = { pii: { starterPatterns: ['email_address'] } };
  const legacy = 'message_filter_pii_block';
  const modern = 'content_filter_block';
  const address = 'ada@example.org';
  const artifact = ':::artifact{identifier="demo"}\noriginal\n:::';
  const token = 'sk-proj-FAKE1234567890ABCDEF';

  const insert = (text) =>
    request(app).post(`/api/messages/playground/${conversationId}`).send({
      action: 'insert',
      parentMessageId: messageId,
      role: 'user',
      text,
      requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
      revision: null,
    });

  it.each([
    ['older message rule', { messageFilter }, legacy, null],
    ['modern message rule', { filters: { messages } }, modern, modern],
    ['both message rules', { messageFilter, filters: { messages } }, legacy, modern],
    ['older message rule and feedback', { messageFilter, filters: { feedback } }, legacy, null],
    ['feedback rules', { filters: { feedback } }, null, null],
    ['default settings', {}, null, null],
  ])('checks stored message writes with %s', async (_name, config, tokenError, addressError) => {
    configMiddleware.mockImplementation((req, _res, next) => {
      req.config = { ...config, interfaceConfig: { playground: true } };
      next();
    });
    getMessages.mockResolvedValue([
      {
        conversationId,
        isCreatedByUser: true,
        content: [{ type: ContentTypes.TEXT, text: 'original' }],
      },
    ]);
    getMessage.mockImplementation(async () => ({ conversationId, text: artifact }));

    const path = `/api/messages/${conversationId}`;
    for (const [text, error] of [
      [token, tokenError],
      [address, addressError],
      ['ordinary text', null],
    ]) {
      const check = (res, status = 200) => {
        expect(res.status).toBe(error ? 400 : status);
        if (error) expect(res.body.error).toBe(error);
        if (error === legacy) {
          expect(res.body.message).toBe(
            'Message contains a sk- prefix token. Remove it and try again.',
          );
        }
      };
      check(await request(app).post(path).send({ text }), 201);
      check(await request(app).put(`${path}/${messageId}`).send({ text }));
      check(await request(app).put(`${path}/${messageId}`).send({ text, index: 0 }));
      check(
        await request(app).post(`/api/messages/artifact/${messageId}`).send({
          index: 0,
          original: 'original',
          updated: text,
        }),
      );
      check(await insert(text));
    }
  });

  it('checks the submitted artifact replacement with the older rule', async () => {
    configMiddleware.mockImplementation((req, _res, next) => {
      req.config = { messageFilter };
      next();
    });
    getMessage.mockResolvedValue({ conversationId, text: `${token}\n${artifact}` });
    const response = await request(app)
      .post(`/api/messages/artifact/${messageId}`)
      .send({ index: 0, original: 'original', updated: 'ordinary text' });
    expect(response.status).toBe(200);
    expect(response.body.text).toContain('ordinary text');
  });

  const project = (regex) => ({
    pii: { starterPatterns: [], customPatterns: [{ id: 'project', label: 'project', regex }] },
  });

  it.each([
    [
      'quoted message',
      project('project\\s+falcon'),
      messages,
      () =>
        request(app)
          .post(`/api/messages/${conversationId}`)
          .send({ text: 'falcon', quotes: ['project'], sender: address }),
    ],
    [
      'trimmed playground text',
      project('^project falcon$'),
      project('falcon'),
      () => insert('  project falcon  '),
    ],
    ['raw playground text', project('^  project'), messages, () => insert('  project falcon  ')],
  ])('checks %s in chat order', async (_name, messageFilter, messages, submit) => {
    configMiddleware.mockImplementation((req, _res, next) => {
      req.config = { messageFilter, filters: { messages }, interfaceConfig: { playground: true } };
      next();
    });
    const response = await submit();
    expect(response.status).toBe(400);
    expect(response.body.error).toBe(legacy);
  });

  it.each([
    ['feedback rules', { filters: { feedback } }],
    ['feedback and older message rules', { messageFilter, filters: { feedback } }],
  ])('checks submitted feedback with %s', async (_name, config) => {
    configMiddleware.mockImplementation((req, _res, next) => {
      req.config = config;
      next();
    });
    const path = `/api/messages/${conversationId}`;
    const body = { feedback: { rating: 'thumbsDown', text: address } };
    for (const response of [
      await request(app).put(`${path}/${messageId}/feedback`).send(body),
      await request(app)
        .post(path)
        .send({ text: 'ordinary text', ...body }),
    ]) {
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: modern, source: 'feedback' });
    }
  });

  it('applies forced retention when editing message text', async () => {
    getMessages.mockResolvedValue([{ conversationId, quotes: [], isCreatedByUser: true }]);

    const response = await request(app)
      .put(`/api/messages/${conversationId}/${messageId}`)
      .send({ text: 'edited text', model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(countTokens).toHaveBeenCalledWith('edited text', 'gpt-5');
    expect(updateMessage).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ messageId, text: 'edited text', tokenCount: 10 }),
    );
    expectRestamp({ userId, interfaceConfig });
  });

  it('applies forced retention when editing a text content part', async () => {
    getMessages.mockResolvedValue([
      {
        conversationId,
        content: [{ type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'old text' }],
        tokenCount: 8,
      },
    ]);

    const response = await request(app)
      .put(`/api/messages/${conversationId}/${messageId}`)
      .send({ text: 'new text', index: 0, model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({
        messageId,
        content: [{ type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'new text' }],
      }),
    );
    expectRestamp({ userId, interfaceConfig });
  });

  it('rejects a message that belongs to another conversation', async () => {
    getMessages.mockResolvedValue([{ conversationId: 'conversation-2' }]);

    const response = await request(app)
      .put(`/api/messages/${conversationId}/${messageId}`)
      .send({ text: 'edited text', model: 'gpt-5' });

    expect(response.status).toBe(404);
    expect(updateMessage).not.toHaveBeenCalled();
    expect(applyForcedRetention).not.toHaveBeenCalled();
  });

  it('does not apply retention when the message update fails', async () => {
    getMessages.mockResolvedValue([{ conversationId, quotes: [], isCreatedByUser: false }]);
    updateMessage.mockRejectedValue(new Error('Message not found or user not authorized.'));

    const response = await request(app)
      .put(`/api/messages/${conversationId}/${messageId}`)
      .send({ text: 'edited text' });

    expect(response.status).toBe(500);
    expect(applyForcedRetention).not.toHaveBeenCalled();
  });
});
