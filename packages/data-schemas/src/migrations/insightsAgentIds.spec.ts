import mongoose from 'mongoose';
import { Collection, MongoServerError } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  backfillInsightsAttribution,
  createInsightsIndexes,
  findMissingInsightsIndexes,
  warnOnUnbackfilledInsights,
} from './insightsAgentIds';
import { createInsightsExclusionModel } from '~/models/insightsExclusion';
import { createResourceLockMethods } from '~/methods/resourceLock';
import { createResourceLockModel } from '~/models/resourceLock';
import { createTransactionModel } from '~/models/transaction';
import { createInsightsMethods } from '~/methods/insights';
import { createConversationModel } from '~/models/convo';
import { createMessageModel } from '~/models/message';
import { createAgentModel } from '~/models/agent';
import { createUserModel } from '~/models/user';
import logger from '~/config/winston';

const conversationId = '11111111-1111-4111-8111-111111111111';
const owner = new mongoose.Types.ObjectId();
let server: MongoMemoryServer;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  await Promise.all([
    createConversationModel(mongoose).init(),
    createMessageModel(mongoose).init(),
    createTransactionModel(mongoose).init(),
    createAgentModel(mongoose).init(),
    createUserModel(mongoose).init(),
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
});

it('builds the reporting indexes a deployment without automatic indexing is missing', async () => {
  const { Message, Transaction } = mongoose.models;
  const exclusions = createInsightsExclusionModel(mongoose);
  await exclusions.init();
  await Promise.all(
    [exclusions, Message, Transaction].map(({ collection }) => collection.dropIndexes()),
  );
  expect(await findMissingInsightsIndexes(mongoose)).toEqual([
    'insightsexclusions.insights_exclusion',
    'insightsexclusions.insights_exclusion_period',
    'messages.insights_root_period',
    'transactions.insights_root_period',
    'transactions.insights_reply_usage',
  ]);
  await createInsightsIndexes(mongoose);
  await createInsightsIndexes(mongoose);
  expect(await findMissingInsightsIndexes(mongoose)).toEqual([]);
  expect(await Message.collection.indexExists('insights_root_period')).toBe(true);
  expect(await Transaction.collection.indexExists('insights_root_period')).toBe(true);
  expect(await Transaction.collection.indexExists('insights_reply_usage')).toBe(true);
  const installed = await exclusions.collection.indexes();
  expect(installed.find(({ name }) => name === 'insights_exclusion')?.unique).toBe(true);
  expect(await exclusions.collection.indexExists('insights_exclusion_period')).toBe(true);
});

it('merges the repeated exclusions of a chat before making them unique', async () => {
  const exclusions = createInsightsExclusionModel(mongoose);
  await exclusions.init();
  await exclusions.collection.dropIndexes();
  const marker = { conversationId, user: owner.toString(), createdAt: new Date() };
  const pending = { holders: 1, unfinished: true };
  await exclusions.collection.insertMany([
    { ...marker, ...pending },
    { ...marker, holders: 1 },
    { ...marker, ...pending, tenantId: 'tenant-a' },
    { ...marker, ...pending, conversationId: 'other' },
  ]);

  await createInsightsIndexes(mongoose);

  const stored = await exclusions
    .find({}, { _id: 0, createdAt: 0, merged: 0 })
    .sort({ holders: -1 })
    .lean();
  expect(stored).toHaveLength(3);
  expect(stored[0]).toEqual({ conversationId, user: owner.toString(), holders: 2 });
  expect(stored.slice(1)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...pending, tenantId: 'tenant-a' }),
      expect.objectContaining({ ...pending, conversationId: 'other' }),
    ]),
  );
  expect(await exclusions.collection.indexExists('insights_exclusion')).toBe(true);
});

