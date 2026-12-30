import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  FileContext,
  ResourceType,
  PrincipalType,
  PermissionBits,
  MAX_CHAT_PROJECT_FILES,
  MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH,
} from 'librechat-data-provider';
import type { IChatProject, IConversation, IMongoFile } from '~/types';
import {
  createChatProjectMethods,
  refreshChatProjectStatsForUser,
  updateChatProjectLastConversationForUser,
  type ChatProjectMethods,
} from './chatProject';
import { tenantStorage } from '~/config/tenantContext';
import { projectFileRefs } from '~/utils/projectFiles';
import { hideClashingFields } from './test-helpers';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let ChatProject: mongoose.Model<IChatProject>;
let Conversation: mongoose.Model<IConversation>;
let File: mongoose.Model<IMongoFile>;
let methods: ChatProjectMethods;
let modelsToCleanup: string[] = [];

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  const mongoUri = mongoServer.getUri();

  const models = createModels(mongoose);
  modelsToCleanup = Object.keys(models);
  Object.assign(mongoose.models, models);

  ChatProject = mongoose.models.ChatProject as mongoose.Model<IChatProject>;
  Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  methods = createChatProjectMethods(mongoose);

  await mongoose.connect(mongoUri, { autoIndex: false, autoCreate: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();

  for (const modelName of modelsToCleanup) {
    if (mongoose.models[modelName]) {
      delete mongoose.models[modelName];
    }
  }
});

afterEach(async () => {
  await ChatProject.deleteMany({});
  await Conversation.deleteMany({});
  await File.deleteMany({});
});

async function createConversation(user: string, conversationId: string, title: string) {
  return await Conversation.create({
    conversationId,
    title,
    user,
    endpoint: 'openAI',
  });
}

