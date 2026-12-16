import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Constants, FEEDBACK_TAGS } from 'librechat-data-provider';
import type { TFeedbackTagKey } from 'librechat-data-provider';
import type { PipelineStage } from 'mongoose';
import type { AgentDeps } from './agent';
import type { IAgent } from '../types';
import { createInsightsMethods as createIndexedInsightsMethods } from './insights';
import { backfillInsightsAttribution } from '../migrations/insightsAgentIds';
import { createInsightsExclusionModel } from '../models/insightsExclusion';
import { createTransactionModel } from '../models/transaction';
import { createSkillFileModel } from '../models/skillFile';
import { createConversationModel } from '../models/convo';
import { createMessageModel } from '../models/message';
import { createActionModel } from '../models/action';
import { createTokenModel } from '../models/token';
import { createSkillModel } from '../models/skill';
import { createAgentModel } from '../models/agent';
import { createFileModel } from '../models/file';
import { createUserModel } from '../models/user';
import { createSkillMethods } from './skill';
import { createAgentMethods } from './agent';

let mongoServer: MongoMemoryServer;
const selectedAgents = [{ id: 'agent-a', name: 'Agent A' }];
const feedbackCounts = (
  thumbsUp = 0,
  thumbsDown = 0,
  counts: Partial<Record<TFeedbackTagKey, number>> = {},
) => ({
  thumbsUp,
  thumbsDown,
  categories: FEEDBACK_TAGS.map(({ key }) => ({ key, count: counts[key] ?? 0 })),
});

const quiet = {
  conversations: 0,
  users: 0,
  messages: 0,
  totalTokens: 0,
  responses: 0,
  completedResponses: 0,
  failedResponses: 0,
  interruptedResponses: 0,
  thumbsUp: 0,
  thumbsDown: 0,
  cost: null,
};

/** A saved conversation lists its messages' ids; one without any is left out of Insights. */
const written = () => ({ messages: [new mongoose.Types.ObjectId()] });

const fixtures = {
  conversations: {
    insertOne: (document: Record<string, unknown>) =>
      mongoose.models.Conversation.collection.insertOne({
        agent_id: 'agent-a',
        ...written(),
        ...document,
      }),
    insertMany: (documents: Array<Record<string, unknown>>) =>
      mongoose.models.Conversation.collection.insertMany(
        documents.map((document) => ({ agent_id: 'agent-a', ...written(), ...document })),
      ),
  },
  messages: {
    insertOne: (document: Record<string, unknown>) =>
      mongoose.models.Message.collection.insertOne({
        ...(document.isCreatedByUser === false ? { model: 'agent-a' } : {}),
        ...document,
      }),
    insertMany: (documents: Array<Record<string, unknown>>) =>
      mongoose.models.Message.collection.insertMany(
        documents.map((document) => ({
          ...(document.isCreatedByUser === false ? { model: 'agent-a' } : {}),
          ...document,
        })),
      ),
  },
};

async function migrateInsightsAttribution() {
  for (const collection of ['conversations', 'messages', 'transactions'] as const) {
    let after: string | null = null;
    do {
      const result = await backfillInsightsAttribution(mongoose, {
        collection,
        batchSize: 1000,
        ...(after != null && { after }),
        apply: true,
      });
      after = result.nextAfter ?? null;
    } while (after);
  }
}

function createAgents(isExternalSkillId?: AgentDeps['isExternalSkillId']) {
  return createAgentMethods(mongoose, {
    removeAllPermissions: async () => {},
    getActions: async () => [],
    getSoleOwnedResourceIds: async () => [],
    getUserPrincipals: async () => [],
    findAccessibleResources: async () => [],
    isExternalSkillId,
  });
}

async function activeVersions(isExternalSkillId?: AgentDeps['isExternalSkillId']) {
  const { agentVersions } = await createInsightsMethods(mongoose, {
    isExternalSkillId,
  }).getInsights({ agentIds: ['agent-a'], details: false });
  return agentVersions?.filter(({ active }) => active).map(({ version }) => version);
}

function createInsightsMethods(...args: Parameters<typeof createIndexedInsightsMethods>) {
  const methods = createIndexedInsightsMethods(...args);
  return {
    getInsights: async (options?: Parameters<typeof methods.getInsights>[0]) => {
      await migrateInsightsAttribution();
      return methods.getInsights(options);
    },
    getInsightsConversations: async (
      options?: Parameters<typeof methods.getInsightsConversations>[0],
    ) => {
      await migrateInsightsAttribution();
      return methods.getInsightsConversations(options);
    },
  };
}

function createScopedInsightsMethods() {
  const methods = createInsightsMethods(mongoose);
  return {
    getInsights: (options: Parameters<typeof methods.getInsights>[0]) =>
      methods.getInsights({ ...options, agents: selectedAgents, agentIds: ['agent-a'] }),
    getInsightsConversations: (options: Parameters<typeof methods.getInsightsConversations>[0]) =>
      methods.getInsightsConversations({
        ...options,
        agents: selectedAgents,
        agentIds: ['agent-a'],
      }),
  };
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  const models = [
    createConversationModel(mongoose),
    createMessageModel(mongoose),
    createUserModel(mongoose),
    createTransactionModel(mongoose),
    createAgentModel(mongoose),
    createSkillFileModel(mongoose),
    createSkillModel(mongoose),
    createFileModel(mongoose),
    createActionModel(mongoose),
    createTokenModel(mongoose),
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
    mongoose.models.User.deleteMany({}),
    mongoose.models.Transaction.deleteMany({}),
    mongoose.models.Agent.deleteMany({}),
    mongoose.models.Skill.deleteMany({}),
    mongoose.models.File.deleteMany({}),
  ]);
});