it('keeps the holders of repeated exclusions when an interrupted merge runs again', async () => {
  const exclusions = createInsightsExclusionModel(mongoose);
  await exclusions.init();
  await exclusions.collection.dropIndexes();
  const marker = { conversationId, user: owner.toString(), createdAt: new Date(), holders: 1 };
  await exclusions.collection.insertMany([marker, marker, marker].map((entry) => ({ ...entry })));
  const interrupt = (method: 'findById' | 'deleteOne', at: number) => {
    const original = exclusions[method].bind(exclusions) as (...args: unknown[]) => unknown;
    let calls = 0;
    return jest.spyOn(exclusions, method).mockImplementation(((...args: unknown[]) => {
      calls += 1;
      if (calls === at) throw new Error('interrupted');
      return original(...args);
    }) as never);
  };
  const stops = [interrupt('deleteOne', 1), interrupt('findById', 3)];

  await expect(createInsightsIndexes(mongoose)).rejects.toThrow('interrupted');
  await expect(createInsightsIndexes(mongoose)).rejects.toThrow('interrupted');
  stops.forEach((stop) => stop.mockRestore());
  await createInsightsIndexes(mongoose);

  const stored = await exclusions.find({}, { _id: 0, holders: 1 }).lean();
  expect(stored).toEqual([{ holders: 3 }]);
});

it('leaves repeated exclusions alone while another migration merges them', async () => {
  const exclusions = createInsightsExclusionModel(mongoose);
  await exclusions.init();
  await exclusions.collection.dropIndexes();
  const marker = { conversationId, user: owner.toString(), createdAt: new Date(), holders: 1 };
  await exclusions.collection.insertMany([marker, marker].map((entry) => ({ ...entry })));
  createResourceLockModel(mongoose);
  const locks = createResourceLockMethods(mongoose);
  const other = { key: 'insights-exclusion-merge', ownerId: 'other-migration' };
  expect(await locks.acquireResourceLock({ ...other, ttlMs: 60_000 })).toBe(true);

  await expect(createInsightsIndexes(mongoose)).rejects.toThrow('Another Insights migration');
  const waiting = await exclusions.find({}, { _id: 0, holders: 1 }).lean();
  expect(waiting).toEqual([{ holders: 1 }, { holders: 1 }]);

  await locks.releaseResourceLock(other);
  await createInsightsIndexes(mongoose);
  const merged = await exclusions.find({}, { _id: 0, holders: 1 }).lean();
  expect(merged).toEqual([{ holders: 2 }]);
});

it.each([
  [
    'gains a holder and its confirmation',
    { $inc: { holders: 1 }, $unset: { unfinished: '' } },
    { holders: 3 },
  ],
  ['is released', null, { holders: 1, unfinished: true }],
])(
  'keeps a repeated exclusion right when it %s while the merge runs',
  async (_change, update, expected) => {
    const exclusions = createInsightsExclusionModel(mongoose);
    await exclusions.init();
    await exclusions.collection.dropIndexes();
    const marker = { conversationId, user: owner.toString(), holders: 1, unfinished: true };
    await exclusions.collection.insertMany(
      [1, 2].map((second) => ({ ...marker, createdAt: new Date(second * 1000) })),
    );
    const remove = exclusions.deleteOne.bind(exclusions) as (...args: unknown[]) => unknown;
    let changed = false;
    const deletes = jest.spyOn(exclusions, 'deleteOne').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (!changed) {
        changed = true;
        const { _id } = args[0] as { _id: mongoose.Types.ObjectId };
        await (update
          ? exclusions.collection.updateOne({ _id }, update)
          : exclusions.collection.deleteOne({ _id }));
      }
      return remove(...args);
    }) as never);

    await createInsightsIndexes(mongoose);
    deletes.mockRestore();

    const stored = await exclusions.find({}, { _id: 0, holders: 1, unfinished: 1 }).lean();
    expect(stored).toEqual([expected]);
  },
);

it('previews in a dry run what applying will update for legacy agent chats', async () => {
  const now = new Date();
  await mongoose.models.Conversation.collection.insertOne({
    conversationId: 'legacy',
    user: owner.toString(),
    agent_id: 'agent-a',
    createdAt: now,
  });
  await mongoose.models.Message.collection.insertOne({
    conversationId: 'legacy',
    user: owner.toString(),
    messageId: 'legacy-message',
    createdAt: now,
  });
  await mongoose.models.Transaction.collection.insertOne({
    conversationId: 'legacy',
    user: owner,
    tokenType: 'prompt',
    tokenValue: -1,
    createdAt: now,
  });
  const run = async (apply: boolean) => {
    const updated: Record<string, number> = {};
    for (const collection of ['conversations', 'messages', 'transactions'] as const) {
      updated[collection] = (
        await backfillInsightsAttribution(mongoose, { collection, batchSize: 10, apply })
      ).updated;
    }
    return updated;
  };
  const preview = await run(false);
  expect(preview).toEqual({ conversations: 1, messages: 1, transactions: 1 });
  expect(await run(true)).toEqual(preview);
});

