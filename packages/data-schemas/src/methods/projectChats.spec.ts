import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { RetentionMode, ResourceType, PrincipalType } from 'librechat-data-provider';
import type { IChatProject, IConversation, IMessage, IMongoFile, ISharedLink } from '~/types';
import type { ProjectChat, ShareProjectChatInput } from './projectChats';
import { parseProjectChatCursor } from './projectChats';
import { projectChatId } from './projectChatRows';
import { createMethods } from './index';
import { createModels } from '~/models';

const owner = new mongoose.Types.ObjectId().toString();
const author = new mongoose.Types.ObjectId().toString();
const conversationId = 'c-1';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let projectId: string;

const links = () => mongoose.models.SharedLink as mongoose.Model<ISharedLink>;
const chats = () => mongoose.models.Conversation as mongoose.Model<IConversation>;
const messages = () => mongoose.models.Message as mongoose.Model<IMessage>;
const files = () => mongoose.models.File as mongoose.Model<IMongoFile>;
const projects = () => mongoose.models.ChatProject as mongoose.Model<IChatProject>;
const grants = () => mongoose.models.AclEntry;

async function addProject(user = owner): Promise<string> {
  const project = await projects().create({ user, name: 'Launch', file_ids: [] });
  return String(project._id);
}

const letIn = (user: string, id: string) =>
  grants().create({
    principalType: PrincipalType.USER,
    principalId: new mongoose.Types.ObjectId(user),
    principalModel: 'User',
    resourceType: ResourceType.PROJECT,
    resourceId: new mongoose.Types.ObjectId(id),
    permBits: 1,
    grantedBy: new mongoose.Types.ObjectId(owner),
  });

const letOut = (user: string) =>
  grants().deleteMany({ principalId: new mongoose.Types.ObjectId(user) });

/** Messages are read by time, and two can be made within one millisecond. */
let clock = Date.UTC(2026, 0, 1);
const addMessage = (
  messageId: string,
  parentMessageId: string | null,
  extra: Partial<IMessage> = {},
) =>
  messages().create({
    messageId,
    parentMessageId,
    conversationId,
    user: author,
    text: `text ${messageId}`,
    sender: 'User',
    isCreatedByUser: true,
    createdAt: new Date((clock += 1000)),
    ...extra,
  });

const addFile = (file_id: string, user = author) =>
  files().create({
    user,
    file_id,
    conversationId,
    context: 'message_attachment',
    filename: `${file_id}.txt`,
    filepath: `/private/${file_id}`,
    source: 'local',
    type: 'text/plain',
    bytes: 1,
  });

async function share(input: Partial<ShareProjectChatInput> = {}): Promise<ProjectChat> {
  const result = await methods.shareProjectChat({
    author,
    projectId,
    conversationId,
    files: true,
    ...input,
  });
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return result.value;
}

const read = async ({ chatId }: ProjectChat, project = projectId) =>
  (await methods.getProjectChatSnapshot(project, chatId))?.share;
const texts = async (chat: ProjectChat) => (await read(chat))?.messages.map(({ text }) => text);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  await Promise.all([links().createIndexes(), files().createIndexes()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
  await mongoose.models.User.create({ _id: author, email: 'ben@example.com', provider: 'local' });
  projectId = await addProject();
  await letIn(author, projectId);
  await chats().create({
    conversationId,
    user: author,
    title: 'Plan',
    endpoint: 'openAI',
    chatProjectId: projectId,
  });
  await addFile('f-1');
  await addMessage('m-1', null, { files: [{ file_id: 'f-1', filepath: '/private/f-1' }] });
  await addMessage('m-2', 'm-1');
});

