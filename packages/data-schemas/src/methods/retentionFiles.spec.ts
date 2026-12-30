import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { FileContext, RetentionMode } from 'librechat-data-provider';
import type {
  IConversation,
  IMessage,
  IMongoFile,
  ISharedLink,
  IChatProjectDocument,
  IScheduleDocument,
  IAgent,
} from '~/types';
import { createConversationRetention } from './retention';
import { holdFiles } from './fileHolds';
import { createModels } from '~/models';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const DAY = 24 * 60 * 60 * 1000;
const ephemeral = { retentionMode: RetentionMode.EPHEMERAL };

let server: InstanceType<typeof MongoMemoryServer>;
let methods: ReturnType<typeof createMethods>;
let Conversation: mongoose.Model<IConversation>;
let Message: mongoose.Model<IMessage>;
let File: mongoose.Model<IMongoFile>;
let ChatProject: mongoose.Model<IChatProjectDocument>;
let Schedule: mongoose.Model<IScheduleDocument>;
let Agent: mongoose.Model<IAgent>;
let SharedLink: mongoose.Model<ISharedLink>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  Conversation = mongoose.models.Conversation as mongoose.Model<IConversation>;
  Message = mongoose.models.Message as mongoose.Model<IMessage>;
  File = mongoose.models.File as mongoose.Model<IMongoFile>;
  ChatProject = mongoose.models.ChatProject as mongoose.Model<IChatProjectDocument>;
  Schedule = mongoose.models.Schedule as mongoose.Model<IScheduleDocument>;
  Agent = mongoose.models.Agent as mongoose.Model<IAgent>;
  SharedLink = mongoose.models.SharedLink as mongoose.Model<ISharedLink>;
  methods = createMethods(mongoose);
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  await File.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await Promise.all([
    Conversation.deleteMany({}),
    Message.deleteMany({}),
    File.deleteMany({}),
    ChatProject.deleteMany({}),
    Schedule.deleteMany({}),
    Agent.deleteMany({}),
    SharedLink.deleteMany({}),
  ]);
});

const objectId = () => new mongoose.Types.ObjectId().toString();
const expiry = async (file_id: string) =>
  (await File.findOne({ file_id }).lean())?.expiredAt ?? null;
const hold = async (file_id: string) =>
  (await File.findOne({ file_id }).select('+retentionHold').lean())?.retentionHold ?? null;

async function upload(user: string, file_id: string, extra: Partial<IMongoFile> = {}) {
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
}

async function chat(
  user: string,
  files: string[],
  extra: Partial<IConversation> & { tenantId?: string } = {},
) {
  const conversationId = randomUUID();
  await Conversation.create({
    user,
    conversationId,
    title: 'Chat',
    endpoint: 'openAI',
    ...extra,
  });
  await Message.create({
    user,
    conversationId,
    messageId: randomUUID(),
    text: 'Chat',
    isCreatedByUser: true,
    files: files.map((file_id) => ({ file_id })),
    ...(extra.expiredAt && { expiredAt: extra.expiredAt, isTemporary: true }),
    ...(extra.tenantId && { tenantId: extra.tenantId }),
  });
  return conversationId;
}

/**
 * A legacy chat and a permanent fork share one upload, then the administrator forces ephemeral
 * retention and the first write converts the original. The upload keeps no deadline for the fork.
 * A `dated` chat that already holds the upload joins them first.
 */
async function shared(dated?: Date) {
  const user = objectId();
  const file = randomUUID();
  const original = await chat(user, [file]);
  const fork = await chat(user, [file]);
  await upload(user, file, { conversationId: original });
  if (dated) await chat(user, [file], { expiredAt: dated, isTemporary: true });
  const deadline = await methods.stampForcedRetention(
    { userId: user, interfaceConfig: ephemeral },
    { conversationId: original },
  );
  if (!deadline) throw new Error('the original was not converted');
  return { user, file, original, fork, deadline };
}

