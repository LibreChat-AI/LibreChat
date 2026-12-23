/** Requires fresh, disposable loopback Meili and Mongo fixtures. */
const { randomUUID } = require('node:crypto');
const { MeiliSearch } = require('meilisearch');
const mongoose = require('mongoose');

const host = process.env.TEST_MEILI_RETENTION_URL;
const mongo = process.env.TEST_MEILI_RETENTION_MONGO;
const loopback = /^https?:\/\/127\.0\.0\.1:\d+\/?$/;
const localMongo = /^mongodb:\/\/127\.0\.0\.1:\d+\/?$/;
const fixture = host && mongo ? describe : describe.skip;

fixture('Meilisearch retention with real services', () => {
  const apiKey = 'synthetic-retention-test-key';
  let client;
  let Message;
  let Conversation;
  let runAsSystem;
  const expires = '_retentionExpiresAt';
  const wait = async (task) => {
    const result = await client.waitForTask((await task).taskUid);
    expect(result.status).toBe('succeeded');
  };
  const eventually = async (predicate, timeout = 10_000) => {
    const end = Date.now() + timeout;
    while (!(await predicate())) {
      if (Date.now() >= end) throw new Error('Timed out waiting for fixture');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  beforeAll(async () => {
    if (!loopback.test(host) || !localMongo.test(mongo)) {
      throw new Error('Only disposable loopback fixtures are supported');
    }
    client = new MeiliSearch({ host, apiKey });
    // Fail before touching indexes if this is not an empty disposable instance.
    if ((await client.getIndexes()).results.length > 0) {
      throw new Error('Meili fixture must start with no indexes');
    }
    await wait(client.createIndex('messages', { primaryKey: 'messageId' }));
    await wait(client.createIndex('convos', { primaryKey: 'conversationId' }));
    for (const uid of ['messages', 'convos']) {
      await wait(client.index(uid).updateSettings({ filterableAttributes: ['user'] }));
    }
    process.env.SEARCH = 'true';
    process.env.MEILI_HOST = host;
    process.env.MEILI_MASTER_KEY = apiKey;
    const schemas = require('@librechat/data-schemas');
    runAsSystem = schemas.runAsSystem;
    await mongoose.connect(mongo, { dbName: `meili-retention-${randomUUID()}`, autoIndex: false });
    ({ Message, Conversation } = schemas.createModels(mongoose));
  }, 20_000);

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('removes owned entries in bounded batches after expiry, even after Mongo TTL', async () => {
    const messages = client.index('messages');
    const convos = client.index('convos');
    const user = 'synthetic-owner';
    const conversationId = 'retained-conversation';
    const expiredAt = new Date(Date.now() + 5_000);
    const common = { user, conversationId, isTemporary: false, expiredAt };
    await runAsSystem(async () => {
      await Conversation.create({ ...common, title: 'retention fixture', endpoint: 'openAI' });
      await Message.findOneAndUpdate(
        { messageId: 'ttl-orphan', user },
        { ...common, text: 'retention fixture' },
        { upsert: true, returnDocument: 'after' },
      );
      await Message.collection.insertOne({
        ...common,
        messageId: 'bulk',
        text: 'retention fixture',
      });
      await Message.syncWithMeili();
    });
    await wait(messages.addDocuments([{ messageId: 'legacy', user, text: 'legacy control' }]));
    await runAsSystem(async () => {
      await Message.findOneAndUpdate(
        { messageId: 'future', user },
        { ...common, expiredAt: new Date(Date.now() + 60_000), text: 'future control' },
        { upsert: true, returnDocument: 'after' },
      );
    });
    await eventually(async () => {
      const docs = await messages.getDocuments();
      return (
        docs.results.some((doc) => doc.messageId === 'future') &&
        docs.results.filter((doc) => doc[expires] === expiredAt.getTime()).length === 2
      );
    });
    expect(await convos.getDocument(conversationId)).toMatchObject({
      user,
      [expires]: expiredAt.getTime(),
    });
    // Enable the real TTL monitor for just this row. Advancing the sweep's clock would
    // not exercise the case where the database no longer has the candidate.
    await Message.collection.createIndex(
      { expiredAt: 1 },
      { expireAfterSeconds: 0, partialFilterExpression: { messageId: 'ttl-orphan' } },
    );
    await eventually(async () => !(await Message.collection.findOne({ messageId: 'ttl-orphan' })));
    const sweep = () => runAsSystem(() => Message.cleanupExpiredMeiliIndex(1, async () => true));
    await sweep();
    expect((await messages.getDocuments()).total).toBe(3);
    await sweep();
    expect((await messages.getDocuments()).results.map((doc) => doc.messageId).sort()).toEqual([
      'future',
      'legacy',
    ]);
    await runAsSystem(() => Conversation.cleanupExpiredMeiliIndex(1, async () => true));
    expect((await convos.getDocuments()).total).toBe(0);
    expect(await Message.collection.findOne({ messageId: 'bulk' })).toMatchObject({ expiredAt });
    expect(await Conversation.collection.findOne({ conversationId })).toMatchObject({ expiredAt });
    expect((await messages.getSettings()).filterableAttributes).toContain('user');
    expect((await messages.search('legacy', { filter: `user = "${user}"` })).hits).toHaveLength(1);
  }, 20_000);

  it('preserves a refreshed projection and makes no deletion after losing the fence', async () => {
    const index = client.index('messages');
    const messageId = 'refreshed';
    const user = 'synthetic-owner';
    await wait(index.addDocuments([{ messageId, user, [expires]: 1 }]));
    await runAsSystem(() => Message.cleanupExpiredMeiliIndex(1, async () => false));
    expect(await index.getDocument(messageId)).toMatchObject({ [expires]: 1 });
    await runAsSystem(() =>
      Message.cleanupExpiredMeiliIndex(1, async () => {
        await wait(index.updateDocuments([{ messageId, [expires]: null }]));
        return true;
      }),
    );
    expect(await index.getDocument(messageId)).toMatchObject({ user, [expires]: null });
  });
});