describe('sharing', () => {
  it('writes one row without an owner of a link, a grant or an address anybody learns', async () => {
    const before = await grants().countDocuments();
    const chat = await share();
    const row = await links().findById(chat.chatId).lean<ISharedLink>();
    expect(row).toMatchObject({ projectId, author, conversationId });
    expect(row?.user).toBeUndefined();
    expect(row?.shareId).toEqual(expect.any(String));
    expect(await grants().countDocuments()).toBe(before);
    expect(JSON.stringify([chat, await read(chat)])).not.toContain(row?.shareId);
  });

  it('shows the messages without ids, private paths or the chat they come from', async () => {
    const chat = await share();
    const snapshot = await read(chat);
    expect(snapshot).toMatchObject({ title: 'Plan', shareId: chat.chatId });
    const [first, second] = snapshot?.messages ?? [];
    expect(second?.parentMessageId).toBe(first?.messageId);
    expect(first?.files?.[0]?.filepath).toBe(
      `/api/projects/${projectId}/chats/${chat.chatId}/files/f-1`,
    );
    const sent = JSON.stringify(snapshot);
    for (const hidden of ['m-1', conversationId, author, '/private/']) {
      expect(sent).not.toContain(`"${hidden}`);
    }
  });

  it('keeps new messages out until the author updates', async () => {
    const chat = await share({ targetMessageId: 'm-2' });
    await addMessage('m-3', 'm-2');
    expect(await texts(chat)).toEqual(['text m-1', 'text m-2']);
    expect((await methods.getProjectChatStatus(author, conversationId))?.shared?.newer).toBe(1);

    const updated = await share();
    expect(updated.chatId).toBe(chat.chatId);
    expect(await texts(chat)).toEqual(['text m-1', 'text m-2', 'text m-3']);
    expect((await methods.getProjectChatStatus(author, conversationId))?.shared?.newer).toBe(0);
    expect(await links().countDocuments()).toBe(1);
  });

  it('gives two requests at the same moment one row', async () => {
    const results = await Promise.all([share(), share(), share()]);
    expect(new Set(results.map(({ chatId }) => chatId)).size).toBe(1);
    expect(await links().countDocuments()).toBe(1);
  });

  it.each([
    ['a chat of somebody else', { author: owner }, 'not_found'],
    ['another project', { projectId: String(new mongoose.Types.ObjectId()) }, 'not_found'],
    ['a message that is gone', { targetMessageId: 'm-9' }, 'target_not_found'],
  ] as const)('refuses %s', async (_name, input, code) => {
    await expect(share(input)).rejects.toThrow(code);
    expect(await links().countDocuments()).toBe(0);
  });

  it('refuses a temporary chat, a chat without messages and one being rewritten', async () => {
    const set = (update: object) => chats().updateOne({ conversationId }, update);
    await set({ $set: { isTemporary: true } });
    await expect(share()).rejects.toThrow('temporary');
    await set({ $set: { isTemporary: false } });
    await expect(
      share({
        preflight: async () => {
          await set({ $set: { messageHistoryRevision: 'r-2' } });
        },
      }),
    ).rejects.toThrow('changing');
    await messages().deleteMany({});
    await expect(share()).rejects.toThrow('empty');
    expect(await links().countDocuments()).toBe(0);
  });

  it('refuses while a message is being deleted', async () => {
    await chats().updateOne({ conversationId }, { $set: { messageDeletionInProgress: 'm-2' } });
    await expect(share()).rejects.toThrow('changing');
    expect(await links().countDocuments()).toBe(0);
  });

  /** Does something just before, and just after, the next shared chat is written. */
  const around = (before: () => Promise<unknown>, after?: () => Promise<unknown>) => {
    const write = links().findOneAndUpdate.bind(links());
    const late = (...args: Parameters<typeof write>) => ({
      select: (fields: string) => ({
        lean: async () => {
          await before();
          const row = await write(...args)
            .select(fields)
            .lean();
          await after?.();
          return row;
        },
      }),
    });
    return jest.spyOn(links(), 'findOneAndUpdate').mockImplementationOnce(late as never);
  };
  const remove = (messageId: string) =>
    methods.deleteMessage({ user: author, conversationId, messageId });

  it('keeps what another request shared before the clean-up', async () => {
    await addMessage('m-3', 'm-2');
    const spy = around(
      () => remove('m-3'),
      async () => {
        await addMessage('m-4', 'm-2');
        await share({ targetMessageId: 'm-4' });
      },
    );
    const chat = await share({ targetMessageId: 'm-3' });
    spy.mockRestore();
    expect(await texts(chat)).toEqual(['text m-1', 'text m-2', 'text m-4']);
  });

  it.each([
    ['finishes', false],
    ['fails halfway', true],
  ])(
    'leaves a message out whose deletion %s just before the row is written',
    async (_name, fails) => {
      const before = await share();
      const erase = jest.spyOn(messages(), 'deleteMany');
      const spy = around(async () => {
        if (fails) {
          erase.mockRejectedValueOnce(new Error('down'));
        }
        await remove('m-2').catch(() => undefined);
      });

      const chat = await share();
      spy.mockRestore();
      erase.mockRestore();
      expect(chat.chatId).toBe(before.chatId);
      expect(await texts(chat)).toEqual(['text m-1']);
      const row = await links().findById(chat.chatId).lean();
      expect(row?.messages).toHaveLength(1);
      expect(row?.updatedAt).toEqual(chat.updatedAt);
    },
  );

  it('writes nothing when the content policy refuses', async () => {
    const preflight = jest.fn().mockRejectedValue(new Error('blocked'));
    await expect(share({ preflight })).rejects.toThrow('blocked');
    expect(preflight).toHaveBeenCalledWith({
      title: 'Plan',
      messages: [
        expect.objectContaining({ messageId: 'm-1' }),
        expect.objectContaining({ messageId: 'm-2' }),
      ],
    });
    expect(await links().countDocuments()).toBe(0);
  });

  it('does not share a chat that leaves the project meanwhile', async () => {
    const preflight = async () => {
      await methods.assignConversationToProject(author, conversationId, null);
    };
    await expect(share({ preflight })).rejects.toThrow('not_found');
    expect(await links().countDocuments()).toBe(0);
  });

  it('tells the author what goes along', async () => {
    await addMessage('m-3', 'm-2', {
      content: [
        { type: 'tool_call', tool_call: { name: 'file_search', args: '{}', output: 'secret' } },
        {
          type: 'tool_call',
          tool_call: { name: 'call_tool', args: '{}', dispatched: { name: 'file_search' } },
        },
      ] as IMessage['content'],
    });
    expect(await methods.getProjectChatStatus(author, conversationId)).toEqual({
      projectId,
      temporary: false,
      messages: 3,
      files: 1,
      tools: ['file_search'],
      shared: null,
    });
    expect(await methods.getProjectChatStatus(owner, conversationId)).toBeNull();
  });
});

