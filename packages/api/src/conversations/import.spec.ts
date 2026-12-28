import {
  MAX_CONVERSATION_IMPORT_BSON_BYTES,
  MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES,
  ConversationImportError,
  assertConversationImportWriteSize,
  executeConversationImportWrites,
  importDates,
  isConversationImportError,
  runIsolatedConversationImports,
  stripCopiedConversationFields,
} from './import';

describe('conversation import writes', () => {
  it('rejects a document too close to the MongoDB BSON limit before writes begin', () => {
    let thrown: Error | undefined;
    try {
      assertConversationImportWriteSize({
        conversations: [
          {
            user: 'authenticated-user',
            conversationId: 'generated-conversation',
            title: 'x'.repeat(MAX_CONVERSATION_IMPORT_BSON_BYTES),
          },
        ],
        messages: [],
        tenantId: 'tenant-a',
      });
    } catch (error) {
      if (error instanceof Error) {
        thrown = error;
      }
    }
    expect(thrown).toBeInstanceOf(ConversationImportError);
    expect(thrown).toMatchObject({
      code: 'invalid_request',
      statusCode: 413,
      message: `Each imported conversation or message must be at most ${MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES} bytes`,
      body: {
        error: 'invalid_request',
        message: `Each imported conversation or message must be at most ${MAX_CONVERSATION_IMPORT_DOCUMENT_BYTES} bytes`,
      },
    });
    expect(isConversationImportError(thrown)).toBe(true);

    expect(() =>
      assertConversationImportWriteSize({
        conversations: [{ conversationId: 'generated-conversation', title: 'Imported' }],
        messages: [{ conversationId: 'generated-conversation', text: 'Hello' }],
      }),
    ).not.toThrow();
  });

  it('compensates a partial conversation write before rethrowing its error', async () => {
    const order: string[] = [];
    const writeError = new Error('conversation write failed');

    await expect(
      executeConversationImportWrites({
        saveConversations: jest.fn(async () => {
          order.push('save conversations');
          throw writeError;
        }),
        saveMessages: jest.fn(async () => {
          order.push('save messages');
        }),
        updateTagCounts: jest.fn(async () => {
          order.push('update tags');
        }),
        deleteMessages: jest.fn(async () => {
          order.push('delete messages');
        }),
        deleteConversations: jest.fn(async () => {
          order.push('delete conversations');
        }),
      }),
    ).rejects.toBe(writeError);

    expect(order).toEqual(['save conversations', 'delete messages', 'delete conversations']);
  });

  it('compensates partial messages before removing their conversation', async () => {
    const order: string[] = [];
    const writeError = new Error('message write failed');

    await expect(
      executeConversationImportWrites({
        saveConversations: jest.fn(async () => {
          order.push('save conversations');
        }),
        saveMessages: jest.fn(async () => {
          order.push('save messages');
          throw writeError;
        }),
        updateTagCounts: jest.fn(async () => {
          order.push('update tags');
        }),
        deleteMessages: jest.fn(async () => {
          order.push('delete messages');
        }),
        deleteConversations: jest.fn(async () => {
          order.push('delete conversations');
        }),
      }),
    ).rejects.toBe(writeError);

    expect(order).toEqual([
      'save conversations',
      'save messages',
      'delete messages',
      'delete conversations',
    ]);
  });

  it('keeps the conversation discoverable when message cleanup fails', async () => {
    const writeError = new Error('message write failed');
    const cleanupError = new Error('message cleanup failed');
    const deleteConversations = jest.fn().mockResolvedValue(undefined);
    const onCleanupError = jest.fn();

    await expect(
      executeConversationImportWrites({
        saveConversations: jest.fn().mockResolvedValue(undefined),
        saveMessages: jest.fn().mockRejectedValue(writeError),
        updateTagCounts: jest.fn().mockResolvedValue(undefined),
        deleteMessages: jest.fn().mockRejectedValue(cleanupError),
        deleteConversations,
        onCleanupError,
      }),
    ).rejects.toBe(writeError);

    expect(deleteConversations).not.toHaveBeenCalled();
    expect(onCleanupError).toHaveBeenCalledWith(cleanupError, 'messages');
  });

  it('reports failed conversation cleanup without replacing the write error', async () => {
    const writeError = new Error('message write failed');
    const cleanupError = new Error('conversation cleanup failed');
    const onCleanupError = jest.fn();

    await expect(
      executeConversationImportWrites({
        saveConversations: jest.fn().mockResolvedValue(undefined),
        saveMessages: jest.fn().mockRejectedValue(writeError),
        updateTagCounts: jest.fn().mockResolvedValue(undefined),
        deleteMessages: jest.fn().mockResolvedValue(undefined),
        deleteConversations: jest.fn().mockRejectedValue(cleanupError),
        onCleanupError,
      }),
    ).rejects.toBe(writeError);

    expect(onCleanupError).toHaveBeenCalledWith(cleanupError, 'conversations');
  });

  it('keeps the completed import when derived tag count refresh fails', async () => {
    const tagError = new Error('tag count failed');
    const onTagCountError = jest.fn();
    const deleteMessages = jest.fn().mockResolvedValue(undefined);
    const deleteConversations = jest.fn().mockResolvedValue(undefined);

    await expect(
      executeConversationImportWrites({
        saveConversations: jest.fn().mockResolvedValue(undefined),
        saveMessages: jest.fn().mockResolvedValue(undefined),
        updateTagCounts: jest.fn().mockRejectedValue(tagError),
        deleteMessages,
        deleteConversations,
        onTagCountError,
      }),
    ).resolves.toBeUndefined();

    expect(deleteMessages).not.toHaveBeenCalled();
    expect(deleteConversations).not.toHaveBeenCalled();
    expect(onTagCountError).toHaveBeenCalledWith(tagError);
  });

  it('strips source-only identity, pin, lineage, and unread fields from copied conversations', () => {
    const stripped = stripCopiedConversationFields({
      _id: 'mongo-id',
      conversationId: 'new-convo',
      title: 'Pinned Chat',
      model: 'gpt-4o',
      isArchived: true,
      tags: ['work'],
      pinned: true,
      subagentThread: { parentConversationId: 'parent-1' },
      lastResponseAt: new Date('2026-08-16T10:00:00.000Z'),
      lastResponseMessageId: 'msg-1',
      lastResponseIsManual: true,
      isMarkedUnread: true,
      lastSeenAt: new Date('2026-08-16T10:01:00.000Z'),
    });

    expect(stripped).toEqual({
      conversationId: 'new-convo',
      title: 'Pinned Chat',
      model: 'gpt-4o',
      isArchived: true,
      tags: ['work'],
    });
  });

  it('rolls back partially staged conversations and rejects when zero conversations survive', () => {
    const batch = { conversations: [] as string[], messages: [] as string[] };
    const summary = runIsolatedConversationImports({
      conversations: ['ok', 'fails-midway', 'empty'],
      batch,
      requestUserId: 'user-1',
      stage: (item) => {
        if (item === 'ok') {
          batch.messages.push('kept-msg');
          batch.conversations.push('kept-convo');
        } else if (item === 'fails-midway') {
          batch.messages.push('orphan-msg');
          throw new Error('corrupt');
        } else {
          batch.messages.push('no-convo-msg');
        }
      },
    });

    expect(summary).toEqual({ imported: 1, failed: 2 });
    expect(batch).toEqual({ conversations: ['kept-convo'], messages: ['kept-msg'] });

    const emptyBatch = { conversations: [] as string[], messages: [] as string[] };
    expect(() =>
      runIsolatedConversationImports({
        conversations: [],
        batch: emptyBatch,
        requestUserId: 'user-1',
        stage: () => {},
      }),
    ).toThrow(ConversationImportError);
  });

  it('ignores non-primitive createdAt objects and maps schema CastError causes to 400 on write', async () => {
    const dates = importDates([{ createdAt: { toString: 1, valueOf: 1 } as unknown as string }]);
    expect(Number.isFinite(dates.createdAt.getTime())).toBe(true);

    const castErr = Object.assign(new Error('Cast to Number failed'), { name: 'CastError' });
    const wrappedErr = new Error('Failed to save conversations in bulk.', { cause: castErr });
    const deleteMessages = jest.fn(async () => {});
    const deleteConversations = jest.fn(async () => {});

    await expect(
      executeConversationImportWrites({
        saveConversations: async () => {
          throw wrappedErr;
        },
        saveMessages: async () => {},
        updateTagCounts: async () => {},
        deleteMessages,
        deleteConversations,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(deleteMessages).toHaveBeenCalledTimes(1);
    expect(deleteConversations).toHaveBeenCalledTimes(1);
  });
});
