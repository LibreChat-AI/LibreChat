import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MongoServerError } from 'mongodb';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { InsightsOptions } from './insights';
import {
  findExclusions,
  includeInInsights,
  excludeFromInsights,
  confirmExclusion,
  insightsIdentityKey,
  lookupInsightsAttributions,
  resolveInsightsAttributions,
} from './insightsAttribution';
import { createInsightsExclusionModel } from '../models/insightsExclusion';
import { runAsSystem, tenantStorage } from '../config/tenantContext';
import { createTransactionModel } from '../models/transaction';
import { createConversationMethods } from './conversation';
import { createConversationModel } from '../models/convo';
import { createConversationRetention } from './retention';
import { createTransactionMethods } from './transaction';
import { materializeResponseTurn } from './responseTurn';
import { createMessageModel } from '../models/message';
import { createAgentModel } from '../models/agent';
import { createInsightsMethods } from './insights';
import { createUserModel } from '../models/user';
import { createMessageMethods } from './message';
import { createModels } from '../models';
import logger from '../config/winston';

const conversationId = '11111111-1111-4111-8111-111111111111';
const owner = new mongoose.Types.ObjectId();
let server: MongoMemoryReplSet;

beforeAll(async () => {
  server = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(server.getUri());
  createModels(mongoose);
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
  const collections = (await mongoose.connection.db?.collections()) ?? [];
  await Promise.all(collections.map((collection) => collection.deleteMany({})));
});

it('derives immutable root hints for writes, ignores forged hints, and keeps spend of a deleted conversation', async () => {
  await mongoose.models.Conversation.collection.insertOne({
    conversationId,
    user: owner.toString(),
    initial_agent_id: 'agent-a',
    agent_id: 'agent-b',
    createdAt: new Date(),
  });
  const messages = createMessageMethods(mongoose);
  await messages.saveMessage(
    { userId: owner.toString() },
    {
      conversationId,
      messageId: 'reply',
      isCreatedByUser: false,
      tokenCount: 8,
      insightsAgentId: 'forged-agent',
    },
  );
  const transactions = createTransactionMethods(mongoose, {
    getMultiplier: () => 1,
    getCacheMultiplier: () => null,
  });
  await transactions.bulkInsertTransactions([
    {
      user: owner.toString(),
      conversationId,
      messageId: 'reply',
      tokenType: 'completion',
      tokenValue: -8,
      rawAmount: -8,
      model: 'model-a',
      ...{ insightsAgentId: 'forged-agent' },
    },
  ]);
  expect(
    (await mongoose.models.Message.collection.findOne({ messageId: 'reply' }))?.insightsAgentId,
  ).toBe('agent-a');
  expect(
    (await mongoose.models.Transaction.collection.findOne({ messageId: 'reply' }))?.insightsAgentId,
  ).toBe('agent-a');
  const methods = createInsightsMethods(mongoose);
  expect(
    (await methods.getInsights({ agentIds: ['agent-a'], details: false })).summary.totalResponses,
  ).toBe(1);
  await mongoose.models.Conversation.deleteMany({});
  await mongoose.models.Message.deleteMany({ conversationId });
  const deleted = await methods.getInsights({ agentIds: ['agent-a'], details: false });
  expect(deleted.summary.totalResponses).toBe(0);
  expect(deleted.summary.totalCost).toBeGreaterThan(0);
});

it('gives records saved before their conversation the hint once the conversation is created', async () => {
  const messages = createMessageMethods(mongoose);
  const conversations = createConversationMethods(mongoose, messages);
  const transactions = createTransactionMethods(mongoose, {
    getMultiplier: () => 1,
    getCacheMultiplier: () => null,
  });
  const hintOf = async (collection: 'Message' | 'Transaction', messageId: string) =>
    (await mongoose.models[collection].collection.findOne({ messageId }))?.insightsAgentId;

  await messages.saveMessage(
    { userId: owner.toString() },
    { conversationId, messageId: 'first-prompt', isCreatedByUser: true },
  );
  await transactions.bulkInsertTransactions([
    {
      user: owner.toString(),
      conversationId,
      messageId: 'first-prompt',
      tokenType: 'prompt',
      tokenValue: -1,
    },
  ]);
  expect(await hintOf('Message', 'first-prompt')).toBeUndefined();
  expect(await hintOf('Transaction', 'first-prompt')).toBeUndefined();
  await conversations.saveConvo(
    { userId: owner.toString() },
    { conversationId, endpoint: 'agents', agent_id: 'agent-a' },
    { initialAgentId: 'agent-a' },
  );
  expect(await hintOf('Message', 'first-prompt')).toBe('agent-a');
  expect(await hintOf('Transaction', 'first-prompt')).toBe('agent-a');

  await messages.saveMessage(
    { userId: owner.toString() },
    {
      conversationId: '22222222-2222-4222-8222-222222222222',
      messageId: 'plain-prompt',
      isCreatedByUser: true,
    },
  );
  await conversations.saveConvo(
    { userId: owner.toString() },
    { conversationId: '22222222-2222-4222-8222-222222222222', endpoint: 'openAI' },
  );
  expect(await hintOf('Message', 'plain-prompt')).toBeUndefined();

  await mongoose.models.Message.collection.updateOne(
    { messageId: 'first-prompt' },
    { $set: { insightsAgentId: 'kept' } },
  );
  await conversations.saveConvo(
    { userId: owner.toString() },
    { conversationId, endpoint: 'agents', agent_id: 'agent-a', title: 'Renamed' },
  );
  expect(await hintOf('Message', 'first-prompt')).toBe('kept');
});

