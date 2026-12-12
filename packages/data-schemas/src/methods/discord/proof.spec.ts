import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { eraseChannelPersistenceForUser } from '../channelErasure';
import { createDiscordProofModel } from '~/models/discord/proof';
import { tenantStorage } from '~/config/tenantContext';
import { createDiscordProofStorage } from './proof';
import { createModels } from '~/models';

describe.each(['standalone', 'replica set'])('Discord identity proof state on %s', (topology) => {
  const db = new mongoose.Mongoose();
  const tenant = 'proof-state';
  const scope = <T>(work: () => Promise<T>, tenantId = tenant) =>
    tenantStorage.run({ tenantId }, work);
  const user = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  let mongo: MongoMemoryServer | MongoMemoryReplSet;
  let store: ReturnType<typeof createDiscordProofStorage>;
  const start = () => ({
    stateHash: randomBytes(32).toString('hex'),
    nonceHash: randomBytes(32).toString('hex'),
    userId: String(user),
    sessionId: String(new mongoose.Types.ObjectId()),
    applicationId: '123456789012345678',
    ticketHash: randomBytes(32).toString('hex'),
    revision: randomUUID(),
    expiresAt: new Date(Date.now() + 60000),
  });
  beforeAll(async () => {
    mongo =
      topology === 'standalone'
        ? await MongoMemoryServer.create()
        : await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await db.connect(mongo.getUri(), { autoIndex: false });
    createModels(db);
    store = createDiscordProofStorage(db);
    await db.models.User.collection.insertMany([
      { _id: user, tenantId: tenant },
      { _id: other, tenantId: tenant },
    ]);
  }, 60000);
  afterAll(async () => {
    await db.disconnect();
    await mongo?.stop();
  });

  it('consumes a state once, for the same tenant, user and browser nonce only', async () => {
    const input = start();
    await expect(scope(() => store.start(input))).resolves.toBe(true);
    const { stateHash, nonceHash, userId } = input;
    const claim = { stateHash, nonceHash, userId };
    await expect(scope(() => store.consume(claim), 'other')).resolves.toBeNull();
    await expect(
      scope(() => store.consume({ ...claim, userId: String(other) })),
    ).resolves.toBeNull();
    await expect(
      scope(() => store.consume({ ...claim, nonceHash: randomBytes(32).toString('hex') })),
    ).resolves.toBeNull();
    const [first, second] = await scope(() =>
      Promise.all([store.consume(claim), store.consume(claim)]),
    );
    const consumed = first ?? second;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(consumed).toMatchObject({
      userId,
      sessionId: input.sessionId,
      ticketHash: input.ticketHash,
      revision: input.revision,
    });
    expect(consumed).not.toHaveProperty('stateHash');
    expect(consumed).not.toHaveProperty('nonceHash');
    await expect(scope(() => store.consume(claim))).resolves.toBeNull();
  });

  it('keeps only the newest open proof per user and ticket', async () => {
    const first = start();
    const second = { ...start(), ticketHash: first.ticketHash };
    await expect(scope(() => store.start(first))).resolves.toBe(true);
    await expect(scope(() => store.start(second))).resolves.toBe(true);
    const claim = ({ stateHash, nonceHash, userId }: typeof first) => ({
      stateHash,
      nonceHash,
      userId,
    });
    await expect(scope(() => store.consume(claim(first)))).resolves.toBeNull();
    await expect(scope(() => store.consume(claim(second)))).resolves.toMatchObject({
      ticketHash: first.ticketHash,
    });
  });

  it('leaves exactly one open proof when two starts for a ticket race', async () => {
    const first = start();
    const second = { ...start(), ticketHash: first.ticketHash };
    await scope(() => Promise.all([store.start(first), store.start(second)]));
    const claim = ({ stateHash, nonceHash, userId }: typeof first) => ({
      stateHash,
      nonceHash,
      userId,
    });
    const results = await scope(() =>
      Promise.all([store.consume(claim(first)), store.consume(claim(second))]),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('refuses expired, malformed and unowned states and never returns an expired one', async () => {
    await expect(
      scope(() => store.start({ ...start(), expiresAt: new Date(Date.now() - 1000) })),
    ).resolves.toBe(false);
    await expect(
      scope(() => store.start({ ...start(), userId: String(new mongoose.Types.ObjectId()) })),
    ).resolves.toBe(false);
    await expect(scope(() => store.start({ ...start(), stateHash: 'state' }))).rejects.toThrow();
    const input = start();
    await scope(() => store.start(input));
    await createDiscordProofModel(db).collection.updateOne(
      { stateHash: input.stateHash },
      { $set: { expiresAt: new Date(0) } },
    );
    await expect(scope(() => store.consume(input))).resolves.toBeNull();
    await expect(createDiscordProofModel(db).collection.countDocuments({})).resolves.toBe(0);
  });

  it('removes a state whose owner stopped being active while it was inserted', async () => {
    const model = createDiscordProofModel(db);
    const input = start();
    const replace = jest.spyOn(model, 'replaceOne').mockImplementationOnce((...args) => {
      replace.mockRestore();
      return model.replaceOne(...args).then(async (created) => {
        await db.models.User.collection.updateOne(
          { _id: user },
          { $set: { agentTriggerDeletionStartedAt: new Date() } },
        );
        return created;
      }) as unknown as ReturnType<typeof model.replaceOne>;
    });
    try {
      await expect(scope(() => store.start(input))).resolves.toBe(false);
      await expect(model.collection.countDocuments({ stateHash: input.stateHash })).resolves.toBe(
        0,
      );
    } finally {
      await db.models.User.collection.updateOne(
        { _id: user },
        { $unset: { agentTriggerDeletionStartedAt: '' } },
      );
    }
  });

  it('erases pending states with the account', async () => {
    const mine = start();
    const theirs = { ...start(), userId: String(other) };
    await scope(async () => {
      await store.start(mine);
      await store.start(theirs);
    });
    await eraseChannelPersistenceForUser(db, { userId: String(user), tenantId: tenant });
    const left = await createDiscordProofModel(db).collection.find({}).toArray();
    expect(left.map((row) => row.userId)).toEqual([String(other)]);
  });
});