/** Records when each holder lookup starts and ends, in order. */
function traceLookups(): string[] {
  const events: string[] = [];
  const models = { Conversation, Message, ChatProject, Schedule, Agent } as unknown as Record<
    string,
    mongoose.Model<never>
  >;
  for (const [name, model] of Object.entries(models)) {
    const find = model.find.bind(model);
    jest.spyOn(model, 'find').mockImplementation(((...args: Parameters<typeof find>) => {
      const query = find(...args);
      const cursor = query.cursor.bind(query);
      query.cursor = ((...options: Parameters<typeof cursor>) => {
        const real = cursor(...options);
        return {
          [Symbol.asyncIterator]() {
            const iterator = real[Symbol.asyncIterator]();
            events.push(`start ${name}`);
            return {
              async next() {
                const result = await iterator.next();
                if (result.done) events.push(`end ${name}`);
                return result;
              },
            };
          },
        };
      }) as unknown as typeof query.cursor;
      return query;
    }) as unknown as typeof model.find);
  }
  return events;
}

const gone = async (conversationId: string) => {
  await Message.deleteMany({ conversationId });
  await Conversation.deleteOne({ conversationId });
};

describe('files kept by a permanent holder', () => {
  it('keeps no deadline for the upload and marks the one retention selected', async () => {
    const { file, deadline } = await shared();
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(deadline);
  });

  it('marks the latest deadline among the dated holders', async () => {
    const later = new Date(Date.now() + 400 * DAY);
    const { file } = await shared(later);
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(later);
  });

  it('leaves a marked upload to the release when the last permanent holder converts', async () => {
    const { user, file, fork, deadline: marked } = await shared();
    const deadline = await methods.stampForcedRetention(
      { userId: user, interfaceConfig: ephemeral },
      { conversationId: fork },
    );
    expect(deadline).toBeInstanceOf(Date);
    // A mark is what keeps a hold a holder took after the conversion read them, so only the
    // release, which reads the holders again before it clears one, dates the upload.
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(marked);

    const now = new Date((deadline as Date).getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(marked);
    expect(await hold(file)).toBeNull();
  });

  it('ends a share of the converted chat with its upload, as the conversion dates both alike', async () => {
    const user = objectId();
    const file = randomUUID();
    const original = await chat(user, [file]);
    await upload(user, file, { conversationId: original });
    const link = await SharedLink.create({
      user,
      shareId: randomUUID(),
      conversationId: original,
      fileSnapshots: [{ file_id: file }],
    });

    const deadline = await methods.stampForcedRetention(
      { userId: user, interfaceConfig: ephemeral },
      { conversationId: original },
    );

    // The chat's own share is not a holder that outlasts it: it gets the chat's deadline too.
    expect(deadline).toBeInstanceOf(Date);
    expect(await expiry(file)).toEqual(deadline);
    expect((await SharedLink.findById(link._id).lean())?.expiredAt).toEqual(deadline);
    expect(await hold(file)).toBeNull();
  });

  it('leaves a skill_file upload undated and unmarked when its chat converts', async () => {
    const user = objectId();
    const [skill, plain] = [randomUUID(), randomUUID()];
    const original = await chat(user, [skill, plain]);
    await upload(user, skill, { conversationId: original, context: FileContext.skill_file });
    await upload(user, plain, { conversationId: original });

    const deadline = await methods.stampForcedRetention(
      { userId: user, interfaceConfig: ephemeral },
      { conversationId: original },
    );

    expect(deadline).toBeInstanceOf(Date);
    expect(await expiry(plain)).toEqual(deadline);
    expect(await expiry(skill)).toBeNull();
    expect(await hold(skill)).toBeNull();
  });

  it('does not date a file a holder took after the conversion read the holders @scenario:conversion-keeps-a-hold-taken-after-the-scan', async () => {
    const user = objectId();
    const file = randomUUID();
    const original = await chat(user, [file]);
    await upload(user, file, {
      conversationId: original,
      expiredAt: new Date(Date.now() + 5 * DAY),
    });
    // A permanent project takes the upload after the conversion has read the holders and before it
    // writes the deadline it chose.
    const updateMany = File.updateMany.bind(File);
    jest
      .spyOn(File, 'updateMany')
      .mockImplementationOnce(((...args: Parameters<typeof updateMany>) =>
        holdFiles(mongoose, [file], { user }, {}).then(() =>
          updateMany(...args),
        )) as unknown as typeof File.updateMany);

    const deadline = await methods.stampForcedRetention(
      { userId: user, interfaceConfig: ephemeral },
      { conversationId: original },
    );

    expect(deadline).toBeInstanceOf(Date);
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).not.toBeNull();
  });

  it('does not look at an upload a holder has just taken until its reference is saved @scenario:hold-keeps-a-due-release-off-an-upload', async () => {
    const user = objectId();
    const file = randomUUID();
    await upload(user, file, { retentionHold: new Date(Date.now() - DAY) });
    // The permanent chat's hold runs first and pushes the due mark out, so a release that runs
    // before the message is saved has nothing due to date.
    await holdFiles(mongoose, [file], { user }, {});
    expect(await methods.releaseHeldFiles(100, { now: new Date(Date.now() + 60_000) })).toEqual({
      examined: 0,
      released: 0,
    });

    await methods.saveMessage(
      { userId: user, isTemporary: false },
      {
        conversationId: randomUUID(),
        messageId: randomUUID(),
        text: 'keeps the upload',
        isCreatedByUser: true,
        files: [{ file_id: file }],
      },
    );

    // When the mark is due again the release finds the saved reference and keeps the upload.
    const later = new Date(Date.now() + 2 * DAY);
    expect(await methods.releaseHeldFiles(100, { now: later })).toEqual({
      examined: 1,
      released: 0,
    });
    expect(await expiry(file)).toBeNull();
  });

  it('reads only the marked files to find the ones that are due', async () => {
    const user = objectId();
    const past = new Date(Date.now() - DAY);
    for (let index = 0; index < 30; index++) await upload(user, randomUUID());
    for (let index = 0; index < 3; index++)
      await upload(user, randomUUID(), { retentionHold: past });

    const plan = await File.find({ retentionHold: { $lte: new Date() }, trashedAt: null })
      .sort({ retentionHold: 1 })
      .limit(10)
      .explain('executionStats');
    const stats = (plan as unknown as { executionStats: { totalDocsExamined: number } })
      .executionStats;
    expect(stats.totalDocsExamined).toBe(3);
  });
});

