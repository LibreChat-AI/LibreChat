import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IConversation, IMessage, IMongoFile } from '~/types';
import { createModels } from '../models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DAY = 24 * 60 * 60 * 1000;

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let File: mongoose.Model<IMongoFile>;
let Message: mongoose.Model<IMessage>;
let Conversation: mongoose.Model<IConversation>;
const user = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  Object.assign(mongoose.models, createModels(mongoose));
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  Message = mongoose.models.Message as mongoose.Model<IMessage>;
  Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  methods = createMethods(mongoose);
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await File.deleteMany({});
  await Message.deleteMany({});
  await Conversation.deleteMany({});
  await mongoose.models.SharedLink.deleteMany({});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const state = async (file_id: string) => {
  const file = await File.findOne({ file_id }).select('+retentionHold').lean();
  return { expiredAt: file?.expiredAt ?? null, retentionHold: file?.retentionHold ?? null };
};

async function upload(extra: Partial<IMongoFile> = {}) {
  const file_id = randomUUID();
  await File.create({
    user,
    file_id,
    context: 'message_attachment',
    filename: 'upload',
    filepath: 'upload.txt',
    type: 'text/plain',
    bytes: 1,
    ...extra,
  });
  return file_id;
}

const save = (
  params: Record<string, unknown>,
  context: { expiredAt?: Date; isTemporary?: boolean } = {},
) =>
  methods.saveMessage(
    { userId: user, ...context },
    { conversationId: randomUUID(), messageId: randomUUID(), text: 'hello', ...params },
  );

const claimOf = async (file_id: string) => {
  const file = await File.findOne({ file_id }).lean();
  return {
    file_id,
    userId: user,
    tenantId: null,
    token: randomUUID(),
    updatedAt: file?.updatedAt,
    expiredAt: file?.expiredAt,
  };
};