describe('Insights methods', () => {
  it('returns only saved version numbers and dates for the selected tenant and agent', async () => {
    const privateValue = 'private-snapshot-content';
    await mongoose.models.Agent.collection.insertMany([
      {
        id: 'agent-a',
        tenantId: 'tenant-a',
        versions: [
          {
            updatedAt: new Date('2026-09-01T12:00:00Z'),
            instructions: privateValue,
            updatedBy: privateValue,
          },
          { instructions: privateValue },
          { updatedAt: 'invalid-date' },
          { updatedAt: new Date('2026-10-03T12:00:00Z') },
        ],
      },
      {
        id: 'agent-b',
        tenantId: 'tenant-b',
        versions: [{ updatedAt: new Date('2026-10-05T12:00:00Z') }],
      },
    ]);
    const findAgent = jest.spyOn(mongoose.models.Agent, 'findOne');
    const methods = createInsightsMethods(mongoose);
    const untenanted = {
      agentIds: ['agent-a'],
      details: false as const,
      range: 'custom' as const,
      fromTimestamp: '2026-10-01T00:00:00Z',
      toTimestamp: '2026-10-07T23:59:59Z',
    };
    const options = { ...untenanted, tenantId: 'tenant-a' };
    const result = await methods.getInsights(options);
    expect(result.agentVersions).toEqual([
      { agentId: 'agent-a', version: 1, savedAt: '2026-09-01T12:00:00.000Z', active: false },
      { agentId: 'agent-a', version: 2, savedAt: null, active: false },
      { agentId: 'agent-a', version: 3, savedAt: null, active: false },
      { agentId: 'agent-a', version: 4, savedAt: '2026-10-03T12:00:00.000Z', active: true },
    ]);
    expect(findAgent).toHaveBeenCalledWith(
      { id: 'agent-a', tenantId: 'tenant-a' },
      expect.objectContaining({ _id: 0, 'versions.updatedAt': 1, instructions: 1 }),
    );
    expect(JSON.stringify(result)).not.toContain(privateValue);
    expect(
      (await methods.getInsights({ ...options, agentIds: ['agent-b'] })).agentVersions,
    ).toEqual([]);
    expect((await methods.getInsights(untenanted)).agentVersions).toEqual([]);
    findAgent.mockClear();
    for (const agentIds of [['agent-a', 'agent-b'], []]) {
      expect(await methods.getInsights({ ...options, agentIds })).not.toHaveProperty(
        'agentVersions',
      );
    }
    expect(findAgent).not.toHaveBeenCalled();
  });

  it.each([
    ['the model', { model: 'model-old' }, { model: 'model-new' }],
    [
      'model parameters',
      { model_parameters: { effort: 'low' } },
      { model_parameters: { effort: 'high' } },
    ],
    ['skills', { skills_enabled: true }, { skills_enabled: false }],
    ['subagents', { subagents: { enabled: true } }, { subagents: { enabled: false } }],
    ['the avatar', { avatar: { filepath: 'old' } }, { avatar: { filepath: 'new' } }],
  ])('marks the restored version when versions only differ in %s', async (_, older, newer) => {
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model',
      author: new mongoose.Types.ObjectId(),
      ...older,
    });
    expect(await activeVersions()).toEqual([1]);
    await agents.updateAgent({ id: 'agent-a' }, newer);
    expect(await activeVersions()).toEqual([2]);
    await agents.revertAgentVersion({ id: 'agent-a' }, 0);
    expect(await activeVersions()).toEqual([1]);
    await agents.revertAgentVersion({ id: 'agent-a' }, 1);
    expect(await activeVersions()).toEqual([2]);
  });

  it('marks no version active when a restore keeps parameters its snapshot never had', async () => {
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'First',
      provider: 'openAI',
      model: 'model',
      author: new mongoose.Types.ObjectId(),
    });
    await agents.updateAgent(
      { id: 'agent-a' },
      { name: 'Second', model_parameters: { effort: 'high' } },
    );
    await agents.revertAgentVersion({ id: 'agent-a' }, 0);
    expect(await activeVersions()).toEqual([]);
  });

  it.each([
    ['its only skill', 1],
    ['one of its skills', 2],
  ])('keeps the running version active after %s is deleted', async (_, count) => {
    const { Skill } = mongoose.models;
    const ids = Array.from({ length: count }, () => new mongoose.Types.ObjectId());
    await Skill.collection.insertMany(ids.map((_id) => ({ _id, name: String(_id) })));
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model',
      skills_enabled: false,
      recursion_limit: 25,
      author: new mongoose.Types.ObjectId(),
    });
    await agents.updateAgent(
      { id: 'agent-a' },
      { skills: ids.map(String), skills_enabled: true, recursion_limit: 50 },
    );
    expect(await activeVersions()).toEqual([2]);
    await Skill.collection.updateOne({ _id: ids[0] }, { $set: { deletingAt: new Date() } });
    const { deleted } = await createSkillMethods(mongoose, {
      removeAllPermissions: async () => {},
      getSoleOwnedResourceIds: async () => [],
    }).finalizeSkillDeletion(String(ids[0]));
    expect(deleted).toBe(true);
    expect(await activeVersions()).toEqual([2]);
  });

  it.each(['stored', 'external'])(
    'marks no version active when the agent lost a %s skill that still exists',
    async (source) => {
      const skill = new mongoose.Types.ObjectId();
      const isExternalSkillId = (id: string) => source === 'external' && id === String(skill);
      if (source === 'stored') await mongoose.models.Skill.collection.insertOne({ _id: skill });
      const agents = createAgents(isExternalSkillId);
      await agents.createAgent({
        id: 'agent-a',
        name: 'Root',
        provider: 'openAI',
        model: 'model',
        skills: [String(skill)],
        skills_enabled: true,
        author: new mongoose.Types.ObjectId(),
      });
      expect(await activeVersions(isExternalSkillId)).toEqual([1]);
      await agents.updateAgent(
        { id: 'agent-a' },
        { skills: [], skills_enabled: false },
        { skipVersioning: true },
      );
      expect(await activeVersions(isExternalSkillId)).toEqual([]);
    },
  );

  it.each([
    ['keeps the running version active after one of its files is deleted', true, [1]],
    ['marks no version active when the agent lost a file that still exists', false, []],
  ])('%s', async (_, deleted, expected) => {
    const { Agent, File } = mongoose.models;
    await File.collection.insertMany([{ file_id: 'kept' }, { file_id: 'lost' }]);
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model',
      tools: ['file_search'],
      tool_resources: { file_search: { file_ids: ['kept', 'lost'] } },
      author: new mongoose.Types.ObjectId(),
    });
    expect(await activeVersions()).toEqual([1]);
    if (deleted) {
      await File.deleteOne({ file_id: 'lost' });
      await agents.removeAgentResourceFilesFromAllAgents({ file_ids: ['lost'] });
    } else {
      await Agent.updateOne(
        { id: 'agent-a' },
        { $pull: { 'tool_resources.file_search.file_ids': 'lost' } },
      );
    }
    expect(await activeVersions()).toEqual(expected);
  });

  it.each([
    ['keeps the running version active after an agent it hands off to is deleted', true, [1]],
    ['marks no version active when the agent lost an agent that still exists', false, []],
  ])('%s', async (_, deleted, expected) => {
    const agents = createAgents();
    const author = new mongoose.Types.ObjectId();
    const agent = { provider: 'openAI', model: 'model', author };
    await agents.createAgent({ ...agent, id: 'helper', name: 'Helper' });
    await agents.createAgent({
      ...agent,
      id: 'agent-a',
      name: 'Root',
      edges: [{ from: 'agent-a', to: 'helper', edgeType: 'handoff' }],
      subagents: { enabled: true, agent_ids: ['helper'] },
    });
    expect(await activeVersions()).toEqual([1]);
    if (deleted) {
      await agents.deleteAgent({ id: 'helper' });
    } else {
      await mongoose.models.Agent.updateOne(
        { id: 'agent-a' },
        { $set: { edges: [], 'subagents.agent_ids': [] } },
      );
    }
    expect(await activeVersions()).toEqual(expected);
  });

  it.each([
    [
      'an agent it handed off to',
      { edges: [{ from: 'agent-a', to: 'lost', edgeType: 'handoff' }] },
      { edges: [] },
    ],
    [
      'one of its files',
      { tools: ['file_search'], tool_resources: { file_search: { file_ids: ['lost'] } } },
      { tools: ['file_search'], tool_resources: { file_search: { file_ids: [] } } },
    ],
  ])(
    'keeps the running version active after %s is deleted that another tenant still has',
    async (_, linked, unlinked) => {
      const { Agent, File } = mongoose.models;
      const settings = { name: 'Root', provider: 'openAI', model: 'model' };
      await Agent.collection.insertMany([
        {
          ...settings,
          ...unlinked,
          id: 'agent-a',
          tenantId: 'tenant-a',
          versions: [{ ...settings, ...linked }],
        },
        { ...settings, id: 'lost', tenantId: 'tenant-b' },
      ]);
      await File.collection.insertOne({ file_id: 'lost', tenantId: 'tenant-b' });

      const { agentVersions } = await createInsightsMethods(mongoose).getInsights({
        agentIds: ['agent-a'],
        details: false,
        tenantId: 'tenant-a',
      });

      expect(agentVersions?.map(({ active }) => active)).toEqual([true]);
    },
  );

  it('keeps the running version active after a save its history counts as unchanged', async () => {
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model',
      conversation_starters: ['First', 'Second'],
      author: new mongoose.Types.ObjectId(),
    });
    await agents.updateAgent({ id: 'agent-a' }, { name: 'Renamed' });
    await agents.updateAgent(
      { id: 'agent-a' },
      { conversation_starters: ['Second', 'First'], hide_sequential_outputs: false },
    );
    const saved = await mongoose.models.Agent.findOne({ id: 'agent-a' }).lean<IAgent>();
    expect(saved?.conversation_starters).toEqual(['Second', 'First']);
    expect(saved?.versions).toHaveLength(2);
    expect(await activeVersions()).toEqual([2]);
  });

  it('marks the restored version active when a later one only removed its avatar', async () => {
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model',
      avatar: { filepath: '/images/root.png', source: 'local' },
      author: new mongoose.Types.ObjectId(),
    });
    await agents.updateAgent({ id: 'agent-a' }, { $unset: { avatar: 1 } });
    expect(await activeVersions()).toEqual([2]);
    await agents.revertAgentVersion({ id: 'agent-a' }, 0);
    expect(await activeVersions()).toEqual([1]);
  });

  it('marks no version active when the running model differs from every saved one', async () => {
    const agents = createAgents();
    await agents.createAgent({
      id: 'agent-a',
      name: 'Root',
      provider: 'openAI',
      model: 'model-old',
      author: new mongoose.Types.ObjectId(),
    });
    await agents.updateAgent({ id: 'agent-a' }, { model: 'model-new' }, { skipVersioning: true });
    const { agentVersions } = await createInsightsMethods(mongoose).getInsights({
      agentIds: ['agent-a'],
      details: false,
    });
    expect(agentVersions?.map(({ version, active }) => [version, active])).toEqual([[1, false]]);
  });

  it.each([
    ['valid root', {}, [], 1, 1],
    ['legacy root', { agent_id: 'agent-a' }, ['initial_agent_id'], 1, 1],
    ['older conversation', { createdAt: new Date('2026-09-01T12:00:00Z') }, [], 0, 1],
    ['temporary conversation', { isTemporary: true }, [], 0, 0],
    ['subagent thread', { subagentThread: { parentConversationId: 'parent' } }, [], 0, 0],
    ['foreign tenant', { tenantId: 'tenant-b' }, [], 0, 0],
    ['another root agent', { initial_agent_id: 'agent-b', agent_id: 'agent-a' }, [], 0, 0],
  ] as const)(
    'uses one conversation eligibility rule across counts, messages and spend: %s',
    async (_name, overrides, omitted, conversations, activityCount) => {
      const user = new mongoose.Types.ObjectId();
      const activity = new Date('2026-10-03T12:00:00Z');
      const conversation: Record<string, unknown> = {
        conversationId: 'shared-eligibility',
        user: user.toString(),
        tenantId: 'tenant-a',
        initial_agent_id: 'agent-a',
        agent_id: 'agent-b',
        createdAt: activity,
        updatedAt: new Date('2026-10-15T12:00:00Z'),
        ...overrides,
      };
      for (const field of omitted) delete conversation[field];
      // Native inserts deliberately exercise missing bindings that schema validation rejects.
      await mongoose.models.Conversation.collection.insertOne(conversation);
      const message = {
        conversationId: conversation.conversationId,
        user: user.toString(),
        tenantId: 'tenant-a',
        createdAt: activity,
      };
      await fixtures.messages.insertMany([
        { ...message, messageId: 'scope-prompt', isCreatedByUser: true, tokenCount: 5 },
        {
          ...message,
          messageId: 'scope-response',
          isCreatedByUser: false,
          model: 'agent-b',
          tokenCount: 7,
          error: true,
          feedback: { rating: 'thumbsDown', tag: 'inaccurate' },
        },
      ]);
      await mongoose.models.Transaction.collection.insertOne({
        conversationId: conversation.conversationId,
        user,
        tenantId: 'tenant-a',
        createdAt: activity,
        tokenType: 'completion',
        tokenValue: -250_000,
      });
      const result = await createInsightsMethods(mongoose).getInsights({
        tenantId: 'tenant-a',
        agentIds: ['agent-a'],
        details: false,
        range: 'custom',
        fromTimestamp: '2026-10-01T00:00:00Z',
        toTimestamp: '2026-10-07T23:59:59Z',
      });
      expect(result.summary).toEqual({
        totalConversations: conversations,
        totalMessages: activityCount * 2,
        totalUsers: activityCount,
        totalTokens: activityCount * 12,
        totalResponses: activityCount,
        completedResponses: 0,
        failedResponses: activityCount,
        interruptedResponses: 0,
        totalCost: activityCount ? 0.25 : null,
        newUsers: null,
        lastUsed: activityCount ? activity.toISOString() : null,
        feedback: feedbackCounts(0, activityCount, { inaccurate: activityCount }),
      });
      expect(result.timeline.find((point) => point.date === '2026-10-03')).toEqual({
        date: '2026-10-03',
        conversations,
        messages: activityCount * 2,
        users: activityCount,
        totalTokens: activityCount * 12,
        responses: activityCount,
        completedResponses: 0,
        failedResponses: activityCount,
        interruptedResponses: 0,
        thumbsUp: 0,
        thumbsDown: activityCount,
        cost: activityCount ? 0.25 : null,
      });
      expect(result).toEqual(
        expect.objectContaining({ details: false, topUsers: [], churnedUsers: [] }),
      );
    },
  );

  it('returns the same aggregate totals without querying detail, identities or first-message text', async () => {
    const now = new Date();
    const userId = new mongoose.Types.ObjectId();
    const privateValue = 'private-content-sentinel';
    await mongoose.models.User.collection.insertOne({
      _id: userId,
      tenantId: 'tenant-a',
      name: privateValue,
      email: `${privateValue}@example.com`,
    });
    await fixtures.conversations.insertOne({
      conversationId: privateValue,
      user: userId.toString(),
      tenantId: 'tenant-a',
      initial_agent_id: 'agent-a',
      createdAt: now,
      updatedAt: now,
      isTemporary: false,
    });
    await fixtures.messages.insertMany([
      {
        messageId: 'prompt',
        conversationId: privateValue,
        user: userId.toString(),
        tenantId: 'tenant-a',
        createdAt: now,
        isCreatedByUser: true,
        isTemporary: false,
        text: privateValue,
        tokenCount: 3,
      },
      {
        messageId: 'response',
        model: 'agent-b',
        conversationId: privateValue,
        user: userId.toString(),
        tenantId: 'tenant-a',
        createdAt: now,
        isCreatedByUser: false,
        isTemporary: false,
        text: privateValue,
        tokenCount: 5,
        feedback: {
          rating: 'thumbsDown',
          tag: { key: 'inaccurate', label: privateValue, icon: privateValue },
          text: 'A comment for the agent owners',
        },
      },
    ]);
    const methods = createInsightsMethods(mongoose);
    const options = {
      tenantId: 'tenant-a',
      range: '7d' as const,
      agents: selectedAgents,
      agentIds: ['agent-a'],
    };
    await mongoose.models.Transaction.collection.insertOne({
      conversationId: privateValue,
      user: userId,
      tenantId: 'tenant-a',
      messageId: privateValue,
      model: 'model-x',
      tokenType: 'prompt',
      tokenValue: -1_250_000,
      createdAt: now,
    });
    const detailed = await methods.getInsights(options);
    const userFind = jest.spyOn(mongoose.models.User, 'find');
    const conversationAggregate = jest.spyOn(mongoose.models.Conversation, 'aggregate');
    const messageAggregate = jest.spyOn(mongoose.models.Message, 'aggregate');
    const transactionAggregate = jest.spyOn(mongoose.models.Transaction, 'aggregate');
    const aggregate = await methods.getInsights({ ...options, details: false });
    expect(detailed.topUsers).toHaveLength(1);
    expect({ ...aggregate, range: detailed.range }).toEqual({
      ...detailed,
      details: false,
      topUsers: [],
      churnedUsers: [],
    });
    expect(aggregate.summary).toEqual({
      totalUsers: 1,
      totalConversations: 1,
      totalMessages: 2,
      totalTokens: 8,
      totalResponses: 1,
      completedResponses: 1,
      failedResponses: 0,
      interruptedResponses: 0,
      totalCost: 1.25,
      newUsers: null,
      lastUsed: now.toISOString(),
      feedback: feedbackCounts(0, 1, { inaccurate: 1 }),
    });
    const none = {
      responses: 0,
      completedResponses: 0,
      failedResponses: 0,
      interruptedResponses: 0,
      thumbsUp: 0,
      thumbsDown: 0,
    };
    const tokens = { messages: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    expect(aggregate.models).toEqual([
      { model: 'model-x', ...tokens, cost: 1.25, replies: none },
      {
        model: '',
        ...tokens,
        cost: null,
        replies: { ...none, responses: 1, completedResponses: 1, thumbsDown: 1 },
      },
    ]);
    expect(aggregate.comments?.map(({ text, tag }) => [text, tag])).toEqual([
      ['A comment for the agent owners', 'inaccurate'],
    ]);
    expect(JSON.stringify(aggregate)).not.toContain(privateValue);
    expect(userFind).not.toHaveBeenCalled();
    expect(conversationAggregate).toHaveBeenCalledTimes(3);
    expect(messageAggregate).toHaveBeenCalledTimes(6);
    const pipelines = [
      ...conversationAggregate.mock.calls,
      ...messageAggregate.mock.calls,
      ...transactionAggregate.mock.calls,
    ];
    const isComments = (pipeline: unknown) => JSON.stringify(pipeline).includes('feedback.text');
    expect(pipelines.filter(isComments)).toHaveLength(1);
    const lists = pipelines.filter((pipeline) => !isComments(pipeline));
    const serialized = JSON.stringify(lists);
    expect(serialized).not.toContain('feedback.text');
    expect(serialized).not.toContain('matchedIdentity');
    expect(serialized).not.toContain('firstMessage');
    expect(serialized).not.toContain('"$first"');
    expect(serialized).not.toContain('lastSeen');
  });

  it('lists the latest written feedback of the selected agents, newest first', async () => {
    const now = Date.now();
    const user = new mongoose.Types.ObjectId().toString();
    const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);
    await fixtures.conversations.insertMany([
      { conversationId: 'chat', user, initial_agent_id: 'agent-a', createdAt: minutesAgo(60) },
      {
        conversationId: 'temporary',
        user,
        initial_agent_id: 'agent-a',
        isTemporary: true,
        createdAt: minutesAgo(60),
      },
      {
        conversationId: 'elsewhere',
        user,
        initial_agent_id: 'agent-b',
        agent_id: 'agent-b',
        createdAt: minutesAgo(60),
      },
    ]);
    const reply = (
      messageId: string,
      conversationId: string,
      minutes: number,
      feedback: Record<string, unknown>,
    ) => ({
      messageId,
      conversationId,
      user,
      isCreatedByUser: false,
      createdAt: minutesAgo(minutes),
      feedback,
    });
    await fixtures.messages.insertMany([
      ...Array.from({ length: 21 }, (_, index) =>
        reply(`older-${index}`, 'chat', 30 + index, {
          rating: 'thumbsDown',
          tag: 'other',
          text: `Older ${index}`,
        }),
      ),
      reply('latest', 'chat', 1, {
        rating: 'thumbsUp',
        tag: { key: 'other_feedback' },
        text: 'Great answer',
      }),
      reply('blank', 'chat', 2, { rating: 'thumbsDown', tag: 'inaccurate', text: '  ' }),
      reply('untagged', 'chat', 3, {
        rating: 'thumbsUp',
        tag: { label: 'Custom', icon: 'private' },
        text: 'No category',
      }),
      reply('temporary', 'temporary', 1, { rating: 'thumbsUp', text: 'Temporary chat' }),
      reply('elsewhere', 'elsewhere', 1, { rating: 'thumbsUp', text: 'Another agent' }),
      {
        ...reply('orphan', 'deleted-chat', 1, {
          rating: 'thumbsDown',
          text: 'From a deleted chat',
        }),
        insightsAgentId: 'agent-a',
      },
      {
        messageId: 'prompt',
        conversationId: 'chat',
        user,
        isCreatedByUser: true,
        createdAt: minutesAgo(1),
        feedback: { rating: 'thumbsUp', text: 'On a prompt' },
      },
      {
        ...reply('input', 'chat', 1, { rating: 'thumbsUp', text: 'On a caller input' }),
        metadata: { responseInputRole: 'assistant' },
      },
      {
        ...reply('handwritten', 'chat', 1, { rating: 'thumbsUp', text: 'On a written reply' }),
        playgroundOrigin: true,
      },
    ]);

    const { comments } = await createScopedInsightsMethods().getInsights({ details: false });

    expect(comments).toHaveLength(20);
    expect(comments?.slice(0, 3)).toEqual([
      {
        agentId: 'agent-a',
        agentName: 'Agent A',
        date: minutesAgo(1).toISOString(),
        rating: 'thumbsUp',
        tag: 'other_feedback',
        text: 'Great answer',
      },
      {
        agentId: 'agent-a',
        agentName: 'Agent A',
        date: minutesAgo(3).toISOString(),
        rating: 'thumbsUp',
        tag: null,
        text: 'No category',
      },
      {
        agentId: 'agent-a',
        agentName: 'Agent A',
        date: minutesAgo(30).toISOString(),
        rating: 'thumbsDown',
        tag: 'other',
        text: 'Older 0',
      },
    ]);
    expect(comments?.[19]?.text).toBe('Older 17');

    const limited = await createScopedInsightsMethods().getInsights({
      details: false,
      commentLimit: 2,
    });
    expect(limited.comments?.map(({ text }) => text)).toEqual(['Great answer', 'No category']);
  });

  it('counts stopped and Responses API replies by their final status, without caller inputs', async () => {
    const createdAt = new Date(Date.now() - 60_000);
    const user = new mongoose.Types.ObjectId().toString();
    await fixtures.conversations.insertOne({
      conversationId: 'responses',
      user,
      initial_agent_id: 'agent-a',
      createdAt,
    });
    const message = { conversationId: 'responses', user, createdAt };
    const reply = (messageId: string, finishReason: string) => ({
      ...message,
      messageId,
      isCreatedByUser: false,
      unfinished: false,
      error: false,
      finish_reason: finishReason,
      feedback: { rating: 'thumbsUp' },
    });
    const input = (messageId: string, role: string) => ({
      ...message,
      messageId,
      isCreatedByUser: false,
      isUserSubmitted: true,
      metadata: { responseInputRole: role },
      feedback: { rating: 'thumbsDown' },
    });
    await fixtures.messages.insertMany([
      { ...message, messageId: 'prompt', isCreatedByUser: true },
      input('instructions', 'system'),
      input('history', 'assistant'),
      {
        ...message,
        messageId: 'handwritten',
        isCreatedByUser: false,
        playgroundOrigin: true,
        feedback: { rating: 'thumbsDown' },
      },
      reply('completed', 'stop'),
      reply('failed', 'failed'),
      reply('cancelled', 'cancelled'),
      reply('stopped', 'incomplete'),
      reply('truncated', 'length'),
      reply('blocked', Constants.ASSISTANT_OUTPUT_BLOCKED_FINISH_REASON),
      reply('unchecked', Constants.ASSISTANT_OUTPUT_FAILED_FINISH_REASON),
      reply('tool limit', Constants.TOOL_CALL_LIMIT_FINISH_REASON),
    ]);

    const { summary, models } = await createScopedInsightsMethods().getInsights({
      details: false,
    });

    expect(summary).toEqual(
      expect.objectContaining({
        totalResponses: 8,
        completedResponses: 1,
        failedResponses: 3,
        interruptedResponses: 4,
        feedback: feedbackCounts(8),
      }),
    );
    expect(models.map(({ messages }) => messages)).toEqual([8]);
    expect(models.map(({ replies }) => replies?.responses)).toEqual([8]);
  });

  it('leaves out assistant messages a client wrote or imported', async () => {
    const createdAt = new Date(Date.now() - 60_000);
    const user = new mongoose.Types.ObjectId().toString();
    await fixtures.conversations.insertOne({
      conversationId: 'written',
      user,
      initial_agent_id: 'agent-a',
      createdAt,
    });
    const message = { conversationId: 'written', user, createdAt, isCreatedByUser: false };
    await fixtures.messages.insertMany([
      { ...message, messageId: 'prompt', isCreatedByUser: true },
      { ...message, messageId: 'reply', finish_reason: 'stop', feedback: { rating: 'thumbsUp' } },
      {
        ...message,
        messageId: 'imported',
        isUserSubmitted: true,
        finish_reason: 'stop',
        feedback: { rating: 'thumbsDown' },
      },
    ]);

    const { summary, models } = await createScopedInsightsMethods().getInsights({
      details: false,
    });

    expect(summary).toEqual(
      expect.objectContaining({
        totalResponses: 1,
        completedResponses: 1,
        feedback: feedbackCounts(1),
      }),
    );
    expect(models.map(({ replies }) => replies?.responses)).toEqual([1]);
  });

  it.each([
    {
      charged: true,
      streams: [1000],
      sizes: [1000, 1000, 500],
      together: 3,
      expected: [
        ['', 833, 833, 0, 833],
        ['model-x', 834, 834, 0, 834],
        ['model-y', 833, 0, 833, 833],
      ],
    },
    {
      charged: false,
      streams: [],
      sizes: [],
      together: 0,
      expected: [['Agent A', 2500, 1667, 833, 2500]],
    },
  ])(
    'counts the replies of a busy agent by model, streaming them only when charged: $charged',
    async ({ charged, streams, sizes, together, expected }) => {
      const createdAt = new Date(Date.now() - 60_000);
      const user = new mongoose.Types.ObjectId();
      const total = 2500;
      const charges = [{ model: 'model-x' }, { model: 'model-y' }, null];
      const replies = Array.from({ length: total }, (_, index) => ({
        conversationId: `busy-${index % 50}`,
        messageId: `reply-${index}`,
        createdAt,
      }));
      await fixtures.conversations.insertMany(
        Array.from({ length: 50 }, (_, index) => ({
          conversationId: `busy-${index}`,
          user: user.toString(),
          initial_agent_id: 'agent-a',
          createdAt,
        })),
      );
      await fixtures.messages.insertMany(
        replies.map((reply, index) => ({
          ...reply,
          user: user.toString(),
          isCreatedByUser: false,
          error: index % 3 === 1,
          feedback: { rating: 'thumbsUp' },
        })),
      );
      if (charged) {
        await mongoose.models.Transaction.collection.insertMany(
          replies.flatMap((reply, index) => {
            const charge = charges[index % 3];
            if (!charge) return [];
            return [
              { ...reply, ...charge, user, tokenType: 'completion', tokenValue: -1, rawAmount: -1 },
            ];
          }),
        );
      }
      const { Transaction } = mongoose.models;
      const aggregate = Transaction.aggregate.bind(Transaction);
      let running = 0;
      let busiest = 0;
      const reads = jest.spyOn(Transaction, 'aggregate').mockImplementation(((
        pipeline: PipelineStage[],
      ) => {
        const query = aggregate(pipeline);
        const stage = pipeline[0] as { $match?: { messageId?: unknown } };
        if (stage.$match?.messageId == null) return query;
        running += 1;
        busiest = Math.max(busiest, running);
        const exec = query.exec.bind(query);
        query.exec = (async () => {
          try {
            return await exec();
          } finally {
            running -= 1;
          }
        }) as never;
        return query;
      }) as never);
      const listed = jest.spyOn(mongoose.models.Message, 'aggregate');
      const { models } = await createScopedInsightsMethods().getInsights({ details: false });
      const fetches = listed.mock.results.map(({ value }) => value.options.batchSize);
      listed.mockRestore();
      expect(fetches.filter((size) => size != null)).toEqual(streams);
      const batches = reads.mock.calls.flatMap(([pipeline]) => {
        const stage = pipeline?.[0] as { $match?: { messageId?: { $in: string[] } } };
        return stage.$match?.messageId?.$in.length ?? [];
      });
      reads.mockRestore();
      expect(batches).toEqual(sizes);
      expect(busiest).toBe(together);
      const outcomes = models.map(({ model, replies: counted }) => [
        model,
        counted?.responses,
        counted?.completedResponses,
        counted?.failedResponses,
        counted?.thumbsUp,
      ]);
      expect(outcomes.sort(([a], [b]) => String(a).localeCompare(String(b)))).toEqual(expected);
    },
  );

  it('counts the replies without a model in one row', async () => {
    const createdAt = new Date(Date.now() - 60_000);
    const user = new mongoose.Types.ObjectId().toString();
    await fixtures.conversations.insertOne({
      conversationId: 'unnamed',
      user,
      initial_agent_id: 'agent-a',
      createdAt,
    });
    await fixtures.messages.insertMany(
      [{ model: '' }, { model: null }, {}].map((fields, index) => ({
        conversationId: 'unnamed',
        messageId: `reply-${index}`,
        user,
        createdAt,
        isCreatedByUser: false,
        ...fields,
      })),
    );

    const { models } = await createScopedInsightsMethods().getInsights({ details: false });

    expect(models.map(({ model, messages }) => [model, messages])).toEqual([
      ['', 2],
      ['Agent A', 1],
    ]);
  });

  it.each([
    [
      'share a name',
      [
        { id: 'agent_aaaaaa', name: 'Helper', label: 'Helper (aaaaaa)' },
        { id: 'agent_bbbbbb', name: 'Helper', label: 'Helper (bbbbbb)' },
      ],
    ],
    [
      'share a name and the end of their id',
      [
        { id: 'agent_1aaaaaa', name: 'Helper', label: 'Helper (agent_1aaaaaa)' },
        { id: 'agent_2aaaaaa', name: 'Helper', label: 'Helper (agent_2aaaaaa)' },
      ],
    ],
    [
      'are named like the label of another',
      [
        { id: 'agent_aaaaaa', name: 'Helper', label: 'Helper (agent_aaaaaa)' },
        { id: 'agent_bbbbbb', name: 'Helper', label: 'Helper (bbbbbb)' },
        { id: 'agent_cccccc', name: 'Helper (aaaaaa)', label: 'Helper (aaaaaa) (agent_cccccc)' },
      ],
    ],
  ])('tells apart agents that %s', async (_kind, choices) => {
    const createdAt = new Date(Date.now() - 60_000);
    const user = new mongoose.Types.ObjectId().toString();
    const agents = choices.map(({ id, name }) => ({ id, name }));
    await fixtures.conversations.insertMany(
      agents.map(({ id }) => ({ conversationId: id, user, initial_agent_id: id, createdAt })),
    );
    await fixtures.messages.insertMany(
      agents.map(({ id }) => ({
        conversationId: id,
        messageId: `reply-${id}`,
        model: id,
        user,
        createdAt,
        isCreatedByUser: false,
        feedback: { rating: 'thumbsDown', tag: 'other', text: id },
      })),
    );

    const { models, comments } = await createInsightsMethods(mongoose).getInsights({
      agents,
      agentIds: agents.map(({ id }) => id),
      details: false,
    });

    const labels = choices.map(({ label }) => label).sort();
    expect(models.map(({ model }) => model).sort()).toEqual(labels);
    expect(comments.map(({ agentName }) => agentName).sort()).toEqual(labels);
  });

  it('isolates spend by conversation owner, tenant and eligibility before combining agents', async () => {
    const now = new Date();
    const first = new mongoose.Types.ObjectId();
    const second = new mongoose.Types.ObjectId();
    const outsider = new mongoose.Types.ObjectId();
    const base = {
      user: first.toString(),
      tenantId: 'tenant-a',
      createdAt: now,
      initial_agent_id: 'agent-a',
    };
    await fixtures.conversations.insertMany([
      { ...base, conversationId: 'shared-spend', agent_id: 'agent-b' },
      {
        ...base,
        conversationId: 'shared-spend',
        user: second.toString(),
        initial_agent_id: 'agent-b',
      },
      { ...base, conversationId: 'shared-spend', tenantId: 'tenant-b' },
      { ...base, conversationId: 'foreign-spend', tenantId: 'tenant-b' },
      { ...base, conversationId: 'temporary-spend', isTemporary: true },
      {
        ...base,
        conversationId: 'thread-spend',
        subagentThread: { parentConversationId: 'shared-spend' },
      },
      { ...base, conversationId: 'null-spend', initial_agent_id: null },
      { ...base, conversationId: 'empty-spend', initial_agent_id: '' },
      { ...base, conversationId: 'other-root-spend', initial_agent_id: 'agent-c' },
    ]);
    await fixtures.conversations.insertOne({
      conversationId: 'legacy-spend',
      user: first.toString(),
      createdAt: now,
      initial_agent_id: 'agent-a',
    });
    const usage = {
      conversationId: 'shared-spend',
      user: first,
      tenantId: 'tenant-a',
      createdAt: now,
      tokenType: 'completion',
      tokenValue: -100_000_000,
    };
    await mongoose.models.Transaction.collection.insertMany([
      { ...usage, tokenValue: -1_000_000 },
      { ...usage, user: second, tokenValue: -2_000_000 },
      { ...usage, user: outsider },
      { ...usage, user: null },
      { ...usage, user: { invalid: true } },
      { ...usage, tenantId: 'tenant-b', tokenValue: -50_000_000 },
      { ...usage, tenantId: null },
      { ...usage, conversationId: 'foreign-spend' },
      { ...usage, conversationId: 'temporary-spend' },
      { ...usage, conversationId: 'thread-spend' },
      { ...usage, conversationId: 'null-spend' },
      { ...usage, conversationId: 'empty-spend' },
      { ...usage, conversationId: 'other-root-spend' },
      { ...usage, conversationId: 'missing-spend' },
      { ...usage, conversationId: 'legacy-spend' },
      {
        conversationId: 'legacy-spend',
        user: first,
        createdAt: now,
        tokenType: 'prompt',
        tokenValue: -500_000,
      },
    ]);
    const methods = createInsightsMethods(mongoose);
    const options = { tenantId: 'tenant-a', details: false as const };
    expect(
      (await methods.getInsights({ ...options, agentIds: ['agent-a'] })).summary.totalCost,
    ).toBe(1);
    expect(
      (await methods.getInsights({ ...options, agentIds: ['agent-b'] })).summary.totalCost,
    ).toBe(2);
    expect(
      (await methods.getInsights({ ...options, agentIds: ['agent-a', 'agent-b'] })).summary
        .totalCost,
    ).toBe(3);
    expect(
      (
        await methods.getInsights({
          tenantId: 'tenant-b',
          agentIds: ['agent-a'],
          details: false,
        })
      ).summary.totalCost,
    ).toBe(50);
    expect(
      (await methods.getInsights({ agentIds: ['agent-a'], details: false })).summary.totalCost,
    ).toBe(0.5);
  });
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

  it('attributes conversations, prompts, responses and tokens to the immutable root agent', async () => {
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
        initial_agent_id: 'agent-a',
        agent_id: 'agent-b',
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'explicitly-unattributed',
        tenantId: 'tenant-a',
        user: userId.toString(),
        initial_agent_id: null,
        agent_id: 'agent-a',
        createdAt: now,
        updatedAt: now,
        isTemporary: false,
      },
      {
        conversationId: 'subagent-thread',
        tenantId: 'tenant-a',
        user: userId.toString(),
        initial_agent_id: 'agent-a',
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
        model: 'agent-b',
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
        model: 'agent-a',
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
        model: 'agent-a',
        text: 'Nested work',
        tokenCount: 11,
      },
    ]);

    const methods = createInsightsMethods(mongoose);
    const agentAInsights = await methods.getInsights({
      tenantId: 'tenant-a',
      range: '7d',
      agents: selectedAgents,
      agentIds: ['agent-a'],
    });
    const agentBInsights = await methods.getInsights({
      tenantId: 'tenant-a',
      range: '7d',
      agents: [{ id: 'agent-b', name: 'Agent B' }],
      agentIds: ['agent-b'],
    });

    expect(agentAInsights.summary).toEqual(
      expect.objectContaining({
        totalConversations: 2,
        totalMessages: 2,
        totalTokens: 12,
        totalUsers: 1,
      }),
    );
    expect(agentAInsights.agents).toEqual(selectedAgents);
    expect(agentBInsights.summary).toEqual(
      expect.objectContaining({
        totalConversations: 0,
        totalMessages: 0,
        totalTokens: 0,
        totalUsers: 0,
      }),
    );
    expect(
      agentAInsights.timeline.find((point) => point.date === now.toISOString().slice(0, 10)),
    ).toEqual({
      date: now.toISOString().slice(0, 10),
      conversations: 2,
      messages: 2,
      users: 1,
      totalTokens: 12,
      responses: 1,
      completedResponses: 1,
      failedResponses: 0,
      interruptedResponses: 0,
      thumbsUp: 0,
      thumbsDown: 0,
      cost: null,
    });
    expect(agentAInsights.topUsers).toEqual([
      expect.objectContaining({
        userId: userId.toString(),
        conversations: 1,
        messages: 2,
      }),
    ]);
    const listed = async (agentIds: string[]) =>
      (await methods.getInsightsConversations({ tenantId: 'tenant-a', range: '7d', agentIds }))
        .conversations;
    expect(await listed(['agent-a'])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          conversationId: 'primary-agent-a',
          agentId: 'agent-a',
          messages: 2,
          totalTokens: 12,
        }),
      ]),
    );
    expect(await listed(['agent-b'])).toEqual([]);
    const combined = await methods.getInsights({
      tenantId: 'tenant-a',
      range: '7d',
      agentIds: ['agent-a', 'agent-b'],
    });
    expect(combined.summary).toEqual(agentAInsights.summary);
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
        agent_id: 'agent-x',
        createdAt: at,
        ...written(),
      },
      {
        conversationId: 'shared',
        tenantId: 'tenant-b',
        user: user.toString(),
        agent_id: 'agent-a',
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
      { ...quiet, date: '2026-08-01', conversations: 1, messages: 1, users: 1 },
      { ...quiet, date: '2026-08-02' },
      { ...quiet, date: '2026-08-03', conversations: 1, messages: 1, users: 1 },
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
      { ...quiet, date: '2026-03-07' },
      { ...quiet, date: '2026-03-08' },
      { ...quiet, date: '2026-03-09' },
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

  it('keeps identity matches in a DocumentDB-compatible conversation aggregation', async () => {
    const aggregateSpy = jest.spyOn(mongoose.models.Conversation, 'aggregate');

    try {
      await createScopedInsightsMethods().getInsightsConversations({
        tenantId: 'tenant-a',
        range: '7d',
        search: 'alice@example.com',
      });

      type SearchStage = {
        $addFields?: Record<string, unknown>;
        $lookup?: Record<string, unknown>;
      };
      const searchedPipeline = aggregateSpy.mock.calls
        .map(([pipeline]) => pipeline as SearchStage[])
        .find((pipeline) => pipeline.some((stage) => stage.$lookup));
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
    } finally {
      aggregateSpy.mockRestore();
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
          agent_id: 'agent-a',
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
        model: 'agent-a',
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
      totalResponses: 2,
      completedResponses: 1,
      failedResponses: 1,
      interruptedResponses: 0,
      totalCost: 0.0028,
      newUsers: 1,
      lastUsed: '2026-02-10T09:41:00.000Z',
      feedback: feedbackCounts(1, 1),
    });
    expect(result.previous).toEqual({
      totalUsers: 1,
      totalConversations: 1,
      totalMessages: 2,
      totalTokens: 10,
      totalResponses: 1,
      completedResponses: 1,
      failedResponses: 0,
      interruptedResponses: 0,
      totalCost: 0.001,
      newUsers: 1,
      lastUsed: '2026-02-04T09:11:00.000Z',
      feedback: feedbackCounts(),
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
      { id: 'agent-a', name: 'Agent A', conversations: 1, users: 1 },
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

  it('leaves an excluded chat out of the full history of an inactive user', async () => {
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000);
    const user = new mongoose.Types.ObjectId().toString();
    await fixtures.conversations.insertOne({
      conversationId: 'kept',
      user,
      initial_agent_id: 'agent-a',
      createdAt: daysAgo(29),
    });
    await fixtures.messages.insertMany([
      {
        messageId: 'kept-prompt',
        conversationId: 'kept',
        user,
        createdAt: daysAgo(29),
        isCreatedByUser: true,
      },
      ...['converted-first', 'converted-second'].map((messageId) => ({
        messageId,
        conversationId: 'converted',
        user,
        createdAt: daysAgo(60),
        isCreatedByUser: true,
        insightsAgentId: 'agent-a',
      })),
    ]);
    await createInsightsExclusionModel(mongoose).create({
      conversationId: 'converted',
      user,
      createdAt: daysAgo(59),
    });

    const { churnedUsers } = await createScopedInsightsMethods().getInsights({ range: '7d' });

    expect(churnedUsers?.map(({ conversations, messages }) => [conversations, messages])).toEqual([
      [1, 1],
    ]);
  });
});