describe('ChatProject methods', () => {
  const user = 'user-1';
  const otherUser = 'user-2';

  it('creates, reads, updates, and lists private projects', async () => {
    const project = await methods.createChatProject(user, {
      name: 'Customer Alpha',
      description: 'Support work',
    });

    expect(project.name).toBe('Customer Alpha');
    expect(project.conversationCount).toBe(0);

    const readProject = await methods.getOwnedChatProject(user, project._id!.toString());
    expect(readProject?.description).toBe('Support work');

    const updatedProject = await methods.updateChatProject(user, project._id!.toString(), {
      name: 'Customer Alpha Updated',
    });
    expect(updatedProject?.name).toBe('Customer Alpha Updated');

    const list = await methods.listChatProjects(user, { sortBy: 'name', sortDirection: 'asc' });
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0].name).toBe('Customer Alpha Updated');
  });

  it('filters projects by name or description search', async () => {
    await methods.createChatProject(user, {
      name: 'Customer Alpha',
      description: 'Support work',
    });
    await methods.createChatProject(user, {
      name: 'Internal Tools',
      description: 'Overflow menu test',
    });

    const byName = await methods.listChatProjects(user, { search: 'alpha' });
    expect(byName.projects.map((project) => project.name)).toEqual(['Customer Alpha']);

    const byDescription = await methods.listChatProjects(user, { search: 'overflow' });
    expect(byDescription.projects.map((project) => project.name)).toEqual(['Internal Tools']);

    const noMatch = await methods.listChatProjects(user, { search: 'zzzz' });
    expect(noMatch.projects).toHaveLength(0);
  });

  it('paginates projects deterministically when latest activity is null', async () => {
    const staleProject = await methods.createChatProject(user, { name: 'Stale' });
    await methods.createChatProject(user, { name: 'Quiet A' });
    await methods.createChatProject(user, { name: 'Quiet B' });
    const recentProject = await methods.createChatProject(user, { name: 'Recent' });

    await ChatProject.updateOne(
      { _id: staleProject._id },
      { $set: { lastConversationAt: new Date('2026-01-01T00:00:00.000Z') } },
    );
    await ChatProject.updateOne(
      { _id: recentProject._id },
      { $set: { lastConversationAt: new Date('2026-02-01T00:00:00.000Z') } },
    );

    const firstPage = await methods.listChatProjects(user, {
      sortBy: 'lastConversationAt',
      sortDirection: 'desc',
      limit: 3,
    });
    const secondPage = await methods.listChatProjects(user, {
      sortBy: 'lastConversationAt',
      sortDirection: 'desc',
      limit: 3,
      cursor: firstPage.nextCursor,
    });
    const names = [...firstPage.projects, ...secondPage.projects].map((project) => project.name);

    expect(firstPage.projects[0].name).toBe('Recent');
    expect(firstPage.projects[1].name).toBe('Stale');
    expect(firstPage.nextCursor).toBeTruthy();
    expect(secondPage.projects.every((project) => project.lastConversationAt == null)).toBe(true);
    expect(names).toEqual(expect.arrayContaining(['Recent', 'Stale', 'Quiet A', 'Quiet B']));
    expect(new Set(names).size).toBe(4);

    const invalidCursor = Buffer.from(
      JSON.stringify({ primary: 'not-a-date', id: recentProject._id!.toString() }),
    ).toString('base64');
    const invalidCursorPage = await methods.listChatProjects(user, {
      sortBy: 'lastConversationAt',
      sortDirection: 'desc',
      limit: 1,
      cursor: invalidCursor,
    });

    expect(invalidCursorPage.projects[0].name).toBe('Recent');
  });

  it('paginates chat-less projects when a page ends on the last dated project', async () => {
    const staleProject = await methods.createChatProject(user, { name: 'Stale' });
    await methods.createChatProject(user, { name: 'Quiet A' });
    await methods.createChatProject(user, { name: 'Quiet B' });
    const recentProject = await methods.createChatProject(user, { name: 'Recent' });

    await ChatProject.updateOne(
      { _id: staleProject._id },
      { $set: { lastConversationAt: new Date('2026-01-01T00:00:00.000Z') } },
    );
    await ChatProject.updateOne(
      { _id: recentProject._id },
      { $set: { lastConversationAt: new Date('2026-02-01T00:00:00.000Z') } },
    );

    // limit equals the number of dated projects, so the cursor lands on a dated
    // project; the null (chat-less) projects must still appear on the next page.
    const firstPage = await methods.listChatProjects(user, {
      sortBy: 'lastConversationAt',
      sortDirection: 'desc',
      limit: 2,
    });
    const secondPage = await methods.listChatProjects(user, {
      sortBy: 'lastConversationAt',
      sortDirection: 'desc',
      limit: 2,
      cursor: firstPage.nextCursor,
    });

    expect(firstPage.projects.map((project) => project.name)).toEqual(['Recent', 'Stale']);
    expect(firstPage.nextCursor).toBeTruthy();
    expect(secondPage.projects.map((project) => project.name).sort()).toEqual([
      'Quiet A',
      'Quiet B',
    ]);
    expect(secondPage.projects.every((project) => project.lastConversationAt == null)).toBe(true);
  });

  it('assigns many conversations to one project and updates stats', async () => {
    const project = await methods.createChatProject(user, { name: 'Customer Alpha' });
    await createConversation(user, 'convo-1', 'First');
    await createConversation(user, 'convo-2', 'Second');

    await methods.assignConversationToProject(user, 'convo-1', project._id!.toString());
    await methods.assignConversationToProject(user, 'convo-2', project._id!.toString());

    const conversations = await Conversation.find({
      user,
      chatProjectId: project._id!.toString(),
    }).lean<IConversation[]>();
    const refreshedProject = await methods.getOwnedChatProject(user, project._id!.toString());

    expect(conversations).toHaveLength(2);
    expect(refreshedProject?.conversationCount).toBe(2);
    expect(refreshedProject?.lastConversationId).toBeDefined();
  });

  it('excludes retention-hidden conversations from project stats', async () => {
    const project = await methods.createChatProject(user, { name: 'Visible Stats' });
    const chatProjectId = project._id!.toString();
    const visibleDate = new Date('2026-01-01T00:00:00.000Z');
    const hiddenDate = new Date('2026-02-01T00:00:00.000Z');

    await Conversation.collection.insertMany([
      {
        conversationId: 'visible-convo',
        title: 'Visible',
        user,
        endpoint: 'openAI',
        chatProjectId,
        isTemporary: false,
        expiredAt: null,
        createdAt: visibleDate,
        updatedAt: visibleDate,
      },
      {
        conversationId: 'temporary-convo',
        title: 'Temporary',
        user,
        endpoint: 'openAI',
        chatProjectId,
        isTemporary: true,
        expiredAt: new Date('2027-03-01T00:00:00.000Z'),
        createdAt: hiddenDate,
        updatedAt: hiddenDate,
      },
      {
        conversationId: 'expired-convo',
        title: 'Expired',
        user,
        endpoint: 'openAI',
        chatProjectId,
        isTemporary: false,
        expiredAt: new Date('2025-12-01T00:00:00.000Z'),
        createdAt: hiddenDate,
        updatedAt: hiddenDate,
      },
    ]);

    const refreshedProject = await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);

    expect(refreshedProject?.conversationCount).toBe(1);
    expect(refreshedProject?.lastConversationId).toBe('visible-convo');
    expect(refreshedProject?.lastConversationAt?.toISOString()).toBe(visibleDate.toISOString());
  });

  it('uses only visible chats in the tenant for the latest tie and expiry watermark', async () => {
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      const project = await methods.createChatProject(user, { name: 'Scoped stats' });
      const chatProjectId = project._id!.toString();
      const updatedAt = new Date();
      const expiry = new Date(updatedAt.getTime() + 120_000);
      const base = { user, chatProjectId, tenantId: 'tenant-a', updatedAt };
      const hidden = {
        ...base,
        isTemporary: false,
        expiredAt: new Date(updatedAt.getTime() + 60_000),
        updatedAt: new Date(updatedAt.getTime() + 1000),
      };
      await Conversation.collection.insertMany([
        { ...base, conversationId: 'expiring', isTemporary: false, expiredAt: expiry },
        { ...base, conversationId: 'legacy' },
        { ...hidden, conversationId: 'archived', isArchived: true },
        { ...hidden, conversationId: 'child', subagentThread: { parentConversationId: 'legacy' } },
        { ...hidden, conversationId: 'foreign', tenantId: 'tenant-b' },
        { ...hidden, conversationId: 'other-owner', user: otherUser },
        { ...hidden, conversationId: 'missing-flag', isTemporary: null },
      ]);

      const refreshed = await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);
      expect(refreshed).toMatchObject({
        conversationCount: 2,
        lastConversationId: 'legacy',
        lastConversationAt: updatedAt,
      });
      expect(refreshed).not.toHaveProperty('nextConversationExpiryAt');
      const stored = await ChatProject.findById(chatProjectId)
        .select('+nextConversationExpiryAt')
        .lean();
      expect(stored?.nextConversationExpiryAt).toEqual(expiry);
    });
  });

  it('falls back to legacy creation time and clears the stats when the last chat disappears', async () => {
    const project = await methods.createChatProject(user, { name: 'Legacy chat' });
    const chatProjectId = project._id!.toString();
    const createdAt = new Date();
    await Conversation.collection.insertOne({
      user,
      chatProjectId,
      conversationId: 'legacy',
      createdAt,
    });

    await expect(
      refreshChatProjectStatsForUser(mongoose, user, chatProjectId),
    ).resolves.toMatchObject({
      conversationCount: 1,
      lastConversationId: 'legacy',
      lastConversationAt: createdAt,
    });

    await Conversation.deleteOne({ user, chatProjectId });
    await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);
    const stored = await ChatProject.findById(chatProjectId)
      .select('+nextConversationExpiryAt')
      .lean();
    expect(stored).toMatchObject({
      conversationCount: 0,
      lastConversationId: null,
      lastConversationAt: null,
      nextConversationExpiryAt: null,
    });
  });

  it('retries instead of overwriting a newer concurrent stats update', async () => {
    const project = await methods.createChatProject(user, { name: 'Concurrent Stats' });
    const chatProjectId = project._id!.toString();
    const initialDate = new Date('2026-01-01T00:00:00.000Z');
    const newerDate = new Date('2026-02-01T00:00:00.000Z');

    await Conversation.collection.insertOne({
      conversationId: 'initial-convo',
      title: 'Initial',
      user,
      endpoint: 'openAI',
      chatProjectId,
      createdAt: initialDate,
      updatedAt: initialDate,
    });
    await ChatProject.findByIdAndUpdate(project._id, {
      conversationCount: 1,
      lastConversationAt: initialDate,
      lastConversationId: 'initial-convo',
    });

    const findOneAndUpdate = ChatProject.findOneAndUpdate.bind(ChatProject);
    const updateSpy = jest
      .spyOn(ChatProject, 'findOneAndUpdate')
      .mockImplementationOnce((filter, update, options) => {
        const query = findOneAndUpdate(filter, update, options);
        const exec = query.exec.bind(query);
        jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
          await Conversation.collection.insertOne({
            conversationId: 'newer-convo',
            title: 'Newer',
            user,
            endpoint: 'openAI',
            chatProjectId,
            createdAt: newerDate,
            updatedAt: newerDate,
          });
          await ChatProject.updateOne(
            { _id: project._id },
            {
              conversationCount: 2,
              lastConversationAt: newerDate,
              lastConversationId: 'newer-convo',
            },
          );
          return await exec();
        });
        return query;
      });

    try {
      const refreshed = await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);

      expect(refreshed?.conversationCount).toBe(2);
      expect(refreshed?.lastConversationId).toBe('newer-convo');
      expect(refreshed?.lastConversationAt?.toISOString()).toBe(newerDate.toISOString());
      expect(updateSpy).toHaveBeenCalledTimes(2);
    } finally {
      updateSpy.mockRestore();
    }

    const persisted = await ChatProject.findById(project._id).lean<IChatProject>();
    expect(persisted?.conversationCount).toBe(2);
    expect(persisted?.lastConversationId).toBe('newer-convo');
    expect(persisted?.lastConversationAt?.toISOString()).toBe(newerDate.toISOString());
  });

  it('keeps reconciling after the first three optimistic attempts lose the race', async () => {
    const project = await methods.createChatProject(user, { name: 'Exhausted Then Succeeds' });
    const chatProjectId = project._id!.toString();
    await ChatProject.findByIdAndUpdate(project._id, {
      conversationCount: 4,
      lastConversationId: 'stale-convo',
    });

    let casAttempts = 0;
    const findOneAndUpdate = ChatProject.findOneAndUpdate.bind(ChatProject);
    const updateSpy = jest
      .spyOn(ChatProject, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) => {
        const query = findOneAndUpdate(filter, update, options);
        const exec = query.exec.bind(query);
        jest.spyOn(query, 'exec').mockImplementation(async () => {
          casAttempts += 1;
          if (casAttempts <= 3) {
            await ChatProject.updateOne(
              { _id: project._id },
              {
                lastConversationAt: new Date(`2026-03-0${casAttempts}T00:00:00.000Z`),
                lastConversationId: `concurrent-${casAttempts}`,
              },
            );
          }
          return await exec();
        });
        return query;
      });

    try {
      const refreshed = await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);
      expect(refreshed?.conversationCount).toBe(0);
      expect(refreshed?.lastConversationId).toBeNull();
      expect(casAttempts).toBeGreaterThan(3);
    } finally {
      updateSpy.mockRestore();
    }

    const persisted = await ChatProject.findById(project._id).lean<IChatProject>();
    expect(persisted?.conversationCount).toBe(0);
    expect(persisted?.lastConversationId).toBeNull();
  });

  it('throws instead of returning stale stats when every optimistic write loses', async () => {
    const project = await methods.createChatProject(user, { name: 'Never Settles' });
    const chatProjectId = project._id!.toString();
    await ChatProject.findByIdAndUpdate(project._id, {
      conversationCount: 4,
      lastConversationId: 'stale-convo',
    });

    const updateSpy = jest.spyOn(ChatProject, 'findOneAndUpdate').mockImplementation(
      () =>
        ({
          lean: async () => null,
        }) as unknown as ReturnType<typeof ChatProject.findOneAndUpdate>,
    );

    try {
      await expect(refreshChatProjectStatsForUser(mongoose, user, chatProjectId)).rejects.toThrow(
        /refresh chat project stats/i,
      );
    } finally {
      updateSpy.mockRestore();
    }

    const persisted = await ChatProject.findById(project._id).lean<IChatProject>();
    expect(persisted?.conversationCount).toBe(4);
    expect(persisted?.lastConversationId).toBe('stale-convo');
  });

  it('does not increment again when a refresh already counted the new conversation', async () => {
    const project = await methods.createChatProject(user, { name: 'Pending Increment' });
    const chatProjectId = project._id!.toString();
    const createdAt = new Date('2026-04-01T00:00:00.000Z');
    await Conversation.create({
      conversationId: 'new-convo',
      title: 'New',
      user,
      endpoint: 'openAI',
      chatProjectId,
      createdAt,
      updatedAt: createdAt,
    });

    const refreshed = await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);
    expect(refreshed?.conversationCount).toBe(1);
    expect(refreshed?.lastConversationId).toBe('new-convo');

    await updateChatProjectLastConversationForUser(
      mongoose,
      user,
      chatProjectId,
      {
        conversationId: 'new-convo',
        createdAt,
        updatedAt: createdAt,
      },
      true,
    );

    const persisted = await ChatProject.findById(project._id).lean<IChatProject>();
    expect(persisted?.conversationCount).toBe(1);
    expect(persisted?.lastConversationId).toBe('new-convo');
  });

  it.each([false, true])(
    'keeps newer project activity when an older update arrives last (increment: %s)',
    async (incrementCount) => {
      const project = await methods.createChatProject(user, { name: 'Concurrent Replies' });
      const chatProjectId = project._id!.toString();
      const olderAt = new Date('2026-04-01T00:00:00.000Z');
      const newerAt = new Date('2026-04-02T00:00:00.000Z');
      await Conversation.create([
        {
          user,
          chatProjectId,
          endpoint: 'openAI',
          conversationId: 'older-reply',
          createdAt: olderAt,
          updatedAt: olderAt,
        },
        {
          user,
          chatProjectId,
          endpoint: 'openAI',
          conversationId: 'newer-reply',
          createdAt: newerAt,
          updatedAt: newerAt,
        },
      ]);
      await refreshChatProjectStatsForUser(mongoose, user, chatProjectId);

      await updateChatProjectLastConversationForUser(
        mongoose,
        user,
        chatProjectId,
        { conversationId: 'older-reply', createdAt: olderAt, updatedAt: olderAt },
        incrementCount,
      );

      const persisted = await methods.getOwnedChatProject(user, chatProjectId);
      expect(persisted?.lastConversationId).toBe('newer-reply');
      expect(persisted?.lastConversationAt).toEqual(newerAt);
      expect(persisted?.conversationCount).toBe(2);
    },
  );

  it('enforces one project per chat when moving conversations', async () => {
    const firstProject = await methods.createChatProject(user, { name: 'First' });
    const secondProject = await methods.createChatProject(user, { name: 'Second' });
    await createConversation(user, 'convo-1', 'First');

    await methods.assignConversationToProject(user, 'convo-1', firstProject._id!.toString());
    await methods.assignConversationToProject(user, 'convo-1', secondProject._id!.toString());

    const movedConversation = await Conversation.findOne({
      user,
      conversationId: 'convo-1',
    }).lean<IConversation>();
    const refreshedFirst = await methods.getOwnedChatProject(user, firstProject._id!.toString());
    const refreshedSecond = await methods.getOwnedChatProject(user, secondProject._id!.toString());

    expect(movedConversation?.chatProjectId).toBe(secondProject._id!.toString());
    expect(refreshedFirst?.conversationCount).toBe(0);
    expect(refreshedSecond?.conversationCount).toBe(1);
  });

  it('deleting a project unassigns chats instead of deleting them', async () => {
    const project = await methods.createChatProject(user, { name: 'Delete me' });
    await createConversation(user, 'convo-1', 'First');
    await methods.assignConversationToProject(user, 'convo-1', project._id!.toString());

    const result = await methods.deleteChatProject(user, project._id!.toString());
    const conversation = await Conversation.findOne({
      user,
      conversationId: 'convo-1',
    }).lean<IConversation>();

    expect(result.deletedCount).toBe(1);
    expect(result.modifiedCount).toBe(1);
    expect(conversation).not.toBeNull();
    expect(conversation?.chatProjectId).toBeUndefined();
  });

  it('unassigns chats before deleting and keeps the project when the unassign fails', async () => {
    const project = await methods.createChatProject(user, { name: 'Ordered' });
    await createConversation(user, 'convo-order', 'First');
    await methods.assignConversationToProject(user, 'convo-order', project._id!.toString());
    const spy = jest.spyOn(Conversation, 'updateMany').mockRejectedValueOnce(new Error('boom'));

    await expect(methods.deleteChatProject(user, project._id!.toString())).rejects.toThrow('boom');
    spy.mockRestore();

    expect(await ChatProject.countDocuments({ _id: project._id })).toBe(1);
    const conversation = await Conversation.findOne({ conversationId: 'convo-order' }).lean();
    expect(conversation?.chatProjectId).toBe(project._id!.toString());
  });

  it('isolates projects and assignments by user', async () => {
    const project = await methods.createChatProject(user, { name: 'Mine' });
    await createConversation(otherUser, 'convo-1', 'Theirs');

    const otherRead = await methods.getOwnedChatProject(otherUser, project._id!.toString());
    const assignment = await methods.assignConversationToProject(
      user,
      'convo-1',
      project._id!.toString(),
    );
    const deleteResult = await methods.deleteChatProject(otherUser, project._id!.toString());

    expect(otherRead).toBeNull();
    expect(assignment).toBeNull();
    expect(deleteResult.deletedCount).toBe(0);
  });
});

