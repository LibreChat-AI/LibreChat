import type { ToolRating } from 'librechat-data-provider';
import { getFixes, createConfiguredTurnUsage } from './record';

describe('createConfiguredTurnUsage', () => {
  const user = { id: 'user-1', tenantId: 'tenant-1' };

  it('reads no key and records nothing while usage stats are off', () => {
    const getSecret = jest.fn(() => 'key');
    const usage = createConfiguredTurnUsage({ usageStats: false }, { user }, { getSecret });

    expect(usage).toBeUndefined();
    expect(getSecret).not.toHaveBeenCalled();
  });

  it('records with the key and the retention the settings ask for', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true, usageStatsRetentionDays: 7 },
      { user },
      { getSecret: () => 'key', write },
    );
    usage?.prompt('prompt-1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'prompt',
        itemId: 'prompt-1',
        userId: 'user-1',
        tenantId: 'tenant-1',
        secret: 'key',
        retentionDays: 7,
      }),
    );
  });

  it('counts only calls on a resumed turn, whose first part counted the rest', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true },
      { user, isResume: true },
      { getSecret: () => 'key', write },
    );
    expect(usage?.agents).toBeUndefined();
    usage?.skill('skill-1');
    usage?.prompt('prompt-1');
    usage?.mcp('server-1', true);
    usage?.tool('lookup');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mcp', itemId: 'server-1', failed: true }),
      expect.objectContaining({ kind: 'tool', itemId: 'lookup' }),
    );
  });

  it('writes an MCP call and its tool together', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true },
      { user },
      { getSecret: () => 'key', write },
    );
    usage?.mcp('server-1', true);
    usage?.tool('lookup_mcp_server', 'failed');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mcp', itemId: 'server-1', failed: true }),
      expect.objectContaining({ kind: 'tool', itemId: 'lookup_mcp_server', cause: 'failed' }),
    );
  });
});

describe('the ratings of a turn', () => {
  const doubt = (probability: number, reason: ToolRating['reason']): ToolRating => ({
    verdict: 'partly',
    probability,
    reason,
  });
  const later = () => new Promise((resolve) => setImmediate(resolve));

  const at = new Date('2026-01-05T23:59:58Z');
  const call = (agentId?: string, time = at) => ({ name: 'find', agentId, at: time });

  function setup(insights?: Parameters<typeof getFixes>[0]) {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true, insights },
      { user: { id: 'user-1' } },
      { getSecret: () => 'key', write },
    )!;
    return { usage, write };
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('waits for the next write, and needs only one of its own without any', async () => {
    const { usage, write } = setup();
    usage.rating(call('agent_a'), doubt(0.1, 'cut_off'));
    usage.rating(call('agent_a'), doubt(0.9, undefined));
    usage.rating(call('agent_b'), doubt(0.2, 'cut_off'));
    await later();
    expect(write).not.toHaveBeenCalled();

    usage.tool('find');
    await later();
    await later();
    const counted = (agentId: string, ratings: object) =>
      expect.objectContaining({ kind: 'call', itemId: 'find', uses: 0, agentId, ratings });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'tool', itemId: 'find' }),
      counted('agent_a', { rated: 2, cut_off: 1 }),
      counted('agent_b', { rated: 1, cut_off: 1 }),
    );
    jest.runOnlyPendingTimers();
    await later();
    expect(write).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 9; i++) usage.rating(call('agent_a'), doubt(0.9, undefined));
    jest.runOnlyPendingTimers();
    await later();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(counted('agent_a', { rated: 9 }));
  });

  it('counts a rating on the day of its call, also after midnight', async () => {
    jest.setSystemTime(new Date('2026-01-06T00:00:01Z'));
    const { usage, write } = setup();
    const next = new Date();
    usage.rating(call('agent_a'), doubt(0.1, 'cut_off'));
    usage.rating(call('agent_a', next), doubt(0.9, undefined));
    jest.runOnlyPendingTimers();
    await later();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ at, ratings: { rated: 1, cut_off: 1 } }),
      expect.objectContaining({ at: next, ratings: { rated: 1 } }),
    );
  });

  it.each<[string, ToolRating, number | undefined, object]>([
    ['a sure doubt', doubt(0.3, 'wrong_target'), undefined, { rated: 1, wrong_target: 1 }],
    ['a weak doubt', doubt(0.31, 'wrong_target'), undefined, { rated: 1 }],
    ['a weak doubt that is enough', doubt(0.45, 'cut_off'), 0.55, { rated: 1, cut_off: 1 }],
    ['a reason that shares no cause', doubt(0.1, 'only_part'), undefined, { rated: 1 }],
    ['a "no" without a chance', { verdict: 'no', reason: 'cut_off' }, 1, { rated: 1, cut_off: 1 }],
    ['a "partly" without a chance', { verdict: 'partly', reason: 'cut_off' }, 0.5, { rated: 1 }],
  ])('counts %s', async (_name, rating, minDoubt, ratings) => {
    const { usage, write } = setup(minDoubt == null ? undefined : { fixes: { minDoubt } });
    usage.rating(call(), rating);
    jest.runOnlyPendingTimers();
    await later();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ ratings, agentId: undefined }));
  });

  it('reads the rule as it is set, and the default for one that is not valid', () => {
    expect(getFixes(true)).toMatchObject({ minDoubt: 0.7 });
    expect(getFixes({ enabled: true, limit: 5 })).toMatchObject({ minDoubt: 0.7 });
    expect(getFixes({ fixes: { minDoubt: 0.9 } })).toMatchObject({ minDoubt: 0.9 });
    expect(getFixes({ fixes: { minDoubt: 70 } })).toMatchObject({ minDoubt: 0.7 });
  });
});
