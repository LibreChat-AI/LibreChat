import mongoose from 'mongoose';
import { ContentTypes } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { getKeyId, createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { EventHandler } from '@librechat/agents';
import type { ResumedCharge, TurnUsage, UsageMethods } from './usage';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { RequestUser } from '~/types/http';
import {
  payer,
  turnUsage,
  createTurnCharger,
  usageDeps,
  detachedUsageDeps,
  detachedUsageParams,
  collectedUsageParams,
  recordTurnFallbackUsage,
  recordResumedFallbackUsage,
  resumedTokenCount,
  createSubagentUsageEmitter,
} from './usage';
import { createDetachedSubagentUsageRecorder, recordCollectedUsage } from '../usage';
import { countFormattedMessageTokens } from '../client';
import { updateChatTurnState } from './state';
import Tokenizer from '~/utils/tokenizer';

const requestUser: RequestUser = {
  _id: 'request-user',
  id: 'request-user',
  email: 'a@b.c',
  role: 'USER',
  provider: 'local',
  emailVerified: true,
};

function methods(): jest.Mocked<UsageMethods> {
  return {
    spendTokens: jest.fn().mockResolvedValue(undefined),
    spendStructuredTokens: jest.fn().mockResolvedValue(undefined),
    getMultiplier: jest.fn().mockReturnValue(1),
    getCacheMultiplier: jest.fn().mockReturnValue(null),
    bulkInsertTransactions: jest.fn().mockResolvedValue(undefined),
    updateBalance: jest.fn().mockResolvedValue({}),
    isAgentTriggerPrincipalActive: jest.fn().mockResolvedValue(true),
  };
}

function turn(overrides: Partial<TurnUsage> = {}): TurnUsage {
  return {
    caller: { user: requestUser },
    user: 'turn-user',
    conversationId: 'conversation',
    messageId: 'response',
    model: 'agent-model',
    rates: { endpointTokenConfig: { 'agent-model': { prompt: 1, completion: 2 } } },
    ...overrides,
  };
}

const usage: UsageMetadata = { input_tokens: 100, output_tokens: 20, model: 'agent-model' };

describe('createTurnCharger', () => {
  it('takes a call from what the turn holds, and notes the totals of the whole answer', async () => {
    const db = methods();
    db.updateBalance.mockResolvedValueOnce({ tokenCredits: 0, held: 30 });
    const req = { user: requestUser };
    const hold = { id: 'hold', amount: 150 };
    updateChatTurnState(req, { hold });
    const stop = new AbortController();
    const client = {
      user: 'turn-user',
      options: { req },
      conversationId: 'conversation',
      responseMessageId: 'response',
      collectedUsage: [usage],
      usage: undefined as { input_tokens: number; output_tokens: number } | undefined,
    };
    const charger = createTurnCharger(db, client, {
      signal: stop.signal,
      balance: { enabled: true },
      transactions: { enabled: true },
    });
    const { on_chat_model_end } = charger.handlers<Record<string, EventHandler>>({
      on_chat_model_end: { handle: () => {} },
    });
    await on_chat_model_end.handle('on_chat_model_end', {});
    client.collectedUsage.push({ ...usage, input_tokens: 7, output_tokens: 3 });
    stop.abort();
    await charger.settle();

    expect(client.usage).toEqual({ input_tokens: 100, output_tokens: 23 });
    expect(hold.amount).toBe(30);
    const contexts = db.bulkInsertTransactions.mock.calls.map(([rows]) => rows[0].context);
    expect(contexts).toEqual(['message', 'abort']);
    expect(db.updateBalance).toHaveBeenCalledWith(expect.objectContaining({ holdId: 'hold' }));
  });

  it('keeps what the client knew when the turn made no call', async () => {
    const before = { input_tokens: 1, output_tokens: 2 };
    const client = {
      options: { req: { user: requestUser } },
      conversationId: 'conversation',
      collectedUsage: [],
      usage: before,
    };
    await createTurnCharger(methods(), client, {}).settle();
    expect(client.usage).toBe(before);
  });
});

describe('payer', () => {
  it('charges the user the turn runs for, not the caller, when the two differ', () => {
    expect(payer(turn())).toBe('turn-user');
  });

  it('charges the caller when the turn names no user', () => {
    expect(payer(turn({ user: null }))).toBe('request-user');
    expect(payer(turn({ user: undefined }))).toBe('request-user');
  });
});

describe('turnUsage', () => {
  const options = {
    req: { user: requestUser },
    agent: { model_parameters: { model: 'agent-model' } },
    endpointTokenConfig: { 'agent-model': { prompt: 1, completion: 2 } },
  };

  it("names the client's model, or the agent's when the client has none", () => {
    const client = { options, user: null, conversationId: 'conversation', model: 'run-model' };
    expect(turnUsage(client)).toEqual({
      caller: options.req,
      user: null,
      conversationId: 'conversation',
      messageId: undefined,
      model: 'run-model',
      rates: { endpointTokenConfig: options.endpointTokenConfig },
    });
    expect(turnUsage({ ...client, model: null }).model).toBe('agent-model');
  });
});

describe('collectedUsageParams', () => {
  it('prices the agent per agent, and the model and context fall back to the turn', () => {
    const params = collectedUsageParams(turn(), { collectedUsage: [usage] });
    expect(params).toMatchObject({
      user: 'turn-user',
      conversationId: 'conversation',
      messageId: 'response',
      model: 'agent-model',
      context: 'message',
      endpointTokenConfig: turn().rates.endpointTokenConfig,
    });
    expect(params.resolveEndpointTokenConfig).toEqual(expect.any(Function));
  });

  it('takes the given rates as they are for usage on another endpoint, undefined included', () => {
    const params = collectedUsageParams(turn(), {
      collectedUsage: [usage],
      crossEndpoint: true,
      endpointTokenConfig: undefined,
    });
    expect(params.endpointTokenConfig).toBeUndefined();
    expect(params).not.toHaveProperty('resolveEndpointTokenConfig');
  });

  it('returns the totals when the transaction write fails, so the client keeps its usage', async () => {
    const db = methods();
    db.bulkInsertTransactions.mockRejectedValue(new Error('write failed'));
    const result = await recordCollectedUsage(
      usageDeps(db),
      collectedUsageParams(turn(), { collectedUsage: [usage] }),
    );
    expect(db.bulkInsertTransactions).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ input_tokens: 100, output_tokens: 20 });
  });
});

