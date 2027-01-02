import { Constants, ContentTypes, createPayload, EModelEndpoint } from 'librechat-data-provider';
import type { TMessage, TConversation } from 'librechat-data-provider';
import type { SubmittedTurn, BuildTurnInput } from '../turns';
import type { ExtendedFile } from '../files';
import {
  buildTurn,
  createErrorMessage,
  createRegenerate,
  describeSubmittedTurn,
  failedTurnMessages,
  prepareSubmittedTurn,
  resolvePayloadPromptPrefix,
  shownTurnMessages,
} from '../turns';
import { formatPastedText } from '../files';

const conversationId = 'conversation-1';

const user: TMessage = {
  messageId: 'user-1',
  parentMessageId: Constants.NO_PARENT as string,
  conversationId,
  text: 'Hello',
  sender: 'User',
  isCreatedByUser: true,
  manualSkills: ['skill-a'],
  quotes: ['quote-a'],
  files: [{ file_id: 'file-1', filepath: '/f', filename: 'f.txt', type: 'text/plain' }],
};

const response: TMessage = {
  messageId: 'response-1',
  parentMessageId: 'user-1',
  conversationId,
  text: 'Hi',
  sender: 'Assistant',
  isCreatedByUser: false,
  content: [
    { type: ContentTypes.THINK, [ContentTypes.THINK]: 'thinking', streamedIndex: 0 },
    { type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'answer' },
  ],
};

const conversation = (overrides: Partial<TConversation> = {}): TConversation => ({
  conversationId,
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent-1',
  title: null,
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
  ...overrides,
});

const input = (overrides: Partial<BuildTurnInput> = {}): BuildTurnInput => ({
  text: 'Next question',
  params: { text: 'Next question' },
  options: {},
  conversationId,
  conversation: conversation(),
  latestMessage: response,
  cachedMessages: [user, response],
  canClearFiles: true,
  routeProjectId: null,
  isTemporary: false,
  ephemeralAgent: null,
  getSender: () => 'Assistant',
  userKey: undefined,
  manualSkills: [],
  quotes: [],
  reasoningOverride: undefined,
  code: {
    approvalMode: undefined,
    environmentMode: undefined,
    workspaces: undefined,
  },
  ...overrides,
});

describe('resolvePayloadPromptPrefix', () => {
  it.each([
    [true, 'Hello {{current_user}}'],
    [false, 'Hello Ada'],
    [undefined, 'Hello Ada'],
  ] as const)(
    'uses stableContext=%s to choose where the template resolves',
    (stableContext, expected) => {
      expect(
        resolvePayloadPromptPrefix({
          promptPrefix: 'Hello {{current_user}}',
          user: {
            id: 'ada',
            username: 'ada',
            email: 'ada@example.test',
            name: 'Ada',
            avatar: '',
            role: 'USER',
            provider: 'local',
            createdAt: '',
            updatedAt: '',
          },
          stableContext,
        }),
      ).toBe(expected);
    },
  );
});

