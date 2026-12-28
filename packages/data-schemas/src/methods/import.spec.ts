import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE, createConversationImportMethods } from './import';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
import { createModels } from '~/models';
import { createMethods } from './index';

createModels(mongoose);

describe('conversation import cleanup methods', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), { autoIndex: false, autoCreate: false });
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('checks replay identity only within the authenticated owner and tenant', async () => {
    const methods = createMethods(mongoose);
    await tenantStorage.run({ tenantId: 'tenant-a', userId: 'owner-a' }, async () => {
      await methods.bulkSaveConvos(
        [{ user: 'owner-a', conversationId: 'generated', endpoint: 'openAI' }],
        'digest',
      );
      await methods.completeConversationImport(
        { user: 'owner-a', tenantId: 'tenant-a', conversationIds: ['generated'] },
        'digest',
      );
      expect(await methods.prepareConversationImport('owner-a', 'digest', async () => true)).toBe(
        false,
      );
      expect(await methods.prepareConversationImport('owner-b', 'digest', async () => true)).toBe(
        true,
      );
    });
    await tenantStorage.run({ tenantId: 'tenant-b', userId: 'owner-a' }, async () => {
      expect(await methods.prepareConversationImport('owner-a', 'digest', async () => true)).toBe(
        true,
      );
    });
  });

  it('keeps an adopted attachment available when its original writer rolls back', async () => {
    const methods = createMethods(mongoose);
    const user = new mongoose.Types.ObjectId().toString();
    const file = {
      user,
      file_id: 'image',
      filename: 'image.png',
      filepath: '/images/image.png',
      bytes: 42,
      type: 'image/png',
      source: 'local',
      importDigest: 'shared',
    };
    await mongoose.models.File.create(file);
    expect(await methods.findImportAttachment(user, 'shared')).toMatchObject({ file_id: 'image' });
    expect(await methods.claimImportRollback(user, 'image')).toBe(false);
    expect(await methods.findImportAttachment(user, 'shared')).toMatchObject({ file_id: 'image' });

    await mongoose.models.File.create({ ...file, file_id: 'unused', importDigest: 'unused' });
    expect(await methods.claimImportRollback(user, 'unused')).toBe(true);
    expect(await methods.findImportAttachment(user, 'unused')).toBeNull();
  });

  it('keeps a live pending batch intact when the same record is retried', async () => {
    const methods = createMethods(mongoose);
    const user = 'owner';
    const conversationId = 'live';
    const digest = 'record';
    const retry = () => methods.prepareConversationImport(user, digest, async () => true);
    const imported = await methods.prepareConversationImport(user, digest, async () => {
      await methods.bulkSaveConvos([{ user, conversationId, endpoint: 'openAI' }], digest);
      await methods.bulkSaveMessages([{ user, conversationId, messageId: 'message', text: 'Hi' }]);
      await expect(retry()).rejects.toThrow('Import busy');
      await methods.completeConversationImport({ user, conversationIds: [conversationId] }, digest);
      return true;
    });
    expect(imported).toBe(true);
    expect(await retry()).toBe(false);
    expect(await mongoose.models.Message.distinct('conversationId', { user })).toEqual(['live']);
  });

  it('replaces an interrupted import without leaving its messages behind', async () => {
    const methods = createMethods(mongoose);
    const user = 'owner';
    const digest = 'record';
    const save = async (conversationId: string) => {
      await methods.bulkSaveConvos([{ user, conversationId, endpoint: 'openAI' }], digest);
      await methods.bulkSaveMessages([
        { user, conversationId, messageId: conversationId, text: 'Hi' },
      ]);
    };
    await save('interrupted');
    expect(await methods.prepareConversationImport(user, digest, async () => true)).toBe(true);
    await save('retry');
    await methods.completeConversationImport({ user, conversationIds: ['retry'] }, digest);
    expect(await methods.prepareConversationImport(user, digest, async () => true)).toBe(false);
    expect(await mongoose.models.Message.distinct('conversationId', { user })).toEqual(['retry']);
    expect(await mongoose.models.Conversation.distinct('conversationId', { user })).toEqual([
      'retry',
    ]);
  });

  it('removes only the generated IDs for the authenticated owner and tenant', async () => {
    const methods = createMethods(mongoose);
    const project = await tenantStorage.run({ tenantId: 'tenant-a', userId: 'owner-a' }, async () =>
      methods.createChatProject('owner-a', { name: 'Imported chats' }),
    );
    const chatProjectId = project._id!.toString();
    const target = {
      user: 'owner-a',
      conversationId: 'generated-target',
      tenantId: 'tenant-a',
      chatProjectId,
    };
    const records = [
      target,
      { ...target, conversationId: 'untouched-id' },
      { ...target, user: 'owner-b' },
      { ...target, tenantId: 'tenant-b' },
    ];

    await runAsSystem(async () => {
      await mongoose.models.Conversation.insertMany(
        records.map((record) => ({
          ...record,
          endpoint: 'openAI',
          title: record.conversationId,
          createdAt: new Date(
            record.conversationId === target.conversationId
              ? '2026-02-01T00:00:00.000Z'
              : '2026-01-01T00:00:00.000Z',
          ),
          updatedAt: new Date(
            record.conversationId === target.conversationId
              ? '2026-02-01T00:00:00.000Z'
              : '2026-01-01T00:00:00.000Z',
          ),
        })),
      );
      await mongoose.models.Message.insertMany(
        records.map((record, index) => ({
          ...record,
          messageId: `message-${index}`,
          parentMessageId: '00000000-0000-0000-0000-000000000000',
          text: record.conversationId,
        })),
      );
      await mongoose.models.StoredResponse.insertMany(
        records.map((record, index) => ({
          userId: record.user,
          tenantId: record.tenantId,
          conversationId: record.conversationId,
          responseId: `response-${index}`,
          requestKey: `request-${index}`,
          fingerprint: 'request',
          agentId: 'agent',
          requestJSON: '{"input":"private"}',
          parentMessageId: 'root',
          status: 'queued',
        })),
      );
      await mongoose.models.ChatProject.updateOne(
        { _id: project._id },
        {
          $set: {
            conversationCount: 2,
            lastConversationAt: new Date('2026-02-01T00:00:00.000Z'),
            lastConversationId: target.conversationId,
          },
        },
      );
    });

    await tenantStorage.run({ tenantId: target.tenantId, userId: target.user }, async () => {
      const scope = {
        user: target.user,
        conversationIds: [target.conversationId],
        tenantId: target.tenantId,
      };
      await methods.deleteImportedMessages(scope);
      await methods.deleteImportedConversations(scope);
    });

    const remaining = await runAsSystem(async () => {
      const conversations = await mongoose.models.Conversation.find({}).lean();
      const messages = await mongoose.models.Message.find({}).lean();
      const refreshedProject = await mongoose.models.ChatProject.findById(project._id).lean();
      return { conversations, messages, refreshedProject };
    });
    expect(remaining.conversations).toHaveLength(3);
    expect(remaining.messages).toHaveLength(3);
    expect(await runAsSystem(async () => mongoose.models.StoredResponse.countDocuments({}))).toBe(
      3,
    );
    expect(
      remaining.conversations.some(
        (record) =>
          record.user === target.user &&
          record.tenantId === target.tenantId &&
          record.conversationId === target.conversationId,
      ),
    ).toBe(false);
    expect(
      remaining.messages.some(
        (record) =>
          record.user === target.user &&
          record.tenantId === target.tenantId &&
          record.conversationId === target.conversationId,
      ),
    ).toBe(false);
    expect(remaining.refreshedProject).toMatchObject({
      conversationCount: 1,
      lastConversationId: 'untouched-id',
    });
  });

  it('requires an absent tenant field for tenantless cleanup', async () => {
    const methods = createMethods(mongoose);
    const base = { user: 'owner-a', conversationId: 'generated-target' };
    await runAsSystem(async () => {
      await mongoose.models.Conversation.insertMany([
        { ...base, endpoint: 'openAI', title: 'tenantless' },
        { ...base, endpoint: 'openAI', tenantId: 'tenant-a', title: 'tenant' },
      ]);
      await mongoose.models.Message.insertMany([
        { ...base, messageId: 'tenantless-message', text: 'tenantless' },
        { ...base, tenantId: 'tenant-a', messageId: 'tenant-message', text: 'tenant' },
      ]);
    });

    await methods.deleteImportedMessages({
      user: base.user,
      conversationIds: [base.conversationId],
    });
    await methods.deleteImportedConversations({
      user: base.user,
      conversationIds: [base.conversationId],
    });

    const remaining = await runAsSystem(async () => ({
      conversations: await mongoose.models.Conversation.find({}).lean(),
      messages: await mongoose.models.Message.find({}).lean(),
    }));
    expect(remaining.conversations).toHaveLength(1);
    expect(remaining.conversations[0].tenantId).toBe('tenant-a');
    expect(remaining.messages).toHaveLength(1);
    expect(remaining.messages[0].tenantId).toBe('tenant-a');
  });

  it('chunks every cleanup query while retaining its exact owner and tenant scope', async () => {
    const deleteMessages = jest.fn().mockResolvedValue(undefined);
    const findProjects = jest.fn().mockResolvedValue([]);
    const deleteConversations = jest.fn().mockResolvedValue(undefined);
    const responseScopes = createResponseScopeModel(mongoose);
    const deleteReplies = jest.fn().mockResolvedValue(undefined);
    const deleteFeedbackEvents = jest.fn().mockResolvedValue(undefined);
    const deleteFeedback = jest.fn().mockResolvedValue(undefined);
    const eraseRunText = jest.fn().mockResolvedValue(undefined);
    const cleanupMongoose = {
      connection: mongoose.connection,
      mongo: mongoose.mongo,
      model: mongoose.model.bind(mongoose),
      models: {
        Message: { deleteMany: deleteMessages },
        Conversation: { distinct: findProjects, deleteMany: deleteConversations },
        ResponseScope: responseScopes,
        ChannelReply: { deleteMany: deleteReplies },
        ChannelFeedbackEvent: { deleteMany: deleteFeedbackEvents },
        ChannelFeedback: { deleteMany: deleteFeedback },
        ChannelRun: { updateMany: eraseRunText },
        StoredResponse: {
          updateMany: jest.fn().mockResolvedValue(undefined),
          deleteMany: jest.fn().mockResolvedValue(undefined),
        },
      },
    } as unknown as typeof mongoose;
    const methods = createConversationImportMethods(cleanupMongoose);
    const conversationIds = Array.from(
      { length: CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE * 2 + 1 },
      (_, index) => `generated-${index}`,
    );
    const scope = { user: 'owner-a', tenantId: 'tenant-a', conversationIds };

    await methods.deleteImportedMessages(scope);
    await methods.deleteImportedConversations(scope);
    expect(await responseScopes.countDocuments({ closed: true })).toBe(conversationIds.length);

    for (const [cleanupMock, ownerField, conversationField] of [
      [deleteReplies, 'principalId', 'conversationId'],
      [deleteFeedbackEvents, 'mapping.principalId', 'mapping.conversationId'],
      [deleteFeedback, 'mapping.principalId', 'mapping.conversationId'],
    ] as const) {
      expect(cleanupMock).toHaveBeenCalledTimes(3);
      const filters = cleanupMock.mock.calls.map((call) => call[0]);
      expect(filters.flatMap((filter) => filter[conversationField].$in)).toEqual(conversationIds);
      expect(filters.every((filter) => filter[ownerField] === scope.user)).toBe(true);
      expect(filters.every((filter) => filter.tenantId === scope.tenantId)).toBe(true);
      expect(
        filters.every(
          (filter) =>
            filter[conversationField].$in.length <= CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE,
        ),
      ).toBe(true);
    }

    // Two writes for each chunk: the runs that still work, then the ones that ended.
    const runFilters = eraseRunText.mock.calls.map(([filter]) => filter);
    expect(runFilters).toHaveLength(6);
    for (const filters of [0, 1].map((write) => runFilters.filter((_, i) => i % 2 === write))) {
      const chunks = filters.map((filter) => filter['execution.conversationId'].$in);
      expect(chunks.flat()).toEqual(conversationIds);
      expect(chunks.every((ids) => ids.length <= CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE)).toBe(
        true,
      );
      expect(filters.every((filter) => filter['principal.userId'] === scope.user)).toBe(true);
      expect(filters.every((filter) => filter.tenantId === scope.tenantId)).toBe(true);
    }

    for (const cleanupMock of [deleteMessages, findProjects, deleteConversations]) {
      expect(cleanupMock).toHaveBeenCalledTimes(3);
      const filters = cleanupMock.mock.calls.map((call) => call.at(-1));
      expect(filters.flatMap((filter) => filter.conversationId.$in)).toEqual(conversationIds);
      expect(filters.every((filter) => filter.user === scope.user)).toBe(true);
      expect(filters.every((filter) => filter.tenantId === scope.tenantId)).toBe(true);
      expect(
        filters.every(
          (filter) => filter.conversationId.$in.length <= CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE,
        ),
      ).toBe(true);
    }
  });
});