describe('history edited after sharing', () => {
  it('keeps the shown branch when a turn is inserted into it', async () => {
    const chat = await share();
    await addMessage('m-x', 'm-1');
    await messages().updateOne({ messageId: 'm-2' }, { $set: { parentMessageId: 'm-x' } });
    const [first, second] = (await read(chat))?.messages ?? [];
    expect(await texts(chat)).toEqual(['text m-1', 'text m-2']);
    expect(second?.parentMessageId).toBe(first?.messageId);
  });

  it('drops a deleted message with its files and joins what is around it', async () => {
    await addFile('f-2');
    await messages().updateOne(
      { messageId: 'm-2' },
      { $set: { files: [{ file_id: 'f-2', filepath: '/private/f-2' }] } },
    );
    await addMessage('m-3', 'm-2');
    const chat = await share();
    expect(await methods.getProjectChatFile(projectId, chat.chatId, 'f-2')).not.toBeNull();

    await methods.deleteMessage({ user: author, conversationId, messageId: 'm-2' });
    const [first, last] = (await read(chat))?.messages ?? [];
    expect(await texts(chat)).toEqual(['text m-1', 'text m-3']);
    expect(last?.parentMessageId).toBe(first?.messageId);
    expect(await methods.getProjectChatFile(projectId, chat.chatId, 'f-2')).toBeNull();
  });

  it('has a new revision once a shown message is deleted, and not for a later one', async () => {
    await addMessage('m-3', 'm-2');
    const chat = await share();
    await addMessage('m-4', 'm-3');
    const before = await read(chat);

    await methods.deleteMessage({ user: author, conversationId, messageId: 'm-4' });
    expect((await read(chat))?.updatedAt).toEqual(before?.updatedAt);

    await methods.deleteMessage({ user: author, conversationId, messageId: 'm-2' });
    const after = await read(chat);
    expect(after?.messages).toHaveLength(2);
    expect(after?.updatedAt).not.toEqual(before?.updatedAt);
  });

  it('is never read without the message under the old revision', async () => {
    const chat = await share();
    const before = await read(chat);
    const drop = jest.spyOn(messages(), 'deleteMany').mockRejectedValueOnce(new Error('down'));
    await expect(
      methods.deleteMessage({ user: author, conversationId, messageId: 'm-2' }),
    ).rejects.toThrow('down');
    drop.mockRestore();
    const after = await read(chat);
    expect(after?.messages).toHaveLength(1);
    expect(after?.updatedAt).not.toEqual(before?.updatedAt);
  });

  it('joins the rest also when only the message is gone', async () => {
    await addMessage('m-3', 'm-2');
    const chat = await share();
    await messages().deleteOne({ messageId: 'm-2' });
    const [first, last] = (await read(chat))?.messages ?? [];
    expect(last?.parentMessageId).toBe(first?.messageId);
  });
});