describe('releasing files kept by a permanent holder', () => {
  it('dates the upload at the original deadline once the fork is gone @scenario:shared-upload-expires-with-original-after-fork-deleted', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await methods.deleteConvos(user, { conversationId: fork });

    // The original and its upload are both still live, so there is nothing to decide yet.
    const early = new Date(deadline.getTime() - 1000);
    expect(await methods.releaseHeldFiles(100, { now: early })).toEqual({
      examined: 0,
      released: 0,
    });
    expect(await expiry(file)).toBeNull();
    expect(await Conversation.countDocuments({ conversationId: original })).toBe(1);

    // When the original expires, the upload expires with it instead of outliving it.
    expect(await methods.releaseHeldFiles(100, { now: deadline })).toEqual({
      examined: 1,
      released: 1,
    });
    expect(await expiry(file)).toEqual(deadline);
    expect(await hold(file)).toBeNull();
  });

  it('dates the upload at once when the original expired before the fork was deleted @scenario:shared-upload-expires-after-original-and-fork-are-gone', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(deadline);
    const expired = await methods.getExpiredFiles(10, { now });
    expect(expired.map((record) => record.file_id)).toEqual([file]);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 0, released: 0 });
  });

  it('never dates a plain library upload @scenario:plain-library-upload-is-never-dated', async () => {
    const user = objectId();
    const file = randomUUID();
    const conversationId = await chat(user, [file]);
    await upload(user, file, { conversationId });
    await methods.deleteConvos(user, { conversationId });

    const now = new Date(Date.now() + 365 * DAY);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 0, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toBeNull();
  });

  it('keeps the upload while a permanent fork remains and looks again a day later @scenario:upload-stays-while-a-permanent-fork-exists', async () => {
    const { user, file, fork, deadline } = await shared();
    const now = new Date(deadline.getTime() + 1000);

    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(new Date(now.getTime() + DAY));

    const sooner = new Date(now.getTime() + DAY - 1);
    expect(await methods.releaseHeldFiles(100, { now: sooner })).toEqual({
      examined: 0,
      released: 0,
    });

    await methods.deleteConvos(user, { conversationId: fork });
    const next = new Date(now.getTime() + DAY);
    expect(await methods.releaseHeldFiles(100, { now: next })).toEqual({
      examined: 1,
      released: 1,
    });
    expect(await expiry(file)).toEqual(next);
  });

  it('keeps an upload that a permanent attachment reached while it was being dated @scenario:attach-during-release-keeps-the-upload', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });

    // The attachment lands after the holders were read and after the deadline was written.
    const write = File.updateMany.bind(File);
    let attached: Promise<string> | undefined;
    jest.spyOn(File, 'updateMany').mockImplementation(((...args: Parameters<typeof write>) =>
      (async () => {
        const result = await write(...args);
        attached ??= chat(user, [file]);
        await attached;
        return result;
      })()) as unknown as typeof File.updateMany);

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(new Date(now.getTime() + DAY));
  });

  it('keeps an upload that a dated chat attached while it was being dated until that chat ends @scenario:dated-attach-during-release-extends-the-upload', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });

    const later = new Date(deadline.getTime() + 10 * DAY);
    const write = File.updateMany.bind(File);
    let attached: Promise<string> | undefined;
    jest.spyOn(File, 'updateMany').mockImplementation(((...args: Parameters<typeof write>) =>
      (async () => {
        const result = await write(...args);
        attached ??= chat(user, [file], { expiredAt: later, isTemporary: true });
        await attached;
        return result;
      })()) as unknown as typeof File.updateMany);

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(later);
    expect(await hold(file)).toBeNull();
  });

  it('counts a conversation file list and a message attachment as holders', async () => {
    const user = objectId();
    const [listed, attached, free] = [randomUUID(), randomUUID(), randomUUID()];
    const past = new Date(Date.now() - DAY);
    for (const file of [listed, attached, free]) {
      await upload(user, file, { retentionHold: past });
    }
    await Conversation.create({
      user,
      conversationId: randomUUID(),
      title: 'Listed',
      endpoint: 'openAI',
      files: [listed],
    });
    const conversationId = await chat(user, []);
    await Message.updateOne({ conversationId }, { $set: { attachments: [{ file_id: attached }] } });

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 3, released: 1 });
    expect(await expiry(free)).toEqual(past);
    expect(await expiry(listed)).toBeNull();
    expect(await expiry(attached)).toBeNull();
  });

  it('releases more files than one holder lookup carries', async () => {
    const user = objectId();
    const marks = Array.from({ length: 300 }, (_, index) => new Date(Date.now() - DAY - index));
    const files = marks.map(() => randomUUID());
    await File.insertMany(
      files.map((file_id, index) => ({
        user,
        file_id,
        context: 'message_attachment',
        filename: 'upload',
        filepath: 'upload.txt',
        type: 'text/plain',
        bytes: 1,
        retentionHold: marks[index],
      })),
    );
    // The newest mark sits in the second batch of holder lookups.
    await chat(user, [files[0]]);

    expect(await methods.releaseHeldFiles(300)).toEqual({ examined: 300, released: 299 });
    expect(await expiry(files[0])).toBeNull();
    expect(await File.countDocuments({ expiredAt: { $ne: null } })).toBe(299);
  });

  it('keeps a release provisional until the holders are read again @scenario:release-failure-keeps-the-upload-out-of-the-sweep', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });
    const now = new Date(deadline.getTime() + 1000);

    // The second read of the holders fails after the deadline was written.
    const find = Conversation.find.bind(Conversation);
    let reads = 0;
    const spy = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => {
      if (++reads === 2) throw new Error('query timed out');
      return find(...args);
    }) as unknown as typeof Conversation.find);
    await expect(methods.releaseHeldFiles(100, { now })).rejects.toThrow('query timed out');
    spy.mockRestore();

    // Dated, still marked, and out of the sweep's reach until a pass confirms it.
    expect(await expiry(file)).toEqual(deadline);
    expect(await hold(file)).toEqual(deadline);
    expect(await methods.getExpiredFiles(10, { now })).toEqual([]);

    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await hold(file)).toBeNull();
    const expired = await methods.getExpiredFiles(10, { now });
    expect(expired.map((record) => record.file_id)).toEqual([file]);
  });

  it('takes back a provisional release that a permanent attachment reached', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });
    const now = new Date(deadline.getTime() + 1000);
    const find = Conversation.find.bind(Conversation);
    let reads = 0;
    const spy = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => {
      if (++reads === 2) throw new Error('query timed out');
      return find(...args);
    }) as unknown as typeof Conversation.find);
    await expect(methods.releaseHeldFiles(100, { now })).rejects.toThrow('query timed out');
    spy.mockRestore();
    await chat(user, [file]);

    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(new Date(now.getTime() + DAY));
    expect(await methods.getExpiredFiles(10, { now })).toEqual([]);
  });

  it('keeps an upload a chat project references after the fork is deleted @scenario:project-attached-upload-is-kept-after-the-fork-is-deleted', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await ChatProject.create({ user, name: 'Project', file_ids: [file] });
    await methods.deleteConvos(user, { conversationId: fork });
    const now = new Date(deadline.getTime() + 1000);

    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(new Date(now.getTime() + DAY));

    // Once the project lets go of it, the upload is dated like any other.
    await ChatProject.updateOne({ user }, { $pull: { file_ids: file } });
    const next = new Date(now.getTime() + DAY);
    expect(await methods.releaseHeldFiles(100, { now: next })).toEqual({
      examined: 1,
      released: 1,
    });
    expect(await expiry(file)).toEqual(next);
  });

  it('counts a shared link that serves the upload as a holder, for as long as the link lives @scenario:shared-link-snapshot-is-kept-after-the-fork-is-deleted', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    const snapshot = { fileSnapshots: [{ file_id: file }] };
    const link = await SharedLink.create({
      user,
      shareId: randomUUID(),
      conversationId: randomUUID(),
      ...snapshot,
    });
    await methods.deleteConvos(user, { conversationId: fork });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();

    // A link that ends is a dated holder: the upload lasts as long as it does, then is dated.
    const ends = new Date(now.getTime() + 3 * DAY);
    await SharedLink.updateOne({ _id: link._id }, { $set: { expiredAt: ends } });
    const next = new Date(now.getTime() + DAY);
    expect(await methods.releaseHeldFiles(100, { now: next })).toEqual({
      examined: 1,
      released: 1,
    });
    expect(await expiry(file)).toEqual(ends);
  });

  it('keeps an upload a permanent chat references after the release dated it and before the next sweep @scenario:attach-after-release-before-the-next-sweep-keeps-the-upload', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });
    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect((await methods.getExpiredFiles(10, { now })).map((record) => record.file_id)).toEqual([
      file,
    ]);

    await methods.saveMessage(
      { userId: user, isTemporary: false },
      {
        conversationId: randomUUID(),
        messageId: randomUUID(),
        text: 'reuses the upload',
        isCreatedByUser: true,
        files: [{ file_id: file }],
      },
    );

    expect(await methods.getExpiredFiles(10, { now })).toEqual([]);
    expect(await expiry(file)).toBeNull();
    expect((await hold(file))?.getTime()).toBeGreaterThanOrEqual(deadline.getTime());
  });

  it('keeps a queued upload for good once a permanent chat references it', async () => {
    const user = objectId();
    const file = randomUUID();
    const mark = new Date(Date.now() - DAY);
    await upload(user, file, { retentionHold: mark, queuedUploadHold: mark });
    await chat(user, [file]);

    expect(await methods.releaseHeldFiles()).toEqual({ examined: 1, released: 0 });
    expect(await hold(file)).toBeNull();
    expect(await expiry(file)).toBeNull();
  });

  it('counts a schedule that references the upload as a holder', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await Schedule.collection.insertOne({ user, file_ids: [file] });
    await methods.deleteConvos(user, { conversationId: fork });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
  });

  it.each([
    ['a steer', (file_id: string) => ({ type: 'steer', steer: 'use this', files: [{ file_id }] })],
    ['a provider file part', (file_id: string) => ({ type: 'file', file: { file_id } })],
    ['a generated image', (file_id: string) => ({ type: 'image_file', image_file: { file_id } })],
    ['a bare file id', (file_id: string) => ({ type: 'file', file_id })],
  ])('counts %s in a message as a holder', async (_name, part) => {
    const user = objectId();
    const [held, free] = [randomUUID(), randomUUID()];
    const past = new Date(Date.now() - DAY);
    for (const file of [held, free]) await upload(user, file, { retentionHold: past });
    const conversationId = await chat(user, []);
    await Message.updateOne(
      { conversationId },
      { $set: { content: [{ type: 'text' }, part(held)] } },
    );

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 2, released: 1 });
    expect(await expiry(held)).toBeNull();
    expect(await expiry(free)).toEqual(past);
  });

  it('keeps an upload that a permanent chat reuses in a steer after the fork is deleted @scenario:steer-attached-upload-is-kept-after-the-fork-is-deleted', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    const reuse = await chat(user, []);
    await Message.updateOne(
      { conversationId: reuse },
      { $set: { content: [{ type: 'steer', steer: 'use this', files: [{ file_id: file }] }] } },
    );
    await methods.deleteConvos(user, { conversationId: fork });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(new Date(now.getTime() + DAY));
  });

  it('keeps an upload that an agent holds as a tool resource @scenario:agent-attached-upload-is-kept-after-the-fork-is-deleted', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await Agent.collection.insertOne({
      id: `agent_${randomUUID()}`,
      author: user,
      tool_resources: { file_search: { file_ids: [file] } },
    });
    await methods.deleteConvos(user, { conversationId: fork });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
  });

  it('starts every holder lookup before any of them finishes', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });
    const events = traceLookups();

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(deadline);
    const first = events.findIndex((event) => event.startsWith('end'));
    expect(events.slice(0, first).sort()).toEqual([
      'start Agent',
      'start ChatProject',
      'start Conversation',
      'start Message',
      'start Schedule',
    ]);
  });

  it('runs the holder lookups one at a time inside a transaction session', async () => {
    const user = objectId();
    const file = randomUUID();
    const original = await chat(user, [file]);
    await upload(user, file, { conversationId: original });
    const events = traceLookups();

    const session = await mongoose.startSession();
    try {
      const { stampForcedRetention } = createConversationRetention(mongoose, session);
      await stampForcedRetention(
        { userId: user, interfaceConfig: ephemeral },
        { conversationId: original },
      );
    } finally {
      await session.endSession();
    }

    // The chat's own messages are read first, then the five holder lookups.
    expect(events.length).toBeGreaterThanOrEqual(10);
    events.forEach((event, index) => {
      expect(event.startsWith(index % 2 === 0 ? 'start' : 'end')).toBe(true);
    });
  });

  it('keeps an upload a chat project references undated when a chat converts', async () => {
    const user = objectId();
    const file = randomUUID();
    const original = await chat(user, [file]);
    await upload(user, file, { conversationId: original });
    await ChatProject.create({ user, name: 'Project', file_ids: [file] });
    const deadline = await methods.stampForcedRetention(
      { userId: user, interfaceConfig: ephemeral },
      { conversationId: original },
    );

    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(deadline);
  });

  it('leaves a file alone that a conversion re-marked while it was being released', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });

    const raised = new Date(deadline.getTime() + 30 * DAY);
    const write = File.updateMany.bind(File);
    let marked = false;
    jest.spyOn(File, 'updateMany').mockImplementation(((...args: Parameters<typeof write>) =>
      (async () => {
        if (!marked) {
          marked = true;
          await File.updateOne({ file_id: file }, { $set: { retentionHold: raised } });
        }
        return write(...args);
      })()) as unknown as typeof File.updateMany);

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 0 });
    expect(await expiry(file)).toBeNull();
    expect(await hold(file)).toEqual(raised);
  });

  it('lets a later dated chat extend the deadline @scenario:released-upload-lasts-for-a-later-dated-chat', async () => {
    const { user, file, original, fork, deadline } = await shared();
    await gone(original);
    await methods.deleteConvos(user, { conversationId: fork });
    const later = new Date(deadline.getTime() + 10 * DAY);
    await chat(user, [file], { expiredAt: later, isTemporary: true });

    const now = new Date(deadline.getTime() + 1000);
    expect(await methods.releaseHeldFiles(100, { now })).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(later);
  });

  it('searches for holders in the tenant of the file only @scenario:release-ignores-holders-of-other-tenants', async () => {
    const user = objectId();
    const mine = randomUUID();
    const theirs = randomUUID();
    const past = new Date(Date.now() - DAY);
    await upload(user, mine, { tenantId: 'tenant-a', retentionHold: past });
    await upload(user, theirs, { tenantId: 'tenant-a', retentionHold: past });
    // The same ids are referenced by permanent chats in another tenant and, for one, in this one.
    await chat(objectId(), [mine, theirs], { tenantId: 'tenant-b' });
    await chat(objectId(), [theirs], { tenantId: 'tenant-a' });

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 2, released: 1 });
    expect(await expiry(mine)).toEqual(past);
    expect(await expiry(theirs)).toBeNull();
  });

  it('dates only the records that carry the mark, one tenant and owner at a time', async () => {
    const owner = objectId();
    const stranger = objectId();
    const file = randomUUID();
    const past = new Date(Date.now() - DAY);
    await upload(owner, file, { retentionHold: past });
    await upload(stranger, file);

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 1, released: 1 });
    expect(await File.findOne({ user: owner, file_id: file }).lean()).toMatchObject({
      expiredAt: past,
    });
    expect(
      (await File.findOne({ user: stranger, file_id: file }).lean())?.expiredAt,
    ).toBeUndefined();
  });

  it('looks at no more than the limit, oldest mark first', async () => {
    const user = objectId();
    const marks = [3, 1, 2].map((days) => new Date(Date.now() - days * DAY));
    const files = marks.map(() => randomUUID());
    for (const [index, file] of files.entries()) {
      await upload(user, file, { retentionHold: marks[index] });
    }

    expect(await methods.releaseHeldFiles(2)).toEqual({ examined: 2, released: 2 });
    expect(await expiry(files[0])).toEqual(marks[0]);
    expect(await expiry(files[2])).toEqual(marks[2]);
    expect(await expiry(files[1])).toBeNull();
    expect(await methods.releaseHeldFiles(2)).toEqual({ examined: 1, released: 1 });
    expect(await expiry(files[1])).toEqual(marks[1]);
  });

  it('clears the mark of a file another writer already dated and keeps that deadline', async () => {
    const user = objectId();
    const file = randomUUID();
    const deadline = new Date(Date.now() + DAY);
    await upload(user, file, { expiredAt: deadline, retentionHold: new Date(Date.now() - DAY) });

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 1, released: 1 });
    expect(await expiry(file)).toEqual(deadline);
    expect(await hold(file)).toBeNull();
  });

  it('skips a trashed file until it is restored', async () => {
    const user = objectId();
    const file = randomUUID();
    await upload(user, file, {
      trashedAt: new Date(),
      retentionHold: new Date(Date.now() - DAY),
    });

    expect(await methods.releaseHeldFiles(100)).toEqual({ examined: 0, released: 0 });
    expect(await expiry(file)).toBeNull();
  });
});
