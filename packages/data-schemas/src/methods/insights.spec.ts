import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createTransactionModel } from '../models/transaction';
import { createConversationModel } from '../models/convo';
import { createMessageModel } from '../models/message';
import { createInsightsMethods } from './insights';
import { createAgentModel } from '../models/agent';
import { createUserModel } from '../models/user';
import { createUsageMethods } from './usage';

let mongoServer: MongoMemoryServer;
const selectedAgents = [{ id: 'agent_a', name: 'Agent A' }];

/** A saved conversation lists its messages' ids; one without any is left out of Insights. */
const written = () => ({ messages: [new mongoose.Types.ObjectId()] });

const fixtures = {
  conversations: {
    insertOne: (document: Record<string, unknown>) =>
      mongoose.models.Conversation.collection.insertOne({
        agent_id: 'agent_a',
        ...written(),
        ...document,
      }),
    insertMany: (documents: Array<Record<string, unknown>>) =>
      mongoose.models.Conversation.collection.insertMany(
        documents.map((document) => ({ agent_id: 'agent_a', ...written(), ...document })),
      ),
  },
  messages: {
    insertOne: (document: Record<string, unknown>) =>
      mongoose.models.Message.collection.insertOne({
        ...(document.isCreatedByUser === false ? { model: 'agent_a' } : {}),
        ...document,
      }),
    insertMany: (documents: Array<Record<string, unknown>>) =>
      mongoose.models.Message.collection.insertMany(
        documents.map((document) => ({
          ...(document.isCreatedByUser === false ? { model: 'agent_a' } : {}),
          ...document,
        })),
      ),
  },
};