it('backfills in resumable batches, fixes legacy roots and is idempotent', async () => {
  const now = new Date();
  await mongoose.models.Conversation.collection.insertMany([
    { conversationId, user: owner.toString(), initial_agent_id: 'agent-a', createdAt: now },
    { conversationId: 'legacy', user: owner.toString(), agent_id: 'agent-a', createdAt: now },
  ]);
  await mongoose.models.Message.collection.insertMany([
    {
      conversationId,
      user: owner.toString(),
      messageId: 'a',
      isCreatedByUser: false,
      createdAt: now,
      tokenCount: 4,
    },
    {
      conversationId,
      user: owner.toString(),
      messageId: 'b',
      isCreatedByUser: true,
      createdAt: now,
      tokenCount: 5,
    },
    {
      conversationId: 'legacy',
      user: owner.toString(),
      messageId: 'c',
      isCreatedByUser: false,
      createdAt: now,
    },
  ]);
  const methods = createInsightsMethods(mongoose);
  const options = { agentIds: ['agent-a'], details: false as const };
  expect((await methods.getInsights(options)).summary.totalMessages).toBe(0);
  const dry = await backfillInsightsAttribution(mongoose, {
    collection: 'conversations',
    batchSize: 2,
  });
  expect(dry.updated).toBe(1);
  expect(
    await mongoose.models.Conversation.collection.countDocuments({
      initial_agent_id: { $exists: true },
    }),
  ).toBe(1);
  for (const collection of ['conversations', 'messages'] as const) {
    let after: string | undefined;
    do {
      const result = await backfillInsightsAttribution(mongoose, {
        collection,
        batchSize: 2,
        after,
        apply: true,
      });
      after = result.nextAfter;
    } while (after);
  }
  const summary = (await methods.getInsights(options)).summary;
  expect(summary.totalMessages).toBe(3);
  expect(summary.totalResponses).toBe(2);
  expect(
    await mongoose.models.Message.collection.countDocuments({ insightsAgentId: 'agent-a' }),
  ).toBe(3);
  expect(
    (
      await backfillInsightsAttribution(mongoose, {
        collection: 'messages',
        batchSize: 10,
        apply: true,
      })
    ).updated,
  ).toBe(0);

  await mongoose.models.Conversation.updateOne(
    { conversationId: 'legacy' },
    { $set: { agent_id: 'agent-b' } },
  );
  for (const collection of ['conversations', 'messages'] as const) {
    await backfillInsightsAttribution(mongoose, { collection, batchSize: 10, apply: true });
  }
  expect((await methods.getInsights(options)).summary.totalMessages).toBe(3);
});

it.each([
  ['without an agent', {}],
  ['with an empty agent', { insightsAgentId: null }],
])(
  'leaves a charge %s cleared when its chat becomes temporary during the backfill',
  async (_kind, stored) => {
    const { Conversation, Transaction } = mongoose.models;
    await Conversation.collection.insertOne({
      conversationId,
      user: owner.toString(),
      initial_agent_id: 'agent-a',
      createdAt: new Date(),
    });
    await Transaction.collection.insertOne({
      user: owner,
      conversationId,
      messageId: 'reply',
      tokenType: 'completion',
      tokenValue: -8,
      createdAt: new Date(),
      ...stored,
    });
    const { prototype } = mongoose.mongo.Collection;
    const bulkWrite = prototype.bulkWrite;
    const write = jest.spyOn(prototype, 'bulkWrite').mockImplementationOnce(async function (
      this: typeof prototype,
      ...args: Parameters<typeof bulkWrite>
    ) {
      await Transaction.collection.updateOne(
        { messageId: 'reply' },
        { $set: { insightsAgentId: '' } },
      );
      return bulkWrite.apply(this, args);
    });
    await backfillInsightsAttribution(mongoose, {
      collection: 'transactions',
      batchSize: 10,
      apply: true,
    });
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();
    expect((await Transaction.collection.findOne({ messageId: 'reply' }))?.insightsAgentId).toBe(
      '',
    );
  },
);