describe('within a turn', () => {
  const userId = owner.toString();
  const messages = createMessageMethods(mongoose);
  const conversations = createConversationMethods(mongoose, messages);
  const transactions = createTransactionMethods(mongoose, {
    getMultiplier: () => 1,
    getCacheMultiplier: () => null,
  });
  const ephemeral = {
    userId,
    interfaceConfig: { retentionMode: RetentionMode.EPHEMERAL, temporaryChatRetention: 1 },
  };
  const runTurn = (turn: () => Promise<void>) => tenantStorage.run({ userId }, turn);
  const runTurnWith = <T>(turn: () => Promise<T>) => tenantStorage.run({ userId }, turn);
  const reply = (messageId: string) =>
    messages.saveMessage({ userId }, { conversationId, messageId, isCreatedByUser: false });
  const bill = (messageId: string, context = 'message') =>
    transactions.bulkInsertTransactions([
      { user: userId, conversationId, messageId, tokenType: 'completion', tokenValue: -1, context },
    ]);
  const convert = async () => {
    await conversations.stampForcedRetention(ephemeral, { conversationId });
  };
  const save = () => conversations.saveConvo(ephemeral, { conversationId, endpoint: 'agents' });
  const createChat = async () => {
    await conversations.saveConvo(
      { userId },
      { conversationId, endpoint: 'agents', agent_id: 'agent-a' },
      { initialAgentId: 'agent-a' },
    );
  };
  const storedHints = (model: 'Message' | 'Transaction') =>
    mongoose.models[model].collection.distinct('insightsAgentId');
  const failConversion = (before: () => Promise<void> = async () => {}) => {
    const { Conversation } = mongoose.models;
    const findOneAndUpdate = Conversation.findOneAndUpdate.bind(Conversation);
    let failed = false;
    return jest.spyOn(Conversation, 'findOneAndUpdate').mockImplementation(((
      ...args: Parameters<typeof findOneAndUpdate>
    ) => {
      const query = findOneAndUpdate(...args);
      const update = args[1] as { $set?: { isTemporary?: boolean } } | null | undefined;
      if (failed || update?.$set?.isTemporary !== true) return query;
      failed = true;
      query.exec = (async () => {
        await before();
        throw new Error('unavailable');
      }) as never;
      return query;
    }) as never);
  };
  const failClearing = (model: 'Message' | 'Transaction') => {
    const target = mongoose.models[model];
    const updateMany = target.updateMany.bind(target);
    let failed = false;
    return jest.spyOn(target, 'updateMany').mockImplementation(((
      ...args: Parameters<typeof updateMany>
    ) => {
      const update = args[1] as { $set?: { insightsAgentId?: string } } | undefined;
      if (failed || update?.$set?.insightsAgentId !== '') return updateMany(...args);
      failed = true;
      return Promise.reject(new Error('unavailable'));
    }) as never);
  };

  beforeEach(async () => {
    await mongoose.models.Conversation.collection.insertOne({
      conversationId,
      user: userId,
      initial_agent_id: 'agent-a',
      codeAttachmentEpoch: 1,
      createdAt: new Date(),
    });
  });

  it('shares one lookup between messages and billing', async () => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    await runTurn(async () => {
      await reply('first');
      await reply('second');
      await bill('second');
      expect(reads).toHaveBeenCalledTimes(1);
    });
    reads.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it.each([
    ['getConvo', () => conversations.getConvo(userId, conversationId)],
    ['searchConversation', () => conversations.searchConversation(conversationId, '-messages')],
    ['an unlimited search', () => conversations.searchConversation(conversationId, null)],
  ])('reuses the chat a request already loaded with %s', async (_loader, load) => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    await runTurn(async () => {
      const loaded = await load();
      expect(loaded).toMatchObject({ conversationId, user: userId });
      expect(loaded).not.toHaveProperty('initial_agent_id');
      expect(loaded).not.toHaveProperty('codeAttachmentEpoch');
      await reply('reply');
      await bill('reply');
    });
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it.each([
    ['only some of its fields', () => conversations.searchConversation(conversationId)],
    [
      'its temporary flag left out',
      () => conversations.searchConversation(conversationId, '-isTemporary'),
    ],
    [
      'its thread left out',
      () => conversations.searchConversation(conversationId, '-subagentThread'),
    ],
  ])('never reuses a chat loaded with %s', async (_kind, load) => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    await runTurn(async () => {
      await load();
      await reply('reply');
    });
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('does not count what a loaded temporary or sub-agent chat saves', async () => {
    const { Conversation } = mongoose.models;
    for (const fields of [{ isTemporary: true }, { subagentThread: { depth: 1 } }]) {
      await Conversation.collection.updateOne({ conversationId }, { $set: fields });
      await runTurn(async () => {
        await conversations.getConvo(userId, conversationId);
        await reply('reply');
        await bill('reply');
      });
      expect(await storedHints('Message')).toEqual(['']);
      expect(await storedHints('Transaction')).toEqual(['']);
      await Conversation.collection.updateOne(
        { conversationId },
        { $unset: { isTemporary: 1, subagentThread: 1 } },
      );
    }
  });

  it('reads the chat again for every save in a context without a user', async () => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    await tenantStorage.run({ requestId: 'sweep' }, async () => {
      await conversations.getConvo(userId, conversationId);
      await reply('before');
      await mongoose.models.Conversation.collection.updateOne(
        { conversationId },
        { $set: { isTemporary: true } },
      );
      await reply('after');
    });
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
    expect(await storedHints('Message')).toEqual(['', 'agent-a']);
  });

  it('reads a legacy chat without a root agent once and keeps what the migration stored', async () => {
    const { Conversation, Message } = mongoose.models;
    await Conversation.collection.updateOne(
      { conversationId },
      { $unset: { initial_agent_id: 1 }, $set: { agent_id: 'agent-a' } },
    );
    const reads = jest.spyOn(Conversation, 'find');
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
      await Message.collection.updateOne(
        { messageId: 'reply' },
        { $set: { insightsAgentId: 'agent-a' } },
      );
      await reply('reply');
      await messages.bulkSaveMessages([{ messageId: 'reply', conversationId, user: userId }]);
      expect(reads).toHaveBeenCalledTimes(1);
    });
    reads.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('keeps what the migration stored on a reply whose chat was read before it', async () => {
    const { Conversation, Message } = mongoose.models;
    await Conversation.collection.updateOne(
      { conversationId },
      { $unset: { initial_agent_id: 1 }, $set: { agent_id: 'agent-a' } },
    );
    const record = { conversationId, user: userId, insightsAgentId: 'agent-a' };
    await Message.collection.insertMany([
      { ...record, messageId: 'reply' },
      { ...record, messageId: 'bulk' },
    ]);
    await runTurn(async () => {
      await reply('reply');
    });
    await runTurn(async () => {
      await messages.bulkSaveMessages([{ messageId: 'bulk', conversationId, user: userId }]);
    });
    expect(await Message.countDocuments({ insightsAgentId: 'agent-a' })).toBe(2);
  });

  it('marks an unmigrated chat for repair and fills in what the migration missed on its next turn', async () => {
    const { Conversation, Message } = mongoose.models;
    await Conversation.collection.updateOne(
      { conversationId },
      { $unset: { initial_agent_id: 1 }, $set: { agent_id: 'agent-a' } },
    );
    const repairMark = async () =>
      (
        await Conversation.findOne({ conversationId })
          .select('+insightsRepair')
          .lean<{ insightsRepair?: boolean }>()
      )?.insightsRepair;
    await runTurn(async () => {
      await conversations.getConvo(userId, conversationId);
      await reply('during');
      await conversations.saveConvo({ userId }, { conversationId, endpoint: 'agents' });
    });
    expect(
      (await Message.collection.findOne({ messageId: 'during' }))?.insightsAgentId,
    ).toBeUndefined();
    expect(await repairMark()).toBe(true);
    await Conversation.collection.updateOne(
      { conversationId },
      { $set: { initial_agent_id: 'agent-a' } },
    );
    await runTurn(async () => {
      await conversations.getConvo(userId, conversationId);
      await conversations.saveConvo({ userId }, { conversationId, endpoint: 'agents' });
    });
    expect(await storedHints('Message')).toEqual(['agent-a']);
    expect(await repairMark()).toBeUndefined();
  });

  it.each([
    ['a migrated chat', {}],
    ['a repair mark sent by the client', { insightsRepair: true }],
  ])('adds no repair mark for %s', async (_case, sent) => {
    await runTurn(async () => {
      await conversations.getConvo(userId, conversationId);
      await reply('reply');
      await conversations.saveConvo({ userId }, { conversationId, endpoint: 'agents', ...sent });
    });
    const stored = await mongoose.models.Conversation.findOne({ conversationId })
      .select('+insightsRepair')
      .lean<{ insightsRepair?: boolean }>();
    expect(stored?.insightsRepair).toBeUndefined();
  });

  it('keeps a pending repair through an import', async () => {
    const { Conversation } = mongoose.models;
    await Conversation.collection.updateOne({ conversationId }, { $set: { insightsRepair: true } });
    await conversations.bulkSaveConvos([{ conversationId, user: userId, insightsRepair: false }]);
    const stored = await Conversation.findOne({ conversationId })
      .select('+insightsRepair')
      .lean<{ insightsRepair?: boolean }>();
    expect(stored?.insightsRepair).toBe(true);
  });

  it('repairs a chat on a save that clears fields', async () => {
    const { Conversation, Message } = mongoose.models;
    await Message.collection.insertOne({ conversationId, user: userId, messageId: 'late' });
    await Conversation.collection.updateOne({ conversationId }, { $set: { insightsRepair: true } });
    await conversations.saveConvo(
      { userId },
      { conversationId, endpoint: 'agents' },
      { unsetFields: { insightsRepair: 1 } },
    );
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('keeps saving, billing and the stored agent when the conversation cannot be read', async () => {
    await runTurn(async () => {
      await reply('known');
      await reply('imported');
    });
    const reads = jest.spyOn(mongoose.models.Conversation, 'find').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await runTurn(async () => {
      await reply('known');
      await messages.bulkSaveMessages([{ messageId: 'imported', conversationId, user: userId }]);
      await reply('new');
      await bill('new');
    });
    reads.mockRestore();
    const { Message, Transaction } = mongoose.models;
    expect(await Message.countDocuments({ messageId: 'new' })).toBe(1);
    expect(await Transaction.countDocuments({ messageId: 'new' })).toBe(1);
    expect(await Message.countDocuments({ insightsAgentId: 'agent-a' })).toBe(2);
  });

  it('never bills a chat that became temporary in its own turn', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('before');
      expect(await storedHints('Transaction')).toEqual(['agent-a']);
      await convert();
      expect(await storedHints('Transaction')).toEqual(['']);
      await reply('late');
      await bill('running');
    });
    expect(await storedHints('Transaction')).toEqual(['']);
    expect(await storedHints('Message')).toEqual(['']);
  });

  it('stops counting a chat that its conversation save makes temporary', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    await runTurn(async () => {
      await save();
    });
    expect(await storedHints('Message')).toEqual(['']);
  });

  it('clears what a running turn saved after another request converted the chat', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('before');
      await runTurn(convert);
      expect(await storedHints('Transaction')).toEqual(['']);
      await reply('late');
      await bill('late');
      await save();
    });
    expect(await storedHints('Message')).toEqual(['']);
    expect(await storedHints('Transaction')).toEqual(['']);
  });

  const totals = async (range: InsightsOptions = {}) => {
    const insights = createInsightsMethods(mongoose);
    const { summary } = await insights.getInsights({
      agentIds: ['agent-a'],
      details: false,
      ...range,
    });
    return { messages: summary.totalMessages, spend: summary.totalCost };
  };
  const throughNextHour = (): InsightsOptions => ({
    range: 'custom',
    fromTimestamp: new Date(Date.now() - 60 * 60_000).toISOString(),
    toTimestamp: new Date(Date.now() + 60 * 60_000).toISOString(),
  });

  const exclusions = () => createInsightsExclusionModel(mongoose);
  const report = async () => {
    const insights = createInsightsMethods(mongoose);
    const { summary } = await insights.getInsights({ agentIds: ['agent-a'], details: false });
    return {
      conversations: summary.totalConversations,
      messages: summary.totalMessages,
      counted: summary.totalCost != null,
    };
  };
  const expire = () =>
    mongoose.models.Conversation.collection.deleteOne({ conversationId, user: userId });
  const saveTemporary = async () => void (await save());

  it.each([
    ['before', 'its retention stamp', convert],
    ['after', 'its retention stamp', convert],
    ['before', 'its conversation save', saveTemporary],
    ['after', 'its conversation save', saveTemporary],
  ])(
    'never counts a late charge saved %s its temporary chat expires, converted by %s',
    async (order, _change, change) => {
      await runTurn(async () => {
        await reply('reply');
        await bill('before');
        await runTurn(change);
        if (order === 'after') await expire();
        await bill('late');
      });
      if (order === 'before') await expire();
      const late = await mongoose.models.Transaction.collection.findOne({ messageId: 'late' });
      expect(late?.insightsAgentId).toBe('');
      expect(await totals()).toEqual({ messages: 0, spend: null });
    },
  );

  it('leaves out a chat gone before its conversion was confirmed', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('before');
      await exclusions().collection.insertOne({
        conversationId,
        user: userId,
        createdAt: new Date(),
        holders: 1,
        unfinished: true,
      });
      await expire();
      await bill('late');
    });
    const late = await mongoose.models.Transaction.collection.findOne({ messageId: 'late' });
    expect(late?.insightsAgentId).toBe('');
    expect(await totals()).toEqual({ messages: 0, spend: null });
    expect(await exclusions().countDocuments({ unfinished: true })).toBe(0);
  });

  it.each(['Message', 'Transaction'] as const)(
    'never counts what a failed %s cleanup left behind',
    async (model) => {
      const failure = failClearing(model);
      await runTurn(async () => {
        await reply('reply');
        await bill('reply');
        await convert();
      });
      failure.mockRestore();
      expect(await storedHints(model)).toEqual(['agent-a']);
      expect(await totals()).toEqual({ messages: 0, spend: null });
    },
  );

  it('repairs a first turn whose stamping failed on the next turn of the chat', async () => {
    const fresh = '33333333-3333-4333-8333-333333333333';
    const repairMark = async () =>
      (
        await mongoose.models.Conversation.findOne({ conversationId: fresh })
          .select('+insightsRepair')
          .lean<{ insightsRepair?: boolean }>()
      )?.insightsRepair;
    const stamp = async () =>
      (
        await mongoose.models.Message.collection.findOne({
          conversationId: fresh,
          messageId: 'first',
        })
      )?.insightsAgentId;
    await runTurn(async () => {
      await messages.saveMessage(
        { userId },
        { conversationId: fresh, messageId: 'first', isCreatedByUser: false },
      );
      const failure = jest
        .spyOn(mongoose.models.Message, 'updateMany')
        .mockRejectedValue(new Error('unavailable'));
      await conversations.saveConvo(
        { userId },
        { conversationId: fresh, endpoint: 'agents', agent_id: 'agent-a' },
        { initialAgentId: 'agent-a' },
      );
      failure.mockRestore();
    });
    expect(await stamp()).toBeUndefined();
    expect(await repairMark()).toBe(true);
    const loaded = await runTurnWith(() => conversations.getConvo(userId, fresh));
    expect(loaded).not.toHaveProperty('insightsRepair');
    await runTurn(async () => {
      await conversations.getConvo(userId, fresh);
      await conversations.saveConvo({ userId }, { conversationId: fresh, endpoint: 'agents' });
    });
    expect(await stamp()).toBe('agent-a');
    expect(await repairMark()).toBeUndefined();
  });

  it('repairs a chat on a save that never read it, and keeps the mark to itself', async () => {
    const { Conversation, Transaction } = mongoose.models;
    await Transaction.collection.insertOne({ user: owner, conversationId, messageId: 'late' });
    await Conversation.collection.updateOne({ conversationId }, { $set: { insightsRepair: true } });
    const saved = await conversations.saveConvo({ userId }, { conversationId, endpoint: 'agents' });
    expect(saved).not.toHaveProperty('insightsRepair');
    expect(saved).not.toHaveProperty('initial_agent_id');
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
    const chat = await Conversation.collection.findOne({ conversationId });
    expect(chat).not.toHaveProperty('insightsRepair');
  });

  it('repairs a charge saved while its chat could not be read, on the next turn', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    const reads = jest.spyOn(mongoose.models.Conversation, 'find').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await runTurn(async () => {
      await bill('late');
    });
    reads.mockRestore();
    const charge = () => mongoose.models.Transaction.collection.findOne({ messageId: 'late' });
    const repairMark = async () =>
      (
        await mongoose.models.Conversation.findOne({ conversationId })
          .select('+insightsRepair')
          .lean<{ insightsRepair?: boolean }>()
      )?.insightsRepair;
    expect((await charge())?.insightsAgentId).toBeUndefined();
    expect(await repairMark()).toBe(true);
    await runTurn(async () => {
      await conversations.getConvo(userId, conversationId);
      await conversations.saveConvo({ userId }, { conversationId, endpoint: 'agents' });
    });
    expect((await charge())?.insightsAgentId).toBe('agent-a');
    expect(await repairMark()).toBeUndefined();
  });

  it.each([
    [
      'bulk charge',
      () => bill('early'),
      (create: () => Promise<unknown>) => {
        const { Transaction } = mongoose.models;
        const insertMany = Transaction.insertMany.bind(Transaction);
        return jest.spyOn(Transaction, 'insertMany').mockImplementationOnce((async (
          ...args: Parameters<typeof insertMany>
        ) => {
          await create();
          return insertMany(...args);
        }) as never);
      },
    ],
    [
      'single charge',
      () =>
        transactions.createTransaction({
          user: userId,
          conversationId,
          tokenType: 'completion',
          rawAmount: -1,
          context: 'message',
        }),
      (create: () => Promise<unknown>) => {
        const { prototype } = mongoose.models.Transaction;
        const save = prototype.save;
        return jest.spyOn(prototype, 'save').mockImplementationOnce(async function (this: unknown) {
          await create();
          return save.call(this);
        } as never);
      },
    ],
  ])('counts a %s that is saved right after its new chat', async (_kind, charge, before) => {
    await mongoose.models.Conversation.deleteMany({});
    const late = before(createChat);
    await runTurn(async () => {
      await charge();
    });
    late.mockRestore();
    expect(await mongoose.models.Transaction.collection.distinct('insightsAgentId')).toEqual([
      'agent-a',
    ]);
  });

  it.each([
    ['new', []],
    ['stored', ['early']],
  ])('counts a %s message that is saved right after its new chat', async (_kind, stored) => {
    const { Conversation, Message } = mongoose.models;
    await Conversation.deleteMany({});
    await runTurn(async () => {
      for (const messageId of stored) await reply(messageId);
    });
    const findOneAndUpdate = Message.findOneAndUpdate.bind(Message);
    const late = jest.spyOn(Message, 'findOneAndUpdate').mockImplementationOnce((async (
      ...args: Parameters<typeof findOneAndUpdate>
    ) => {
      await runTurn(createChat);
      return findOneAndUpdate(...args);
    }) as never);
    await runTurn(async () => {
      await reply('early');
    });
    late.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('counts messages saved together right after their new chat', async () => {
    const { Conversation, Message } = mongoose.models;
    await Conversation.deleteMany({});
    const bulkWrite = Message.bulkWrite.bind(Message);
    const late = jest.spyOn(Message, 'bulkWrite').mockImplementationOnce((async (
      ...args: Parameters<typeof bulkWrite>
    ) => {
      await runTurn(createChat);
      return bulkWrite(...args);
    }) as never);
    await runTurn(async () => {
      await messages.bulkSaveMessages([{ messageId: 'early', conversationId, user: userId }]);
    });
    late.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('records one exclusion per converted chat and nothing more in its later turns', async () => {
    await runTurn(async () => {
      await reply('reply');
      await convert();
      await save();
    });
    expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(1);
    const writes = [
      jest.spyOn(mongoose.models.Message, 'updateMany'),
      jest.spyOn(mongoose.models.Transaction, 'updateMany'),
      jest.spyOn(exclusions(), 'updateOne'),
    ];
    await runTurn(async () => {
      await conversations.getConvo(userId, conversationId);
      await reply('next');
      await bill('next');
      await save();
      await convert();
    });
    writes.forEach((write) => expect(write).not.toHaveBeenCalled());
    writes.forEach((write) => write.mockRestore());
  });

  it('only excludes the converted chat of its own owner', async () => {
    const other = new mongoose.Types.ObjectId().toString();
    await mongoose.models.Conversation.collection.insertOne({
      conversationId,
      user: other,
      initial_agent_id: 'agent-a',
      createdAt: new Date(),
    });
    await messages.saveMessage(
      { userId: other },
      { conversationId, messageId: 'other', isCreatedByUser: false },
    );
    await runTurn(async () => {
      await reply('reply');
      await runTurn(convert);
      await reply('late');
    });
    expect((await totals()).messages).toBe(1);
  });

  it('still excludes a chat converted days before a late charge in the reported day', async () => {
    const day = 24 * 60 * 60 * 1000;
    await runTurn(async () => {
      await reply('reply');
      await bill('before');
      await runTurn(convert);
      await exclusions().updateMany({}, { $set: { createdAt: new Date(Date.now() - 3 * day) } });
      await bill('late');
    });
    await expire();
    const insights = createInsightsMethods(mongoose);
    const { summary } = await insights.getInsights({
      agentIds: ['agent-a'],
      details: false,
      range: '24h',
    });
    expect(summary.totalCost).toBeNull();
  });

  it('excludes a chat whose concurrent conversion let go of the exclusion first', async () => {
    const race = jest
      .spyOn(exclusions(), 'updateOne')
      .mockRejectedValueOnce(
        new MongoServerError({ message: 'E11000 duplicate key', code: 11000 }),
      );
    await convert();
    race.mockRestore();
    const stored = await mongoose.models.Conversation.collection.findOne({ conversationId });
    expect(stored?.isTemporary).toBe(true);
    expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(1);
  });

  const temporary = async () =>
    (await mongoose.models.Conversation.collection.findOne({ conversationId }))?.isTemporary;

  it.each([
    ['its retention stamp', convert],
    ['its conversation save', saveTemporary],
  ])(
    'keeps a chat normal while its exclusion cannot be saved, then excludes it when %s is retried',
    async (_change, change) => {
      await runTurn(async () => {
        await reply('reply');
        await bill('before');
        const failure = jest
          .spyOn(exclusions(), 'updateOne')
          .mockRejectedValueOnce(new Error('unavailable'));
        await change().catch(() => null);
        failure.mockRestore();
        expect(await exclusions().countDocuments({})).toBe(0);
        expect(await temporary()).not.toBe(true);
        await change();
        expect(await temporary()).toBe(true);
        await bill('late');
      });
      expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(1);
      await expire();
      expect((await totals()).spend).toBeNull();
    },
  );

  it.each([
    ['its retention stamp', convert, () => failConversion()],
    [
      'its conversation save',
      saveTemporary,
      () =>
        jest
          .spyOn(mongoose.models.Conversation, 'findOneAndUpdate')
          .mockRejectedValueOnce(new Error('unavailable')),
    ],
  ] as const)(
    'removes the exclusion when %s fails to convert the chat',
    async (_change, change, fail) => {
      await reply('reply');
      const failure = fail();
      await change().catch(() => null);
      failure.mockRestore();
      expect(await temporary()).not.toBe(true);
      expect(await exclusions().countDocuments({})).toBe(0);
      expect(await storedHints('Message')).toEqual(['agent-a']);
    },
  );

  it('clears the excluded chats of a large report in bounded batches, without one big filter', async () => {
    const createdAt = new Date();
    const chats = Array.from({ length: 2500 }, (_, index) => `excluded-${index}`);
    await mongoose.models.Message.collection.insertMany(
      chats.map((chat) => ({
        conversationId: chat,
        messageId: chat,
        user: userId,
        insightsAgentId: 'agent-a',
        isCreatedByUser: true,
        createdAt,
      })),
    );
    await exclusions().collection.insertMany(
      chats.map((chat) => ({ conversationId: chat, user: userId, createdAt })),
    );
    const writes = jest.spyOn(mongoose.models.Message, 'updateMany');
    const aggregate = jest.spyOn(mongoose.models.Message, 'aggregate');
    expect((await totals()).messages).toBe(0);
    const filters = writes.mock.calls as unknown as Array<[{ $or: unknown[] }]>;
    expect(filters.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...filters.map(([filter]) => filter.$or.length))).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(aggregate.mock.calls)).not.toContain('$nor');
    [writes, aggregate].forEach((spy) => spy.mockRestore());
  });

  it('keeps the marker another request is still converting with when this conversion fails', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    const identity = { conversationId, user: userId };
    const conversion = failConversion(async () => {
      await excludeFromInsights(mongoose, identity);
    });
    await expect(convert()).rejects.toThrow('unavailable');
    conversion.mockRestore();
    expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(1);
    await includeInInsights(mongoose, identity);
    expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(0);
  });

  it('keeps the marker when another request converted the chat before this write failed', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    const { Conversation } = mongoose.models;
    const conversion = failConversion(async () => {
      await Conversation.collection.updateOne(
        { conversationId, user: userId },
        { $set: { isTemporary: true } },
      );
    });
    await expect(convert()).rejects.toThrow('unavailable');
    conversion.mockRestore();
    expect(await exclusions().countDocuments({ conversationId, user: userId })).toBe(1);
  });

  it('leaves no exclusion behind when a conversion is refused', async () => {
    await reply('reply');
    const refused = await conversations.saveConvo(ephemeral, {
      conversationId,
      newConversationId: '22222222-2222-4222-8222-222222222222',
      endpoint: 'agents',
    });
    expect(refused).toEqual({ message: 'Conversation ID cannot be replaced after persistence.' });
    expect(await exclusions().countDocuments({})).toBe(0);
    expect((await totals()).messages).toBe(1);
  });

  it('keeps counting a chat when the dashboard reads during a conversion that then fails', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    let during: Awaited<ReturnType<typeof report>> | null = null;
    const conversion = failConversion(async () => {
      during = await report();
    });
    await expect(convert()).rejects.toThrow('unavailable');
    conversion.mockRestore();
    expect(during).toEqual(expect.objectContaining({ conversations: 1, counted: true }));
    expect(await exclusions().countDocuments({})).toBe(0);
    expect(await storedHints('Message')).toEqual(['agent-a']);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('leaves a chat out of a report when its conversion commits after the exclusion check', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await exclusions().collection.insertOne({
      conversationId,
      user: userId,
      createdAt: new Date(),
    });
    const { Conversation } = mongoose.models;
    const find = Conversation.find.bind(Conversation);
    let lookups = 0;
    const lookup = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => ({
      lean: async () => {
        const rows = await find(...args).lean();
        lookups += 1;
        if (lookups === 1) {
          await Conversation.collection.updateOne(
            { conversationId, user: userId },
            { $set: { isTemporary: true } },
          );
        }
        return rows;
      },
    })) as never);
    expect(await report()).toEqual({ conversations: 0, messages: 0, counted: false });
    lookup.mockRestore();
    expect(lookups).toBeGreaterThan(1);
    expect(await storedHints('Message')).toEqual(['']);
    expect(await storedHints('Transaction')).toEqual(['']);
  });

  it('leaves out a second chat whose conversion commits while the report is rebuilt', async () => {
    const { Conversation, Message } = mongoose.models;
    const second = '22222222-2222-4222-8222-222222222222';
    const createdAt = new Date();
    await Conversation.collection.insertOne({
      conversationId: second,
      user: userId,
      initial_agent_id: 'agent-a',
      createdAt,
    });
    const chats = [conversationId, second];
    await Message.collection.insertMany(
      chats.map((chat) => ({
        conversationId: chat,
        user: userId,
        messageId: `reply-${chat}`,
        isCreatedByUser: false,
        insightsAgentId: 'agent-a',
        createdAt,
      })),
    );
    await exclusions().collection.insertMany(
      chats.map((chat) => ({ conversationId: chat, user: userId, createdAt })),
    );
    expect(await report()).toEqual(expect.objectContaining({ messages: 2 }));
    const find = Conversation.find.bind(Conversation);
    const converting = [...chats];
    const lookup = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => ({
      lean: async () => {
        const rows = await find(...args).lean();
        const chat = converting.shift();
        if (chat) {
          await Conversation.collection.updateOne(
            { conversationId: chat, user: userId },
            { $set: { isTemporary: true } },
          );
        }
        return rows;
      },
    })) as never);
    expect(await report()).toEqual(expect.objectContaining({ messages: 0 }));
    lookup.mockRestore();
  });

  it('refuses a report while chats keep becoming temporary through every rebuild', async () => {
    const { Conversation, Message } = mongoose.models;
    const createdAt = new Date();
    const chats = Array.from(
      { length: 8 },
      (_, index) => `${index}${conversationId.slice(1)}`,
    ).filter((chat) => chat !== conversationId);
    await Conversation.collection.insertMany(
      chats.map((chat) => ({
        conversationId: chat,
        user: userId,
        initial_agent_id: 'agent-a',
        createdAt,
      })),
    );
    await Message.collection.insertMany(
      chats.map((chat) => ({
        conversationId: chat,
        user: userId,
        messageId: `reply-${chat}`,
        isCreatedByUser: false,
        insightsAgentId: 'agent-a',
        createdAt,
      })),
    );
    await exclusions().collection.insertMany(
      chats.map((chat) => ({ conversationId: chat, user: userId, createdAt })),
    );
    const find = Conversation.find.bind(Conversation);
    const converting = [...chats];
    const lookup = jest.spyOn(Conversation, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => ({
      lean: async () => {
        const rows = await find(...args).lean();
        const chat = converting.shift();
        if (chat) {
          await Conversation.collection.updateOne(
            { conversationId: chat, user: userId },
            { $set: { isTemporary: true } },
          );
        }
        return rows;
      },
    })) as never);
    await expect(report()).rejects.toThrow('kept becoming temporary');
    lookup.mockRestore();
  });

  const beforeReads = (write: () => Promise<void>) => {
    let landing: Promise<void> | null = null;
    const spies = (['Conversation', 'Message', 'Transaction'] as const).map((name) => {
      const model = mongoose.models[name];
      const aggregate = model.aggregate.bind(model);
      return jest.spyOn(model, 'aggregate').mockImplementation(((
        ...args: Parameters<typeof aggregate>
      ) => {
        const query = aggregate(...args);
        if (JSON.stringify(args[0]).includes('{"$group":{"_id":"$conversationId"}}')) return query;
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          await (landing ??= write());
          return exec();
        }) as never;
        return query;
      }) as never);
    });
    return () => spies.forEach((spy) => spy.mockRestore());
  };

  const charge = { user: userId, conversationId, tokenType: 'prompt', rawAmount: -1 } as const;
  it.each([
    ['a reply', () => reply('late')],
    [
      'an insert-only save',
      () =>
        messages.saveMessage(
          { userId },
          { conversationId, messageId: 'late', isCreatedByUser: false },
          { insertOnly: true },
        ),
    ],
    [
      'an edit',
      () =>
        messages.saveMessage(
          { userId },
          { conversationId, messageId: 'late', text: 'Edited', userSubmittedPaths: ['/text'] },
        ),
    ],
    [
      'an import',
      () => messages.bulkSaveMessages([{ conversationId, messageId: 'late', user: userId }]),
    ],
    ['a charge', () => bill('late')],
    ['a single charge', () => transactions.createTransaction(charge)],
    [
      'a structured charge',
      () => transactions.createStructuredTransaction({ ...charge, inputTokens: -1 }),
    ],
  ])(
    'clears %s that a running turn saves after another request converted the chat',
    async (_write, write) => {
      const { Message, Transaction } = mongoose.models;
      await runTurn(async () => {
        await reply('reply');
        await runTurn(convert);
        await write();
      });
      const counted = { insightsAgentId: { $nin: ['', null] } };
      expect((await Message.countDocuments()) + (await Transaction.countDocuments())).toBe(2);
      expect(await Message.countDocuments(counted)).toBe(0);
      expect(await Transaction.countDocuments(counted)).toBe(0);
    },
  );

  it.each([
    [
      'an import',
      'Message',
      'bulkWrite',
      2,
      () => messages.bulkSaveMessages([{ conversationId, messageId: 'late', user: userId }]),
    ],
    [
      'a batch of charges',
      'Transaction',
      'insertMany',
      1,
      () => transactions.bulkInsertTransactions([charge]),
    ],
  ] as const)(
    'clears %s that partly landed before its bulk write failed in a converted chat',
    async (_write, name, method, landed, write) => {
      const model = mongoose.models[name];
      const original = model[method].bind(model) as (...args: unknown[]) => Promise<unknown>;
      const failure = new Error('write failed');
      const spy = jest.spyOn(model, method).mockImplementationOnce((async (...args: unknown[]) => {
        await original(...args);
        throw failure;
      }) as never);
      await runTurn(async () => {
        await reply('reply');
        await runTurn(convert);
        await expect(write()).rejects.toBe(failure);
      });
      spy.mockRestore();
      expect(await model.countDocuments()).toBe(landed);
      expect(await model.countDocuments({ insightsAgentId: { $nin: ['', null] } })).toBe(0);
    },
  );

  it('leaves out what a running turn saves after the report cleared its temporary chat', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
      await runTurn(convert);
      const restore = beforeReads(async () => {
        await reply('late');
        await bill('late');
      });
      expect(await totals(throughNextHour())).toEqual({ messages: 0, spend: null });
      restore();
    });
    expect(await storedHints('Message')).toEqual(['']);
    expect(await storedHints('Transaction')).toEqual(['']);
  });

  it('reads only the exclusion markers after a save while the chat was never converted', async () => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    const markers = jest.spyOn(exclusions(), 'find');
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(markers).toHaveBeenCalledTimes(2);
    reads.mockRestore();
    markers.mockRestore();
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('lists no written feedback of a temporary chat', async () => {
    await runTurn(async () => {
      await reply('reply');
      await convert();
    });
    const restore = beforeReads(async () => {
      await mongoose.models.Message.collection.insertOne({
        conversationId,
        messageId: 'late',
        user: userId,
        isCreatedByUser: false,
        insightsAgentId: 'agent-a',
        createdAt: new Date(),
        feedback: { rating: 'thumbsDown', text: 'Saved after the conversion' },
      });
    });
    const { comments } = await createInsightsMethods(mongoose).getInsights({
      agentIds: ['agent-a'],
      details: false,
      ...throughNextHour(),
    });
    restore();
    expect(comments).toEqual([]);
  });

  it('keeps counting a saved chat whose conversion was interrupted after its marker', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await exclusions().collection.insertOne({
      conversationId,
      user: userId,
      createdAt: new Date(),
    });
    expect(await report()).toEqual({ conversations: 1, messages: 1, counted: true });
    expect(await report()).toEqual({ conversations: 1, messages: 1, counted: true });
    expect(await storedHints('Message')).toEqual(['agent-a']);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('keeps the spend of a deleted chat whose conversion was interrupted after its marker', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    await conversations.deleteConvos(userId, { conversationId });
    expect((await report()).counted).toBe(true);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('keeps the spend of a chat whose interrupted conversion a report sees while it is deleted', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    const { Conversation } = mongoose.models;
    const deleteMany = Conversation.deleteMany.bind(Conversation);
    const deletes = jest.spyOn(Conversation, 'deleteMany').mockImplementation((async (
      ...args: Parameters<typeof deleteMany>
    ) => {
      const result = await deleteMany(...args);
      await report();
      return result;
    }) as never);

    await conversations.deleteConvos(userId, { conversationId });
    deletes.mockRestore();

    expect(await Conversation.countDocuments({ conversationId })).toBe(0);
    expect((await report()).counted).toBe(true);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it.each([
    ['unfinished', false],
    ['confirmed', true],
  ])('keeps the spend of a chat deleted after a report read its %s exclusion', async (_, done) => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    if (done) await confirmExclusion(mongoose, { conversationId, user: userId });
    const Exclusion = exclusions();
    const find = Exclusion.find.bind(Exclusion);
    let paused = false;
    const reads = jest.spyOn(Exclusion, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => {
      const query = find(...args);
      if (paused || !JSON.stringify(args[1] ?? {}).includes('unfinished')) return query;
      paused = true;
      const lean = query.lean.bind(query);
      return Object.assign(query, {
        lean: () =>
          lean().then(async (markers) => {
            await conversations.deleteConvos(userId, { conversationId });
            return markers;
          }),
      });
    }) as never);

    await report();
    reads.mockRestore();

    expect(paused).toBe(true);
    expect(await mongoose.models.Conversation.countDocuments({ conversationId })).toBe(0);
    expect((await report()).counted).toBe(true);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it.each([
    ['unfinished', false],
    ['confirmed', true],
  ])('keeps the spend of a chat deleted after a charge read its %s exclusion', async (_, done) => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    if (done) await confirmExclusion(mongoose, { conversationId, user: userId });
    const Exclusion = exclusions();
    const find = Exclusion.find.bind(Exclusion);
    let paused = false;
    const reads = jest.spyOn(Exclusion, 'find').mockImplementation(((
      ...args: Parameters<typeof find>
    ) => {
      const query = find(...args);
      if (paused) return query;
      paused = true;
      const lean = query.lean.bind(query);
      return Object.assign(query, {
        lean: () =>
          lean().then(async (markers) => {
            await conversations.deleteConvos(userId, { conversationId });
            return markers;
          }),
      });
    }) as never);

    await runTurn(() => bill('late'));
    reads.mockRestore();

    expect(paused).toBe(true);
    expect(await mongoose.models.Conversation.countDocuments({ conversationId })).toBe(0);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('keeps the spend of a chat that became permanent again once it is deleted', async () => {
    await conversations.saveConvo({ userId, isTemporary: true }, { conversationId });
    await conversations.saveConvo({ userId, isTemporary: false }, { conversationId });
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
    expect(await exclusions().countDocuments({ conversationId })).toBe(1);

    await conversations.deleteConvos(userId, { conversationId });

    expect((await report()).counted).toBe(true);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('keeps excluding a chat that became temporary while it was being deleted', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await conversations.deleteConvos(
      userId,
      { conversationId },
      {
        beforeDelete: async () => {
          await mongoose.models.Conversation.collection.updateOne(
            { conversationId },
            { $set: { isTemporary: true } },
          );
          await excludeFromInsights(mongoose, { conversationId, user: userId });
        },
      },
    );
    expect(await mongoose.models.Conversation.countDocuments({ conversationId })).toBe(0);
    expect((await report()).counted).toBe(false);
  });

  it('lets go of its exclusion when a conversion in a transaction matches no chat', async () => {
    const { _id } = await mongoose.models.Conversation.findOne({ conversationId }, { _id: 1 })
      .orFail()
      .lean<{ _id: mongoose.Types.ObjectId }>();
    let converted = true;
    await mongoose.connection.transaction(async (session) => {
      converted = await createConversationRetention(mongoose, session).convertToTemporary(
        userId,
        _id,
        new Date(Date.now() + 60_000),
        { chat: { conversationId }, filter: { isArchived: true } },
      );
    });
    expect(converted).toBe(false);
    expect(await temporary()).not.toBe(true);
    expect(await exclusions().countDocuments({})).toBe(0);
  });

  const second = '22222222-2222-4222-8222-222222222222';
  const both = { conversationId: { $in: [conversationId, second] } };
  const addSecond = () =>
    mongoose.models.Conversation.collection.insertOne({
      conversationId: second,
      user: userId,
      initial_agent_id: 'agent-a',
      createdAt: new Date(),
    });

  it('releases the interrupted conversion of a chat deleted along with one that became temporary', async () => {
    await addSecond();
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    await conversations.deleteConvos(userId, both, {
      beforeDelete: async () => {
        await mongoose.models.Conversation.collection.updateOne(
          { conversationId: second },
          { $set: { isTemporary: true } },
        );
        await excludeFromInsights(mongoose, { conversationId: second, user: userId });
      },
    });
    expect(await mongoose.models.Conversation.countDocuments({})).toBe(0);
    expect(await exclusions().distinct('conversationId')).toEqual([second]);
    expect((await report()).counted).toBe(true);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  it('finds the exclusions of more chats than a condition for each would fit in a query', async () => {
    await excludeFromInsights(mongoose, { conversationId, user: userId });
    const others = Array.from({ length: 150_000 }, () => randomUUID());
    const found = await findExclusions(mongoose, userId, [...others, conversationId]);
    expect(found).toEqual([conversationId]);
  });

  it('cleans up the chats it deleted and reports another one it could not delete', async () => {
    await addSecond();
    await runTurn(async () => {
      await reply('reply');
    });
    await excludeFromInsights(mongoose, { conversationId: second, user: userId });
    const { Conversation } = mongoose.models;
    const deleteMany = Conversation.deleteMany.bind(Conversation);
    const deletes = jest.spyOn(Conversation, 'deleteMany').mockImplementation(((
      ...args: Parameters<typeof deleteMany>
    ) => {
      if (JSON.stringify(args[0]).includes(second)) {
        return Promise.reject(new Error('unavailable'));
      }
      return deleteMany(...args);
    }) as never);
    const logged = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    await expect(conversations.deleteConvos(userId, both)).rejects.toThrow('unavailable');
    deletes.mockRestore();
    logged.mockRestore();

    expect(await Conversation.distinct('conversationId')).toEqual([second]);
    expect(await mongoose.models.Message.countDocuments({ conversationId })).toBe(0);
    expect(await exclusions().countDocuments({})).toBe(0);

    const { conversationIds } = await conversations.deleteConvos(userId, both);
    expect(conversationIds).toEqual([second]);
  });

  it('stamps the agent on a reply a system job saves to a chat without a tenant', async () => {
    await runAsSystem(async () => {
      await reply('system');
    });
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('sets no deadline on the content of a chat it could not exclude', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    const exclusion = jest
      .spyOn(exclusions(), 'updateOne')
      .mockRejectedValueOnce(new Error('unavailable'));
    await expect(convert()).rejects.toThrow('unavailable');
    exclusion.mockRestore();
    const message = await mongoose.models.Message.collection.findOne({ messageId: 'reply' });
    expect(message?.expiredAt ?? null).toBeNull();
    expect(await temporary()).not.toBe(true);
  });

  it('excludes a converted chat after its deletion even when confirming its marker failed', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('before');
      const updateOne = exclusions().updateOne.bind(exclusions());
      const confirmation = jest
        .spyOn(exclusions(), 'updateOne')
        .mockImplementationOnce(updateOne as never)
        .mockRejectedValueOnce(new Error('unavailable'));
      await runTurn(convert);
      confirmation.mockRestore();
      expect(await temporary()).toBe(true);
      await report();
      await expire();
      await bill('late');
    });
    expect(await totals()).toEqual({ messages: 0, spend: null });
  });

  it('rewrites no messages when their deletion succeeds', async () => {
    await runTurn(async () => {
      await reply('reply');
    });
    const writes = jest.spyOn(mongoose.models.Message, 'updateMany');
    await conversations.deleteConvos(userId, { conversationId });
    const stamps = writes.mock.calls.filter(
      ([, update]) =>
        (update as { $set?: object } | undefined)?.$set != null &&
        'insightsAgentId' in (update as { $set: object }).$set,
    );
    expect(stamps).toEqual([]);
    writes.mockRestore();
    expect(await mongoose.models.Message.countDocuments({})).toBe(0);
  });

  it('keeps counting a chat whose deletion failed', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    const deletion = jest
      .spyOn(mongoose.models.Conversation, 'deleteMany')
      .mockRejectedValueOnce(new Error('unavailable'));
    await expect(conversations.deleteConvos(userId, { conversationId })).rejects.toThrow(
      'unavailable',
    );
    deletion.mockRestore();
    expect(await mongoose.models.Conversation.countDocuments({})).toBe(1);
    expect((await totals()).messages).toBe(1);
    expect(await storedHints('Message')).toEqual(['agent-a']);
  });

  it('stops counting the messages of a deleted chat even when their cleanup fails', async () => {
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
    });
    const cleanup = jest
      .spyOn(mongoose.models.Message, 'deleteMany')
      .mockRejectedValue(new Error('unavailable'));
    await conversations.deleteConvos(userId, { conversationId });
    cleanup.mockRestore();
    expect(await mongoose.models.Message.countDocuments({})).toBe(1);
    expect((await totals()).messages).toBe(0);
    expect(await storedHints('Transaction')).toEqual(['agent-a']);
  });

  const excludeOthers = async (length: number) => {
    await exclusions().collection.insertMany(
      Array.from({ length }, (_, index) => ({
        conversationId: `other-${index}`,
        user: userId,
        createdAt: new Date(),
      })),
    );
  };

  it('checks only the excluded chats while they are few, without reading the whole report', async () => {
    const { Message, Transaction } = mongoose.models;
    await runTurn(async () => {
      await reply('reply');
      await bill('reply');
      await convert();
    });
    await excludeOthers(999);
    for (const model of [Message, Transaction]) {
      await model.collection.updateMany({}, { $set: { insightsAgentId: 'agent-a' } });
    }
    const scans = [jest.spyOn(Message, 'aggregate'), jest.spyOn(Transaction, 'aggregate')];
    expect(await totals()).toEqual({ messages: 0, spend: null });
    expect(JSON.stringify(scans.map((scan) => scan.mock.calls))).not.toContain(
      '{"$group":{"_id":"$conversationId"}}',
    );
    scans.forEach((scan) => scan.mockRestore());
    expect(await storedHints('Message')).toEqual(['']);
    expect(await storedHints('Transaction')).toEqual(['']);
  });

  it('only reads the exclusions of chats in the report once they are many, by index', async () => {
    await excludeOthers(1001);
    await reply('reply');
    const reads = jest.spyOn(exclusions(), 'find');
    expect((await totals()).messages).toBe(1);
    const filter = reads.mock.results[1].value.getFilter();
    reads.mockRestore();
    expect(await exclusions().countDocuments(filter)).toBe(0);
    const plan = await exclusions().find(filter).explain();
    expect(JSON.stringify(plan)).toContain('"insights_exclusion"');
  });

  it('adds nothing to the reports while no chat was converted', async () => {
    await reply('reply');
    const aggregate = jest.spyOn(mongoose.models.Message, 'aggregate');
    const reads = jest.spyOn(exclusions(), 'find');
    expect((await totals()).messages).toBe(1);
    expect(JSON.stringify(aggregate.mock.calls)).not.toContain('$nor');
    expect(reads).toHaveBeenCalledTimes(1);
    [aggregate, reads].forEach((spy) => spy.mockRestore());
  });

  it('checks the chats of a large report in bounded batches', async () => {
    await runTurn(async () => {
      await reply('reply');
      await convert();
    });
    await excludeOthers(1000);
    const createdAt = new Date();
    await mongoose.models.Message.collection.insertMany(
      Array.from({ length: 2500 }, (_, index) => ({
        conversationId: `chat-${index}`,
        messageId: `chat-${index}`,
        user: userId,
        insightsAgentId: 'agent-a',
        isCreatedByUser: true,
        createdAt,
      })),
    );
    const reads = jest.spyOn(exclusions(), 'find');
    expect((await totals()).messages).toBe(2500);
    const sizes = reads.mock.results
      .slice(1)
      .map(({ value }) => value.getFilter().conversationId.$in.length as number);
    reads.mockRestore();
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000);
  });

  it('creates a chat without an agent without updating its records', async () => {
    const { Conversation, Message, Transaction } = mongoose.models;
    await Conversation.deleteMany({});
    const writes = [jest.spyOn(Message, 'updateMany'), jest.spyOn(Transaction, 'updateMany')];
    const reads = jest.spyOn(Conversation, 'find');
    await runTurn(async () => {
      await reply('prompt');
      await conversations.saveConvo({ userId }, { conversationId, endpoint: 'openAI' });
      await reply('reply');
      await bill('reply');
    });
    writes.forEach((write) => expect(write).not.toHaveBeenCalled());
    expect(reads).toHaveBeenCalledTimes(2);
    [...writes, reads].forEach((spy) => spy.mockRestore());
    expect(await storedHints('Message')).toEqual(['']);
    expect(await storedHints('Transaction')).toEqual(['']);
  });

  it('does not repeat the cleanup of a chat that is already temporary', async () => {
    await runTurn(async () => {
      await reply('first');
      await save();
    });
    const writes = jest.spyOn(mongoose.models.Transaction, 'updateMany');
    await runTurn(async () => {
      await reply('second');
      await bill('second');
      await save();
      await convert();
    });
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
  });

  it('clears again when part of the cleanup failed', async () => {
    const failure = jest
      .spyOn(mongoose.models.Transaction, 'updateMany')
      .mockRejectedValueOnce(new Error('unavailable'));
    await runTurn(async () => {
      await bill('before');
      await convert();
      expect(await storedHints('Transaction')).toEqual(['agent-a']);
      await save();
      expect(await storedHints('Transaction')).toEqual(['']);
    });
    failure.mockRestore();
    const chat = await mongoose.models.Conversation.collection.findOne({ conversationId });
    expect(chat).not.toHaveProperty('insightsRepair');
  });

  it('leaves the same conversation and user of another tenant untouched', async () => {
    await mongoose.models.Conversation.collection.insertOne({
      conversationId,
      user: userId,
      tenantId: 'tenant-b',
      initial_agent_id: 'agent-b',
    });
    await tenantStorage.run({ userId, tenantId: 'tenant-b' }, async () => {
      await reply('other');
      await bill('other');
    });
    await bill('own');
    await convert();
    const { Message, Transaction } = mongoose.models;
    expect(await Transaction.collection.distinct('insightsAgentId', { messageId: 'own' })).toEqual([
      '',
    ]);
    const counted = { tenantId: 'tenant-b', insightsAgentId: 'agent-b' };
    expect(await Message.collection.countDocuments(counted)).toBe(1);
    expect(await Transaction.collection.countDocuments(counted)).toBe(1);
  });
});