function createScopedInsightsMethods() {
  const methods = createInsightsMethods(mongoose);
  return {
    getInsights: (options: Parameters<typeof methods.getInsights>[0]) =>
      methods.getInsights({ ...options, agents: selectedAgents, agentIds: ['agent_a'] }),
    getInsightsConversations: (options: Parameters<typeof methods.getInsightsConversations>[0]) =>
      methods.getInsightsConversations({
        ...options,
        agents: selectedAgents,
        agentIds: ['agent_a'],
      }),
  };
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  const models = [
    createConversationModel(mongoose),
    createMessageModel(mongoose),
    createTransactionModel(mongoose),
    createUserModel(mongoose),
  ];
  await Promise.all(models.map((model) => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await Promise.all([
    mongoose.models.Conversation.deleteMany({}),
    mongoose.models.Message.deleteMany({}),
    mongoose.models.Transaction.deleteMany({}),
    mongoose.models.User.deleteMany({}),
  ]);
});

describe('Insights methods', () => {
  it('counts active users from prompts and all messages for top users within the tenant', async () => {
    const now = new Date();
    const activeAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const oldConversationAt = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const activeUserId = new mongoose.Types.ObjectId();
    const newUserId = new mongoose.Types.ObjectId();
    const otherTenantUserId = new mongoose.Types.ObjectId();

    await mongoose.models.User.collection.insertMany([
      {
        _id: activeUserId,
        tenantId: 'tenant-a',
        name: 'Active Existing User',
        email: 'active@example.com',
      },
      {
        _id: newUserId,
        tenantId: 'tenant-a',
        name: 'New User',
        email: 'new@example.com',
      },
      {
        _id: otherTenantUserId,
        tenantId: 'tenant-b',
        name: 'Other Tenant User',
        email: 'other@example.com',
      },
    ]);

    await fixtures.conversations.insertMany([
      {
        conversationId: 'old-conversation',
        tenantId: 'tenant-a',
        user: activeUserId.toString(),
        createdAt: oldConversationAt,
        updatedAt: activeAt,
        isTemporary: false,
      },
      {
        conversationId: 'new-conversation',
        tenantId: 'tenant-a',
        user: newUserId.toString(),
        createdAt: activeAt,
        updatedAt: activeAt,
        isTemporary: false,
      },
      {
        conversationId: 'other-conversation',
        tenantId: 'tenant-b',
        user: otherTenantUserId.toString(),
        createdAt: activeAt,
        updatedAt: activeAt,
        isTemporary: false,
      },
    ]);

    const messages = [
      ['old-user', 'old-conversation', activeUserId, true],
      ['old-assistant', 'old-conversation', activeUserId, false],
      ['new-user', 'new-conversation', newUserId, true],
      ['new-assistant', 'new-conversation', newUserId, false],
      ['other-user', 'other-conversation', otherTenantUserId, true],
      ['other-assistant', 'other-conversation', otherTenantUserId, false],
    ] as const;

    await fixtures.messages.insertMany([
      ...messages.map(([messageId, conversationId, userId, isCreatedByUser]) => ({
        messageId,
        conversationId,
        tenantId: conversationId === 'other-conversation' ? 'tenant-b' : 'tenant-a',
        user: userId.toString(),
        createdAt: activeAt,
        updatedAt: activeAt,
        isCreatedByUser,
        isTemporary: false,
        text: messageId,
        tokenCount: 10,
      })),
      {
        messageId: 'unattributed-null',
        conversationId: 'old-conversation',
        tenantId: 'tenant-a',
        user: null,
        createdAt: activeAt,
        updatedAt: activeAt,
        isCreatedByUser: false,
        isTemporary: false,
        text: 'Unattributed message',
        tokenCount: 10,
      },
      {
        messageId: 'unattributed-empty',
        conversationId: 'old-conversation',
        tenantId: 'tenant-a',
        user: '',
        createdAt: activeAt,
        updatedAt: activeAt,
        isCreatedByUser: false,
        isTemporary: false,
        text: 'Unattributed message',
        tokenCount: 10,
      },
    ]);

    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: '7d',
    });

    expect(result.summary).toEqual(
      expect.objectContaining({
        totalUsers: 2,
        totalConversations: 1,
        totalMessages: 4,
        totalTokens: 40,
      }),
    );
    expect(result.timeline).toContainEqual(
      expect.objectContaining({ conversations: 1, users: 2, messages: 4, totalTokens: 40 }),
    );
    expect(result.topUsers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: activeUserId.toString(),
          messages: 2,
          conversations: 1,
        }),
        expect.objectContaining({
          userId: newUserId.toString(),
          messages: 2,
          conversations: 1,
        }),
      ]),
    );
    expect(result.topUsers).toHaveLength(2);
  });

  it('lists users whose 28-day inactivity threshold falls within the selected range', async () => {
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000);
    const churnedUserId = new mongoose.Types.ObjectId();
    const previouslyChurnedUserId = new mongoose.Types.ObjectId();
    const activeUserId = new mongoose.Types.ObjectId();
    const otherTenantUserId = new mongoose.Types.ObjectId();

    await mongoose.models.User.collection.insertMany([
      {
        _id: churnedUserId,
        tenantId: 'tenant-a',
        name: 'Churned User',
        email: 'churned@example.com',
      },
      {
        _id: previouslyChurnedUserId,
        tenantId: 'tenant-a',
        name: 'Previously Churned User',
        email: 'previously-churned@example.com',
      },
      {
        _id: activeUserId,
        tenantId: 'tenant-a',
        name: 'Active User',
        email: 'active@example.com',
      },
      {
        _id: otherTenantUserId,
        tenantId: 'tenant-b',
        name: 'Other Tenant User',
        email: 'other@example.com',
      },
    ]);

    await fixtures.conversations.insertMany([
      {
        conversationId: 'churned-conversation-1',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(60),
        isTemporary: false,
      },
      {
        conversationId: 'churned-conversation-2',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(29),
        isTemporary: false,
      },
      {
        conversationId: 'previously-churned-conversation',
        tenantId: 'tenant-a',
        user: previouslyChurnedUserId.toString(),
        createdAt: daysAgo(40),
        isTemporary: false,
      },
      {
        conversationId: 'active-conversation',
        tenantId: 'tenant-a',
        user: activeUserId.toString(),
        createdAt: daysAgo(27),
        isTemporary: false,
      },
      {
        conversationId: 'other-conversation',
        tenantId: 'tenant-b',
        user: otherTenantUserId.toString(),
        createdAt: daysAgo(35),
        isTemporary: false,
      },
    ]);

    await fixtures.messages.insertMany([
      {
        messageId: 'churned-first-prompt',
        conversationId: 'churned-conversation-1',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(60),
        updatedAt: daysAgo(60),
        isCreatedByUser: true,
        isTemporary: false,
      },
      {
        messageId: 'churned-second-prompt',
        conversationId: 'churned-conversation-1',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(45),
        updatedAt: daysAgo(45),
        isCreatedByUser: true,
        isTemporary: false,
      },
      {
        messageId: 'churned-last-prompt',
        conversationId: 'churned-conversation-2',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(29),
        updatedAt: daysAgo(29),
        isCreatedByUser: true,
        isTemporary: false,
      },
      {
        messageId: 'recent-assistant-response',
        conversationId: 'churned-conversation-2',
        tenantId: 'tenant-a',
        user: churnedUserId.toString(),
        createdAt: daysAgo(1),
        updatedAt: daysAgo(1),
        isCreatedByUser: false,
        isTemporary: false,
      },
      {
        messageId: 'previously-churned-prompt',
        conversationId: 'previously-churned-conversation',
        tenantId: 'tenant-a',
        user: previouslyChurnedUserId.toString(),
        createdAt: daysAgo(40),
        updatedAt: daysAgo(40),
        isCreatedByUser: true,
        isTemporary: false,
      },
      {
        messageId: 'active-prompt',
        conversationId: 'active-conversation',
        tenantId: 'tenant-a',
        user: activeUserId.toString(),
        createdAt: daysAgo(27),
        updatedAt: daysAgo(27),
        isCreatedByUser: true,
        isTemporary: false,
      },
      {
        messageId: 'other-tenant-old-prompt',
        conversationId: 'other-conversation',
        tenantId: 'tenant-b',
        user: otherTenantUserId.toString(),
        createdAt: daysAgo(35),
        updatedAt: daysAgo(35),
        isCreatedByUser: true,
        isTemporary: false,
      },
    ]);

    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: '7d',
    });

    expect(result.churnedUsers).toEqual([
      {
        userId: churnedUserId.toString(),
        name: 'Churned User',
        email: 'churned@example.com',
        conversations: 2,
        messages: 3,
        firstSeen: daysAgo(60).toISOString(),
        lastSeen: daysAgo(29).toISOString(),
      },
    ]);
    expect(result.summary).not.toHaveProperty('churnedUsers');
  });

  it('keeps duplicate conversation IDs isolated by owner', async () => {
    const now = new Date();
    const firstUserId = new mongoose.Types.ObjectId();
    const secondUserId = new mongoose.Types.ObjectId();
    await mongoose.models.User.collection.insertMany([
      {
        _id: firstUserId,
        tenantId: 'tenant-a',
        name: 'First User',
        email: 'first@example.com',
      },
      {
        _id: secondUserId,
        tenantId: 'tenant-a',
        name: 'Second User',
        email: 'second@example.com',
      },
    ]);
    await fixtures.conversations.insertMany([
      {
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: firstUserId.toString(),
        title: 'First conversation',
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: secondUserId.toString(),
        title: 'Second conversation',
        createdAt: new Date(now.getTime() - 1),
        updatedAt: now,
        isTemporary: false,
      },
    ]);
    await fixtures.messages.insertMany([
      {
        messageId: 'first-prompt',
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: firstUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'First owner private prompt',
        tokenCount: 10,
      },
      {
        messageId: 'first-response',
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: firstUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        endpoint: 'agents',
        sender: 'First Agent',
        text: 'First response',
        tokenCount: 20,
      },
      {
        messageId: 'second-prompt',
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: secondUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Second owner private prompt',
        tokenCount: 30,
      },
      {
        messageId: 'second-response',
        conversationId: 'shared-client-id',
        tenantId: 'tenant-a',
        user: secondUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        endpoint: 'agents',
        sender: 'Second Agent',
        text: 'Second response',
        tokenCount: 40,
      },
    ]);

    const methods = createScopedInsightsMethods();
    const latest = await methods.getInsightsConversations({ tenantId: 'tenant-a', range: '7d' });
    const byUser = new Map(latest.conversations.map((row) => [row.userId, row]));

    expect(byUser.get(firstUserId.toString())).toEqual(
      expect.objectContaining({
        firstMessage: 'First owner private prompt',
        messages: 2,
        totalTokens: 30,
      }),
    );
    expect(byUser.get(secondUserId.toString())).toEqual(
      expect.objectContaining({
        firstMessage: 'Second owner private prompt',
        messages: 2,
        totalTokens: 70,
      }),
    );

    const search = await methods.getInsightsConversations({
      tenantId: 'tenant-a',
      range: '7d',
      search: 'first@example.com',
    });
    expect(search.conversations).toEqual([
      expect.objectContaining({ userId: firstUserId.toString() }),
    ]);
  });

  it('attributes conversations to their immutable primary agent and messages to their source', async () => {
    const now = new Date();
    const userId = new mongoose.Types.ObjectId();
    await mongoose.models.User.collection.insertOne({
      _id: userId,
      tenantId: 'tenant-a',
      name: 'Mixed Agent User',
      email: 'mixed@example.com',
    });
    await fixtures.conversations.insertMany([
      {
        conversationId: 'legacy-agent-a',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'primary-agent-a',
        tenantId: 'tenant-a',
        user: userId.toString(),
        initial_agent_id: 'agent_a',
        agent_id: 'agent_b',
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'explicitly-unattributed',
        tenantId: 'tenant-a',
        user: userId.toString(),
        initial_agent_id: null,
        agent_id: 'agent_a',
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'subagent-thread',
        tenantId: 'tenant-a',
        user: userId.toString(),
        initial_agent_id: 'agent_a',
        subagentThread: { parentConversationId: 'primary-agent-a' },
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
    ]);
    await fixtures.messages.insertMany([
      {
        messageId: 'primary-user',
        conversationId: 'primary-agent-a',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Use the primary agent',
        tokenCount: 5,
      },
      {
        messageId: 'secondary-assistant',
        conversationId: 'primary-agent-a',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        model: 'agent_b',
        text: 'Answered by a secondary agent',
        tokenCount: 7,
      },
      {
        messageId: 'unattributed-assistant',
        conversationId: 'explicitly-unattributed',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        model: 'agent_a',
        text: 'Must remain unattributed',
        tokenCount: 13,
      },
      {
        messageId: 'subagent-assistant',
        conversationId: 'subagent-thread',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        model: 'agent_a',
        text: 'Nested work',
        tokenCount: 11,
      },
    ]);

    const methods = createInsightsMethods(mongoose);
    const agentAInsights = await methods.getInsights({
      tenantId: 'tenant-a',
      range: '7d',
      agents: selectedAgents,
      agentIds: ['agent_a'],
    });
    const agentBInsights = await methods.getInsights({
      tenantId: 'tenant-a',
      range: '7d',
      agents: [{ id: 'agent_b', name: 'Agent B' }],
      agentIds: ['agent_b'],
    });

    expect(agentAInsights.summary).toEqual(
      expect.objectContaining({ totalConversations: 2, totalMessages: 1, totalTokens: 5 }),
    );
    expect(agentAInsights.agents).toEqual(selectedAgents);
    expect(agentBInsights.summary).toEqual(
      expect.objectContaining({ totalConversations: 0, totalMessages: 1, totalTokens: 7 }),
    );
  });

  it('bounds latest conversation message totals to a custom range', async () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const to = new Date('2026-01-07T23:59:59.999Z');
    const inRange = new Date('2026-01-02T12:00:00.000Z');
    const temporaryInRange = new Date('2026-01-02T11:59:00.000Z');
    const afterRange = new Date('2026-01-08T12:00:00.000Z');
    const userId = new mongoose.Types.ObjectId();

    await mongoose.models.User.collection.insertOne({
      _id: userId,
      tenantId: 'tenant-a',
      name: 'Historical User',
      email: 'historical@example.com',
    });
    await fixtures.conversations.insertOne({
      conversationId: 'historical-conversation',
      tenantId: 'tenant-a',
      user: userId.toString(),
      title: 'Historical conversation',
      createdAt: inRange,
      updatedAt: afterRange,
      isTemporary: false,
    });
    await fixtures.messages.insertMany([
      {
        messageId: 'temporary-prompt',
        conversationId: 'historical-conversation',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: temporaryInRange,
        updatedAt: temporaryInRange,
        isCreatedByUser: true,
        isTemporary: true,
        text: 'Temporary prompt',
        tokenCount: 100,
      },
      {
        messageId: 'historical-prompt',
        conversationId: 'historical-conversation',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: inRange,
        updatedAt: inRange,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Historical prompt',
        tokenCount: 10,
      },
      {
        messageId: 'historical-response',
        conversationId: 'historical-conversation',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: inRange,
        updatedAt: inRange,
        isCreatedByUser: false,
        isTemporary: false,
        text: 'Historical response',
        tokenCount: 20,
      },
      {
        messageId: 'later-response',
        conversationId: 'historical-conversation',
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt: afterRange,
        updatedAt: afterRange,
        isCreatedByUser: false,
        isTemporary: false,
        text: 'Later response',
        tokenCount: 30,
      },
    ]);

    const result = await createScopedInsightsMethods().getInsightsConversations({
      tenantId: 'tenant-a',
      range: 'custom',
      fromTimestamp: from.toISOString(),
      toTimestamp: to.toISOString(),
    });

    expect(result.conversations).toEqual([
      expect.objectContaining({
        conversationId: 'historical-conversation',
        firstMessage: 'Historical prompt',
        messages: 2,
        totalTokens: 30,
      }),
    ]);
  });

  it("charges an agent only for spend in its own tenant's conversations", async () => {
    const user = new mongoose.Types.ObjectId();
    const at = new Date();
    await mongoose.models.Conversation.collection.insertMany([
      {
        conversationId: 'shared',
        tenantId: 'tenant-a',
        user: user.toString(),
        agent_id: 'agent_x',
        createdAt: at,
        ...written(),
      },
      {
        conversationId: 'shared',
        tenantId: 'tenant-b',
        user: user.toString(),
        agent_id: 'agent_a',
        createdAt: at,
        ...written(),
      },
    ]);
    await mongoose.models.Transaction.collection.insertOne({
      user,
      tenantId: 'tenant-a',
      conversationId: 'shared',
      model: 'gpt-4.1',
      tokenType: 'completion',
      rawAmount: -100,
      tokenValue: -1000,
      createdAt: at,
    });

    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: '7d',
    });

    expect(result.summary.totalCost).toBeNull();
    expect(result.models).toEqual([]);
  });

  it('shows the first prompt of a conversation even when it predates the window', async () => {
    const user = new mongoose.Types.ObjectId().toString();
    await fixtures.conversations.insertOne({
      conversationId: 'imported',
      user,
      createdAt: new Date('2026-01-03T00:00:00.000Z'),
    });
    await fixtures.messages.insertMany([
      {
        messageId: 'original',
        conversationId: 'imported',
        user,
        isCreatedByUser: true,
        text: 'Original prompt',
        createdAt: new Date('2025-06-01T00:00:00.000Z'),
      },
      {
        messageId: 'later',
        conversationId: 'imported',
        user,
        isCreatedByUser: true,
        text: 'Later prompt',
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    ]);

    const result = await createScopedInsightsMethods().getInsightsConversations({
      range: 'custom',
      fromTimestamp: '2026-01-01T00:00:00.000Z',
      toTimestamp: '2026-01-07T23:59:59.999Z',
    });

    expect(result.conversations).toEqual([
      expect.objectContaining({ firstMessage: 'Original prompt', messages: 1 }),
    ]);
  });

  it('uses the selected timezone for daily buckets and fills inactive dates', async () => {
    const userId = new mongoose.Types.ObjectId();
    const activity = [new Date('2026-08-01T12:00:00.000Z'), new Date('2026-08-03T12:00:00.000Z')];

    await mongoose.models.User.collection.insertOne({
      _id: userId,
      tenantId: 'tenant-a',
      name: 'Pacific User',
      email: 'pacific@example.com',
    });
    await fixtures.conversations.insertMany(
      activity.map((createdAt, index) => ({
        conversationId: `pacific-${index}`,
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt,
        updatedAt: createdAt,
        isTemporary: false,
      })),
    );
    await fixtures.messages.insertMany(
      activity.map((createdAt, index) => ({
        messageId: `pacific-message-${index}`,
        conversationId: `pacific-${index}`,
        tenantId: 'tenant-a',
        user: userId.toString(),
        createdAt,
        updatedAt: createdAt,
        isCreatedByUser: true,
        isTemporary: false,
        text: `Message ${index}`,
      })),
    );

    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: 'custom',
      fromTimestamp: '2026-08-01T07:00:00.000Z',
      toTimestamp: '2026-08-04T06:59:59.999Z',
      timeZone: 'America/Los_Angeles',
    });

    expect(result.timeline).toEqual([
      { date: '2026-08-01', conversations: 1, messages: 1, totalTokens: 0, users: 1 },
      { date: '2026-08-02', conversations: 0, messages: 0, totalTokens: 0, users: 0 },
      { date: '2026-08-03', conversations: 1, messages: 1, totalTokens: 0, users: 1 },
    ]);
  });

  it('preserves a 30-date custom range across a daylight saving time change', async () => {
    const userId = new mongoose.Types.ObjectId();
    const activity = new Date('2026-10-04T04:30:00.000Z');

    await mongoose.models.User.collection.insertOne({
      _id: userId,
      tenantId: 'tenant-a',
      name: 'Eastern User',
      email: 'eastern@example.com',
    });
    await fixtures.conversations.insertOne({
      conversationId: 'dst-fallback',
      tenantId: 'tenant-a',
      user: userId.toString(),
      createdAt: activity,
      updatedAt: activity,
      isTemporary: false,
    });
    await fixtures.messages.insertOne({
      messageId: 'dst-fallback-message',
      conversationId: 'dst-fallback',
      tenantId: 'tenant-a',
      user: userId.toString(),
      createdAt: activity,
      updatedAt: activity,
      isCreatedByUser: true,
      isTemporary: false,
      text: 'Message before the repeated hour',
    });

    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: 'custom',
      fromTimestamp: '2026-10-04T04:00:00.000Z',
      toTimestamp: '2026-11-03T04:59:59.999Z',
      timeZone: 'America/New_York',
    });

    expect(result.summary.totalConversations).toBe(1);
    expect(result.summary.totalMessages).toBe(1);
    expect(result.timeline).toHaveLength(30);
    expect(result.timeline[0]).toEqual(
      expect.objectContaining({ date: '2026-10-04', conversations: 1, messages: 1 }),
    );
  });

  it('fills every local calendar date across a daylight saving time change', async () => {
    const result = await createScopedInsightsMethods().getInsights({
      tenantId: 'tenant-a',
      range: 'custom',
      fromTimestamp: '2026-03-08T04:30:00.000Z',
      toTimestamp: '2026-03-09T04:30:00.000Z',
      timeZone: 'America/New_York',
    });

    expect(result.timeline).toEqual([
      { date: '2026-03-07', conversations: 0, messages: 0, totalTokens: 0, users: 0 },
      { date: '2026-03-08', conversations: 0, messages: 0, totalTokens: 0, users: 0 },
      { date: '2026-03-09', conversations: 0, messages: 0, totalTokens: 0, users: 0 },
    ]);
  });

  it('searches tenant conversations by ID and user without inspecting message text', async () => {
    const now = new Date();
    const aliceId = new mongoose.Types.ObjectId();
    const bobId = new mongoose.Types.ObjectId();
    const otherTenantUserId = new mongoose.Types.ObjectId();

    await mongoose.models.User.collection.insertMany([
      {
        _id: aliceId,
        tenantId: 'tenant-a',
        name: 'Alice Example',
        email: 'alice@example.com',
      },
      {
        _id: bobId,
        tenantId: 'tenant-a',
        name: 'Bob Example',
        email: 'bob@example.com',
      },
      {
        _id: otherTenantUserId,
        tenantId: 'tenant-b',
        name: 'Secret User',
        email: 'secret@example.com',
      },
    ]);
    await fixtures.conversations.insertMany([
      {
        conversationId: 'incident-review-123',
        tenantId: 'tenant-a',
        user: aliceId.toString(),
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'capacity-plan-456',
        tenantId: 'tenant-a',
        user: bobId.toString(),
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'other-tenant-789',
        tenantId: 'tenant-b',
        user: otherTenantUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
    ]);
    await fixtures.messages.insertMany([
      {
        messageId: 'message-a',
        conversationId: 'incident-review-123',
        tenantId: 'tenant-a',
        user: aliceId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Review the production incident',
      },
      {
        messageId: 'message-b',
        conversationId: 'capacity-plan-456',
        tenantId: 'tenant-a',
        user: bobId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Forecast the sapphire cluster capacity',
      },
      {
        messageId: 'message-secret',
        conversationId: 'other-tenant-789',
        tenantId: 'tenant-b',
        user: otherTenantUserId.toString(),
        createdAt: now,
        updatedAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: 'Cross tenant secret phrase',
      },
    ]);

    const methods = createScopedInsightsMethods();
    const byConversationId = await methods.getInsightsConversations({
      tenantId: 'tenant-a',
      range: '7d',
      search: 'review-123',
    });
    const byUser = await methods.getInsightsConversations({
      tenantId: 'tenant-a',
      range: '7d',
      search: 'alice@example.com',
    });
    const byMessage = await methods.getInsightsConversations({
      tenantId: 'tenant-a',
      range: '7d',
      search: 'SAPPHIRE CLUSTER',
    });
    const crossTenant = await methods.getInsightsConversations({
      tenantId: 'tenant-a',
      range: '7d',
      search: 'secret phrase',
    });

    expect(byConversationId.conversations.map((row) => row.conversationId)).toEqual([
      'incident-review-123',
    ]);
    expect(byUser.conversations.map((row) => row.conversationId)).toEqual(['incident-review-123']);
    expect(byMessage.conversations).toEqual([]);
    expect(crossTenant).toEqual(expect.objectContaining({ conversations: [], pages: 1 }));
  });

  it('uses focused DocumentDB-compatible aggregations during searches', async () => {
    const conversationAggregateSpy = jest.spyOn(mongoose.models.Conversation, 'aggregate');
    const messageAggregateSpy = jest.spyOn(mongoose.models.Message, 'aggregate');

    try {
      await createScopedInsightsMethods().getInsightsConversations({
        tenantId: 'tenant-a',
        range: '7d',
        search: 'conversation-id',
      });

      type AggregationStage = {
        $addFields?: Record<string, unknown>;
        $count?: string;
        $facet?: Record<string, unknown>;
        $limit?: number;
        $lookup?: Record<string, unknown>;
        $match?: Record<string, unknown>;
        $setWindowFields?: Record<string, unknown>;
        $unionWith?: unknown;
      };
      const conversationPipelines = conversationAggregateSpy.mock.calls.map(
        ([pipeline]) => pipeline as AggregationStage[],
      );
      const allStages = [
        ...conversationPipelines.flat(),
        ...messageAggregateSpy.mock.calls.flatMap(([pipeline]) => pipeline as AggregationStage[]),
      ];
      const searchedPipelines = conversationPipelines.filter((pipeline) =>
        pipeline.some((stage) => stage.$lookup),
      );
      const unfilteredRecentPipelines = conversationPipelines.filter(
        (pipeline) =>
          !pipeline.some((stage) => stage.$lookup) && pipeline.some((stage) => stage.$limit),
      );

      expect(
        allStages.every(
          (stage) =>
            stage.$facet == null && stage.$setWindowFields == null && stage.$unionWith == null,
        ),
      ).toBe(true);
      expect(JSON.stringify(allStages)).not.toContain('"$expr"');
      expect(JSON.stringify(allStages)).not.toContain('"$type"');
      expect(
        conversationPipelines.every((pipeline) => {
          const firstMatch = pipeline.find((stage) => stage.$match)?.$match;
          return Array.isArray(firstMatch?.$or);
        }),
      ).toBe(true);
      expect(searchedPipelines).toHaveLength(2);

      const searchedPipeline = searchedPipelines[0];
      const identityLookup = searchedPipeline?.find((stage) => stage.$lookup)?.$lookup;
      const ownerConversion = searchedPipeline?.find(
        (stage) => stage.$addFields?.insightsUserId,
      )?.$addFields;

      expect(identityLookup).toEqual({
        from: 'users',
        localField: 'insightsUserId',
        foreignField: '_id',
        as: 'matchedIdentity',
      });
      expect(identityLookup).not.toHaveProperty('let');
      expect(identityLookup).not.toHaveProperty('pipeline');
      expect(ownerConversion).toEqual({
        insightsUserId: {
          $convert: { input: '$user', to: 'objectId', onError: null, onNull: null },
        },
      });
      expect(searchedPipelines.some((pipeline) => pipeline.some((stage) => stage.$count))).toBe(
        true,
      );
      expect(searchedPipelines.some((pipeline) => pipeline.some((stage) => stage.$limit))).toBe(
        true,
      );
      expect(unfilteredRecentPipelines).toHaveLength(0);
    } finally {
      conversationAggregateSpy.mockRestore();
      messageAggregateSpy.mockRestore();
    }
  });

  it('reports the whole deployment against the previous window of the same length', async () => {
    const at = (iso: string) => new Date(iso);
    const [recent, earlier, veteran] = [0, 1, 2].map(() => new mongoose.Types.ObjectId());
    await mongoose.models.User.collection.insertMany([
      {
        _id: recent,
        name: 'Recent',
        email: 'recent@example.com',
        createdAt: at('2026-02-09T08:00:00Z'),
      },
      {
        _id: earlier,
        name: 'Earlier',
        email: 'earlier@example.com',
        createdAt: at('2026-02-03T08:00:00Z'),
      },
      {
        _id: veteran,
        name: 'Veteran',
        email: 'veteran@example.com',
        createdAt: at('2025-01-01T08:00:00Z'),
      },
    ]);
    await mongoose.models.Conversation.collection.insertMany(
      [
        {
          conversationId: 'direct',
          user: recent.toString(),
          endpoint: 'openAI',
          createdAt: at('2026-02-10T09:00:00Z'),
        },
        {
          conversationId: 'agent',
          user: earlier.toString(),
          endpoint: 'agents',
          agent_id: 'agent_a',
          createdAt: at('2026-02-10T09:30:00Z'),
        },
        {
          /** Imported, so its messages were saved without the conversation's message ids. */
          conversationId: 'before',
          user: veteran.toString(),
          endpoint: 'openAI',
          createdAt: at('2026-02-04T09:00:00Z'),
          imported: true,
        },
        {
          conversationId: 'scratch',
          user: veteran.toString(),
          endpoint: 'openAI',
          isTemporary: true,
          createdAt: at('2026-02-10T09:00:00Z'),
        },
        {
          /** A thread's reserved id, opened long before both windows and still written in them. */
          conversationId: '0b5e4c1a-2f3d-8a4b-b1c2-3d4e5f6a7b8c',
          user: recent.toString(),
          endpoint: 'agents',
          subagentThread: { parentConversationId: 'direct' },
          createdAt: at('2025-10-30T09:20:00Z'),
        },
      ].map(({ imported, ...conversation }) => ({
        ...conversation,
        ...(imported ? {} : written()),
      })),
    );
    /** Nobody wrote in these, so they are no conversations at all; the second shares the
     *  import's id, which only its owner's messages may vouch for. */
    await mongoose.models.Conversation.collection.insertMany([
      {
        conversationId: 'empty',
        user: recent.toString(),
        endpoint: 'google',
        createdAt: at('2026-02-11T09:00:00Z'),
      },
      {
        conversationId: 'before',
        user: earlier.toString(),
        endpoint: 'google',
        createdAt: at('2026-02-04T10:00:00Z'),
      },
    ]);
    const message = (
      id: string,
      conversationId: string,
      user: mongoose.Types.ObjectId,
      createdAt: string,
      extra: Record<string, unknown>,
    ) => ({
      messageId: id,
      conversationId,
      user: user.toString(),
      createdAt: at(createdAt),
      ...extra,
    });
    await mongoose.models.Message.collection.insertMany([
      message('d1', 'direct', recent, '2026-02-10T09:15:00Z', {
        isCreatedByUser: true,
        tokenCount: 10,
      }),
      message('d2', 'direct', recent, '2026-02-10T09:16:00Z', {
        isCreatedByUser: false,
        model: 'gpt-4.1',
        tokenCount: 100,
        feedback: { rating: 'thumbsUp' },
      }),
      message('a1', 'agent', earlier, '2026-02-10T09:40:00Z', {
        isCreatedByUser: true,
        tokenCount: 10,
      }),
      message('a2', 'agent', earlier, '2026-02-10T09:41:00Z', {
        isCreatedByUser: false,
        model: 'agent_a',
        tokenCount: 50,
        error: true,
        feedback: { rating: 'thumbsDown' },
      }),
      message('b1', 'before', veteran, '2026-02-04T09:10:00Z', {
        isCreatedByUser: true,
        tokenCount: 5,
      }),
      message('b2', 'before', veteran, '2026-02-04T09:11:00Z', {
        isCreatedByUser: false,
        model: 'gpt-4.1',
        tokenCount: 5,
      }),
      message('t1', '0b5e4c1a-2f3d-8a4b-b1c2-3d4e5f6a7b8c', recent, '2026-02-10T09:21:00Z', {
        isCreatedByUser: true,
        tokenCount: 500,
      }),
      message('s1', 'scratch', veteran, '2026-02-10T09:05:00Z', {
        isCreatedByUser: true,
        isTemporary: true,
        tokenCount: 999,
      }),
    ]);
    await mongoose.models.Transaction.collection.insertMany([
      {
        user: recent,
        conversationId: 'direct',
        model: 'gpt-4.1',
        tokenType: 'prompt',
        rawAmount: -1000,
        tokenValue: -2000,
        createdAt: at('2026-02-10T09:16:00Z'),
      },
      {
        user: recent,
        conversationId: 'direct',
        model: 'gpt-4.1',
        tokenType: 'completion',
        rawAmount: -100,
        tokenValue: -800,
        createdAt: at('2026-02-10T09:16:00Z'),
      },
      {
        user: recent,
        model: 'gpt-4.1',
        tokenType: 'credits',
        rawAmount: 5000,
        tokenValue: 5000,
        createdAt: at('2026-02-10T09:20:00Z'),
      },
      {
        user: veteran,
        conversationId: 'before',
        model: 'gpt-4.1',
        tokenType: 'prompt',
        rawAmount: -500,
        tokenValue: -1000,
        createdAt: at('2026-02-04T09:11:00Z'),
      },
    ]);

    const result = await createInsightsMethods(mongoose).getInsights({
      scope: 'all',
      agents: selectedAgents,
      range: 'custom',
      fromTimestamp: '2026-02-08T00:00:00.000Z',
      toTimestamp: '2026-02-14T23:59:59.999Z',
      timeZone: 'UTC',
    });

    expect(result.summary).toEqual({
      totalUsers: 2,
      totalConversations: 2,
      totalMessages: 4,
      totalTokens: 170,
      totalCost: 0.0028,
      newUsers: 1,
    });
    expect(result.previous).toEqual({
      totalUsers: 1,
      totalConversations: 1,
      totalMessages: 2,
      totalTokens: 10,
      totalCost: 0.001,
      newUsers: 1,
    });
    expect(result.endpoints).toEqual([
      { endpoint: 'agents', conversations: 1 },
      { endpoint: 'openAI', conversations: 1 },
    ]);
    expect(result.models).toEqual([
      {
        model: 'gpt-4.1',
        messages: 1,
        promptTokens: 1000,
        completionTokens: 100,
        totalTokens: 1100,
        cost: 0.0028,
      },
    ]);
    expect(result.topAgents).toEqual([
      { id: 'agent_a', name: 'Agent A', conversations: 1, users: 1 },
    ]);
    /** 2026-02-10 was a Tuesday: row 2 counting from Sunday. */
    expect(result.heatmap[2][9]).toBe(2);
    expect(result.heatmap.flat().reduce((sum, value) => sum + value, 0)).toBe(2);
    expect(result.quality).toEqual({ responses: 2, errors: 1, positive: 1, negative: 1 });
    expect(result.timeline).toHaveLength(7);
    const trimmed = await createInsightsMethods(mongoose).getInsights({
      scope: 'all',
      range: 'custom',
      fromTimestamp: '2026-02-08T00:00:00.000Z',
      toTimestamp: '2026-02-14T23:59:59.999Z',
      timeZone: 'UTC',
      limit: 1,
    });
    expect(trimmed.topUsers).toHaveLength(1);
    expect(trimmed.summary).toEqual(result.summary);
    const list = await createInsightsMethods(mongoose).getInsightsConversations({
      scope: 'all',
      range: 'custom',
      fromTimestamp: '2026-02-08T00:00:00.000Z',
      toTimestamp: '2026-02-14T23:59:59.999Z',
    });
    expect(list.conversations.map((row) => row.conversationId).sort()).toEqual(['agent', 'direct']);
    /** The comparison window pairs day for day: 2026-02-04 is its fourth day. */
    expect(result.previousTimeline).toHaveLength(7);
    expect(result.previousTimeline[3]).toEqual(
      expect.objectContaining({ date: '2026-02-04', conversations: 1, messages: 2, users: 1 }),
    );
  });

  it('builds the overview without stages DocumentDB lacks, in either scope', async () => {
    const spies = [
      mongoose.models.Conversation,
      mongoose.models.Message,
      mongoose.models.Transaction,
    ].map((model) => jest.spyOn(model, 'aggregate'));

    try {
      const methods = createInsightsMethods(mongoose);
      await methods.getInsights({ scope: 'all', range: '7d' });
      await createScopedInsightsMethods().getInsights({ tenantId: 'tenant-a', range: '30d' });

      const stages = JSON.stringify(
        spies.flatMap((spy) => spy.mock.calls.map(([pipeline]) => pipeline)),
      );
      expect(spies.every((spy) => spy.mock.calls.length > 0)).toBe(true);
      for (const operator of ['$facet', '$setWindowFields', '$unionWith', '$expr', '$type']) {
        expect(stages).not.toContain(`"${operator}"`);
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('keeps the two 24 hour windows apart in a zone with a half-hour offset', async () => {
    const now = new Date('2026-03-10T12:20:00.000Z');
    jest.useFakeTimers({
      now,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    try {
      /** The window opens on the UTC hour, 13:00 UTC yesterday, which is half past the hour in
       *  Kolkata: these two messages share a local hour but not a window. */
      const before = new Date('2026-03-09T12:50:00.000Z');
      const after = new Date('2026-03-09T13:10:00.000Z');
      const user = new mongoose.Types.ObjectId().toString();
      await mongoose.models.Conversation.collection.insertOne({
        conversationId: 'kolkata',
        user,
        endpoint: 'openAI',
        createdAt: before,
        ...written(),
      });
      await mongoose.models.Message.collection.insertMany([
        {
          messageId: 'k1',
          conversationId: 'kolkata',
          user,
          isCreatedByUser: true,
          createdAt: before,
        },
        {
          messageId: 'k2',
          conversationId: 'kolkata',
          user,
          isCreatedByUser: true,
          createdAt: after,
        },
      ]);

      const result = await createInsightsMethods(mongoose).getInsights({
        scope: 'all',
        range: '24h',
        timeZone: 'Asia/Kolkata',
      });

      expect(result.summary.totalMessages).toBe(1);
      expect(result.previous.totalMessages).toBe(1);
      expect(result.timeline.reduce((sum, point) => sum + point.messages, 0)).toBe(1);
      /** 18:30 yesterday to 17:50 today in Kolkata: every local hour, the last one included. */
      expect(result.timeline.map((point) => point.date)).toHaveLength(24);
      expect(result.timeline[result.timeline.length - 1]?.date).toBe('2026-03-10T17');
    } finally {
      jest.useRealTimers();
    }
  });
});

it('includes a child charge once without sharing its parent conversation or reassigning legacy spend', async () => {
  const { getInsights } = createInsightsMethods(mongoose);
  const user = new mongoose.Types.ObjectId();
  const createdAt = new Date(Date.now() - 60000);
  const conversationId = 'private-chat';
  await fixtures.conversations.insertOne({ conversationId, createdAt, user: String(user) });
  const charge = {
    user,
    createdAt,
    conversationId,
    tokenType: 'prompt',
    rawAmount: -20,
    tokenValue: -30,
  };
  await mongoose.models.Transaction.collection.insertMany([
    { ...charge, agentId: 'agent_b', model: 'child' },
    { ...charge, model: 'legacy' },
    { ...charge, agentId: 'agent_a', model: 'parent' },
  ]);
  const read = (...agentIds: string[]) =>
    getInsights({
      scope: agentIds.length ? 'agents' : 'all',
      agentIds,
      agents: agentIds.map((id) => ({ id, name: id })),
    });
  const child = await read('agent_b');
  expect(child.models).toMatchObject([{ model: 'child', promptTokens: 20 }]);
  expect(child.summary).toMatchObject({ totalConversations: 0, totalUsers: 0, totalTokens: 20 });
  expect(JSON.stringify(child)).not.toContain(conversationId);
  const all = await read();
  expect(all.summary.totalCost).toBeGreaterThan(0);
  expect((await read('agent_a')).summary.totalCost).toBe(all.summary.totalCost);
  expect((await read('agent_a', 'agent_b')).summary.totalCost).toBe(all.summary.totalCost);

  await fixtures.conversations.insertOne({
    conversationId: 'direct',
    agent_id: 'agent_b',
    createdAt,
    user: String(user),
  });
  await mongoose.models.Transaction.collection.insertOne({
    ...charge,
    agentId: 'agent_b',
    conversationId: 'direct',
    model: 'child',
  });
  const mixed = await read('agent_b');
  expect(mixed.models).toMatchObject([{ model: 'child', promptTokens: 40 }]);
  expect(mixed.timeline.reduce((sum, point) => sum + point.totalTokens, 0)).toBe(20);
  expect(mixed.summary.totalCost).toBe(2 * child.summary.totalCost!);
  expect((await read('agent_a', 'agent_b')).summary.totalCost).toBe(
    (await read()).summary.totalCost,
  );
});

it('counts visible answers once alongside hidden calls and uncharged messages in both periods', async () => {
  const { getInsights } = createInsightsMethods(mongoose);
  const user = new mongoose.Types.ObjectId();
  const conversationId = 'handoff';
  const agentId = 'agent_b';
  const createdAt = new Date('2026-01-03T12:00Z');
  const previous = new Date('2026-01-02T12:00Z');
  await fixtures.conversations.insertOne({
    conversationId,
    createdAt: previous,
    user: String(user),
  });
  const answer = (messageId: string, at = createdAt) =>
    fixtures.messages.insertOne({
      conversationId,
      messageId,
      createdAt: at,
      user: String(user),
      model: agentId,
      isCreatedByUser: false,
      tokenCount: 7,
    });
  const charge = (messageId: string, prompt: number, at = createdAt) => {
    const call = { user, agentId, conversationId, messageId, createdAt: at, model: 'model' };
    return mongoose.models.Transaction.collection.insertMany([
      { ...call, tokenType: 'prompt', rawAmount: -prompt },
      { ...call, tokenType: 'completion', rawAmount: -7 },
    ]);
  };
  const read = () =>
    getInsights({
      scope: 'agents',
      agentIds: [agentId],
      range: 'custom',
      fromTimestamp: '2026-01-03T00:00:00Z',
      toTimestamp: '2026-01-04T00:00:00Z',
    });
  await charge('hidden', 20);
  expect((await read()).summary.totalTokens).toBe(27);
  await answer('before', previous);
  await charge('before', 3, previous);
  await answer('visible');
  await charge('visible', 3);
  const mixed = await read();
  expect([mixed.summary.totalTokens, mixed.previous.totalTokens]).toEqual([37, 10]);
  await answer('legacy');
  expect((await read()).summary.totalTokens).toBe(44);
  await mongoose.models.Transaction.collection.insertOne({
    user,
    agentId,
    conversationId,
    messageId: 'visible',
    createdAt,
    model: 'second',
    tokenType: 'completion',
    rawAmount: -4,
  });
  expect((await read()).summary.totalTokens).toBe(48);

  // Billing can precede the save or arrive late. The charge owns the tokens.
  const before = new Date('2026-01-02T23:59:59Z');
  const after = new Date('2026-01-03T00:00:01Z');
  await charge('late-save', 20, before);
  await answer('late-save', after);
  const saved = await read();
  expect([saved.summary.totalTokens, saved.previous.totalTokens]).toEqual([48, 37]);
  const tokens = (line: typeof saved.timeline) =>
    line.reduce((sum, point) => sum + point.totalTokens, 0);
  expect([tokens(saved.timeline), tokens(saved.previousTimeline)]).toEqual([48, 37]);
  await answer('late-charge', before);
  await charge('late-charge', 20, after);
  const charged = await read();
  expect([charged.summary.totalTokens, charged.previous.totalTokens]).toEqual([75, 37]);
  expect([tokens(charged.timeline), tokens(charged.previousTimeline)]).toEqual([75, 37]);
  await charge('late-save', 3, after);
  const split = await read();
  expect([split.summary.totalTokens, split.previous.totalTokens]).toEqual([85, 37]);
  expect([tokens(split.timeline), tokens(split.previousTimeline)]).toEqual([85, 37]);

  // Both charges are on January 3 UTC, on opposite sides of midnight in Kolkata.
  const midnight = new Date('2026-01-03T18:30:00Z');
  await charge('midnight', 20, new Date(midnight.getTime() - 1));
  await answer('midnight', midnight);
  await charge('midnight', 3, midnight);
  const local = await getInsights({
    scope: 'agents',
    agentIds: [agentId],
    timeZone: 'Asia/Kolkata',
    range: 'custom',
    fromTimestamp: '2026-01-02T18:30:00Z',
    toTimestamp: '2026-01-04T18:29:59Z',
  });
  expect(local.timeline).toMatchObject([
    { date: '2026-01-03', totalTokens: 139 },
    { date: '2026-01-04', totalTokens: 10 },
  ]);
  expect(local.summary.totalTokens).toBe(149);
});

it.each([
  { name: 'legacy', chat: {}, listed: true, messages: 1, tokens: 7 },
  { name: 'set', chat: { initial_agent_id: 'agent_a' }, listed: true, messages: 1, tokens: 7 },
  { name: 'null', chat: { initial_agent_id: null }, listed: false, messages: 0, tokens: 27 },
  {
    name: 'imported',
    chat: { initial_agent_id: null, importDigest: 'example' },
    listed: false,
    messages: 0,
    tokens: 27,
  },
  {
    name: 'switched',
    chat: { initial_agent_id: 'agent_b' },
    listed: false,
    messages: 1,
    tokens: 27,
  },
  {
    name: 'child',
    chat: { subagentThread: { parentConversationId: 'parent' } },
    listed: false,
    messages: 0,
    tokens: 27,
  },
  { name: 'temporary', chat: { isTemporary: true }, listed: false, messages: 0, tokens: 0 },
])(
  'reconciles $name chat activity with the selected agent lists',
  async ({ name, chat, listed, messages, tokens }) => {
    const agentId = 'agent_a';
    const user = new mongoose.Types.ObjectId();
    const createdAt = new Date(Date.now() - 1000);
    const base = { tenantId: name, createdAt, conversationId: name };
    await fixtures.conversations.insertOne({ ...base, ...chat, user: String(user) });
    const reply = { ...base, messageId: name };
    await fixtures.messages.insertOne({
      ...reply,
      user: String(user),
      isCreatedByUser: false,
      tokenCount: 7,
    });
    const charge = { ...reply, user, agentId, model: 'example' };
    await mongoose.models.Transaction.collection.insertMany([
      { ...charge, tokenType: 'prompt', rawAmount: -20, tokenValue: -200000 },
      { ...charge, tokenType: 'completion', rawAmount: -7, tokenValue: -70000 },
    ]);
    const usage = createUsageMethods(mongoose);
    await createAgentModel(mongoose).collection.insertOne({ tenantId: name, id: agentId, name });
    const scope = { tenantId: name, range: '7d' } as const;
    const period = {
      tenantId: name,
      now: new Date(),
      start: new Date(+createdAt - 86400000),
      end: new Date(+createdAt + 86400000),
      limit: 5,
      configured: [],
    };
    // The history hint includes written child threads even though the chat list does not.
    const [history] = await usage.getUsageSections({ ...period, agentId, start: period.now });
    expect(history.empty).toBe(listed || name === 'child' ? 'outside' : 'unavailable');
    await usage.recordItemUsage({
      tenantId: name,
      userId: String(user),
      kind: 'agent',
      itemId: agentId,
      at: createdAt,
      secret: 'test',
    });
    const db = createScopedInsightsMethods();
    const [report, list, all, [runs], comparison] = await Promise.all([
      db.getInsights(scope),
      db.getInsightsConversations(scope),
      db.getInsightsConversations({ ...scope, scope: 'all' }),
      usage.getUsageSections({ ...period, agentId }),
      usage.getUsageComparison({ ...period, kind: 'agent', page: 1 }),
    ]);
    const cost = tokens ? 0.27 : null;
    expect(report.summary).toMatchObject({
      totalMessages: messages,
      totalTokens: tokens,
      totalCost: cost,
      totalConversations: Number(listed),
    });
    expect(report.timeline.reduce((n, row) => n + row.totalTokens, 0)).toBe(tokens);
    expect(report.timeline.reduce((n, row) => n + row.messages, 0)).toBe(messages);
    expect(report.models.map((row) => row.cost)).toEqual(cost ? [cost] : []);
    expect(list.conversations).toMatchObject(
      listed ? [{ agentId, messages, totalTokens: tokens }] : [],
    );
    const owner = listed ? agentId : '';
    const root = name === 'switched' ? 'agent_b' : owner;
    expect(all.conversations.map((row) => row.agentId)).toEqual(
      name === 'child' || name === 'temporary' ? [] : [root],
    );
    expect(runs).toMatchObject({ uses: 1, daily: [{ uses: 1 }] });
    expect(comparison.items).toMatchObject([{ itemId: agentId, uses: 1 }]);
  },
);

it('excludes ephemeral ids from agents, decodes legacy rows, and omits raw ids for unavailable agents', async () => {
  const user = String(new mongoose.Types.ObjectId());
  const at = (offset: number) => new Date(Date.now() - 60_000 + offset);
  const tenantId = 'ephemeral-insights';
  const agents = [{ id: 'agent_live', name: 'Support Coach' }];
  const chat = (conversationId: string, extra: Record<string, unknown>, offset = 0) => ({
    conversationId,
    tenantId,
    user,
    createdAt: at(offset),
    ...written(),
    ...extra,
  });
  const reply = (
    id: string,
    convo: string,
    endpoint: string,
    model: string,
    tokenCount: number,
  ) => ({
    messageId: id,
    conversationId: convo,
    tenantId,
    user,
    endpoint,
    model,
    isCreatedByUser: false,
    tokenCount,
    createdAt: at(0),
  });
  await mongoose.models.Conversation.collection.insertMany([
    chat('plain-legacy', { endpoint: 'openAI', model: 'gpt-4o', agent_id: 'openAI__gpt-4o' }),
    chat('plain-v2', { endpoint: 'agents', agent_id: '__v2__Acme%5FCo__acme%3A1___L____1' }, 1000),
    chat(
      'saved-live',
      { endpoint: 'agents', agent_id: 'agent_live', initial_agent_id: 'agent_live' },
      2000,
    ),
    chat(
      'saved-deleted',
      { endpoint: 'agents', agent_id: 'agent_deleted', initial_agent_id: 'agent_deleted' },
      3000,
    ),
  ]);
  await mongoose.models.Message.collection.insertMany([
    reply('m-plain', 'plain-legacy', 'openAI', 'gpt-4o', 10),
    reply('m-ephemeral', 'plain-legacy', 'agents', 'openAI__gpt-4o', 15),
    reply('m-custom', 'plain-v2', 'Acme', 'acme__v1', 12),
    reply('m-live', 'saved-live', 'agents', 'agent_live', 20),
    reply('m-deleted', 'saved-deleted', 'agents', 'agent_deleted', 8),
  ]);

  const methods = createInsightsMethods(mongoose);
  const [overview, list] = await Promise.all([
    methods.getInsights({ scope: 'all', tenantId, agents, range: '7d' }),
    methods.getInsightsConversations({ scope: 'all', tenantId, agents, range: '7d' }),
  ]);

  expect(overview.topAgents).toEqual([
    { id: 'agent_deleted', name: '', conversations: 1, users: 1 },
    { id: 'agent_live', name: 'Support Coach', conversations: 1, users: 1 },
  ]);
  expect(overview.models).toEqual([
    expect.objectContaining({ model: 'gpt-4o', endpoint: 'openAI', messages: 2, totalTokens: 25 }),
    expect.objectContaining({ model: '', unavailableAgent: true, messages: 1, totalTokens: 8 }),
    expect.objectContaining({ model: 'acme__v1', endpoint: 'Acme', messages: 1, totalTokens: 12 }),
    expect.objectContaining({ model: 'Support Coach', messages: 1, totalTokens: 20 }),
  ]);
  const byId = new Map(list.conversations.map((row) => [row.conversationId, row]));
  expect(byId.get('plain-legacy')).toMatchObject({
    agentId: '',
    agentName: '',
    endpoint: 'openAI',
    model: 'gpt-4o',
  });
  expect(byId.get('plain-v2')).toMatchObject({
    agentId: '',
    agentName: '',
    endpoint: 'Acme_Co',
    model: 'acme:1',
  });
  expect(byId.get('saved-live')).toMatchObject({
    agentId: 'agent_live',
    agentName: 'Support Coach',
  });
  expect(byId.get('saved-deleted')).toMatchObject({ agentId: 'agent_deleted', agentName: '' });
});
