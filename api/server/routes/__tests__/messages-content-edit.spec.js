const express = require('express');
const request = require('supertest');
const { ContentTypes } = require('librechat-data-provider');

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('../__test-utils__/playground'),
  prepareToolCallPreviews: jest.fn(() => (messages) => Promise.resolve(messages)),
  createToolCallPartHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createSubagentAttachmentCallsHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  createAcceptRatingHandler: jest.fn(() => (_req, res) => res.status(404).end()),
  rejectToolCallPreviewWrites: (_req, _res, next) => next(),
  withMessageToolCallPreviews: (_req, message) => message,
  unescapeLaTeX: jest.fn((value) => value),
  countTokens: jest.fn().mockResolvedValue(2),
  createPrivateTextView: jest.fn(() => (_req, _res, next) => next()),
  createContentFilter: jest.fn(() => (_req, _res, next) => next()),
  sendFeedbackScore: jest.fn().mockResolvedValue(undefined),
  traceIdForMessage: jest.fn((messageId) => `trace-${messageId}`),
  mergeQuotedTextForCount: jest.fn((text) => text),
  assertStoredMessageMutationAllowed: jest.requireActual(
    '../../../../packages/api/src/protection/messageMutations',
  ).assertStoredMessageMutationAllowed,
  assertChatMutationAllowed: jest.fn(),
  assertStoredMessageBranchAllowed: jest.fn(),
  mergeUserSubmittedPaths: (...lists) => [...new Set(lists.flat().filter(Boolean))],
  mergeUserSubmittedMessageFieldPaths: (...lists) => lists.flat().filter(Boolean),
  isContentFilterError: jest.requireActual('../../../../packages/api/src/middleware/contentFilter')
    .isContentFilterError,
  createConversationWriteGuard: jest.requireActual('../../../../packages/api/src/agents/guard')
    .createConversationWriteGuard,
  requireFeedbackEnabled: (req, res, next) => next(),
  applyForcedRetention: jest.fn(),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({
  isThreadActiveForOwner: jest.fn().mockReturnValue(false),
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

jest.mock('~/models', () => ({
  saveConvo: jest.fn(),
  saveMessage: jest.fn(),
  getConvo: jest.fn().mockResolvedValue(null),
  getMessages: jest.fn(),
  updateMessage: jest.fn(),
}));

jest.mock('~/server/services/Artifacts/update', () => ({
  findAllArtifacts: jest.fn(),
  replaceArtifactContent: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  validateMessageReq: (req, res, next) => next(),
  configMiddleware: jest.fn((_req, _res, next) => next()),
  sendValidationResponse: jest.fn(),
  prepareMessageRequestValidation: jest.fn(),
}));

describe('PUT /:conversationId/:messageId content edit', () => {
  let app;
  const { getConvo, getMessages, saveConvo, saveMessage, updateMessage } = require('~/models');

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
    updateMessage.mockResolvedValue({ messageId: 'message-1' });
    saveMessage.mockResolvedValue({ messageId: 'message-1', conversationId: 'conversation-1' });
    saveConvo.mockResolvedValue({ conversationId: 'conversation-1' });
  });

  it('refuses a direct edit to a retired conversation without rewriting it', async () => {
    getConvo.mockResolvedValueOnce({ endpoint: 'assistants' });
    getMessages.mockResolvedValueOnce([{ conversationId: 'conversation-1' }]);
    const response = await request(app)
      .put('/api/messages/conversation-1/message-1')
      .send({ text: 'Edited response' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CONVERSATION_ENDPOINT_RETIRED');
    expect(getConvo).toHaveBeenCalledTimes(1);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('saves an inserted turn through the same validated edit route', async () => {
    getMessages.mockResolvedValue([{ conversationId: 'conversation-1', playgroundOrigin: true }]);
    const response = await request(app)
      .put('/api/messages/conversation-1/message-1')
      .send({ text: 'Changed' });
    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ text: 'Changed' }),
      { editPublishedTurn: true },
    );
  });

  it('preserves content-part metadata when editing its text', async () => {
    getMessages.mockResolvedValue([
      {
        conversationId: 'conversation-1',
        tokenCount: 10,
        content: [
          {
            type: ContentTypes.TEXT,
            text: 'Original response',
            phase: 'commentary',
            agentId: 'agent-1',
            tool_call_ids: ['tool-1'],
          },
        ],
      },
    ]);

    const response = await request(app)
      .put('/api/messages/conversation-1/message-1')
      .send({ index: 0, text: 'Edited response', model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith('user-1', {
      messageId: 'message-1',
      tokenCount: 10,
      content: [
        {
          type: ContentTypes.TEXT,
          text: 'Edited response',
          phase: 'commentary',
          agentId: 'agent-1',
          tool_call_ids: ['tool-1'],
        },
      ],
      userSubmittedPaths: ['/content/0/text'],
    });
  });

  it.each(['Edited response', 'Our keys start with sk-'])(
    'checks the edited text %s with the older rule',
    async (text) => {
      const { configMiddleware } = require('~/server/middleware');
      configMiddleware.mockImplementationOnce((req, _res, next) => {
        req.config = { messageFilter: { pii: { starterPatterns: ['sk_prefix'] } } };
        next();
      });
      getMessages.mockResolvedValue([
        {
          conversationId: 'conversation-1',
          tokenCount: 10,
          content: [
            { type: ContentTypes.TEXT, text: 'Original response', phase: 'commentary' },
            { type: ContentTypes.TEXT, text: 'sk-proj-FAKE1234567890ABCDEF', phase: 'final' },
          ],
        },
      ]);

      const response = await request(app)
        .put('/api/messages/conversation-1/message-1')
        .send({ index: 0, text, model: 'gpt-5' });

      expect(response.status).toBe(200);
      expect(updateMessage).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({
          content: [
            { type: ContentTypes.TEXT, text, phase: 'commentary' },
            { type: ContentTypes.TEXT, text: 'sk-proj-FAKE1234567890ABCDEF', phase: 'final' },
          ],
        }),
      );
    },
  );

  it('clears the generated reasoning title when its reasoning text is edited', async () => {
    getMessages.mockResolvedValue([
      {
        conversationId: 'conversation-1',
        tokenCount: 10,
        content: [
          {
            type: ContentTypes.THINK,
            think: 'Original reasoning',
            agentId: 'agent-1',
            reasoning_label: 'Inspecting the original path',
            reasoning_label_step_id: 'reasoning-step-1',
            reasoning_label_attempts: 3,
            reasoning_label_submitted_chars: 18,
            reasoning_label_revision: 2,
            reasoning_label_status: 'complete',
          },
        ],
      },
    ]);

    const response = await request(app)
      .put('/api/messages/conversation-1/message-1')
      .send({ index: 0, text: 'Edited reasoning', model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith('user-1', {
      messageId: 'message-1',
      tokenCount: 10,
      content: [
        {
          type: ContentTypes.THINK,
          think: 'Edited reasoning',
          agentId: 'agent-1',
        },
      ],
      userSubmittedPaths: ['/content/0/think'],
    });
  });

  /**
   * A text part is `string | { value, annotations }`. The retired provider sync
   * persists the structured form with its file citations intact and the editor reads
   * it through the same union, so writing the edit straight over the object dropped
   * every citation. Counting the object rather than its value is the same mistake
   * read back: the tokenizer measures `text.length`, which an object does not have,
   * so the stored count became NaN.
   */
  it('edits inside a structured text part instead of flattening it', async () => {
    const { countTokens } = require('@librechat/api');
    const annotations = [
      { type: 'file_citation', text: 'source', file_citation: { file_id: 'file-1' } },
    ];

    getMessages.mockResolvedValue([
      {
        conversationId: 'conversation-1',
        tokenCount: 10,
        content: [
          {
            type: ContentTypes.TEXT,
            text: { value: 'Original response', annotations },
          },
        ],
      },
    ]);

    const response = await request(app)
      .put('/api/messages/conversation-1/message-1')
      .send({ index: 0, text: 'Edited response', model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(updateMessage).toHaveBeenCalledWith('user-1', {
      messageId: 'message-1',
      tokenCount: 10,
      content: [
        {
          type: ContentTypes.TEXT,
          text: { value: 'Edited response', annotations },
        },
      ],
      userSubmittedPaths: ['/content/0/text'],
    });
    expect(countTokens).toHaveBeenCalledWith('Original response', 'gpt-5');
  });
});