describe('detached usage', () => {
  it('charges with what the turn held when the recorder was made', async () => {
    const db = methods();
    const rates = new Map([['child', { 'child-model': { prompt: 3, completion: 4 } }]]);
    const params = detachedUsageParams(
      turn({ rates: { endpointTokenConfigByAgentId: rates } }),
      { enabled: true },
      { enabled: true },
    );
    expect(params).toEqual({
      user: 'turn-user',
      conversationId: 'conversation',
      model: 'agent-model',
      messageId: 'response',
      balance: { enabled: true },
      transactions: { enabled: true },
      endpointTokenConfig: undefined,
      endpointTokenConfigByAgentId: rates,
    });
    expect(detachedUsageDeps(db).isPrincipalActive).toBe(db.isAgentTriggerPrincipalActive);
  });

  it('writes after the request under its tenant and the key the run acted for', async () => {
    const db = methods();
    const seen: Array<{ tenantId?: string; keyId?: string }> = [];
    db.bulkInsertTransactions.mockImplementation(async () => {
      seen.push({ tenantId: tenantStorage.getStore()?.tenantId, keyId: getKeyId() });
    });
    const record = tenantStorage.run({ tenantId: 'tenant', keyId: 'key' }, () =>
      createDetachedSubagentUsageRecorder(detachedUsageDeps(db), detachedUsageParams(turn())),
    );
    /** A detached child reports from a context that carries only its owner's tenant. */
    await tenantStorage.run({ tenantId: 'tenant' }, () => record(usage));
    expect(seen).toEqual([{ tenantId: 'tenant', keyId: 'key' }]);
  });
});