it('fills in an agent stored as null', async () => {
  const { Conversation, Message } = mongoose.models;
  await Conversation.collection.insertOne({
    conversationId,
    user: owner.toString(),
    initial_agent_id: 'agent-a',
    createdAt: new Date(),
  });
  await Message.collection.insertOne({
    conversationId,
    user: owner.toString(),
    messageId: 'reply',
    createdAt: new Date(),
    insightsAgentId: null,
  });
  const { updated } = await backfillInsightsAttribution(mongoose, {
    collection: 'messages',
    batchSize: 10,
    apply: true,
  });
  expect(updated).toBe(1);
  expect((await Message.collection.findOne({ messageId: 'reply' }))?.insightsAgentId).toBe(
    'agent-a',
  );
});

it('updates a message stored with a null tenant as the dry run says', async () => {
  const { Conversation, Message } = mongoose.models;
  const chat = { conversationId, user: owner.toString(), createdAt: new Date() };
  await Conversation.collection.insertOne({ ...chat, initial_agent_id: 'agent-a' });
  await Message.collection.insertOne({ ...chat, messageId: 'reply', tenantId: null });
  const run = async (apply: boolean) =>
    backfillInsightsAttribution(mongoose, { collection: 'messages', batchSize: 10, apply });

  expect((await run(false)).updated).toBe(1);
  expect((await run(true)).updated).toBe(1);
  expect((await run(false)).updated).toBe(0);
  expect(await Message.collection.distinct('insightsAgentId')).toEqual(['agent-a']);
});

it('keeps earlier messages out of the agent a legacy chat without one picks later', async () => {
  const { Conversation, Message } = mongoose.models;
  const chat = { conversationId, user: owner.toString() };
  await Conversation.collection.insertOne({ ...chat, createdAt: new Date() });
  await Message.collection.insertOne({ ...chat, messageId: 'early', createdAt: new Date() });
  const run = async (apply: boolean) => {
    const updated: number[] = [];
    for (const collection of ['conversations', 'messages'] as const) {
      const result = await backfillInsightsAttribution(mongoose, {
        collection,
        batchSize: 10,
        apply,
      });
      updated.push(result.updated);
    }
    return updated;
  };
  expect(await run(false)).toEqual([1, 1]);
  expect(await run(true)).toEqual([1, 1]);

  await Conversation.collection.updateOne(chat, { $set: { agent_id: 'agent-a' } });
  await Message.collection.insertOne({ ...chat, messageId: 'late', createdAt: new Date() });
  expect(await run(true)).toEqual([0, 1]);

  expect((await Conversation.collection.findOne(chat))?.initial_agent_id).toBeNull();
  expect(await Message.collection.distinct('insightsAgentId')).toEqual(['']);
});

it.each([
  ['another agent', { initial_agent_id: 'agent-b' }],
  ['no agent', { initial_agent_id: null }],
])('keeps the spend of a deleted chat whose id a chat with %s reuses', async (_kind, fields) => {
  const { Conversation, Transaction } = mongoose.models;
  const charge = { user: owner, conversationId, tokenType: 'completion', tokenValue: -8 };
  await Transaction.collection.insertMany([
    { ...charge, messageId: 'deleted', createdAt: new Date(), insightsAgentId: 'agent-a' },
    { ...charge, messageId: 'reused', createdAt: new Date() },
  ]);
  await Conversation.collection.insertOne({
    conversationId,
    user: owner.toString(),
    createdAt: new Date(),
    ...fields,
  });

  const { updated } = await backfillInsightsAttribution(mongoose, {
    collection: 'transactions',
    batchSize: 10,
    apply: true,
  });

  expect(updated).toBe(1);
  const stored = await Transaction.collection.find().sort({ messageId: 1 }).toArray();
  expect(stored.map(({ insightsAgentId }) => insightsAgentId)).toEqual([
    'agent-a',
    fields.initial_agent_id ?? '',
  ]);
});