describe('a shared project that goes away', () => {
  const id = () => new mongoose.Types.ObjectId().toString();
  const [owner, member, third] = [id(), id(), id()];
  const grants = () => mongoose.models.AclEntry.find({}).lean();

  async function shared(name: string) {
    const projectId = String((await methods.createChatProject(owner, { name }))._id);
    await mongoose.models.AclEntry.create({
      principalType: PrincipalType.USER,
      principalModel: 'User',
      principalId: new mongoose.Types.ObjectId(member),
      resourceType: ResourceType.PROJECT,
      resourceId: new mongoose.Types.ObjectId(projectId),
      permBits: PermissionBits.VIEW,
    });
    return projectId;
  }
  async function file(user: string, conversationId: string, projectId: string) {
    await createConversation(user, conversationId, conversationId);
    await Conversation.updateOne({ conversationId }, { chatProjectId: projectId });
  }
  const pointerOf = async (conversationId: string) =>
    (await Conversation.findOne({ conversationId }).lean<IConversation>())?.chatProjectId;

  afterEach(() => mongoose.models.AclEntry.deleteMany({}));

  it('takes its grants and lets go of the chats of every member, uncounted', async () => {
    const [gone, kept] = [await shared('Gone'), await shared('Kept')];
    await file(owner, 'own', gone);
    await file(member, 'theirs', gone);
    await file(member, 'other', kept);
    const before = await Conversation.findOne({ conversationId: 'theirs' }).lean<IConversation>();

    expect(await methods.deleteChatProject(owner, gone)).toEqual({
      deletedCount: 1,
      modifiedCount: 1,
    });

    expect(await pointerOf('own')).toBeUndefined();
    const after = await Conversation.findOne({ conversationId: 'theirs' }).lean<IConversation>();
    expect(after?.chatProjectId).toBeUndefined();
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    expect(await pointerOf('other')).toBe(kept);
    expect((await grants()).map((grant) => String(grant.resourceId))).toEqual([kept]);
  });

  it('does nothing for somebody who does not own it', async () => {
    const projectId = await shared('Mine');
    await file(member, 'theirs', projectId);
    expect((await methods.deleteChatProject(member, projectId)).deletedCount).toBe(0);
    expect(await pointerOf('theirs')).toBe(projectId);
    expect(await grants()).toHaveLength(1);
  });

  it('ends access first and finishes when repeated after a failure', async () => {
    const projectId = await shared('Halfway');
    await file(member, 'theirs', projectId);
    const spy = jest.spyOn(Conversation, 'updateMany').mockRejectedValueOnce(new Error('boom'));
    await expect(methods.deleteChatProject(owner, projectId)).rejects.toThrow('boom');
    spy.mockRestore();
    expect(await grants()).toEqual([]);

    expect((await methods.deleteChatProject(owner, projectId)).deletedCount).toBe(1);
    expect(await pointerOf('theirs')).toBeUndefined();
  });

  it('clears a share and a chat that landed while it was being deleted', async () => {
    const projectId = await shared('Busy');
    const deleteMany = ChatProject.deleteMany.bind(ChatProject);
    const spy = jest.spyOn(ChatProject, 'deleteMany').mockImplementationOnce(((
      ...args: Parameters<typeof deleteMany>
    ) =>
      file(member, 'late', projectId)
        .then(() =>
          mongoose.models.AclEntry.create({
            principalType: PrincipalType.PUBLIC,
            resourceType: ResourceType.PROJECT,
            resourceId: new mongoose.Types.ObjectId(projectId),
            permBits: PermissionBits.VIEW,
          }),
        )
        .then(() => deleteMany(...args))) as never);
    expect((await methods.deleteChatProject(owner, projectId)).deletedCount).toBe(1);
    spy.mockRestore();
    expect(await pointerOf('late')).toBeUndefined();
    expect(await grants()).toEqual([]);
  });

  it('goes the same way with the account of its owner, every project at once', async () => {
    const [first, second] = [await shared('First'), await shared('Second')];
    const foreign = String((await methods.createChatProject(third, { name: 'Foreign' }))._id);
    await file(member, 'one', first);
    await file(member, 'two', second);
    await file(member, 'three', foreign);

    expect(await methods.deleteUserChatProjects(owner)).toBe(2);

    expect(await pointerOf('one')).toBeUndefined();
    expect(await pointerOf('two')).toBeUndefined();
    expect(await pointerOf('three')).toBe(foreign);
    expect(await grants()).toEqual([]);
    expect(await methods.deleteUserChatProjects(owner)).toBe(0);
  });

  it('names who has chats in it', async () => {
    const projectId = await shared('Team');
    await file(owner, 'own', projectId);
    await file(member, 'theirs', projectId);
    await file(member, 'theirs-too', projectId);
    expect((await methods.getChatProjectUsers(projectId)).sort()).toEqual([owner, member].sort());
  });

  describe('chats that stayed behind in a lost project', () => {
    beforeEach(() =>
      mongoose.models.User.create({
        _id: member,
        email: 'member@test.dev',
        provider: 'local',
        role: 'USER',
      }),
    );
    afterEach(() => mongoose.models.User.deleteMany({}));

    it('lets go of those, and only those', async () => {
      const own = String((await methods.createChatProject(member, { name: 'Own' }))._id);
      const open = await shared('Open');
      const lost = String((await methods.createChatProject(owner, { name: 'Lost' }))._id);
      const gone = new mongoose.Types.ObjectId().toString();
      for (const [id, projectId] of Object.entries({ own, open, lost, gone })) {
        await file(member, id, projectId);
      }
      await file(owner, 'owners', lost);
      const before = await Conversation.findOne({ conversationId: 'lost' }).lean<IConversation>();

      expect(await methods.releaseLostChats(member)).toBe(2);

      expect(await pointerOf('own')).toBe(own);
      expect(await pointerOf('open')).toBe(open);
      expect(await pointerOf('lost')).toBeUndefined();
      expect(await pointerOf('gone')).toBeUndefined();
      expect(await pointerOf('owners')).toBe(lost);
      const after = await Conversation.findOne({ conversationId: 'lost' }).lean<IConversation>();
      expect(after?.updatedAt).toEqual(before?.updatedAt);
      expect(await methods.releaseLostChats(member)).toBe(0);
    });

    it('checks nothing when every project is known to be open', async () => {
      const projectId = await shared('Open');
      await file(member, 'theirs', projectId);
      const find = jest.spyOn(ChatProject, 'find');
      expect(await methods.releaseLostChats(member, { open: [projectId] })).toBe(0);
      expect(find).not.toHaveBeenCalled();
      find.mockRestore();
    });

    it('lets go of one project when it is named, and only once it is lost', async () => {
      const [projectId, other] = [await shared('Team'), new mongoose.Types.ObjectId().toString()];
      await file(member, 'theirs', projectId);
      await file(member, 'other', other);
      expect(await methods.releaseLostChats(member, { projectId })).toBe(0);

      await mongoose.models.AclEntry.deleteMany({});
      expect(await methods.releaseLostChats(member, { projectId })).toBe(1);
      expect(await pointerOf('theirs')).toBeUndefined();
      expect(await pointerOf('other')).toBe(other);
    });

    it('moves nothing when the check fails', async () => {
      await file(member, 'lost', new mongoose.Types.ObjectId().toString());
      const find = jest.spyOn(ChatProject, 'find').mockImplementationOnce(() => {
        throw new Error('down');
      });
      await expect(methods.releaseLostChats(member)).rejects.toThrow('down');
      find.mockRestore();
      expect(await pointerOf('lost')).toBeDefined();
    });
  });
});

