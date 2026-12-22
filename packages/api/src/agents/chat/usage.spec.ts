import { getKeyId, tenantStorage } from '@librechat/data-schemas';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { TurnUsage, UsageMethods } from './usage';
import type { RequestUser } from '~/types/http';
import {
  payer,
  turnUsage,
  usageDeps,
  detachedUsageDeps,
  detachedUsageParams,
  collectedUsageParams,
  recordTurnFallbackUsage,
  createSubagentUsageEmitter,
} from './usage';
import { createDetachedSubagentUsageRecorder, recordCollectedUsage } from '../usage';
import { updateChatTurnState } from './state';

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