it('keeps the spend of a deleted conversation when the backfill runs again', async () => {
  await mongoose.models.Transaction.collection.insertOne({
    user: owner,
    conversationId,
    messageId: 'reply',
    tokenType: 'completion',
    tokenValue: -8,
    createdAt: new Date(),
    insightsAgentId: 'agent-a',
  });
  await backfillInsightsAttribution(mongoose, {
    collection: 'transactions',
    batchSize: 10,
    apply: true,
  });
  const { summary } = await createInsightsMethods(mongoose).getInsights({
    agentIds: ['agent-a'],
    details: false,
  });
  expect(summary.totalCost).toBeGreaterThan(0);
});

describe('warnOnUnbackfilledInsights', () => {
  const warning = expect.stringContaining('npm run migrate:insights');
  const chat = (fields: object) =>
    mongoose.models.Conversation.collection.insertOne({
      conversationId,
      user: owner.toString(),
      createdAt: new Date(),
      ...fields,
    });
  const message = (fields: object = {}) =>
    mongoose.models.Message.collection.insertOne({
      conversationId,
      user: owner.toString(),
      messageId: 'a',
      createdAt: new Date(),
      ...fields,
    });
  const charge = (fields: object = {}) =>
    mongoose.models.Transaction.collection.insertOne({
      conversationId,
      user: owner,
      tokenType: 'prompt',
      tokenValue: -1,
      createdAt: new Date(),
      ...fields,
    });
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(async () => {
    await createInsightsIndexes(mongoose);
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    error = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  it.each([
    ['a message of an agent chat', message, { initial_agent_id: 'agent-a' }],
    ['a charge of an agent chat', charge, { initial_agent_id: 'agent-a' }],
    ['a message of a legacy agent chat', message, { agent_id: 'agent-a' }],
    ['a message in a tenant', message, { initial_agent_id: 'agent-a', tenantId: 'tenant-a' }],
  ])('warns until the migration gives %s its agent', async (_kind, record, fields) => {
    const { tenantId } = fields as { tenantId?: string };
    await chat(fields);
    await record(tenantId ? { tenantId } : {});

    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).toHaveBeenCalledWith(warning);

    warn.mockClear();
    for (const collection of ['conversations', 'messages', 'transactions'] as const) {
      await backfillInsightsAttribution(mongoose, { collection, batchSize: 10, apply: true });
    }
    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    ['a chat without an agent', { initial_agent_id: null }],
    ['a legacy chat without an agent', {}],
    ['a temporary chat', { initial_agent_id: 'agent-a', isTemporary: true }],
  ])('stays quiet about %s', async (_kind, fields) => {
    await chat(fields);
    await message();
    await charge();

    await warnOnUnbackfilledInsights(mongoose);

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('stays quiet about messages whose chat was deleted', async () => {
    await message();

    await warnOnUnbackfilledInsights(mongoose);

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about an agent chat older than many messages of deleted chats', async () => {
    const now = Date.now();
    await chat({ initial_agent_id: 'agent-a' });
    await message({ createdAt: new Date(now - 60_000) });
    await mongoose.models.Message.collection.insertMany(
      Array.from({ length: 2500 }, (_, index) => ({
        conversationId: `deleted-${index}`,
        user: owner.toString(),
        messageId: `deleted-${index}`,
        createdAt: new Date(now),
      })),
    );

    await warnOnUnbackfilledInsights(mongoose);

    expect(warn).toHaveBeenCalledWith(warning);
    expect(error).not.toHaveBeenCalled();
  });

  it('says so when it runs out of time, giving each lookup only what is left', async () => {
    const { Conversation, Message } = mongoose.models;
    const started = Date.now();
    await Message.collection.insertMany(
      Array.from({ length: 1000 }, (_, index) => ({
        conversationId: `deleted-${index}`,
        user: owner.toString(),
        messageId: `deleted-${index}`,
        createdAt: new Date(started),
      })),
    );
    const clock = jest.spyOn(Date, 'now');
    const find = Conversation.find.bind(Conversation);
    const limits: unknown[] = [];
    const reads = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => {
      clock.mockReturnValue(started + 60_000);
      const query = find(...args);
      limits.push(query.getOptions().maxTimeMS);
      return query;
    }) as never);

    await warnOnUnbackfilledInsights(mongoose);
    reads.mockRestore();
    clock.mockRestore();

    expect(warn.mock.calls).toEqual([
      [expect.stringContaining('npm run migrate:insights:dry-run')],
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(limits).toHaveLength(1);
    expect(limits[0]).toBeGreaterThan(0);
    expect(limits[0]).toBeLessThanOrEqual(5_000);
  });

  it('lists the indexes of each collection once, against the same deadline as the lookups after them', async () => {
    await mongoose.models.Message.collection.insertOne({
      conversationId: 'deleted',
      user: owner.toString(),
      messageId: 'deleted',
      createdAt: new Date(),
    });
    const started = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(started);
    const indexes = Collection.prototype.indexes;
    const listed = jest.spyOn(Collection.prototype, 'indexes').mockImplementation(function (
      this: Collection,
      ...args: Parameters<Collection['indexes']>
    ) {
      clock.mockReturnValue(Date.now() + 4_000);
      return indexes.apply(this, args);
    } as never);
    const distinct = jest.spyOn(Collection.prototype, 'distinct');

    await warnOnUnbackfilledInsights(mongoose);
    const limits = distinct.mock.calls.map(
      (call) => (call as unknown[])[2] as { maxTimeMS?: number },
    );
    const listings = listed.mock.calls.length;
    [listed, distinct, clock].forEach((spy) => spy.mockRestore());

    expect(listings).toBe(3);
    expect(limits.length).toBeGreaterThan(0);
    for (const { maxTimeMS } of limits) {
      expect(maxTimeMS).toBeLessThanOrEqual(1_000);
    }
  });

  it('warns about a missing index only once there is something to report', async () => {
    const { collection } = mongoose.models.Message;
    await collection.dropIndex('insights_root_period');

    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).not.toHaveBeenCalled();

    await message({ insightsAgentId: 'agent-a' });
    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).toHaveBeenCalledWith(warning);
  });

  it('warns about usage that nothing indexes by reply', async () => {
    await mongoose.models.Transaction.collection.dropIndex('insights_reply_usage');

    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).not.toHaveBeenCalled();

    await charge({ insightsAgentId: 'agent-a' });
    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).toHaveBeenCalledWith(warning);
  });

  it('warns about excluded chats that nothing keeps unique', async () => {
    const exclusions = createInsightsExclusionModel(mongoose);
    await exclusions.collection.dropIndex('insights_exclusion');

    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).not.toHaveBeenCalled();

    await exclusions.collection.insertOne({
      conversationId,
      user: owner.toString(),
      createdAt: new Date(),
    });
    await warnOnUnbackfilledInsights(mongoose);
    expect(warn).toHaveBeenCalledWith(warning);
  });

  const timeout = new MongoServerError({ message: 'operation exceeded time limit', code: 50 });
  it.each([
    ['warns about messages when the usage check times out', timeout, true, 'migrate:insights', 0],
    [
      'warns about messages when the usage check fails',
      new Error('unavailable'),
      true,
      'migrate:insights',
      1,
    ],
    ['says so when only a check times out', timeout, false, 'migrate:insights:dry-run', 0],
  ])('%s', async (_kind, failure, pending, command, errors) => {
    await chat({ initial_agent_id: 'agent-a' });
    if (pending) await message();
    const db = mongoose.connection.db!;
    const open = db.collection.bind(db);
    const broken = jest
      .spyOn(db, 'collection')
      .mockImplementation(((name: string) =>
        name === 'transactions'
          ? { indexes: async () => Promise.reject(failure) }
          : open(name)) as never);

    await warnOnUnbackfilledInsights(mongoose);
    broken.mockRestore();

    expect(warn.mock.calls).toEqual([[expect.stringMatching(new RegExp(`npm run ${command}$`))]]);
    expect(error).toHaveBeenCalledTimes(errors);
  });

  it('stays quiet when nothing has been saved yet', async () => {
    const { Message, Transaction } = mongoose.models;
    await Promise.all([Message.collection.drop(), Transaction.collection.drop()]);

    await warnOnUnbackfilledInsights(mongoose);

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('logs a failed check and never throws', async () => {
    const failure = new Error('unavailable');
    const broken = jest.spyOn(mongoose.connection.db!, 'collection').mockImplementationOnce(() => {
      throw failure;
    });

    await warnOnUnbackfilledInsights(mongoose);

    expect(error).toHaveBeenCalledWith(expect.any(String), failure);
    broken.mockRestore();
  });
});