describe('persistent Project context', () => {
  const owner = new mongoose.Types.ObjectId().toString();
  const otherOwner = new mongoose.Types.ObjectId().toString();

  async function createReference(fileId: string, overrides: Partial<IMongoFile> = {}) {
    return File.create({
      user: owner,
      file_id: fileId,
      filename: `${fileId}.pdf`,
      filepath: `/uploads/${fileId}.pdf`,
      type: 'application/pdf',
      bytes: 100,
      embedded: true,
      context: FileContext.message_attachment,
      ...overrides,
    });
  }

  it('persists instructions independently of description and advances semantic revisions', async () => {
    const project = await methods.createChatProject(owner, {
      name: 'Documentation',
      description: 'Human-facing summary',
      instructions: 'Use concise technical English.',
    });
    const id = project._id!.toString();
    await methods.updateChatProject(owner, id, { description: 'Renamed summary' });
    const metadataOnly = await methods.getOwnedChatProject(owner, id);
    expect(metadataOnly?.instructions).toBe('Use concise technical English.');
    expect(metadataOnly?.contextRevision).toBe(project.contextRevision);
    const updated = await methods.updateChatProject(owner, id, {
      instructions: 'Do not describe experimental features as stable.',
    });
    expect(updated?.contextRevision).toBe((project.contextRevision ?? 0) + 1);
    expect(updated?.description).toBe('Renamed summary');
    expect((await methods.getOwnedChatProject(owner, id))?.instructions).toBe(
      updated?.instructions,
    );
    const unchanged = await methods.updateChatProject(owner, id, {
      name: 'Documentation workspace',
      instructions: updated?.instructions,
    });
    expect(unchanged?.contextRevision).toBe(updated?.contextRevision);
    const listed = (await methods.listChatProjects(owner)).projects[0];
    expect(listed.hasInstructions).toBe(true);
    expect(listed).not.toHaveProperty('instructions');
    expect(listed).not.toHaveProperty('file_ids');
    await methods.updateChatProject(owner, id, { instructions: '' });
    expect((await methods.listChatProjects(owner)).projects[0].hasInstructions).toBe(false);
  });

  it('remembers who last changed the instructions, and only them', async () => {
    const project = await methods.createChatProject(owner, { name: 'Guide' });
    const id = String(project._id);
    const editor = new mongoose.Types.ObjectId().toString();
    const edited = await methods.updateChatProject(owner, id, { instructions: 'New', editor });
    expect(edited?.instructionsBy?.toString()).toBe(editor);
    expect(edited?.instructionsAt).toBeInstanceOf(Date);

    const renamed = await methods.updateChatProject(owner, id, { name: 'Renamed', editor: owner });
    expect(renamed?.instructionsBy?.toString()).toBe(editor);
    expect(renamed?.instructionsAt).toEqual(edited?.instructionsAt);
  });

  it('preserves newer instructions and revisions when a metadata fallback follows a lost conditional update', async () => {
    const project = await methods.createChatProject(owner, {
      name: 'Original metadata',
      instructions: 'Guidance A',
    });
    const id = project._id!.toString();

    let signalConditionalMiss!: () => void;
    const conditionalMiss = new Promise<void>((resolve) => {
      signalConditionalMiss = resolve;
    });
    let releaseFallback!: () => void;
    const fallbackRelease = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });

    const findOneAndUpdate = ChatProject.findOneAndUpdate.bind(ChatProject);
    const updateSpy = jest
      .spyOn(ChatProject, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) => {
        const query = findOneAndUpdate(filter, update, options);
        const queryFilter = query.getFilter();
        if (
          queryFilter._id?.toString() !== id ||
          queryFilter.user !== owner ||
          queryFilter.instructions == null
        ) {
          return query;
        }

        const exec = query.exec.bind(query);
        jest.spyOn(query, 'exec').mockImplementation(async () => {
          const result = await exec();
          if (!result) {
            signalConditionalMiss();
            await fallbackRelease;
          }
          return result;
        });
        return query;
      });

    let staleUpdate: Promise<IChatProject | null> | undefined;
    try {
      staleUpdate = methods.updateChatProject(owner, id, {
        name: 'Metadata winner',
        instructions: 'Guidance A',
      });
      await Promise.race([
        conditionalMiss,
        staleUpdate.then(() => {
          throw new Error('The unchanged instruction update did not reach its metadata fallback');
        }),
      ]);

      const concurrentWrite = await methods.updateChatProject(owner, id, {
        instructions: 'Guidance B',
      });
      expect(concurrentWrite?.instructions).toBe('Guidance B');

      releaseFallback();
      await staleUpdate;
    } finally {
      releaseFallback();
      updateSpy.mockRestore();
      await staleUpdate?.catch(() => undefined);
    }

    const persisted = await methods.getOwnedChatProject(owner, id);
    expect(persisted).toMatchObject({
      name: 'Metadata winner',
      instructions: 'Guidance B',
      contextRevision: (project.contextRevision ?? 0) + 1,
    });
  });

  it('rejects excessive instructions without truncating or changing saved context', async () => {
    const instructions = 'x'.repeat(MAX_CHAT_PROJECT_INSTRUCTIONS_LENGTH);
    const project = await methods.createChatProject(owner, { name: 'At limit', instructions });
    await expect(
      methods.updateChatProject(owner, project._id!.toString(), {
        instructions: `${instructions}x`,
      }),
    ).rejects.toThrow('Invalid project instructions');
    const saved = await methods.getOwnedChatProject(owner, project._id!.toString());
    expect(saved?.instructions).toBe(instructions);
    expect(saved?.contextRevision).toBe(project.contextRevision);
    await expect(
      methods.createChatProject(owner, { name: 'Too long', instructions: `${instructions}x` }),
    ).rejects.toThrow('Invalid project instructions');
  });

  it('initializes legacy context fields only when their normalized content changes', async () => {
    const { insertedId } = await ChatProject.collection.insertOne({
      name: 'Legacy',
      user: owner,
      conversationCount: 0,
    });
    const id = insertedId.toString();
    expect((await methods.listChatProjects(owner)).projects[0]).toMatchObject({
      hasInstructions: false,
      fileCount: 0,
    });
    await methods.updateChatProject(owner, id, { instructions: '' });
    expect((await methods.getOwnedChatProject(owner, id))?.contextRevision ?? 0).toBe(0);
    const updated = await methods.updateChatProject(owner, id, { instructions: 'New context' });
    expect(updated).toMatchObject({ instructions: 'New context', contextRevision: 1 });
    await createReference('legacy-ref');
    const attached = await methods.addChatProjectFile(owner, id, 'legacy-ref');
    expect(attached).toMatchObject({ file_ids: ['legacy-ref'], contextRevision: 2 });
  });

  it('reuses one canonical reference across Projects and conversations without copying or deleting it', async () => {
    const first = await methods.createChatProject(owner, { name: 'First' });
    const second = await methods.createChatProject(owner, { name: 'Second' });
    const deadline = new Date(Date.now() + 3 * 86_400_000);
    const original = await createReference('shared-reference', {
      expiresAt: new Date(Date.now() + 3_600_000),
      expiredAt: deadline,
    });
    const id = first._id!.toString();
    const attached = await methods.addChatProjectFile(owner, id, original.file_id);
    await methods.addChatProjectFile(owner, second._id!.toString(), original.file_id);
    await File.updateOne(
      { _id: original._id },
      { $set: { expiresAt: new Date('2026-12-01T00:00:00.000Z'), temp_file_id: 'retry-temp' } },
    );
    const duplicate = await methods.addChatProjectFile(owner, id, original.file_id);
    expect(duplicate?.file_ids).toEqual(['shared-reference']);
    expect(duplicate?.contextRevision).toBe(attached?.contextRevision);
    for (const conversationId of ['reference-chat-one', 'reference-chat-two']) {
      await createConversation(owner, conversationId, conversationId);
      await methods.assignConversationToProject(owner, conversationId, id);
    }
    const canonical = await File.findOne({ file_id: original.file_id }).lean();
    expect(canonical?._id.toString()).toBe(original._id.toString());
    expect(canonical?.filepath).toBe(original.filepath);
    // The Project keeps the reference for as long as it lives, so the deadline waits in the mark.
    expect(canonical?.expiredAt ?? null).toBeNull();
    expect(
      (await File.findOne({ file_id: original.file_id }).select('+retentionHold').lean())
        ?.retentionHold,
    ).toEqual(deadline);
    expect(canonical).not.toHaveProperty('temp_file_id');
    expect(canonical).not.toHaveProperty('expiresAt');
    expect(await File.countDocuments({})).toBe(1);
    const detached = await methods.removeChatProjectFile(owner, id, original.file_id);
    expect(detached?.file_ids).toEqual([]);
    expect(detached?.contextRevision).toBe((attached?.contextRevision ?? 0) + 1);
    const repeated = await methods.removeChatProjectFile(owner, id, original.file_id);
    expect(repeated?.contextRevision).toBe(detached?.contextRevision);
    await methods.deleteChatProject(owner, second._id!.toString());
    expect(await File.countDocuments({ file_id: original.file_id })).toBe(1);
    expect(await Conversation.countDocuments({ user: owner })).toBe(2);
  });

  it('rejects updates based on a stale contextRevision and accepts current ones', async () => {
    const project = await methods.createChatProject(owner, { name: 'Shared', instructions: 'v1' });
    const id = project._id!.toString();
    const revision = project.contextRevision;

    const first = await methods.updateChatProject(owner, id, {
      instructions: 'v2',
      contextRevision: revision,
    });
    expect(first?.instructions).toBe('v2');
    expect(first?.contextRevision).toBe((revision ?? 0) + 1);

    await expect(
      methods.updateChatProject(owner, id, { instructions: 'v3', contextRevision: revision }),
    ).rejects.toThrow('Project revision conflict');
    await expect(
      methods.updateChatProject(owner, id, { name: 'Renamed', contextRevision: revision }),
    ).rejects.toThrow('Project revision conflict');
    expect((await methods.getOwnedChatProject(owner, id))?.instructions).toBe('v2');

    const withoutRevision = await methods.updateChatProject(owner, id, { instructions: 'v4' });
    expect(withoutRevision?.instructions).toBe('v4');

    expect(
      await methods.updateChatProject(owner, new mongoose.Types.ObjectId().toString(), {
        name: 'x',
        contextRevision: 0,
      }),
    ).toBeNull();
  });

  it('releases the temporary hold before attaching and attaches nothing when the release fails', async () => {
    const project = await methods.createChatProject(owner, { name: 'Holds' });
    const id = project._id!.toString();
    const expiresAt = new Date(Date.now() + 3_600_000);
    await createReference('held', { expiresAt });
    await createReference('held-fail', { expiresAt });

    const attached = await methods.addChatProjectFile(owner, id, 'held');
    expect(attached?.file_ids).toEqual(['held']);
    expect(await File.findOne({ file_id: 'held' }).lean()).not.toHaveProperty('expiresAt');

    const spy = jest.spyOn(File, 'updateOne').mockImplementationOnce(() => {
      throw new Error('release failed');
    });
    await expect(methods.addChatProjectFile(owner, id, 'held-fail')).rejects.toThrow(
      'release failed',
    );
    spy.mockRestore();
    expect((await methods.getOwnedChatProject(owner, id))?.file_ids).toEqual(['held']);
    expect((await File.findOne({ file_id: 'held-fail' }).lean())?.expiresAt).toEqual(expiresAt);
  });

  it('attaches nothing when the file is deleted while the attach is in flight', async () => {
    const project = await methods.createChatProject(owner, { name: 'Racing' });
    const id = project._id!.toString();
    await createReference('gone-before-release');
    await createReference('gone-before-attach');

    const release = File.updateOne.bind(File);
    const releaseSpy = jest.spyOn(File, 'updateOne').mockImplementationOnce(((
      ...args: Parameters<typeof File.updateOne>
    ) => {
      return File.deleteOne({ file_id: 'gone-before-release' }).then(() => release(...args));
    }) as unknown as typeof File.updateOne);
    await expect(methods.addChatProjectFile(owner, id, 'gone-before-release')).rejects.toThrow(
      'Project file unavailable',
    );
    releaseSpy.mockRestore();

    const attach = ChatProject.findOneAndUpdate.bind(ChatProject);
    const attachSpy = jest.spyOn(ChatProject, 'findOneAndUpdate').mockImplementationOnce(((
      ...args: Parameters<typeof ChatProject.findOneAndUpdate>
    ) => {
      const query = attach(...args);
      const exec = query.exec.bind(query);
      query.exec = () => File.deleteOne({ file_id: 'gone-before-attach' }).then(() => exec());
      return query;
    }) as unknown as typeof ChatProject.findOneAndUpdate);
    await expect(methods.addChatProjectFile(owner, id, 'gone-before-attach')).rejects.toThrow(
      'Project file unavailable',
    );
    attachSpy.mockRestore();

    expect((await methods.getOwnedChatProject(owner, id))?.file_ids).toEqual([]);
  });

  it('accepts a retained search destination without claiming its vectors exist', async () => {
    const project = await methods.createChatProject(owner, { name: 'Repairable' });
    await createReference('repairable', {
      embedded: false,
      metadata: { searchDestination: true },
    });
    const attached = await methods.addChatProjectFile(owner, project._id!.toString(), 'repairable');
    expect(attached?.file_ids).toEqual(['repairable']);
    expect((await File.findOne({ file_id: 'repairable' }).lean())?.embedded).toBe(false);
    await createReference('foreign-repair', {
      user: new mongoose.Types.ObjectId(otherOwner),
      embedded: false,
      metadata: { searchDestination: true },
    });
    await expect(
      methods.addChatProjectFile(owner, project._id!.toString(), 'foreign-repair'),
    ).rejects.toThrow('Project file unavailable');
  });

  it('rejects unauthorized, agent-scoped, unindexed, missing and expired references', async () => {
    const project = await methods.createChatProject(owner, { name: 'Private' });
    const id = project._id!.toString();
    await createReference('foreign', { user: new mongoose.Types.ObjectId(otherOwner) });
    await createReference('agent-index', { context: FileContext.agents });
    await createReference('unindexed', { embedded: false });
    await createReference('expired', { expiredAt: new Date(0) });
    for (const fileId of ['foreign', 'agent-index', 'unindexed', 'expired', 'missing']) {
      await expect(methods.addChatProjectFile(owner, id, fileId)).rejects.toThrow(
        'Project file unavailable',
      );
    }
    const orphanExpiry = new Date('2026-12-15T00:00:00.000Z');
    await createReference('orphan', { expiresAt: orphanExpiry, temp_file_id: 'orphan-temp' });
    const missingProjectId = new mongoose.Types.ObjectId().toString();
    expect(await methods.addChatProjectFile(owner, missingProjectId, 'orphan')).toBeNull();
    const orphan = await File.findOne({ file_id: 'orphan' }).lean();
    expect(orphan?.expiresAt).toEqual(orphanExpiry);
    expect(orphan?.temp_file_id).toBe('orphan-temp');
    await createReference('private');
    expect(await methods.addChatProjectFile(otherOwner, id, 'private')).toBeNull();
    expect(
      await methods.updateChatProject(otherOwner, id, { instructions: 'Injected' }),
    ).toBeNull();
    expect(await methods.removeChatProjectFile(otherOwner, id, 'private')).toBeNull();
    expect((await methods.getOwnedChatProject(owner, id))?.file_ids).toEqual([]);
  });

  it('enforces tenant isolation even for identical owner IDs', async () => {
    const id = await tenantStorage.run({ tenantId: 'project-tenant-a' }, async () => {
      const project = await methods.createChatProject(owner, {
        name: 'Tenant A',
        instructions: 'A',
      });
      await createReference('tenant-a-ref');
      await methods.addChatProjectFile(owner, project._id!.toString(), 'tenant-a-ref');
      return project._id!.toString();
    });
    await tenantStorage.run({ tenantId: 'project-tenant-b' }, async () => {
      await createReference('tenant-b-ref');
      expect(await methods.getOwnedChatProject(owner, id)).toBeNull();
      expect((await methods.listChatProjects(owner)).projects).toEqual([]);
      expect(await methods.updateChatProject(owner, id, { instructions: 'B' })).toBeNull();
      expect(await methods.addChatProjectFile(owner, id, 'tenant-b-ref')).toBeNull();
      expect(await methods.removeChatProjectFile(owner, id, 'tenant-a-ref')).toBeNull();
      expect((await methods.deleteChatProject(owner, id)).deletedCount).toBe(0);
    });
    await tenantStorage.run({ tenantId: 'project-tenant-a' }, async () => {
      await expect(methods.addChatProjectFile(owner, id, 'tenant-b-ref')).rejects.toThrow(
        'Project file unavailable',
      );
      expect(await methods.getOwnedChatProject(owner, id)).toMatchObject({
        instructions: 'A',
        file_ids: ['tenant-a-ref'],
      });
    });
  });

  it('bounds concurrent attachment writes at the Project limit without consuming the losing hold', async () => {
    const project = await methods.createChatProject(owner, { name: 'Almost full' });
    const existingIds = Array.from(
      { length: MAX_CHAT_PROJECT_FILES - 1 },
      (_, index) => `ref-${index}`,
    );
    await ChatProject.updateOne({ _id: project._id }, { $set: { file_ids: existingIds } });
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const firstExpiry = new Date(now + day);
    const secondExpiry = new Date(now + 2 * day);
    const firstRetentionExpiry = new Date(now + 3 * day);
    const secondRetentionExpiry = new Date(now + 4 * day);
    await createReference('last-a', {
      expiresAt: firstExpiry,
      temp_file_id: 'temporary-a',
      expiredAt: firstRetentionExpiry,
    });
    await createReference('last-b', {
      expiresAt: secondExpiry,
      temp_file_id: 'temporary-b',
      expiredAt: secondRetentionExpiry,
    });

    // Delay admission execution until both contenders have completed their initial Project read.
    let admissions = 0;
    let releaseAdmissions!: () => void;
    const bothAdmissions = new Promise<void>((resolve) => {
      releaseAdmissions = resolve;
    });
    const findOneAndUpdate = ChatProject.findOneAndUpdate.bind(ChatProject);
    const admissionSpy = jest
      .spyOn(ChatProject, 'findOneAndUpdate')
      .mockImplementation((filter, update, options) => {
        const query = findOneAndUpdate(filter, update, options);
        const queryFilter = query.getFilter();
        if (
          admissions < 2 &&
          queryFilter._id?.toString() === project._id!.toString() &&
          queryFilter.file_ids != null
        ) {
          admissions += 1;
          const exec = query.exec.bind(query);
          jest.spyOn(query, 'exec').mockImplementation(async () => {
            if (admissions === 2) {
              releaseAdmissions();
            }
            await bothAdmissions;
            return await exec();
          });
        }
        return query;
      });

    try {
      const results = await Promise.allSettled(
        ['last-a', 'last-b'].map((id) =>
          methods.addChatProjectFile(owner, project._id!.toString(), id),
        ),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected?.status === 'rejected' && rejected.reason.message).toBe(
        'Project file limit reached',
      );
    } finally {
      admissionSpy.mockRestore();
    }

    const savedProject = await methods.getOwnedChatProject(owner, project._id!.toString());
    expect(savedProject?.file_ids).toHaveLength(MAX_CHAT_PROJECT_FILES);
    const winner = savedProject?.file_ids?.includes('last-a') ? 'last-a' : 'last-b';
    const loser = winner === 'last-a' ? 'last-b' : 'last-a';
    const winnerFile = await File.findOne({ file_id: winner }).lean();
    const loserFile = await File.findOne({ file_id: loser }).lean();
    expect(winnerFile).not.toHaveProperty('expiresAt');
    expect(winnerFile).not.toHaveProperty('temp_file_id');
    expect(loserFile?.expiresAt).toEqual(loser === 'last-a' ? firstExpiry : secondExpiry);
    expect(loserFile?.temp_file_id).toBe(`temporary-${loser === 'last-a' ? 'a' : 'b'}`);
    expect(loserFile?.expiredAt).toEqual(
      loser === 'last-a' ? firstRetentionExpiry : secondRetentionExpiry,
    );
  });
});