describe('createSubagentUsageEmitter', () => {
  function stream(caller: object) {
    return {
      caller,
      res: null,
      responseMessageId: 'response',
      jobCreatedAt: 7,
      sink: [],
      pending: [],
      seq: 2,
      rates: {},
      jobs: { emitChunk: jest.fn().mockResolvedValue(undefined) },
      send: jest.fn(),
      methods: methods(),
    };
  }

  it('makes no emitter without a stream or a response', () => {
    expect(createSubagentUsageEmitter(stream({}))).toBeUndefined();
  });

  it('numbers each event after those the turn sent, and keeps the emit until it settles', async () => {
    const caller = {};
    updateChatTurnState(caller, { streamId: 'stream' });
    const target = stream(caller);
    const emit = createSubagentUsageEmitter(target);
    await emit?.({ ...usage, provider: 'openai' });
    expect(target.sink).toEqual([expect.objectContaining({ seq: 3, usage_type: 'subagent' })]);
    expect(target.pending).toHaveLength(1);
    expect(target.jobs.emitChunk).toHaveBeenCalledWith(
      'stream',
      { event: 'on_token_usage', data: expect.objectContaining({ runId: 'response:7' }) },
      { expectedCreatedAt: 7 },
    );
  });

  it.each<[string, UsageMetadata, object]>([
    [
      'the lifetime of cache writes',
      { input_token_details: { cache_creation: 900, cache_creation_1h: 900 } },
      { cache_creation: 900, cache_creation_1h: 900 },
    ],
    ['cache_write_tokens', { cache_write_tokens: 500 }, { cache_creation: 500 }],
  ])('sends %s like a call of the main agent', async (_case, counts, details) => {
    const caller = {};
    updateChatTurnState(caller, { streamId: 'stream' });
    const target = stream(caller);
    await createSubagentUsageEmitter(target)?.({ ...usage, ...counts, agentId: 'child' });
    expect(target.sink).toEqual([expect.objectContaining({ input_token_details: details })]);
    expect(target.sink[0]).not.toHaveProperty('agentId');
  });
});

describe('recordTurnFallbackUsage', () => {
  it('charges counted text to the payer when no usage was recorded', async () => {
    const db = methods();
    await recordTurnFallbackUsage(db, turn({ user: null }), {
      model: 'agent-model',
      promptTokens: 10,
      completionTokens: 5,
    });
    expect(db.spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'request-user', conversationId: 'conversation' }),
      expect.objectContaining({ completionTokens: 5 }),
    );
  });
});

describe('recordResumedFallbackUsage', () => {
  const before = { type: ContentTypes.TEXT, text: 'Written before the pause.' };
  const after = { type: ContentTypes.TEXT, text: 'The deploy finished.' };
  const failure = { type: ContentTypes.ERROR, error: 'The model failed.' };

  beforeAll(() => Tokenizer.initEncoding('o200k_base'));

  async function charge(overrides: Partial<ResumedCharge> = {}) {
    const db = methods();
    await recordResumedFallbackUsage(db, turn(), {
      contentParts: [before, after] as TMessageContentParts[],
      encoding: 'o200k_base',
      collectedUsage: [],
      seeded: 1,
      ...overrides,
    });
    return db.spendTokens;
  }

  it('charges only the text written after the pause, and no prompt', async () => {
    const spendTokens = await charge();
    expect(spendTokens).toHaveBeenCalledTimes(1);
    expect(spendTokens).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'agent-model', messageId: 'response', context: 'message' }),
      {
        promptTokens: undefined,
        completionTokens: countFormattedMessageTokens(
          { role: 'assistant', content: [after] },
          'o200k_base',
        ),
      },
    );
  });

  it('labels a stopped run as stopped', async () => {
    expect(await charge({ aborted: true })).toHaveBeenCalledWith(
      expect.objectContaining({ context: 'abort' }),
      expect.anything(),
    );
  });

  it.each<[string, Partial<ResumedCharge>]>([
    ['the provider reported usage', { collectedUsage: [usage] }],
    ['the resumed run ended in an error', { contentParts: [before, after, failure] as never }],
    ['another service bills the turn', { unbilled: true }],
    ['nothing was written after the pause', { contentParts: [before] as never }],
  ])('charges nothing when %s', async (_case, overrides) => {
    expect(await charge(overrides)).not.toHaveBeenCalled();
  });
});

describe('resumedTokenCount', () => {
  const before = { type: ContentTypes.TEXT, text: 'before' } as TMessageContentParts;
  const after = { type: ContentTypes.TEXT, text: 'after' } as TMessageContentParts;
  const failed = { type: ContentTypes.ERROR, error: 'failed' } as TMessageContentParts;
  const count = (contentParts: TMessageContentParts[], collectedUsage: UsageMetadata[] = []) =>
    resumedTokenCount(
      {
        contentParts,
        collectedUsage,
        seededParts: 1,
        getTokenCountForResponse: ({ content }) => content.length * 10,
      },
      contentParts,
    );

  it('counts the whole message when the provider reported nothing', () => {
    expect(count([before, after])).toEqual({ tokenCount: 20 });
  });

  it('keeps the stored count when usage was reported, or the run failed or wrote nothing', () => {
    expect(count([before, after], [{ input_tokens: 3, output_tokens: 2 }])).toEqual({});
    expect(count([before, failed])).toEqual({});
    expect(count([before])).toEqual({});
  });
});