describe('a message that references uploads', () => {
  it('holds them for as long as the message lives @scenario:message-with-an-upload-holds-it', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const until = new Date(Date.now() + 9 * DAY);
    const upload1 = await upload({ expiredAt: early });
    const upload2 = await upload({ expiredAt: early });
    const attachment = await upload({ expiredAt: early });
    const image = await upload({ expiredAt: early });

    await save({ files: [{ file_id: upload1 }] }, { isTemporary: false });
    await save({ files: [{ file_id: upload2 }] }, { expiredAt: until, isTemporary: true });
    await save(
      {
        attachments: [{ file_id: attachment }],
        content: [{ type: 'image_file', image_file: { file_id: image } }],
      },
      { isTemporary: false },
    );

    expect(await state(upload1)).toEqual({ expiredAt: null, retentionHold: early });
    expect(await state(upload2)).toEqual({ expiredAt: until, retentionHold: null });
    expect(await state(attachment)).toEqual({ expiredAt: null, retentionHold: early });
    expect(await state(image)).toEqual({ expiredAt: null, retentionHold: early });
  });

  it('keeps an upload that expired and was not swept yet @scenario:message-attached-after-expiry-keeps-the-upload', async () => {
    const now = new Date();
    const expired = new Date(now.getTime() - 1000);
    const file = await upload({ expiredAt: expired });
    expect((await methods.getExpiredFiles(10, { now })).map((f) => f.file_id)).toEqual([file]);

    const before = Date.now();
    await save({ files: [{ file_id: file }] }, { isTemporary: false });

    expect(await methods.getExpiredFiles(10, { now })).toEqual([]);
    const { expiredAt, retentionHold } = await state(file);
    expect(expiredAt).toBeNull();
    expect(retentionHold?.getTime()).toBeGreaterThanOrEqual(before + DAY);
    expect(retentionHold?.getTime()).toBeGreaterThan(expired.getTime());
  });

  it('keeps the upload when it is saved between the sweep snapshot and its claim @scenario:message-saved-between-snapshot-and-claim-keeps-the-upload', async () => {
    const file = await upload({ expiredAt: new Date(Date.now() - 1000) });
    const seen = await claimOf(file);

    await save({ files: [{ file_id: file }] }, { isTemporary: false });

    expect(await methods.acquireFileDeletion(seen)).toBeNull();
    expect((await state(file)).expiredAt).toBeNull();
  });

  it('is saved with its reference when a deletion claim got there first @scenario:message-saved-after-a-claim-leaves-the-file-alone', async () => {
    const expired = new Date(Date.now() - 1000);
    const file = await upload({ expiredAt: expired });
    expect(await methods.acquireFileDeletion(await claimOf(file))).toEqual({ resumed: false });

    const saved = await save({ files: [{ file_id: file }] }, { isTemporary: false });

    expect(saved?.files).toEqual([expect.objectContaining({ file_id: file })]);
    expect(await state(file)).toEqual({ expiredAt: expired, retentionHold: null });
  });

  it('leaves the upload held when saving the message fails @scenario:failed-save-leaves-the-upload-held', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const file = await upload({ expiredAt: early });
    jest.spyOn(Message, 'findOneAndUpdate').mockImplementation(() => {
      throw new Error('write failed');
    });

    await expect(save({ files: [{ file_id: file }] }, { isTemporary: false })).rejects.toThrow(
      'write failed',
    );

    expect(await state(file)).toEqual({ expiredAt: null, retentionHold: early });
  });

  it('touches no file when it references none @scenario:message-without-uploads-holds-nothing', async () => {
    const find = jest.spyOn(File, 'find');
    const updateMany = jest.spyOn(File, 'updateMany');

    await save({ text: 'nothing attached' }, { isTemporary: false });

    expect(find).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('a conversation that lists uploads', () => {
  it('holds them for as long as the conversation lives @scenario:conversation-files-are-held', async () => {
    const early = new Date(Date.now() + 3 * DAY);
    const until = new Date(Date.now() + 9 * DAY);
    const permanent = await upload({ expiredAt: early });
    const dated = await upload({ expiredAt: early });
    const convo = { title: 'chat', endpoint: 'openAI' };

    await methods.saveConvo(
      { userId: user, isTemporary: false },
      { conversationId: randomUUID(), ...convo, files: [permanent] },
    );
    await methods.saveConvo(
      { userId: user, isTemporary: true, expiredAt: until },
      { conversationId: randomUUID(), ...convo, files: [dated] },
    );

    expect(await state(permanent)).toEqual({ expiredAt: null, retentionHold: early });
    expect(await state(dated)).toEqual({ expiredAt: until, retentionHold: null });
  });
});

describe('a batch of copies', () => {
  it('holds the uploads its rows reference @scenario:bulk-save-holds-the-copied-uploads', async () => {
    const early = new Date(Date.now() + DAY);
    const until = new Date(Date.now() + 9 * DAY);
    const shared = await upload({ expiredAt: early });
    const dated = await upload({ expiredAt: early });
    const conversationId = randomUUID();
    const row = (extra: Record<string, unknown>) => ({
      messageId: randomUUID(),
      conversationId,
      user,
      text: 'copy',
      isCreatedByUser: true,
      ...extra,
    });

    await methods.bulkSaveConvos([
      { conversationId, user, title: 'copy', endpoint: 'openAI', files: [dated], expiredAt: until },
    ]);
    await methods.bulkSaveMessages([
      row({ files: [{ file_id: shared }], expiredAt: until }),
      row({ files: [{ file_id: shared }, { file_id: dated }] }),
      row({ attachments: [{ file_id: shared }], expiredAt: until }),
    ]);

    expect(await state(shared)).toEqual({ expiredAt: null, retentionHold: until });
    expect(await state(dated)).toEqual({ expiredAt: null, retentionHold: until });
  });
});

describe('a large batch of copies', () => {
  it('costs the same round trips however many deadlines its rows have @scenario:bulk-hold-round-trips-do-not-grow-with-deadlines', async () => {
    const early = new Date(Date.now() + DAY);
    const ends = [3, 4, 5, 6].map((days) => new Date(Date.now() + days * DAY));
    const files = await Promise.all(ends.map(() => upload({ expiredAt: early })));
    const conversationId = randomUUID();
    const row = (file_id: string, expiredAt?: Date) => ({
      messageId: randomUUID(),
      conversationId,
      user,
      text: 'copy',
      isCreatedByUser: true,
      files: [{ file_id }],
      ...(expiredAt ? { expiredAt } : {}),
    });
    const updateMany = jest.spyOn(File, 'updateMany');
    const bulkWrite = jest.spyOn(File, 'bulkWrite');

    await methods.bulkSaveMessages([
      ...files.map((file, index) => row(file, ends[index])),
      row(files[0]),
    ]);

    // The row that never ends keeps its file, and the later of its own deadlines is the mark.
    expect(await state(files[0])).toEqual({ expiredAt: null, retentionHold: ends[0] });
    for (const [index, file] of files.slice(1).entries()) {
      expect(await state(file)).toEqual({ expiredAt: ends[index + 1], retentionHold: null });
    }
    expect(updateMany).not.toHaveBeenCalled();
    // One bulk write for the file that never ends, one for the dated ones.
    expect(bulkWrite).toHaveBeenCalledTimes(2);
  });
});

describe('a shared link', () => {
  it('holds the files it snapshots for as long as it lives @scenario:shared-link-holds-its-file-snapshots', async () => {
    const early = new Date(Date.now() + DAY);
    const until = new Date(Date.now() + 9 * DAY);
    const later = new Date(Date.now() + 30 * DAY);
    const first = await upload({ expiredAt: early });
    const second = await upload({ expiredAt: early });
    const conversationId = randomUUID();
    await Conversation.create({ conversationId, user, title: 'shared', endpoint: 'openAI' });
    const message = (file_id: string) => ({
      user,
      conversationId,
      messageId: randomUUID(),
      text: 'with a file',
      isCreatedByUser: true,
      files: [{ file_id }],
    });
    await Message.create([message(first), message(second)]);

    const created = await methods.createSharedLink(user, conversationId, undefined, until);

    expect(await state(first)).toEqual({ expiredAt: until, retentionHold: null });
    expect(await state(second)).toEqual({ expiredAt: until, retentionHold: null });

    await methods.updateSharedLink(user, created.shareId, undefined, later);
    expect(await state(first)).toEqual({ expiredAt: later, retentionHold: null });

    await methods.updateSharedLink(user, created.shareId, undefined, null);
    expect(await state(first)).toEqual({ expiredAt: null, retentionHold: later });
    expect(await state(second)).toEqual({ expiredAt: null, retentionHold: later });
  });
});