describe('buildTurn', () => {
  it.each(['response-1', 'response-1_', 'response-1__', 'a'.repeat(256)])(
    'keeps the compaction placeholder distinct from the saved leaf %s',
    (messageId) => {
      const anchor = { ...response, messageId, createdAt: '2026-10-31T19:00:00Z' };
      const turn = buildTurn(
        input({
          text: '',
          params: { text: '', messageId, parentMessageId: messageId },
          options: { compact: true },
          latestMessage: anchor,
          cachedMessages: [user, anchor],
        }),
      );

      expect(turn.initialResponse.messageId).not.toBe(messageId);
      expect(turn.initialResponse.messageId.replace(/_+$/, '')).not.toBe(
        messageId.replace(/_+$/, ''),
      );
      expect(turn.initialResponse.messageId).toMatch(/_$/);
      expect(turn.initialResponse.messageId.length).toBeLessThanOrEqual(
        Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH,
      );
      expect(turn.initialResponse.parentMessageId).toBe(messageId);
      expect(turn.submissionMessages).toEqual([user, anchor]);
      expect(turn.submission.userMessage.messageId).toBe(messageId);
    },
  );

  it('keeps the client user message id the queue anchors on for a model-only endpoint', () => {
    const turn = buildTurn(
      input({
        conversation: conversation({ endpoint: EModelEndpoint.openAI, agent_id: undefined }),
      }),
    );

    expect(turn.submission.endpointOption.overrideUserMessageId).toBe(
      `${turn.currentMsg.messageId}${Constants.COMMON_DIVIDER}0`,
    );
    expect(turn.initialResponse.clientQueueParentMessageId).toBe(turn.currentMsg.messageId);
  });

  it('appends a user message and a response placeholder to the branch tail', () => {
    const turn = buildTurn(input());

    expect(turn.currentMsg).toMatchObject({
      text: 'Next question',
      isCreatedByUser: true,
      parentMessageId: 'response-1',
      conversationId,
    });
    expect(turn.initialResponse).toMatchObject({
      parentMessageId: turn.currentMsg.messageId,
      model: 'agent-1',
      content: [],
      isCreatedByUser: false,
    });
    expect(turn.submissionMessages).toEqual([user, response]);
    expect(turn.submission.userMessage.messageId).toBe(turn.currentMsg.messageId);
    expect(turn.submission.endpointOption.overrideUserMessageId).toBe(
      `${turn.currentMsg.messageId}${Constants.COMMON_DIVIDER}0`,
    );
    expect(turn.startsSubmitting).toBe(true);
    expect(turn.newChatPath).toBeUndefined();
  });

  it('starts a new chat at the route the project id scopes it to', () => {
    const turn = buildTurn(
      input({
        conversationId: Constants.NEW_CONVO as string,
        conversation: conversation({ conversationId: Constants.NEW_CONVO as string }),
        routeProjectId: 'a'.repeat(24),
      }),
    );

    expect(turn.conversationId).toBeNull();
    expect(turn.currentMsg.parentMessageId).toBe(Constants.NO_PARENT);
    expect(turn.submissionMessages).toEqual([]);
    expect(turn.newChatPath).toBe(`/c/new?projectId=${'a'.repeat(24)}`);
    expect(turn.submission.conversation.chatProjectId).toBe('a'.repeat(24));
  });

  it('ignores the route project id for an existing chat', () => {
    const turn = buildTurn(input({ routeProjectId: 'b'.repeat(24) }));

    expect(turn.submission.conversation.chatProjectId).toBeUndefined();
    expect(turn.newChatPath).toBeUndefined();
  });

  it('consumes the composer files of a fresh send', () => {
    const files = new Map<string, ExtendedFile>([
      [
        'temp-1',
        {
          file_id: 'file-2',
          temp_file_id: 'temp-1',
          filename: 'a.png',
          type: 'image/png',
          progress: 1,
          size: 1,
        },
      ],
    ]);
    const turn = buildTurn(input({ files }));

    expect(turn.currentMsg.files).toEqual([
      expect.objectContaining({ file_id: 'file-2', filename: 'a.png', type: 'image/png' }),
    ]);
    expect(turn.fileEffects).toEqual({
      submittedFileIds: ['temp-1', 'file-2', 'temp-1'],
      clearComposer: true,
    });
  });

  it('inlines the exact pending paste synchronously and never submits its upload identities', () => {
    const pastedText = '  exact\r\npaste with ``` and `````\n ';
    const files = new Map<string, ExtendedFile>([
      [
        'upload-key',
        { file_id: 'pending-id', temp_file_id: 'temp-id', progress: 0, size: 1, pastedText },
      ],
    ]);
    const turn = buildTurn(input({ text: '', files }));

    expect(turn.currentMsg.text).toBe(formatPastedText(pastedText));
    expect(turn.submission.userMessage.text).toBe(turn.currentMsg.text);
    expect(turn.currentMsg.files).toEqual([]);
    expect(turn.fileEffects).toEqual({
      submittedFileIds: [],
      canceledUploadIds: ['upload-key', 'pending-id', 'temp-id'],
      clearComposer: true,
    });
    expect(files.size).toBe(1);
  });

  it('keeps completed pastes and ordinary files as refs beside the pending inline paste', () => {
    const files = new Map<string, ExtendedFile>([
      ['pending', { file_id: 'pending', progress: 0.9, size: 1, pastedText: 'local' }],
      [
        'done-key',
        { file_id: 'done', temp_file_id: 'done-key', progress: 1, size: 1, pastedText: 'uploaded' },
      ],
      [
        'ordinary',
        {
          file_id: 'ordinary',
          progress: 1,
          size: 1,
          filename: 'pasted-text.txt',
          text: 'server preview',
        },
      ],
    ]);
    const turn = buildTurn(input({ files }));

    expect(turn.currentMsg.text).toBe(`Next question\n\n${formatPastedText('local')}`);
    expect(turn.currentMsg.files?.map((file) => file.file_id)).toEqual(['done', 'ordinary']);
    expect(turn.fileEffects).toEqual({
      submittedFileIds: ['done-key', 'done', 'done-key', 'ordinary', 'ordinary', undefined],
      canceledUploadIds: ['pending'],
      clearComposer: true,
    });
  });

  it.each([
    { compact: true },
    { isContinued: true },
    { isEdited: true },
    { overrideFiles: [] },
    { overrideFiles: user.files },
    { isRegenerate: true, targetResponseMessageId: response.messageId },
  ])('does not inline staged pastes when replaying or overriding files: %p', (options) => {
    const files = new Map<string, ExtendedFile>([
      ['pending', { file_id: 'pending', progress: 0, size: 1, pastedText: 'next draft only' }],
    ]);
    const turn = buildTurn(
      input({
        files,
        params: { text: user.text, messageId: user.messageId },
        options,
      }),
    );
    expect(turn.currentMsg.text).toBe('Next question');
    expect(turn.fileEffects?.canceledUploadIds).toBeUndefined();
    expect(turn.currentMsg.files?.map((file) => file.file_id) ?? []).not.toContain('pending');
    expect(files.size).toBe(1);
  });

  it('names a superseded source for discard without releasing or canceling its server file', () => {
    const files = new Map<string, ExtendedFile>([
      ['source-key', { file_id: 'source-id', temp_file_id: 'source-temp', progress: 1, size: 1 }],
      [
        'replacement',
        {
          file_id: 'replacement',
          progress: 0,
          size: 1,
          pastedText: 'corrected',
          replacesFileId: 'source-temp',
        },
      ],
    ]);
    const turn = buildTurn(input({ files }));
    expect(turn.currentMsg.text).toBe(`Next question\n\n${formatPastedText('corrected')}`);
    expect(turn.currentMsg.files).toEqual([]);
    expect(turn.fileEffects).toEqual({
      submittedFileIds: [],
      canceledUploadIds: ['replacement'],
      replacedFileIds: ['source-key', 'source-id', 'source-temp'],
      clearComposer: true,
    });
  });

  it('leaves composer files alone when the caller supplies the attachments', () => {
    const files = new Map<string, ExtendedFile>([
      ['temp-1', { file_id: 'file-2', temp_file_id: 'temp-1', progress: 1, size: 1 }],
    ]);
    const turn = buildTurn(input({ files, options: { overrideFiles: [] } }));

    expect(turn.currentMsg.files).toBeUndefined();
    expect(turn.fileEffects).toBeUndefined();
  });

  it('sends the files of an edited message without their places in the old one', () => {
    const files = [{ file_id: 'file-1', filename: 'a.pdf', parts: [1] }];
    const edited = buildTurn(input({ options: { overrideFiles: files } }));
    expect(edited.currentMsg.files).toEqual([{ file_id: 'file-1', filename: 'a.pdf' }]);

    const options = { overrideFiles: files, isRegenerate: true };
    const params = { text: user.text, messageId: user.messageId };
    expect(buildTurn(input({ params, options })).currentMsg.files).toEqual(files);
  });

  it('regenerates under the user message and replays its files', () => {
    const turn = buildTurn(
      input({
        text: user.text,
        params: {
          text: user.text,
          messageId: user.messageId,
          parentMessageId: Constants.NO_PARENT as string,
        },
        options: { isRegenerate: true, targetResponseMessageId: response.messageId },
      }),
    );

    expect(turn.regenerateShaped).toBe(true);
    expect(turn.initialResponse.parentMessageId).toBe('user-1');
    expect(turn.initialResponse.messageId).toBe('response-1_');
    expect(turn.submission.userMessage.overrideParentMessageId).toBe('user-1');
    expect(turn.submissionMessages.map((message) => message.messageId)).toEqual(['user-1']);
    expect(turn.currentMsg.files).toEqual(user.files);
    expect(turn.fileEffects?.clearComposer).toBe(false);
  });

  it.each([undefined, []])(
    'keeps pending drafts out of regenerations with original files %p',
    (files) => {
      const original = { ...user, files };
      const staged = new Map<string, ExtendedFile>([
        ['pending', { file_id: 'pending', progress: 0, size: 1, pastedText: 'unrelated draft' }],
      ]);
      let turn: ReturnType<typeof buildTurn> | undefined;
      const regenerate = createRegenerate(
        (params, options) => {
          turn = buildTurn(
            input({
              text: params.text,
              params,
              options: options ?? {},
              files: staged,
              cachedMessages: [original, response],
            }),
          );
        },
        () => [original, response],
      );
      regenerate(response);
      expect(turn?.currentMsg.text).toBe(original.text);
      expect(turn?.currentMsg.files ?? []).toEqual([]);
      expect(turn?.fileEffects).toBeUndefined();
      expect(staged.get('pending')?.pastedText).toBe('unrelated draft');
    },
  );

  const imageEdit = {
    file_id: 'picture',
    shapes: [{ type: 'rect' as const, x: 0, y: 0, width: 0.5, height: 0.5 }],
  };

  /* Sent again by regenerate, Rerun, Continue or an edit of the reply: a prompt whose first send
   * failed is stored nowhere else, so a turn without its area would edit the whole image. */
  it.each([
    ['a regeneration', { isRegenerate: true }],
    ['a continued reply', { isRegenerate: true, isContinued: true, isEdited: true }],
    [
      'an edited reply',
      {
        isRegenerate: true,
        isEdited: true,
        editedMessageId: response.messageId,
        editedContent: { index: 1, type: ContentTypes.TEXT as const, text: 'edited' },
      },
    ],
  ])('takes the area of its prompt into %s', (_name, options) => {
    const turn = buildTurn(
      input({
        text: user.text,
        params: { text: user.text, messageId: user.messageId, parentMessageId: user.messageId },
        options,
        cachedMessages: [{ ...user, imageEdit }, response],
      }),
    );

    expect(createPayload(turn.submission).payload).toMatchObject({ imageEdit });
  });

  it('gives a new message no area of an earlier one', () => {
    const turn = buildTurn(input({ cachedMessages: [{ ...user, imageEdit }, response] }));

    expect(turn.currentMsg).not.toHaveProperty('imageEdit');
  });

  it('edits a content part on a copy, leaving the cached response untouched', () => {
    const turn = buildTurn(
      input({
        text: user.text,
        params: { text: user.text, messageId: user.messageId, parentMessageId: user.messageId },
        options: {
          isEdited: true,
          editedMessageId: response.messageId,
          editedContent: { index: 1, type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'edited' },
        },
      }),
    );

    expect(turn.initialResponse.content).toEqual([
      { type: ContentTypes.THINK, [ContentTypes.THINK]: 'thinking' },
      { type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'edited' },
    ]);
    expect(turn.submission.editPrefixLength).toBe(2);
    expect(response.content?.[1]).toEqual({
      type: ContentTypes.TEXT,
      [ContentTypes.TEXT]: 'answer',
    });
    expect(response.content?.[0]).toHaveProperty('streamedIndex', 0);
  });
});

