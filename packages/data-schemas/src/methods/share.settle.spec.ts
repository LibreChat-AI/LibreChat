import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createSharedLinkModel } from '~/models/sharedLink';
import { createMessageModel } from '~/models/message';
import { createShareMethods } from './share';

describe('a shared read that crosses a playground insert', () => {
  const instance = new mongoose.Mongoose();
  const Message = createMessageModel(instance);
  const Share = createSharedLinkModel(instance);
  const methods = createShareMethods(instance);
  const owner = 'owner';
  let database: MongoMemoryServer;

  beforeAll(async () => {
    database = await MongoMemoryServer.create();
    await instance.connect(database.getUri());
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    await Promise.all([Message.deleteMany({}), Share.deleteMany({})]);
  });
  afterAll(async () => {
    await instance.disconnect();
    await database.stop();
  });

  async function seed(fence?: number) {
    const base = { conversationId: 'convo', user: owner, isCreatedByUser: false, text: 't' };
    const [root, child] = await Message.create([
      { ...base, messageId: 'root', parentMessageId: '00000000-0000-0000-0000-000000000000' },
      { ...base, messageId: 'child', parentMessageId: 'root' },
    ]);
    await Share.create({
      shareId: 'share',
      conversationId: 'convo',
      user: owner,
      messages: [root._id, child._id],
      ...(fence && { playgroundFence: fence }),
    });
  }

  /** The insert pins the public edge, bumps the version and moves the child, all before the
   *  messages of a share that was fetched earlier are populated. */
  function insertDuringPopulate() {
    const find = Message.find.bind(Message);
    let inserted = false;
    jest.spyOn(Message, 'find').mockImplementation(((...args: Parameters<typeof find>) => {
      if (!inserted) {
        inserted = true;
        const query = find(...args);
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await Share.updateOne(
            { shareId: 'share' },
            {
              $set: { publicParents: [{ messageId: 'child', parentMessageId: 'root' }] },
              $inc: { __v: 1 },
            },
            { timestamps: false },
          );
          await Message.updateOne({ messageId: 'child' }, { parentMessageId: 'private-insert' });
          return exec();
        }) as typeof query.exec;
        return query;
      }
      return find(...args);
    }) as unknown as typeof Message.find);
  }

  it('retries so the retained public parent still applies', async () => {
    await seed(1);
    insertDuringPopulate();
    const result = await methods.getSharedMessages('share');
    const [root, child] = result!.messages;
    expect(child.parentMessageId).toBe(root.messageId);
  });

  it('retries a share that was not fenced when it was loaded', async () => {
    await seed();
    insertDuringPopulate();
    const result = await methods.getSharedMessages('share');
    const [root, child] = result!.messages;
    expect(child.parentMessageId).toBe(root.messageId);
  });

  it('gives up with a retryable error while the history keeps changing', async () => {
    await seed(1);
    const find = Message.find.bind(Message);
    jest.spyOn(Message, 'find').mockImplementation(((...args: Parameters<typeof find>) => {
      const query = find(...args);
      const exec = query.exec.bind(query);
      query.exec = (async () => {
        await Share.updateOne({ shareId: 'share' }, { $inc: { __v: 1 } }, { timestamps: false });
        return exec();
      }) as typeof query.exec;
      return query;
    }) as unknown as typeof Message.find);
    await expect(methods.getSharedMessages('share')).rejects.toMatchObject({
      code: 'SHARE_FETCH_ERROR',
    });
  });
});