describe('files', () => {
  it('gives only files of the author that were shared', async () => {
    await addFile('f-other', owner);
    await addFile('f-later');
    await messages().updateOne(
      { messageId: 'm-2' },
      { $set: { files: [{ file_id: 'f-other', filepath: '/private/f-other' }] } },
    );
    const { chatId } = await share();
    expect(await methods.getProjectChatFile(projectId, chatId, 'f-1')).toMatchObject({
      author,
      file: { file_id: 'f-1' },
    });
    expect(await methods.getProjectChatFile(projectId, chatId, 'f-other')).toBeNull();
    expect(await methods.getProjectChatFile(projectId, chatId, 'f-later')).toBeNull();
    const elsewhere = await addProject();
    expect(await methods.getProjectChatFile(elsewhere, chatId, 'f-1')).toBeNull();
  });

  it('gives none without "Include files", also after an update that turns it off', async () => {
    const chat = await share();
    await share({ files: false });
    expect((await read(chat))?.messages[0]?.files).toBeUndefined();
    expect(await methods.getProjectChatFile(projectId, chat.chatId, 'f-1')).toBeNull();
  });
});

describe('what ends it', () => {
  /** Every way to the chat agrees: the page, the list, its file and what the author is told. */
  const ways = async ({ chatId }: ProjectChat) => ({
    page: (await methods.getProjectChat(projectId, chatId)) !== null,
    list: (await methods.listProjectChats(projectId, { limit: 10 })).chats.length > 0,
    file: (await methods.getProjectChatFile(projectId, chatId, 'f-1')) !== null,
    author: (await methods.getProjectChatStatus(author, conversationId))?.shared != null,
  });
  const open = { page: true, list: true, file: true, author: true };
  const closed = { page: false, list: false, file: false, author: false };
  const rows = () => links().countDocuments();

  it('is open in its own project only', async () => {
    const chat = await share();
    expect(await ways(chat)).toEqual(open);
    expect(await methods.getProjectChat(await addProject(), chat.chatId)).toBeNull();
    expect(await methods.getProjectChat(projectId, 'not-an-id')).toBeNull();
  });

  it('stops for its author, for nobody else, and for the project', async () => {
    const chat = await share();
    expect(await methods.stopProjectChat(projectId, chat.chatId, owner)).toBe(false);
    expect(await ways(chat)).toEqual(open);
    expect(await methods.stopProjectChat(projectId, chat.chatId, author)).toBe(true);
    expect(await rows()).toBe(0);
    await share();
    expect(await methods.stopProjectChat(await addProject(), chat.chatId)).toBe(false);
    expect(await methods.stopProjectChat(projectId, chat.chatId)).toBe(true);
    expect(await rows()).toBe(0);
  });

  it.each([['out of every project'], ['to another project']])(
    'ends when its author moves the chat %s, and stays ended when it comes back',
    async (where) => {
      const chat = await share();
      const target = where.startsWith('to') ? await addProject(author) : null;
      await methods.assignConversationToProject(author, conversationId, target);
      expect(await ways(chat)).toEqual(closed);
      expect(await rows()).toBe(0);
      await methods.assignConversationToProject(author, conversationId, projectId);
      expect(await ways(chat)).toEqual(closed);
    },
  );

  it('is closed when a server without this feature moved, deleted or dated the chat', async () => {
    const chat = await share();
    const where = { conversationId };
    await chats().updateOne(where, { $unset: { chatProjectId: 1 } });
    expect(await ways(chat)).toEqual(closed);
    await chats().updateOne(where, { $set: { chatProjectId: projectId, expiredAt: new Date(1) } });
    expect(await ways(chat)).toEqual(closed);
    await chats().updateOne(where, { $unset: { expiredAt: 1 } });
    expect(await ways(chat)).toEqual(open);
    await chats().deleteOne(where);
    expect(await ways(chat)).toEqual(closed);
  });

  it('ends with the chat', async () => {
    await share();
    await methods.deleteConvoSharedLink(author, conversationId);
    expect(await rows()).toBe(0);
  });

  it("ends with the author's account and not with anybody else's", async () => {
    await share();
    await methods.deleteAllSharedLinks(owner);
    expect(await links().countDocuments()).toBe(1);
    await methods.deleteAllSharedLinks(author);
    expect(await rows()).toBe(0);
  });

  it('ends with the project', async () => {
    await share();
    await methods.deleteChatProject(owner, projectId);
    expect(await rows()).toBe(0);
  });

  it('ends when the chat does', async () => {
    const chat = await share();
    const deadline = await methods.stampForcedRetention(
      { userId: author, interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL } },
      { conversationId },
    );
    expect(deadline).toEqual(expect.any(Date));
    const row = await links().findById(chat.chatId).lean<ISharedLink>();
    expect(row?.expiredAt).toEqual(deadline);
    await links().updateOne({ _id: chat.chatId }, { $set: { expiredAt: new Date(1) } });
    expect(await ways(chat)).toEqual(closed);
  });

  it('stays when the chat is archived', async () => {
    const chat = await share();
    await chats().updateOne({ conversationId }, { $set: { isArchived: true } });
    expect(await ways(chat)).toEqual(open);
  });

  it('stays when its author loses access, until the chat goes somewhere else', async () => {
    const chat = await share();
    await letOut(author);
    expect(await methods.releaseLostChats(author)).toBe(1);
    expect((await chats().findOne({ conversationId }).lean())?.chatProjectId).toBeUndefined();
    expect(await ways(chat)).toEqual(open);
    expect(await methods.getProjectChatStatus(author, conversationId)).toMatchObject({
      projectId: null,
      shared: { projectId, detached: true },
    });
    await expect(share()).rejects.toThrow('not_found');

    const other = await addProject(author);
    await chats().updateOne({ conversationId }, { $set: { chatProjectId: other } });
    expect(await ways(chat)).toEqual(closed);
    await chats().updateOne({ conversationId }, { $unset: { chatProjectId: 1 } });
    await methods.assignConversationToProject(author, conversationId, other);
    expect(await rows()).toBe(0);
  });

  it('replaces a row that was left behind in another project', async () => {
    const chat = await share();
    const other = await addProject(author);
    await chats().updateOne({ conversationId }, { $set: { chatProjectId: other } });
    const next = await share({ projectId: other });
    expect(next.projectId).toBe(other);
    expect(await methods.getProjectChat(projectId, chat.chatId)).toBeNull();
    expect(next.createdAt?.getTime()).toBeGreaterThanOrEqual(chat.createdAt?.getTime() ?? 0);
  });
});

