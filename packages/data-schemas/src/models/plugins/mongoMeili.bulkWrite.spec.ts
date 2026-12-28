/**
 * Covers MeiliSearch indexing for bulk-written conversations and messages
 * (`bulkSaveConvos` / `bulkSaveMessages`, used by duplicate, fork and import).
 */
import mongoose from 'mongoose';
import { MeiliSearchTimeOutError } from 'meilisearch';
import { EModelEndpoint } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import { _resetStrictCache } from '~/models/plugins/tenantIsolation';
import { _resetBulkWriteStrictCache } from '~/utils/tenantBulkWrite';
import { tenantStorage } from '~/config/tenantContext';
import meiliLogger from '~/config/meiliLogger';

const MEILI_ENV_KEYS = ['SEARCH', 'MEILI_HOST', 'MEILI_MASTER_KEY'] as const;
const savedMeiliEnv: Partial<Record<(typeof MEILI_ENV_KEYS)[number], string | undefined>> = {};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitForCondition = async (
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3000,
): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start <= timeoutMs) {
    if (await predicate()) {
      return;
    }
    await wait(15);
  }
  throw new Error('Timed out waiting for condition');
};

const mockAddDocuments = jest.fn();
const mockUpdateDocuments = jest.fn();
const mockDeleteDocument = jest.fn();
const mockDeleteDocuments = jest.fn();
const mockWaitForTask = jest.fn();
const mockIndex = jest.fn().mockReturnValue({
  getRawInfo: jest.fn(),
  getSettings: jest.fn().mockResolvedValue({ filterableAttributes: ['user'] }),
  updateSettings: jest.fn().mockResolvedValue({ taskUid: 1 }),
  addDocuments: mockAddDocuments,
  addDocumentsInBatches: jest.fn(),
  updateDocuments: mockUpdateDocuments,
  deleteDocument: mockDeleteDocument,
  deleteDocuments: mockDeleteDocuments,
  getDocument: jest.fn(),
  getDocuments: jest.fn().mockResolvedValue({ results: [], total: 0 }),
});

jest.mock('meilisearch', () => {
  const actual = jest.requireActual<typeof import('meilisearch')>('meilisearch');
  return {
    ...actual,
    MeiliSearch: jest.fn().mockImplementation(() => ({
      index: mockIndex,
      waitForTask: mockWaitForTask,
    })),
  };
});