describe('createRegenerate', () => {
  const messages = [user, response];

  it('replays the user message a response answers, with its skills, quotes and reasoning', () => {
    const ask = jest.fn();
    createRegenerate(ask, () => messages)(response);

    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'user-1', text: 'Hello' }),
      expect.objectContaining({
        isRegenerate: true,
        targetResponseMessageId: 'response-1',
        overrideManualSkills: ['skill-a'],
        overrideQuotes: ['quote-a'],
        overrideReasoning: null,
      }),
    );
  });

  it('targets no response when regenerating from the user message itself', () => {
    const ask = jest.fn();
    createRegenerate(ask, () => messages)(user);

    expect(ask.mock.calls[0][1]).toMatchObject({ targetResponseMessageId: undefined });
  });

  it('asks nothing when the parent is not a user message', () => {
    const ask = jest.fn();
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    createRegenerate(ask, () => [response])(response);

    expect(ask).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });
});

describe('a turn ask built, as a Chat takes it', () => {
  /** The rows `ask` writes before its stream starts, as `useTurns` assembles them. */
  const submitted = (turn: ReturnType<typeof buildTurn>): SubmittedTurn => ({
    submission: turn.submission,
    messages: turn.regenerateShaped
      ? [...turn.submissionMessages, turn.initialResponse]
      : [...turn.submissionMessages, turn.currentMsg, turn.initialResponse],
  });

  it('posts the body main chat posts for the submission, and shows the rows ask would have', () => {
    const turn = submitted(buildTurn(input()));

    const prepared = prepareSubmittedTurn(turn);

    expect(prepared.payload).toEqual(createPayload(turn.submission).payload);
    expect(prepared.payload).toMatchObject({
      endpoint: EModelEndpoint.agents,
      text: 'Next question',
    });
    expect(prepared.messages).toBe(turn.messages);
    /** The reply the chat reports if the turn ends before the server names one. */
    expect(prepared.responseMessageId).toBe(turn.submission.initialResponse?.messageId);
    expect(turn.messages[turn.messages.length - 1].messageId).toBe(prepared.responseMessageId);
  });

  it('is a submitted message with its text and the parent it answers', () => {
    const turn = submitted(buildTurn(input()));

    expect(describeSubmittedTurn(turn)).toEqual({
      trigger: 'submit-message',
      input: {
        parts: [{ type: 'text', text: 'Next question' }],
        metadata: { parentMessageId: 'response-1' },
      },
    });
  });

  it('takes the unanswered question and approval off the reply a failure ends', () => {
    const turn = submitted(buildTurn(input()));
    const approval = { actionId: 'a2', allowed_decisions: ['approve'] };
    const asking = {
      ...turn.messages[turn.messages.length - 1],
      conversationId,
      content: [
        { type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'Let me ask.' },
        { type: ContentTypes.TOOL_CALL, tool_call: { id: 'run', name: 'run', approval } },
        { type: 'ask_user_question', ask_user_question: { actionId: 'a1', question: {} } },
      ],
    } as unknown as TMessage;

    const failed = failedTurnMessages(
      turn,
      [...turn.messages.slice(0, -1), asking],
      new Error('Approval expired before a decision was made'),
    );

    const content = failed?.[failed.length - 1].content;
    expect(content?.map((part) => part?.type)).toEqual([
      ContentTypes.TEXT,
      ContentTypes.TOOL_CALL,
      ContentTypes.ERROR,
    ]);
    expect(content?.[1]).toEqual({
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'run', name: 'run' },
    });
  });

  it('keeps an adopted protected user row when a turn fails after created', () => {
    const turn = submitted(buildTurn(input()));
    const adopted: TMessage = {
      ...turn.submission.userMessage,
      messageId: 'server-user-1',
      text: 'Contact [EMAIL_1_turn]',
      privacyRevision: 'rev-1',
    };
    const streamedReply: TMessage = {
      ...turn.messages[turn.messages.length - 1],
      messageId: 'server-resp-1',
      parentMessageId: 'server-user-1',
      conversationId,
      content: [{ type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'Partial' }],
    } as TMessage;

    const failed = failedTurnMessages(
      turn,
      [...turn.submission.messages, adopted, streamedReply],
      new Error('Provider error'),
    );

    const settledUser = failed?.[failed.length - 2];
    const settledError = failed?.[failed.length - 1];
    expect(settledUser).toMatchObject({
      messageId: 'server-user-1',
      text: 'Contact [EMAIL_1_turn]',
      privacyRevision: 'rev-1',
    });
    expect(settledError?.parentMessageId).toBe('server-user-1');
  });

  it('is a regeneration, or a continuation, of the reply the turn produces', () => {
    const regenerated = submitted(
      buildTurn(
        input({
          params: { ...user },
          options: { isRegenerate: true, targetResponseMessageId: 'response-1' },
        }),
      ),
    );
    expect(describeSubmittedTurn(regenerated)).toEqual({
      trigger: 'regenerate-message',
      messageId: regenerated.submission.initialResponse?.messageId,
    });

    /** A continuation is regenerate-shaped too; what it is called is decided first. */
    const continued = submitted(
      buildTurn(
        input({
          params: { ...user },
          options: { isContinued: true, isRegenerate: true, isEdited: true },
          latestMessage: response,
        }),
      ),
    );
    expect(describeSubmittedTurn(continued)).toEqual({
      trigger: 'continue-message',
      messageId: continued.submission.initialResponse?.messageId,
    });
  });

  it('keeps the cut-off reply content on Continue while dropping only its descendants and leaving initialResponse empty', () => {
    const cutOff: TMessage = {
      ...response,
      messageId: 'response-1',
      finish_reason: 'length',
      files: [{ file_id: 'reply-file', filepath: '/r', filename: 'r.png', type: 'image/png' }],
      attachments: [
        {
          file_id: 'cite-1',
          messageId: 'response-1',
          conversationId,
          type: 'web_search',
        } as NonNullable<TMessage['attachments']>[number],
      ],
      content: [
        { type: ContentTypes.THINK, [ContentTypes.THINK]: 'reasoning' },
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'tc-1', name: 'search', args: '{}', output: 'ok' },
        },
        { type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'Written so far' },
      ],
    };
    const sibling: TMessage = {
      ...response,
      messageId: 'response-sibling',
      text: 'Other branch',
      content: [{ type: ContentTypes.TEXT, [ContentTypes.TEXT]: 'Other branch' }],
    };
    const childUser: TMessage = {
      ...user,
      messageId: 'user-2',
      parentMessageId: 'response-1',
      text: 'Follow up',
    };
    const childReply: TMessage = {
      ...response,
      messageId: 'response-2',
      parentMessageId: 'user-2',
      text: 'Follow up answer',
    };
    const cached = [user, cutOff, sibling, childUser, childReply];

    const continued = buildTurn(
      input({
        params: { ...user },
        options: {
          isContinued: true,
          isRegenerate: true,
          isEdited: true,
          targetResponseMessageId: 'response-1',
        },
        latestMessage: cutOff,
        cachedMessages: cached,
      }),
    );

    const shown = shownTurnMessages(continued);
    expect(shown.map((message) => message.messageId)).toEqual([
      'user-1',
      'response-1',
      'response-sibling',
    ]);
    expect(shown[1]).toBe(cutOff);
    expect(continued.submission.initialResponse?.content).toEqual([]);
    expect(continued.submission.initialResponse?.text).toBe('');

    const errorRow = createErrorMessage({
      submission: continued.submission as Parameters<typeof createErrorMessage>[0]['submission'],
      getMessages: () => [user, cutOff],
      errorMetadata: {
        messageId: continued.submission.initialResponse?.messageId,
        parentMessageId: user.messageId,
        conversationId,
        text: 'Request failed',
        error: true,
      },
    });
    expect(errorRow.messageId).toBe(continued.submission.initialResponse?.messageId);
    expect(errorRow.error).toBe(true);

    const regenerated = buildTurn(
      input({
        params: { ...user },
        options: { isRegenerate: true, targetResponseMessageId: 'response-1' },
        latestMessage: cutOff,
        cachedMessages: cached,
      }),
    );
    expect(shownTurnMessages(regenerated).map((message) => message.messageId)).toEqual([
      'user-1',
      'response-sibling',
      regenerated.initialResponse.messageId,
    ]);
    expect(regenerated.initialResponse.content).toEqual([]);
  });
});