describe('the list', () => {
  it('goes by the time of sharing, in pages, and uses its index', async () => {
    const ids = ['c-1', 'c-2', 'c-3'];
    for (const id of ids) {
      if (id !== conversationId) {
        await chats().create({
          conversationId: id,
          user: author,
          title: id,
          endpoint: 'openAI',
          chatProjectId: projectId,
        });
        await addMessage(`m-${id}`, null, { conversationId: id });
      }
      await share({ conversationId: id });
    }
    const createdAt = new Date('2026-12-01');
    await links().collection.updateMany({}, { $set: { createdAt } });
    const first = await methods.listProjectChats(projectId, { limit: 2 });
    const cursor = parseProjectChatCursor(first.nextCursor ?? '');
    const rest = await methods.listProjectChats(projectId, { limit: 2, cursor: cursor! });
    expect(first.chats).toHaveLength(2);
    expect(rest.nextCursor).toBeNull();
    expect([...first.chats, ...rest.chats].map(({ chatId }) => chatId).sort()).toEqual(
      ids.map((id) => projectChatId(author, id)).sort(),
    );
    const plan = JSON.stringify(
      await links().find({ projectId }).sort({ createdAt: -1, _id: -1 }).explain('queryPlanner'),
    );
    expect(plan).toContain('projectId_1_createdAt_-1__id_-1');
    expect(plan).not.toContain('"stage":"SORT"');
  });

  it.each(['', 'x', '1_x', 'x_'.concat('a'.repeat(24))])('refuses the cursor %p', (value) => {
    expect(parseProjectChatCursor(value)).toBeNull();
  });
});