describe('mongoMeili bulk write indexing (duplicate, fork, import)', () => {
  let mongoServer: MongoMemoryServer;
  let conversationModel: SchemaWithMeiliMethods;
  let messageModel: SchemaWithMeiliMethods;
  let bulkSaveConvos: (conversations: Array<Record<string, unknown>>) => Promise<unknown>;
  let bulkSaveMessages: (
    messages: Array<Record<string, unknown>>,
    overrideTimestamp?: boolean,
  ) => Promise<unknown>;
  let schemaVersion: number;

  beforeAll(async () => {
    for (const key of MEILI_ENV_KEYS) {
      savedMeiliEnv[key] = process.env[key];
    }
    process.env.SEARCH = 'true';
    process.env.MEILI_HOST = 'http://meili.test';
    process.env.MEILI_MASTER_KEY = 'test-key';

    const { createModels } = await import('~/models');
    const { createConversationMethods } = await import('~/methods/conversation');
    const { createMessageMethods } = await import('~/methods/message');
    const { MEILI_INDEX_SCHEMA_VERSION } = await import('~/models/plugins/mongoMeili');
    schemaVersion = MEILI_INDEX_SCHEMA_VERSION;

    mongoServer = await MongoMemoryServer.create({
      instance: { args: ['--nounixsocket'] },
    });
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false });
    createModels(mongoose);

    conversationModel = mongoose.models.Conversation as unknown as SchemaWithMeiliMethods;
    messageModel = mongoose.models.Message as unknown as SchemaWithMeiliMethods;

    const conversationMethods = createConversationMethods(mongoose);
    const messageMethods = createMessageMethods(mongoose);
    bulkSaveConvos = conversationMethods.bulkSaveConvos;
    bulkSaveMessages = messageMethods.bulkSaveMessages;
  }, 30000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
    for (const key of MEILI_ENV_KEYS) {
      if (savedMeiliEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedMeiliEnv[key];
      }
    }
  });

  beforeEach(async () => {
    await conversationModel.deleteMany({});
    await messageModel.deleteMany({});
    mockAddDocuments.mockReset().mockResolvedValue({ taskUid: 1 });
    mockUpdateDocuments.mockReset().mockResolvedValue({ taskUid: 1 });
    mockDeleteDocument.mockReset().mockResolvedValue({ taskUid: 1 });
    mockDeleteDocuments.mockReset().mockResolvedValue({ taskUid: 1 });
    mockWaitForTask.mockReset().mockResolvedValue({ status: 'succeeded' });
  });

  test('indexes bulk-saved conversations and messages immediately and strips spoofed Meili flags', async () => {
    const user = new mongoose.Types.ObjectId().toString();
    const conversationId = 'dup-convo-1';

    await bulkSaveConvos([
      {
        conversationId,
        user,
        title: 'Zebrafish Notes',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: true,
        _meiliIndexSchemaVersion: 99,
      },
    ]);

    await bulkSaveMessages([
      {
        messageId: 'dup-msg-text',
        conversationId,
        user,
        sender: 'User',
        isCreatedByUser: true,
        text: 'Notes about the zebrafish tank',
        _meiliIndex: true,
      },
      {
        messageId: 'dup-msg-content',
        conversationId,
        user,
        sender: 'Assistant',
        isCreatedByUser: false,
        text: '',
        content: [{ type: 'text', text: 'Keep zebrafish water at 26C' }],
      },
    ]);

    await waitForCondition(async () => {
      const convo = await conversationModel.collection.findOne({ conversationId });
      const msg1 = await messageModel.collection.findOne({ messageId: 'dup-msg-text' });
      const msg2 = await messageModel.collection.findOne({ messageId: 'dup-msg-content' });
      return (
        convo?._meiliIndex === true && msg1?._meiliIndex === true && msg2?._meiliIndex === true
      );
    });

    expect(mockAddDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId, user, title: 'Zebrafish Notes' })],
      { primaryKey: 'conversationId' },
    );
    expect(mockAddDocuments).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          messageId: 'dup-msg-text',
          conversationId,
          user,
          text: 'Notes about the zebrafish tank',
        }),
        expect.objectContaining({
          messageId: 'dup-msg-content',
          conversationId,
          user,
          text: 'Keep zebrafish water at 26C',
        }),
      ]),
      { primaryKey: 'messageId' },
    );

    const convoDoc = await conversationModel.collection.findOne({ conversationId });
    const msgDoc = await messageModel.collection.findOne({ messageId: 'dup-msg-text' });
    expect(convoDoc?._meiliIndex).toBe(true);
    expect(convoDoc?._meiliIndexAttempted).toBe(true);
    expect(convoDoc?._meiliIndexSchemaVersion).toBe(schemaVersion);
    expect(msgDoc?._meiliIndex).toBe(true);
    expect(msgDoc?._meiliIndexAttempted).toBe(true);
    expect(msgDoc?._meiliIndexSchemaVersion).toBe(schemaVersion);
  });

  test('marks bulk-saved documents as pendingIndexing when Meili fails so startup sync reconciles them below threshold', async () => {
    const errorSpy = jest.spyOn(meiliLogger, 'error').mockImplementation(() => meiliLogger);
    const warnSpy = jest.spyOn(meiliLogger, 'warn').mockImplementation(() => meiliLogger);
    try {
      mockAddDocuments.mockRejectedValue(new Error('Meili unavailable'));
      const user = new mongoose.Types.ObjectId().toString();
      const conversationId = 'offline-convo-1';

      await bulkSaveConvos([
        {
          conversationId,
          user,
          title: 'Imported Offline Chat',
          endpoint: EModelEndpoint.openAI,
        },
      ]);
      await bulkSaveMessages([
        {
          messageId: 'offline-msg-1',
          conversationId,
          user,
          sender: 'User',
          isCreatedByUser: true,
          text: 'Imported while Meili was down',
        },
      ]);

      await waitForCondition(() => mockAddDocuments.mock.calls.length >= 6);

      const convoProgress = await conversationModel.getSyncProgress();
      const msgProgress = await messageModel.getSyncProgress();

      expect(convoProgress.pendingIndexing).toBe(1);
      expect(convoProgress.isComplete).toBe(false);
      expect(msgProgress.pendingIndexing).toBe(1);
      expect(msgProgress.isComplete).toBe(false);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('does not resubmit bulk writes on task wait timeout and still retries failed tasks', async () => {
    const errorSpy = jest.spyOn(meiliLogger, 'error').mockImplementation(() => meiliLogger);
    const warnSpy = jest.spyOn(meiliLogger, 'warn').mockImplementation(() => meiliLogger);
    const previousTimeout = process.env.MEILI_TASK_WAIT_TIMEOUT_MS;
    process.env.MEILI_TASK_WAIT_TIMEOUT_MS = '20000';
    try {
      const user = new mongoose.Types.ObjectId().toString();
      mockAddDocuments.mockResolvedValue({ taskUid: 301 });
      mockWaitForTask.mockRejectedValue(new MeiliSearchTimeOutError('bulk wait timed out'));

      await bulkSaveConvos([
        {
          conversationId: 'timeout-bulk-convo',
          user,
          title: 'Slow Bulk Commit',
          endpoint: EModelEndpoint.openAI,
        },
      ]);

      await waitForCondition(() =>
        errorSpy.mock.calls.some(
          ([msg]) => String(msg) === '[mongoMeili] Detached bulk indexing failed:',
        ),
      );
      await wait(50);

      expect(mockAddDocuments).toHaveBeenCalledTimes(1);
      expect(mockWaitForTask.mock.calls).toEqual([
        [301, { timeOutMs: 10_000, intervalMs: 100 }],
        [301, { timeOutMs: 10_000, intervalMs: 200 }],
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
      expect((await conversationModel.getSyncProgress()).pendingIndexing).toBe(1);

      mockAddDocuments.mockClear().mockResolvedValue({ taskUid: 302 });
      mockWaitForTask
        .mockReset()
        .mockResolvedValueOnce({ status: 'failed' })
        .mockResolvedValueOnce({ status: 'succeeded' });

      await bulkSaveConvos([
        {
          conversationId: 'failed-task-bulk-convo',
          user,
          title: 'Retryable Failed Task',
          endpoint: EModelEndpoint.openAI,
        },
      ]);

      await waitForCondition(
        async () =>
          (await conversationModel.collection.findOne({ conversationId: 'failed-task-bulk-convo' }))
            ?._meiliIndex === true,
      );
      expect(mockAddDocuments).toHaveBeenCalledTimes(2);

      errorSpy.mockClear();
      warnSpy.mockClear();
      mockDeleteDocuments.mockClear().mockResolvedValue({ taskUid: 303 });
      mockWaitForTask
        .mockReset()
        .mockRejectedValue(new MeiliSearchTimeOutError('bulk delete timed out'));

      await bulkSaveConvos([
        {
          conversationId: 'failed-task-bulk-convo',
          user,
          title: 'Now Temporary With Slow Delete',
          endpoint: EModelEndpoint.openAI,
          isTemporary: true,
          expiredAt: new Date(Date.now() + 3_600_000),
        },
      ]);

      await waitForCondition(() =>
        errorSpy.mock.calls.some(
          ([msg]) => String(msg) === '[mongoMeili] Detached bulk indexing failed:',
        ),
      );
      await wait(50);

      expect(mockDeleteDocuments).toHaveBeenCalledTimes(1);
      expect(mockWaitForTask.mock.calls).toEqual([
        [303, { timeOutMs: 10_000, intervalMs: 100 }],
        [303, { timeOutMs: 10_000, intervalMs: 200 }],
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(
        (await conversationModel.collection.findOne({ conversationId: 'failed-task-bulk-convo' }))
          ?._meiliIndexAttempted,
      ).toBe(true);
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.MEILI_TASK_WAIT_TIMEOUT_MS;
      } else {
        process.env.MEILI_TASK_WAIT_TIMEOUT_MS = previousTimeout;
      }
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('excludes temporary bulk-saved chats and removes previously indexed entries overwritten as temporary', async () => {
    const user = new mongoose.Types.ObjectId().toString();
    const conversationId = 'temp|convo-1';

    await bulkSaveConvos([
      {
        conversationId,
        user,
        title: 'Was Permanent',
        endpoint: EModelEndpoint.openAI,
      },
    ]);
    await waitForCondition(
      async () =>
        (await conversationModel.collection.findOne({ conversationId }))?._meiliIndex === true,
    );
    mockAddDocuments.mockClear();
    mockDeleteDocuments.mockClear();

    await bulkSaveConvos([
      {
        conversationId,
        user,
        title: 'Now Temporary',
        endpoint: EModelEndpoint.openAI,
        isTemporary: true,
        expiredAt: new Date(Date.now() + 3_600_000),
      },
    ]);

    await waitForCondition(async () => {
      const doc = await conversationModel.collection.findOne({ conversationId });
      return doc?._meiliIndex === undefined && doc?._meiliIndexAttempted === undefined;
    });

    expect(mockAddDocuments).not.toHaveBeenCalled();
    expect(mockDeleteDocuments).toHaveBeenCalledWith(['temp--convo-1']);
  });

  test('reconciles a bulk-saved document updated concurrently while batch indexing is in flight', async () => {
    const user = new mongoose.Types.ObjectId().toString();
    const conversationId = 'race-convo-1';
    let releaseBulkWrite: ((result: { taskUid: number }) => void) | undefined;

    mockAddDocuments.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseBulkWrite = resolve;
        }),
    );

    await bulkSaveConvos([
      {
        conversationId,
        user,
        title: 'Bulk Stale Title',
        endpoint: EModelEndpoint.openAI,
      },
    ]);

    await waitForCondition(() => releaseBulkWrite !== undefined);

    await conversationModel.findOneAndUpdate(
      { conversationId, user },
      { $set: { title: 'Concurrent Fresh Title' } },
      { returnDocument: 'after', includeResultMetadata: true },
    );

    await waitForCondition(async () => {
      const doc = await conversationModel.collection.findOne({ conversationId });
      return doc?.title === 'Concurrent Fresh Title' && doc?._meiliIndex === true;
    });

    releaseBulkWrite!({ taskUid: 1 });

    await waitForCondition(() => mockAddDocuments.mock.calls.length >= 3);
    const lastCallDocs = mockAddDocuments.mock.calls[mockAddDocuments.mock.calls.length - 1][0];
    expect(lastCallDocs).toEqual([
      expect.objectContaining({ conversationId, title: 'Concurrent Fresh Title' }),
    ]);
  });

  test('preserves strict tenant context during detached bulk indexing', async () => {
    const previousStrict = process.env.TENANT_ISOLATION_STRICT;
    process.env.TENANT_ISOLATION_STRICT = 'true';
    _resetStrictCache();
    _resetBulkWriteStrictCache();

    try {
      const user = new mongoose.Types.ObjectId().toString();
      const conversationId = 'tenant-convo-1';

      await tenantStorage.run({ tenantId: 'tenant-alpha' }, async () => {
        await bulkSaveConvos([
          {
            conversationId,
            user,
            title: 'Tenant Scoped Copy',
            endpoint: EModelEndpoint.openAI,
          },
        ]);
      });

      await waitForCondition(async () => {
        const doc = await conversationModel.collection.findOne({
          conversationId,
          tenantId: 'tenant-alpha',
        });
        return doc?._meiliIndex === true;
      });

      expect(mockAddDocuments).toHaveBeenCalledWith(
        [expect.objectContaining({ conversationId, user, title: 'Tenant Scoped Copy' })],
        { primaryKey: 'conversationId' },
      );
    } finally {
      if (previousStrict === undefined) {
        delete process.env.TENANT_ISOLATION_STRICT;
      } else {
        process.env.TENANT_ISOLATION_STRICT = previousStrict;
      }
      _resetStrictCache();
      _resetBulkWriteStrictCache();
    }
  });
});