it('stores the executor on standard, cached, stopped and detached charges', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    const { User, Transaction } = createModels(mongoose);
    const db = createMethods(mongoose);
    const payer = await User.create({ email: requestUser.email, provider: 'local' });
    const caller = { user: requestUser, config: { interfaceConfig: { usageStats: true } } };
    const makeTurn = (messageId: string) => turn({ caller, user: String(payer._id), messageId });
    const delayed = createDetachedSubagentUsageRecorder(
      detachedUsageDeps(db),
      detachedUsageParams(makeTurn('earlier')),
    );
    const bill = (messageId: string, collectedUsage: UsageMetadata[], context = 'message') =>
      recordCollectedUsage(
        usageDeps(db),
        collectedUsageParams(makeTurn(messageId), { context, collectedUsage }),
      );
    await bill('first', [
      { ...usage, agentId: 'agent_a' },
      { ...usage, agentId: 'agent_b____1', usage_type: 'subagent' },
      {
        ...usage,
        agentId: 'agent_b____2',
        usage_type: 'subagent',
        input_token_details: { cache_read: 10 },
      },
    ]);
    await bill(
      'second',
      [
        { ...usage, agentId: 'agent_a' },
        { ...usage, agentId: 'agent_c', usage_type: 'sequential' },
      ],
      'abort',
    );
    await delayed({ ...usage, agentId: 'agent_b', usage_type: 'subagent' });

    const rows = await Transaction.find({ user: payer._id })
      .sort({ messageId: 1, context: 1 })
      .lean();
    for (const tokenType of ['prompt', 'completion']) {
      const charges = rows
        .filter((row) => row.tokenType === tokenType)
        .map(({ messageId, context, agentId }) => [messageId, context, agentId]);
      expect(charges).toEqual([
        ['earlier', 'subagent', 'agent_b'],
        ['first', 'message', 'agent_a'],
        ['first', 'subagent', 'agent_b'],
        ['first', 'subagent', 'agent_b'],
        ['second', 'abort', 'agent_a'],
        ['second', 'sequential', 'agent_c'],
      ]);
    }
    expect(rows.find((row) => row.readTokens === -10)).toMatchObject({
      tokenType: 'prompt',
      agentId: 'agent_b',
      messageId: 'first',
    });
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 60_000);

it('attributes estimated web answers and resumed text to a single saved agent', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    const { Transaction } = createModels(mongoose);
    const db = createMethods(mongoose);
    await Tokenizer.initEncoding('o200k_base');
    const before = { type: ContentTypes.TEXT, text: 'Before' };
    const after = { type: ContentTypes.TEXT, text: 'After' };
    for (const [usageStats, id, team, expected] of [
      [false, 'agent_worker', false, undefined],
      [undefined, 'agent_worker', false, undefined],
      [true, 'temporary-model', false, undefined],
      [true, 'agent_worker', true, undefined],
      [true, 'agent_worker____2', false, 'agent_worker'],
    ] as const) {
      const user = new mongoose.Types.ObjectId().toString();
      const client = {
        user,
        conversationId: 'continued',
        responseMessageId: 'response',
        options: {
          req: { user: requestUser, config: { interfaceConfig: { usageStats } } },
          agent: { id, model_parameters: { model: 'gpt-4' } },
        },
        agentConfigs: team ? new Map([['agent_other', {}]]) : new Map(),
      };
      await recordTurnFallbackUsage(db, turnUsage(client), {
        model: 'gpt-4',
        promptTokens: 10,
        completionTokens: 5,
        usage: { reasoning_tokens: 2 },
      });
      await recordResumedFallbackUsage(db, turnUsage(client), {
        seeded: 1,
        encoding: 'o200k_base',
        contentParts: [before, after] as TMessageContentParts[],
        collectedUsage: [],
        aborted: true,
      });
      const rows = await Transaction.find({ user }).sort({ context: 1, tokenType: 1 }).lean();
      expect(rows).toMatchObject([
        {
          context: 'abort',
          tokenType: 'completion',
          rawAmount: -countFormattedMessageTokens(
            { role: 'assistant', content: [after] },
            'o200k_base',
          ),
        },
        { context: 'message', tokenType: 'completion', rawAmount: -5 },
        { context: 'message', tokenType: 'prompt', rawAmount: -10 },
        { context: 'reasoning', tokenType: 'completion', rawAmount: -2 },
      ]);
      for (const row of rows) {
        if (expected) expect(row.agentId).toBe(expected);
        else expect(row).not.toHaveProperty('agentId');
      }
    }
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 60_000);