describe('beside links', () => {
  const missing = [undefined, null, ''] as unknown as string[];

  it('is in no list of links and has no mark of one', async () => {
    const { chatId } = await share();
    expect(await methods.getSharedLink(author, conversationId)).toMatchObject({ success: false });
    expect((await methods.getSharedLinks(author)).links).toEqual([]);
    expect((await methods.getConvosByCursor(author, {})).conversations[0]?.isShared).toBeFalsy();
    expect(await methods.findSharedLinkById(chatId)).toBeNull();
    expect(await methods.getSharedMessages(chatId, chatId)).toBeNull();
  });

  it('is not opened as a link, not even with the id nobody is given', async () => {
    const { chatId } = await share();
    const shareId = (await links().findById(chatId).lean<ISharedLink>())?.shareId ?? '';
    expect(shareId).not.toBe('');
    expect(await methods.findActiveSharedLink(shareId)).toBeNull();
    expect(await methods.getSharedMessages(shareId)).toBeNull();
    expect(await methods.getSharedForkSnapshot(shareId)).toBeNull();
    expect((await methods.getSharedLinkFile(shareId, 'f-1')).file).toBeNull();
    expect(await methods.backfillSharedLinkFiles(shareId)).toBeNull();
  });

  it.each(missing)('is not found by a link id of %p', async (shareId) => {
    await share();
    expect(await methods.findActiveSharedLink(shareId)).toBeNull();
    expect(await methods.getSharedMessages(shareId).catch(() => null)).toBeNull();
    expect((await methods.getSharedLinkFile(shareId, 'f-1')).file).toBeNull();
    await methods.deleteSharedLink(author, shareId).catch(() => null);
    expect(await links().countDocuments()).toBe(1);
  });

  it('ends without the link, and the link without it', async () => {
    const chat = await share();
    const { shareId } = await methods.createSharedLink(author, conversationId, 'm-2');
    await methods.deleteSharedLink(author, shareId);
    expect(await methods.getProjectChat(projectId, chat.chatId)).not.toBeNull();
    const second = await methods.createSharedLink(author, conversationId, 'm-2');
    await methods.stopProjectChat(projectId, chat.chatId, author);
    expect(await methods.getSharedLink(author, conversationId)).toMatchObject({
      shareId: second.shareId,
    });
  });
});
