import { randomUUID } from 'crypto';
import type { Keyv } from 'keyv';
import { keyvRedisClient, keyvRedisClientReady } from '~/cache/redisClients';
import { closeRedisClients } from '~/cache/__tests__/redisClients.helper';
import { standardCache } from '~/cache/cacheFactory';
import { FlowStateManager } from '~/flow/manager';

const FLOW_TYPE = 'mcp_oauth';
const FLOW_TTL = 30_000;

describe('MCP OAuth flow state across Redis-backed instances', () => {
  let podAStore: Keyv;
  let podBStore: Keyv;
  let podA: FlowStateManager<string>;
  let podB: FlowStateManager<string>;
  const flowIds = new Set<string>();

  beforeAll(async () => {
    if (!keyvRedisClient || !keyvRedisClientReady) {
      throw new Error('MCP cross-instance flow tests require a real Redis client');
    }
    await keyvRedisClientReady;
    const namespace = `MCPFlowRedis-${process.pid}-${randomUUID()}`;
    podAStore = standardCache(namespace, FLOW_TTL);
    podBStore = standardCache(namespace, FLOW_TTL);
    podA = new FlowStateManager<string>(podAStore, {
      ttl: FLOW_TTL,
      retainedFailureTypes: [FLOW_TYPE],
      ci: true,
    });
    podB = new FlowStateManager<string>(podBStore, {
      ttl: FLOW_TTL,
      retainedFailureTypes: [FLOW_TYPE],
      ci: true,
    });
  });

  afterEach(async () => {
    await Promise.all([...flowIds].map((flowId) => podA.deleteFlow(flowId, FLOW_TYPE)));
    flowIds.clear();
  });

  afterAll(async () => {
    await closeRedisClients();
  });

  function createFlowId(): string {
    const flowId = randomUUID();
    flowIds.add(flowId);
    return flowId;
  }

  it('shares pending and completed OAuth state between pod instances', async () => {
    const flowId = createFlowId();

    await podA.initFlow(flowId, FLOW_TYPE, { authorizationUrl: 'https://oauth.example/auth' });
    await expect(podB.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'PENDING' }),
    );

    await podB.completeFlow(flowId, FLOW_TYPE, 'authorized');
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'COMPLETED', result: 'authorized' }),
    );
  });

  it('claims a callback once across replicas and preserves the attempt deadline', async () => {
    const flowId = createFlowId();
    const state = 'fixture-state';
    await podA.initFlow(flowId, FLOW_TYPE, { state, allowedDomains: [] });
    const observed = (await podA.getFlowState(flowId, FLOW_TYPE))!;
    const results = await Promise.all([
      podA.claimCallback(flowId, observed),
      podB.claimCallback(flowId, observed),
    ]);
    expect(results.sort()).toEqual(['claimed', 'unavailable']);
    expect(await podB.getFlowState(flowId, FLOW_TYPE)).toMatchObject({
      callbackClaimed: true,
      metadata: { allowedDomains: [] },
      createdAt: observed.createdAt,
    });
    await expect(
      podA.initFlowIfCurrent(flowId, FLOW_TYPE, { state: 'next' }, observed),
    ).resolves.toBe(false);
    await expect(
      podA.completeFlowIfCurrent(flowId, FLOW_TYPE, observed.createdAt, state, 'authorized'),
    ).resolves.toBe('updated');
    await expect(podB.claimCallback(flowId, observed)).resolves.toBe('completed');
  });

  it.each(['completeFlowIfCurrent', 'settleFlowIfCurrent', 'failFlowIfCurrent'] as const)(
    'preserves empty arrays across replicas during %s',
    async (method) => {
      const flowId = createFlowId();
      const metadata = {
        state: 'state',
        description: 'literal "[]" and trailing slash \\',
        allowedDomains: [],
        headers: {},
      };
      await podA.initFlow(flowId, FLOW_TYPE, metadata);
      const { createdAt } = (await podB.getFlowState(flowId, FLOW_TYPE))!;
      const marker = '__librechat_empty_array_0__';
      const result = { values: [[], {}, marker] };

      const args = [flowId, FLOW_TYPE, createdAt, metadata.state] as const;
      if (method === 'failFlowIfCurrent') {
        await podB.failFlowIfCurrent(...args, marker);
        await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toMatchObject({
          metadata,
          error: marker,
        });
      } else {
        const writer = new FlowStateManager<typeof result>(podBStore, { ttl: FLOW_TTL, ci: true });
        await writer[method](...args, result);
        await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toMatchObject({
          metadata,
          result,
        });
      }
    },
  );

  it('converts a pending locator once and leaves only a replay receipt across replicas', async () => {
    const state = randomUUID();
    const type = 'mcp_oauth_state';
    const flowId = createFlowId();
    await podA.initFlow(state, type, { flowId });
    try {
      expect(
        await Promise.all([
          podA.retireCallbackLocator(state, type, flowId),
          podB.retireCallbackLocator(state, type, flowId),
        ]),
      ).toEqual(expect.arrayContaining([true, false]));
      expect(await podB.getFlowState(state, type)).toMatchObject({
        status: 'COMPLETED',
        metadata: { replayFlowId: flowId },
      });
      expect((await podA.getFlowState(state, type))?.metadata.flowId).toBeUndefined();
    } finally {
      await podA.deleteFlow(state, type);
    }
  });

  it('preserves a retryable handler failure across Redis pods', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE);
    const flow = await podA.getFlowState(flowId, FLOW_TYPE);
    const waiter = podB.createFlowWithHandler(flowId, FLOW_TYPE, async () => 'unexpected');
    const error = new Error('refresh lease unavailable');
    error.name = 'MCPTokenRefreshUnavailableError';
    await podA.failFlowIfCurrent(flowId, FLOW_TYPE, flow!.createdAt, '', error);
    await expect(waiter).rejects.toMatchObject({ name: error.name, message: error.message });
    expect(await podB.getFlowState(flowId, FLOW_TYPE)).toMatchObject({
      error: error.message,
      errorName: error.name,
    });
  });

  it('retains a terminal OAuth failure for polling on another pod', async () => {
    const flowId = createFlowId();

    await podA.initFlow(flowId, FLOW_TYPE);
    const waiter = podA.createFlow(flowId, FLOW_TYPE);
    await podB.failFlow(flowId, FLOW_TYPE, new Error('provider rejected request'));

    await expect(waiter).rejects.toThrow('provider rejected request');
    await expect(podB.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'FAILED', error: 'provider rejected request' }),
    );
  });

  it('lets a callback on another pod claim a cancelled attempt until the cancel is due', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'approved', allowedDomains: [] });
    const observed = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    const cancel = { at: Date.now() + 10_000, error: 'cancelled "[]"' };
    const args = [flowId, FLOW_TYPE, observed.createdAt, 'approved'] as const;

    await expect(podA.cancelFlowIfCurrent(...args, cancel)).resolves.toBe('updated');
    await expect(podB.cancelFlowIfCurrent(...args, { ...cancel, at: cancel.at + 1 })).resolves.toBe(
      'stale',
    );
    const cancelled = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    expect(cancelled).toMatchObject({ cancel, metadata: { allowedDomains: [] } });
    await expect(podB.claimCallback(flowId, cancelled)).resolves.toBe('claimed');
    await expect(podA.cancelFlowIfCurrent(...args, cancel)).resolves.toBe('stale');
    await expect(podA.failFlowIfCurrent(...args, cancel.error, 60_000, true)).resolves.toBe(
      'stale',
    );
  });

  it('replaces a cancelled attempt on another pod only when the cancel was observed', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'old' });
    const before = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    await podA.cancelFlowIfCurrent(flowId, FLOW_TYPE, before.createdAt, 'old', {
      at: Date.now() + 200,
      error: 'cancelled',
    });
    const cancelled = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    const replace = (observed: typeof before) =>
      podB.initFlowIfCurrent(flowId, FLOW_TYPE, { state: 'new' }, observed);

    await expect(replace(before)).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toMatchObject({
      status: 'FAILED',
      error: 'cancelled',
    });
    await expect(replace(cancelled)).resolves.toBe(true);
  });

  it('keeps a cancel recorded after the callback read the attempt', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'approved', allowedDomains: [] });
    const observed = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    const cancel = { at: Date.now() + 10_000, error: 'cancelled "[]"' };
    await podA.cancelFlowIfCurrent(flowId, FLOW_TYPE, observed.createdAt, 'approved', cancel);

    await expect(podB.claimCallback(flowId, observed)).resolves.toBe('claimed');
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toMatchObject({
      cancel,
      callbackClaimed: true,
      metadata: { allowedDomains: [] },
    });
  });

  it('refuses a callback on another pod once the cancel is due', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'approved' });
    const observed = (await podB.getFlowState(flowId, FLOW_TYPE))!;
    await podA.cancelFlowIfCurrent(flowId, FLOW_TYPE, observed.createdAt, 'approved', {
      at: Date.now() - 1,
      error: 'cancelled',
    });
    const waiter = podB.createFlow(flowId, FLOW_TYPE, {}, undefined, false);

    await expect(podB.claimCallback(flowId, observed)).resolves.toBe('unavailable');
    await expect(waiter).rejects.toThrow('cancelled');
  });

  it('does not delete a replacement attempt observed on another pod', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'old-state' });
    const oldFlow = await podA.getFlowState(flowId, FLOW_TYPE);

    await podB.initFlow(flowId, FLOW_TYPE, { state: 'new-state' });

    await expect(
      podA.deleteFlowIfCurrent(flowId, FLOW_TYPE, oldFlow!.createdAt, 'old-state'),
    ).resolves.toBe('stale');
    await expect(podB.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'PENDING', metadata: { state: 'new-state' } }),
    );
  });

  it('fails the exact observed attempt across pods', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'cancelled-state' });
    const flow = await podB.getFlowState(flowId, FLOW_TYPE);

    await expect(
      podB.failFlowIfCurrent(flowId, FLOW_TYPE, flow!.createdAt, 'cancelled-state', 'cancelled'),
    ).resolves.toBe('updated');
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'FAILED', error: 'cancelled' }),
    );
  });

  it('settles a fresher result over a completion from the same attempt across pods', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'observed-state' });
    const flow = await podB.getFlowState(flowId, FLOW_TYPE);

    await podA.completeFlow(flowId, FLOW_TYPE, 'stale-result');
    await expect(
      podB.settleFlowIfCurrent(
        flowId,
        FLOW_TYPE,
        flow!.createdAt,
        'observed-state',
        'fresh-result',
      ),
    ).resolves.toBe('updated');
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'COMPLETED', result: 'fresh-result' }),
    );
  });

  it('runs one handler when two pods replace the same failed non-retained flow', async () => {
    const flowId = createFlowId();
    const type = 'mcp_get_tokens';
    try {
      await expect(
        podA.createFlowWithHandler(flowId, type, async () => {
          throw new Error('earlier attempt failed');
        }),
      ).rejects.toThrow('earlier attempt failed');
      const first = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 'first';
      });
      const second = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 'second';
      });

      const results = await Promise.all([
        podA.createFlowWithHandler(flowId, type, first),
        podB.createFlowWithHandler(flowId, type, second),
      ]);

      expect(new Set(results).size).toBe(1);
      expect(first.mock.calls.length + second.mock.calls.length).toBe(1);
    } finally {
      await podA.deleteFlow(flowId, type);
    }
  }, 15000);

  it('runs one handler when two pods create the same absent flow', async () => {
    const flowId = createFlowId();
    const type = 'mcp_get_tokens';
    try {
      const first = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 'first';
      });
      const second = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 'second';
      });

      const results = await Promise.all([
        podA.createFlowWithHandler(flowId, type, first),
        podB.createFlowWithHandler(flowId, type, second),
      ]);

      expect(new Set(results).size).toBe(1);
      expect(first.mock.calls.length + second.mock.calls.length).toBe(1);
    } finally {
      await podA.deleteFlow(flowId, type);
    }
  }, 15000);

  it('settles a fresher result over a failure from the same attempt across pods', async () => {
    const flowId = createFlowId();
    await podA.initFlow(flowId, FLOW_TYPE, { state: 'observed-state' });
    const flow = await podB.getFlowState(flowId, FLOW_TYPE);

    await podA.failFlow(flowId, FLOW_TYPE, new Error('stale failure'));
    await expect(
      podB.settleFlowIfCurrent(
        flowId,
        FLOW_TYPE,
        flow!.createdAt,
        'observed-state',
        'fresh-result',
      ),
    ).resolves.toBe('updated');
    await expect(podA.getFlowState(flowId, FLOW_TYPE)).resolves.toEqual(
      expect.objectContaining({ status: 'COMPLETED', result: 'fresh-result' }),
    );
  });
});