describe('a Responses turn saved in a transaction', () => {
  const userId = owner.toString();
  const messages = createMessageMethods(mongoose);
  const conversations = createConversationMethods(mongoose, messages);
  const transactions = createTransactionMethods(mongoose, {
    getMultiplier: () => 1,
    getCacheMultiplier: () => null,
  });
  const bill = () =>
    transactions.bulkInsertTransactions([
      {
        user: userId,
        conversationId,
        messageId: 'reply',
        tokenType: 'completion',
        tokenValue: -1,
        context: 'message',
      },
    ]);
  const counted = async (session: mongoose.ClientSession | null = null) => {
    const { Message, Transaction } = mongoose.models;
    const match = { conversationId, insightsAgentId: 'agent-a' };
    return [
      await Message.countDocuments(match).session(session),
      await Transaction.countDocuments(match).session(session),
    ];
  };
  const commit = ({
    retentionMode,
    inspect,
  }: {
    retentionMode?: RetentionMode;
    inspect?: (session: mongoose.ClientSession) => Promise<void>;
  } = {}) =>
    mongoose.connection.transaction(async (session) => {
      await materializeResponseTurn(mongoose, session, {
        intentJSON: '{}',
        context: { userId, ...(retentionMode && { interfaceConfig: { retentionMode } }) },
        conversation: { conversationId, endpoint: 'agents', agent_id: 'agent-a' },
        initialAgentId: 'agent-a',
        messages: [
          { conversationId, messageId: 'prompt', isCreatedByUser: true, text: 'Question' },
          { conversationId, messageId: 'reply', isCreatedByUser: false, text: 'Answer' },
        ],
      });
      await inspect?.(session);
    });

  it('is counted inside its own transaction, with the usage billed before it', async () => {
    await bill();
    expect(await counted()).toEqual([0, 0]);
    await commit({
      inspect: async (session) => {
        expect(await counted(session)).toEqual([2, 1]);
        expect(await counted()).toEqual([0, 0]);
      },
    });
    expect(await counted()).toEqual([2, 1]);
  });

  it('counts the usage billed while its chat was being created', async () => {
    const { Transaction } = mongoose.models;
    await commit({
      inspect: async () => {
        await Transaction.collection.insertOne({ user: owner, conversationId, messageId: 'reply' });
      },
    });
    expect(await counted()).toEqual([2, 1]);
  });

  it('forgets the agent of a chat whose creation was rolled back', async () => {
    const { Conversation } = mongoose.models;
    const chat = { conversationId, user: userId, endpoint: 'agents', initial_agent_id: 'agent-a' };
    await tenantStorage.run({ userId }, async () => {
      await expect(
        mongoose.connection.transaction(async (session) => {
          await Conversation.collection.insertOne(chat, { session });
          const { hints } = await lookupInsightsAttributions(mongoose, [chat], session);
          expect([...hints.values()]).toEqual(['agent-a']);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      await bill();
    });
    expect(await counted()).toEqual([0, 0]);
  });

  it('fills in the usage an earlier turn could not attribute', async () => {
    const { Conversation, Transaction } = mongoose.models;
    await commit();
    await Transaction.collection.insertOne({ user: owner, conversationId, messageId: 'late' });
    await Conversation.collection.updateOne({ conversationId }, { $set: { insightsRepair: true } });
    await commit();
    expect(await counted()).toEqual([2, 1]);
    const chat = await Conversation.collection.findOne({ conversationId });
    expect(chat).not.toHaveProperty('insightsRepair');
  });

  it('is cleared inside the transaction that makes its chat temporary', async () => {
    await bill();
    await commit();
    await commit({
      retentionMode: RetentionMode.EPHEMERAL,
      inspect: async (session) => {
        expect(await counted(session)).toEqual([0, 0]);
        expect(await counted()).toEqual([2, 1]);
        const excluded = createInsightsExclusionModel(mongoose);
        expect(await excluded.countDocuments({ conversationId }).session(session)).toBe(1);
        expect(await excluded.countDocuments({ conversationId })).toBe(0);
      },
    });
    expect(await counted()).toEqual([0, 0]);
  });

  it.each(['Message', 'Transaction'])(
    'is not saved without its attribution when the %s write fails, and is counted once repeated',
    async (model) => {
      const { Message, Conversation } = mongoose.models;
      const failure = jest
        .spyOn(mongoose.models[model], 'updateMany')
        .mockRejectedValueOnce(new Error('unavailable'));
      await bill();
      await expect(commit()).rejects.toThrow('unavailable');
      failure.mockRestore();
      expect(await Message.countDocuments({ conversationId })).toBe(0);
      expect(await Conversation.countDocuments({ conversationId })).toBe(0);
      await commit();
      expect(await counted()).toEqual([2, 1]);
    },
  );

  it('leaves no agent behind in the request when its transaction is undone', async () => {
    await tenantStorage.run({ userId }, async () => {
      const undone = commit({ inspect: () => Promise.reject(new Error('undone')) });
      await expect(undone).rejects.toThrow('undone');
      await messages.saveMessage(
        { userId },
        { conversationId, messageId: 'prompt', isCreatedByUser: true },
      );
      await conversations.saveConvo(
        { userId },
        { conversationId, endpoint: 'agents', agent_id: 'agent-b' },
        { initialAgentId: 'agent-b' },
      );
    });
    expect(await mongoose.models.Message.collection.distinct('insightsAgentId')).toEqual([
      'agent-b',
    ]);
  });

  it('keeps counting a chat when the transaction making it temporary is undone', async () => {
    await commit();
    await tenantStorage.run({ userId }, async () => {
      const undone = commit({
        retentionMode: RetentionMode.EPHEMERAL,
        inspect: () => Promise.reject(new Error('undone')),
      });
      await expect(undone).rejects.toThrow('undone');
      await messages.saveMessage(
        { userId },
        { conversationId, messageId: 'next', isCreatedByUser: true },
      );
      await bill();
    });
    expect(await counted()).toEqual([3, 1]);
  });

  it('shares its agent with the rest of the request once committed', async () => {
    const reads = jest.spyOn(mongoose.models.Conversation, 'find');
    await tenantStorage.run({ userId }, async () => {
      await commit();
      reads.mockClear();
      await bill();
      expect(reads).not.toHaveBeenCalled();
    });
    reads.mockRestore();
    expect(await counted()).toEqual([2, 1]);
  });
});

it('resolves only matching tenant/owner identities and distinguishes unattributed from legacy records', async () => {
  await mongoose.models.Conversation.collection.insertMany([
    {
      conversationId: 'shared',
      user: owner.toString(),
      tenantId: 'tenant-a',
      initial_agent_id: 'agent-a',
    },
    {
      conversationId: 'shared',
      user: owner.toString(),
      tenantId: 'tenant-b',
      initial_agent_id: 'agent-b',
    },
    {
      conversationId: 'unattributed',
      user: owner.toString(),
      initial_agent_id: null,
      agent_id: 'agent-a',
    },
  ]);
  const identities = [
    { conversationId: 'shared', user: owner.toString(), tenantId: 'tenant-a' },
    { conversationId: 'shared', user: owner.toString(), tenantId: 'tenant-b' },
    { conversationId: 'shared', user: owner.toString() },
    { conversationId: 'shared', user: 'outsider', tenantId: 'tenant-a' },
    { conversationId: 'unattributed', user: owner.toString() },
  ];
  const hints = await resolveInsightsAttributions(mongoose, identities);
  expect(identities.map((identity) => hints.get(insightsIdentityKey(identity)))).toEqual([
    'agent-a',
    'agent-b',
    undefined,
    undefined,
    '',
  ]);
});

it('uses the root-period index without reading unrelated agents or old messages', async () => {
  const now = new Date();
  const history = new Date(now.getTime() - 365 * 86400000);
  await mongoose.models.Conversation.collection.insertMany([
    { conversationId, user: owner.toString(), initial_agent_id: 'agent-a', createdAt: history },
    {
      conversationId: 'other',
      user: owner.toString(),
      initial_agent_id: 'agent-b',
      createdAt: history,
    },
  ]);
  await mongoose.models.Message.collection.insertMany([
    {
      conversationId,
      user: owner.toString(),
      messageId: 'recent',
      isCreatedByUser: false,
      createdAt: now,
      insightsAgentId: 'agent-a',
    },
    ...Array.from({ length: 1000 }, (_, i) => ({
      conversationId,
      user: owner.toString(),
      messageId: `old-${i}`,
      createdAt: history,
      insightsAgentId: 'agent-a',
    })),
    ...Array.from({ length: 1000 }, (_, i) => ({
      conversationId,
      user: owner.toString(),
      messageId: `unindexed-${i}`,
      createdAt: now,
    })),
    ...Array.from({ length: 1000 }, (_, i) => ({
      conversationId: 'other',
      user: owner.toString(),
      messageId: `other-${i}`,
      createdAt: now,
      insightsAgentId: 'agent-b',
    })),
  ]);
  const spy = jest.spyOn(mongoose.models.Message, 'aggregate');
  const result = await createInsightsMethods(mongoose).getInsights({
    agentIds: ['agent-a'],
    details: false,
  });
  expect(result.summary.totalMessages).toBe(1);
  const pipeline = spy.mock.calls[0][0];
  if (!pipeline) throw new Error('Missing message query');
  type ExecutionStats = { totalDocsExamined: number };
  const plan: {
    executionStats?: ExecutionStats;
    stages?: Array<{ $cursor?: { executionStats?: ExecutionStats } }>;
  } = await mongoose.models.Message.aggregate(pipeline).explain('executionStats');
  expect(JSON.stringify(plan)).toContain('insights_root_period');
  const examined =
    plan.executionStats?.totalDocsExamined ??
    plan.stages?.find((stage) => stage.$cursor)?.$cursor?.executionStats?.totalDocsExamined;
  expect(examined).toBeDefined();
  expect(examined).toBeLessThan(20);
});