describe('projects.maxProjectsPerUser', () => {
  const user = 'capped-user';

  /* Without automatic indexing (MONGO_AUTO_INDEX=false) the slot index does not exist until a
   * capped create builds it, so the cap must still hold from the first create on. */
  beforeAll(async () => {
    await ChatProject.collection.dropIndex('user_1_tenantId_1_slot_1').catch(() => undefined);
  });

  it('refuses the project past the cap and keeps the ones under it', async () => {
    const limits = { maxProjectsPerUser: 2 };
    await methods.createChatProject(user, { name: 'One' }, limits);
    await methods.createChatProject(user, { name: 'Two' }, limits);

    await expect(methods.createChatProject(user, { name: 'Three' }, limits)).rejects.toThrow(
      'Project limit reached',
    );
    expect(await ChatProject.countDocuments({ user })).toBe(2);
  });

  it.each([
    ['', false],
    [' where the server names only the index', true],
  ])('lets concurrent creates fill the cap and no further%s', async (_engine, hidden) => {
    const limits = { maxProjectsPerUser: 3 };
    const show = hidden ? hideClashingFields(mongoose) : undefined;
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        methods.createChatProject(user, { name: `Racer ${index}` }, limits),
      ),
    ).finally(show);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
    const refused = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(refused).toHaveLength(5);
    for (const result of refused) {
      expect((result.reason as Error).message).toBe('Project limit reached');
    }
    expect(await ChatProject.countDocuments({ user })).toBe(3);
  });

  it('counts projects created before the cap was set', async () => {
    await methods.createChatProject(user, { name: 'Legacy A' });
    await methods.createChatProject(user, { name: 'Legacy B' });

    await expect(
      methods.createChatProject(user, { name: 'New' }, { maxProjectsPerUser: 2 }),
    ).rejects.toThrow('Project limit reached');
    const created = await methods.createChatProject(
      user,
      { name: 'Under a higher cap' },
      { maxProjectsPerUser: 3 },
    );
    expect(created.slot).toBe(0);
  });

  it('frees a place when a project is deleted', async () => {
    const limits = { maxProjectsPerUser: 1 };
    const first = await methods.createChatProject(user, { name: 'Only' }, limits);
    await methods.deleteChatProject(user, first._id!.toString());

    const second = await methods.createChatProject(user, { name: 'Replacement' }, limits);
    expect(second.name).toBe('Replacement');
  });

  it('gives the same user id its own places in each tenant', async () => {
    const limits = { maxProjectsPerUser: 1 };
    const inTenant = (tenantId: string, name: string) =>
      tenantStorage.run({ tenantId }, () => methods.createChatProject(user, { name }, limits));

    await inTenant('tenant-a', 'A');
    const other = await inTenant('tenant-b', 'B');
    expect(other.slot).toBe(0);
    await expect(inTenant('tenant-a', 'A2')).rejects.toThrow('Project limit reached');
  });

  it('caps each user separately and leaves uncapped creates as they were', async () => {
    const limits = { maxProjectsPerUser: 1 };
    await methods.createChatProject(user, { name: 'Mine' }, limits);
    await methods.createChatProject('another-user', { name: 'Theirs' }, limits);

    const uncapped = await methods.createChatProject(user, { name: 'No cap' });
    expect(uncapped.slot).toBeUndefined();
  });
});

describe('turned-off project fields', () => {
  it('refuses instructions and drops the description when their limit is 0', async () => {
    const limits = { maxInstructionsLength: 0, maxDescriptionLength: 0 };
    await expect(
      methods.createChatProject('user-1', { name: 'P', instructions: 'Be terse.' }, limits),
    ).rejects.toThrow('Invalid project instructions');

    const project = await methods.createChatProject(
      'user-1',
      { name: 'P', description: 'Hidden', instructions: '' },
      limits,
    );
    expect(project.description).toBe('');
    expect(project.instructions).toBe('');
  });
});

describe('projects.files', () => {
  const owner = new mongoose.Types.ObjectId().toString();
  const MB = 1024 * 1024;

  async function reference(fileId: string, overrides: Partial<IMongoFile> = {}) {
    return File.create({
      user: owner,
      file_id: fileId,
      filename: `${fileId}.pdf`,
      filepath: `/uploads/${fileId}.pdf`,
      type: 'application/pdf',
      bytes: MB,
      embedded: true,
      context: FileContext.message_attachment,
      ...overrides,
    });
  }

  async function newProject() {
    const project = await methods.createChatProject(owner, { name: 'Files' });
    return project._id!.toString();
  }

  it.each([
    ['files.enabled: false', { files: { enabled: false } }],
    ['maxFiles: 0', { maxFiles: 0 }],
  ])('refuses every attach with %s', async (_label, limits) => {
    const projectId = await newProject();
    await reference('off-a');

    await expect(methods.addChatProjectFile(owner, projectId, 'off-a', limits)).rejects.toThrow(
      'Project files are turned off',
    );
    expect((await methods.getOwnedChatProject(owner, projectId))?.file_ids).toEqual([]);
  });

  it('refuses a file over fileSizeLimit and attaches one under it', async () => {
    const projectId = await newProject();
    await reference('big', { bytes: 3 * MB });
    await reference('small', { bytes: MB });
    const limits = { files: { fileSizeLimit: 2 } };

    await expect(methods.addChatProjectFile(owner, projectId, 'big', limits)).rejects.toThrow(
      'Project file too large',
    );
    const attached = await methods.addChatProjectFile(owner, projectId, 'small', limits);
    expect(attached?.file_ids).toEqual(['small']);
  });

  it('refuses a type outside supportedMimeTypes', async () => {
    const projectId = await newProject();
    await reference('sheet', { type: 'application/vnd.ms-excel' });
    await reference('doc', { type: 'application/pdf' });
    const limits = { files: { supportedMimeTypes: ['^application/pdf$', '^text/.*$'] } };

    await expect(methods.addChatProjectFile(owner, projectId, 'sheet', limits)).rejects.toThrow(
      'Project file type not allowed',
    );
    expect((await methods.addChatProjectFile(owner, projectId, 'doc', limits))?.file_ids).toEqual([
      'doc',
    ]);
  });

  it('refuses a file that would take the project past totalSizeLimit', async () => {
    const projectId = await newProject();
    await reference('one', { bytes: 2 * MB });
    await reference('two', { bytes: 2 * MB });
    const limits = { files: { totalSizeLimit: 3 } };

    await methods.addChatProjectFile(owner, projectId, 'one', limits);
    await expect(methods.addChatProjectFile(owner, projectId, 'two', limits)).rejects.toThrow(
      'Project storage limit reached',
    );
    await methods.removeChatProjectFile(owner, projectId, 'one');
    expect((await methods.addChatProjectFile(owner, projectId, 'two', limits))?.file_ids).toEqual([
      'two',
    ]);
  });

  it('refuses a first file that alone is past totalSizeLimit', async () => {
    const projectId = await newProject();
    await reference('huge', { bytes: 5 * MB });
    const limits = { files: { totalSizeLimit: 3 } };

    await expect(methods.addChatProjectFile(owner, projectId, 'huge', limits)).rejects.toThrow(
      'Project storage limit reached',
    );
    expect((await methods.getOwnedChatProject(owner, projectId))?.file_ids).toEqual([]);
  });

  it('keeps concurrent attaches within totalSizeLimit', async () => {
    const projectId = await newProject();
    const ids = Array.from({ length: 6 }, (_, index) => `race-${index}`);
    await Promise.all(ids.map((id) => reference(id, { bytes: MB })));
    const limits = { files: { totalSizeLimit: 3 } };

    await Promise.allSettled(
      ids.map((id) => methods.addChatProjectFile(owner, projectId, id, limits)),
    );

    const project = await methods.getOwnedChatProject(owner, projectId);
    expect(project?.file_ids?.length).toBeLessThanOrEqual(3);
    expect(project?.file_ids?.length).toBeGreaterThan(0);
  });

  it('rechecks storage when an already attached file is replaced while its attach is in flight', async () => {
    const projectId = await newProject();
    await reference('old', { bytes: 2 * MB });
    await reference('new', { bytes: 2 * MB });
    const limits = { files: { totalSizeLimit: 3 } };
    await methods.addChatProjectFile(owner, projectId, 'old', limits);

    /* The re-attach of `old` reads the project, then `old` is swapped for `new` before its write. */
    const findOneAndUpdate = ChatProject.findOneAndUpdate.bind(ChatProject);
    let swapped = false;
    const spy = jest.spyOn(ChatProject, 'findOneAndUpdate').mockImplementation(((
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => {
      const query = findOneAndUpdate(filter, update, options);
      if (!swapped && JSON.stringify(update).includes('"old"')) {
        swapped = true;
        const exec = query.exec.bind(query);
        jest.spyOn(query, 'exec').mockImplementation(async () => {
          spy.mockRestore();
          await methods.removeChatProjectFile(owner, projectId, 'old');
          await methods.addChatProjectFile(owner, projectId, 'new', limits);
          return exec();
        });
      }
      return query;
    }) as never);

    await expect(methods.addChatProjectFile(owner, projectId, 'old', limits)).rejects.toThrow(
      'Project storage limit reached',
    );
    spy.mockRestore();
    expect((await methods.getOwnedChatProject(owner, projectId))?.file_ids).toEqual(['new']);
  });

  it('leaves attaches unchanged when projects.files is unset', async () => {
    const projectId = await newProject();
    await reference('plain', { bytes: 600 * MB, type: 'application/octet-stream' });
    expect((await methods.addChatProjectFile(owner, projectId, 'plain'))?.file_ids).toEqual([
      'plain',
    ]);
  });
});

describe('files an editor adds', () => {
  const owner = new mongoose.Types.ObjectId().toString();
  const editor = new mongoose.Types.ObjectId().toString();
  const MB = 1024 * 1024;

  async function upload(user: string, fileId: string, overrides: Partial<IMongoFile> = {}) {
    return File.create({
      user,
      file_id: fileId,
      filename: `${fileId}.txt`,
      filepath: `/uploads/${fileId}.txt`,
      type: 'text/plain',
      bytes: MB,
      embedded: true,
      context: FileContext.message_attachment,
      ...overrides,
    });
  }

  async function newProject() {
    const project = await methods.createChatProject(owner, { name: 'Shared' });
    return project._id!.toString();
  }

  it('come from their own library and are recorded with their name', async () => {
    const projectId = await newProject();
    await upload(owner, 'of-owner');
    await upload(editor, 'of-editor');

    await methods.addChatProjectFile(owner, projectId, 'of-owner');
    const project = await methods.addChatProjectFile(
      owner,
      projectId,
      'of-editor',
      undefined,
      editor,
    );

    expect(project?.file_ids).toEqual(['of-owner', 'of-editor']);
    expect(project?.contributed).toEqual([{ file_id: 'of-editor', user: editor }]);
    expect(project?.contextRevision).toBe(2);
    expect(projectFileRefs(project!)).toEqual([
      { file_id: 'of-owner', user: owner },
      { file_id: 'of-editor', user: editor },
    ]);
  });

  it('cannot be a file of somebody else, the owner included', async () => {
    const projectId = await newProject();
    await upload(owner, 'of-owner');
    await upload(editor, 'of-editor');

    await expect(
      methods.addChatProjectFile(owner, projectId, 'of-owner', undefined, editor),
    ).rejects.toThrow('Project file unavailable');
    await expect(methods.addChatProjectFile(owner, projectId, 'of-editor')).rejects.toThrow(
      'Project file unavailable',
    );
    expect((await methods.getOwnedChatProject(owner, projectId))?.file_ids).toEqual([]);
  });

  it('never replace a file of the same id that somebody else added', async () => {
    const projectId = await newProject();
    await upload(owner, 'same-id');
    await upload(editor, 'same-id');
    await methods.addChatProjectFile(owner, projectId, 'same-id');

    await expect(
      methods.addChatProjectFile(owner, projectId, 'same-id', undefined, editor),
    ).rejects.toThrow('Project file unavailable');
    const project = await methods.getOwnedChatProject(owner, projectId);
    expect(projectFileRefs(project!)).toEqual([{ file_id: 'same-id', user: owner }]);
  });

  it('are refused when the owner attaches the same id while the attach is in flight', async () => {
    const projectId = await newProject();
    await upload(owner, 'same-id');
    await upload(editor, 'same-id');

    const results = await Promise.allSettled([
      methods.addChatProjectFile(owner, projectId, 'same-id'),
      methods.addChatProjectFile(owner, projectId, 'same-id', undefined, editor),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const project = await methods.getOwnedChatProject(owner, projectId);
    expect(projectFileRefs(project!)).toEqual([
      { file_id: 'same-id', user: results[0].status === 'fulfilled' ? owner : editor },
    ]);
  });

  it('count towards totalSizeLimit, and a file of the same id elsewhere does not', async () => {
    const projectId = await newProject();
    await upload(editor, 'first', { bytes: 2 * MB });
    await upload(owner, 'first', { bytes: 50 * MB });
    await upload(owner, 'second', { bytes: 2 * MB });
    await upload(owner, 'third', { bytes: MB });
    const limits = { files: { totalSizeLimit: 3 } };

    await methods.addChatProjectFile(owner, projectId, 'first', limits, editor);
    await expect(methods.addChatProjectFile(owner, projectId, 'second', limits)).rejects.toThrow(
      'Project storage limit reached',
    );
    const project = await methods.addChatProjectFile(owner, projectId, 'third', limits);
    expect(project?.file_ids).toEqual(['first', 'third']);
  });

  it('stay in their library when the project lets go of them', async () => {
    const projectId = await newProject();
    await upload(editor, 'of-editor');
    await methods.addChatProjectFile(owner, projectId, 'of-editor', undefined, editor);

    const project = await methods.removeChatProjectFile(owner, projectId, 'of-editor');

    expect(project?.file_ids).toEqual([]);
    expect(project?.contributed).toEqual([]);
    expect(await File.countDocuments({ file_id: 'of-editor', user: editor })).toBe(1);
  });

  it('are kept past their deadline, and only theirs', async () => {
    const projectId = await newProject();
    const expiredAt = new Date(Date.now() + 60_000);
    await upload(editor, 'same-id', { expiredAt });
    await upload(owner, 'same-id', { expiredAt });

    await methods.addChatProjectFile(owner, projectId, 'same-id', undefined, editor);

    const kept = await File.findOne({ file_id: 'same-id', user: editor }).lean();
    expect(kept?.expiredAt ?? null).toBeNull();
    expect((await File.findOne({ file_id: 'same-id', user: owner }).lean())?.expiredAt).toEqual(
      expiredAt,
    );
  });

  it('are taken out again when deleted while the attach is in flight', async () => {
    const projectId = await newProject();
    await upload(editor, 'of-editor');
    jest.spyOn(File, 'exists').mockImplementationOnce((() => Promise.resolve(null)) as never);

    await expect(
      methods.addChatProjectFile(owner, projectId, 'of-editor', undefined, editor),
    ).rejects.toThrow('Project file unavailable');

    const project = await methods.getOwnedChatProject(owner, projectId);
    expect(project).toMatchObject({ file_ids: [], contributed: [] });
  });

  it('do not lend their name to a later file of the same id', async () => {
    const projectId = await newProject();
    await upload(owner, 'same-id');
    /* A server without `contributed` took only the id out. */
    await ChatProject.updateOne(
      { _id: projectId },
      { $set: { contributed: [{ file_id: 'same-id', user: editor }] } },
    );

    const project = await methods.addChatProjectFile(owner, projectId, 'same-id');

    expect(projectFileRefs(project!)).toEqual([{ file_id: 'same-id', user: owner }]);
  });
});

describe('reconciling stale project stats after conversation TTL expiry', () => {
  const owner = 'retention-owner';
  const FAKE_DATE_ONLY: Parameters<typeof jest.useFakeTimers>[0] = {
    doNotFake: [
      'nextTick',
      'setImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'queueMicrotask',
    ],
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reconciles counts on read after conversations expire or are removed by TTL without scanning before expiry', async () => {
    const t0 = new Date('2026-06-01T00:00:00.000Z');
    const t1 = new Date('2026-06-01T01:00:00.000Z');
    const t2 = new Date('2026-06-01T02:00:00.000Z');
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: t0 });

    const created = await methods.createChatProject(owner, { name: 'Retention Project' });
    const projectId = created._id!.toString();
    expect(created).not.toHaveProperty('nextConversationExpiryAt');

    await Conversation.collection.insertMany([
      {
        conversationId: 'perm-1',
        title: 'Permanent',
        user: owner,
        endpoint: 'openAI',
        isTemporary: false,
        expiredAt: null,
        createdAt: t0,
        updatedAt: t0,
      },
      {
        conversationId: 'exp-1',
        title: 'Expiring First',
        user: owner,
        endpoint: 'openAI',
        isTemporary: false,
        expiredAt: t1,
        createdAt: new Date(t0.getTime() + 60_000),
        updatedAt: new Date(t0.getTime() + 60_000),
      },
      {
        conversationId: 'exp-2',
        title: 'Expiring Second',
        user: owner,
        endpoint: 'openAI',
        isTemporary: false,
        expiredAt: t2,
        createdAt: new Date(t0.getTime() + 120_000),
        updatedAt: new Date(t0.getTime() + 120_000),
      },
    ]);

    for (const convoId of ['perm-1', 'exp-1', 'exp-2']) {
      await methods.assignConversationToProject(owner, convoId, projectId);
    }

    const beforeExpiry = await ChatProject.findById(projectId).lean<IChatProject>();
    const aggregateSpy = jest.spyOn(Conversation, 'aggregate');

    // Before the first expiry: reads stay accurate and do not recount.
    jest.setSystemTime(new Date(t0.getTime() + 30 * 60_000));
    const readEarly = await methods.getOwnedChatProject(owner, projectId);
    const listEarly = await methods.listChatProjects(owner);
    expect(readEarly?.conversationCount).toBe(3);
    expect(readEarly?.lastConversationId).toBe('exp-2');
    expect(readEarly).not.toHaveProperty('nextConversationExpiryAt');
    expect(listEarly.projects[0]?.conversationCount).toBe(3);
    expect(listEarly.projects[0]).not.toHaveProperty('nextConversationExpiryAt');
    expect(aggregateSpy).not.toHaveBeenCalled();

    // Past t1 (exp-1 expired but not yet deleted by MongoDB TTL): reconciles once and preserves updatedAt.
    jest.setSystemTime(new Date(t1.getTime() + 60_000));
    const afterFirstExpiry = await methods.getOwnedChatProject(owner, projectId);
    expect(afterFirstExpiry?.conversationCount).toBe(2);
    expect(afterFirstExpiry?.lastConversationId).toBe('exp-2');
    expect(afterFirstExpiry?.updatedAt).toEqual(beforeExpiry?.updatedAt);

    // Steady state between t1 and t2: watermark moved to t2, so no recount happens.
    aggregateSpy.mockClear();
    jest.setSystemTime(new Date(t1.getTime() + 30 * 60_000));
    const steadyRead = await methods.getOwnedChatProject(owner, projectId);
    expect(steadyRead?.conversationCount).toBe(2);
    expect(aggregateSpy).not.toHaveBeenCalled();

    // Past t2 and MongoDB TTL removes expired rows directly: listChatProjects reconciles to the remaining chat.
    jest.setSystemTime(new Date(t2.getTime() + 60_000));
    await Conversation.deleteMany({ conversationId: { $in: ['exp-1', 'exp-2'] } });

    const listAfterTtl = await methods.listChatProjects(owner);
    expect(listAfterTtl.projects[0]).toMatchObject({
      conversationCount: 1,
      lastConversationId: 'perm-1',
      lastConversationAt: t0,
    });
    expect(listAfterTtl.projects[0]).not.toHaveProperty('nextConversationExpiryAt');

    // No expiring chats remain: watermark is null, so later reads do not recount.
    aggregateSpy.mockClear();
    const afterReconcile = await methods.getOwnedChatProject(owner, projectId);
    expect(afterReconcile?.conversationCount).toBe(1);
    expect(afterReconcile?.updatedAt).toEqual(beforeExpiry?.updatedAt);
    expect(aggregateSpy).not.toHaveBeenCalled();
  });

  it('reconciles a legacy project without an expiry watermark once on read', async () => {
    const keptAt = new Date('2026-09-25T08:33:28.000Z');
    const staleAt = new Date('2026-12-10T10:00:00.000Z');
    const { insertedId } = await ChatProject.collection.insertOne({
      name: 'PESSOAL IA',
      user: owner,
      conversationCount: 16,
      lastConversationAt: staleAt,
      lastConversationId: 'ttl-deleted-chat-16',
      createdAt: keptAt,
      updatedAt: staleAt,
    });
    const projectId = insertedId.toString();

    await Conversation.collection.insertMany([
      {
        conversationId: 'kept-1',
        title: 'Bom Dia Greeting',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: projectId,
        isTemporary: false,
        expiredAt: null,
        createdAt: new Date('2026-09-25T08:32:13.000Z'),
        updatedAt: new Date('2026-09-25T08:32:13.000Z'),
      },
      {
        conversationId: 'kept-2',
        title: 'Fluxo de Caixa Pessoal',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: projectId,
        isTemporary: false,
        expiredAt: null,
        createdAt: keptAt,
        updatedAt: keptAt,
      },
    ]);

    const reconciled = await methods.getOwnedChatProject(owner, projectId);
    expect(reconciled).toMatchObject({
      conversationCount: 2,
      lastConversationId: 'kept-2',
      lastConversationAt: keptAt,
      updatedAt: staleAt,
    });

    const aggregateSpy = jest.spyOn(Conversation, 'aggregate');
    const secondRead = await methods.getOwnedChatProject(owner, projectId);
    expect(secondRead?.conversationCount).toBe(2);
    expect(aggregateSpy).not.toHaveBeenCalled();
  });

  it('maintains global lastConversationAt order and pagination across more than three pages of stale projects', async () => {
    const activeOld = new Date('2026-05-01T00:00:00.000Z');
    const activeNew = new Date('2026-05-02T00:00:00.000Z');
    const expiredAt = new Date('2026-05-10T00:00:00.000Z');
    const now = new Date('2026-06-01T00:00:00.000Z');
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now });

    const freshA = await methods.createChatProject(owner, { name: 'Active Newer' });
    const freshB = await methods.createChatProject(owner, { name: 'Active Older' });
    await Conversation.collection.insertMany([
      {
        conversationId: 'active-a',
        title: 'A',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: freshA._id!.toString(),
        isTemporary: false,
        expiredAt: null,
        createdAt: activeNew,
        updatedAt: activeNew,
      },
      {
        conversationId: 'active-b',
        title: 'B',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: freshB._id!.toString(),
        isTemporary: false,
        expiredAt: null,
        createdAt: activeOld,
        updatedAt: activeOld,
      },
    ]);
    await refreshChatProjectStatsForUser(mongoose, owner, freshA._id!.toString());
    await refreshChatProjectStatsForUser(mongoose, owner, freshB._id!.toString());

    // Seven projects whose chats were deleted by TTL, with newer stale timestamps than the active pair.
    for (let i = 1; i <= 7; i++) {
      const stale = await methods.createChatProject(owner, { name: `Expired ${i}` });
      await ChatProject.updateOne(
        { _id: stale._id },
        {
          $set: {
            conversationCount: 1,
            lastConversationAt: new Date(`2026-05-2${i}T00:00:00.000Z`),
            lastConversationId: `gone-${i}`,
            nextConversationExpiryAt: expiredAt,
          },
        },
      );
    }

    const collected: IChatProject[] = [];
    let cursor: string | null | undefined = null;
    do {
      const page = await methods.listChatProjects(owner, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 2,
        cursor,
      });
      collected.push(...page.projects);
      cursor = page.nextCursor;
    } while (cursor);

    expect(collected).toHaveLength(9);
    expect(new Set(collected.map((project) => project._id!.toString())).size).toBe(9);
    expect(collected.slice(0, 2).map((project) => project.name)).toEqual([
      'Active Newer',
      'Active Older',
    ]);
    expect(collected.slice(2).every((project) => project.conversationCount === 0)).toBe(true);
    expect(collected.slice(2).every((project) => project.lastConversationAt == null)).toBe(true);
  });

  it('reconciles later stale projects before ascending lastConversationAt pagination so none are skipped', async () => {
    const activeOld = new Date('2026-05-01T00:00:00.000Z');
    const activeMid = new Date('2026-05-02T00:00:00.000Z');
    const expiredAt = new Date('2026-05-10T00:00:00.000Z');
    const now = new Date('2026-06-01T00:00:00.000Z');
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now });

    const freshA = await methods.createChatProject(owner, { name: 'Active First' });
    const freshB = await methods.createChatProject(owner, { name: 'Active Second' });
    const staleLate = await methods.createChatProject(owner, { name: 'Expired Later' });
    await Conversation.collection.insertMany([
      {
        conversationId: 'asc-a',
        title: 'A',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: freshA._id!.toString(),
        isTemporary: false,
        expiredAt: null,
        createdAt: activeOld,
        updatedAt: activeOld,
      },
      {
        conversationId: 'asc-b',
        title: 'B',
        user: owner,
        endpoint: 'openAI',
        chatProjectId: freshB._id!.toString(),
        isTemporary: false,
        expiredAt: null,
        createdAt: activeMid,
        updatedAt: activeMid,
      },
    ]);
    await refreshChatProjectStatsForUser(mongoose, owner, freshA._id!.toString());
    await refreshChatProjectStatsForUser(mongoose, owner, freshB._id!.toString());
    await ChatProject.updateOne(
      { _id: staleLate._id },
      {
        $set: {
          conversationCount: 1,
          lastConversationAt: new Date('2026-05-20T00:00:00.000Z'),
          lastConversationId: 'gone-asc',
          nextConversationExpiryAt: expiredAt,
        },
      },
    );

    const collected: IChatProject[] = [];
    let cursor: string | null | undefined = null;
    do {
      const page = await methods.listChatProjects(owner, {
        sortBy: 'lastConversationAt',
        sortDirection: 'asc',
        limit: 1,
        cursor,
      });
      collected.push(...page.projects);
      cursor = page.nextCursor;
    } while (cursor);

    expect(collected.map((project) => project.name)).toEqual([
      'Expired Later',
      'Active First',
      'Active Second',
    ]);
    expect(collected[0]).toMatchObject({ conversationCount: 0, lastConversationAt: null });
  });

  it('propagates database errors during read reconciliation instead of returning stale counts', async () => {
    const project = await methods.createChatProject(owner, { name: 'DB Down' });
    const projectId = project._id!.toString();
    await ChatProject.updateOne(
      { _id: project._id },
      {
        $set: {
          conversationCount: 5,
          nextConversationExpiryAt: new Date(Date.now() - 60_000),
        },
      },
    );

    jest.spyOn(Conversation, 'aggregate').mockImplementationOnce(() => {
      throw new Error('db unavailable');
    });

    await expect(methods.getOwnedChatProject(owner, projectId)).rejects.toThrow('db unavailable');
  });
});
