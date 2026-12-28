import type { RedisFinalizationRecovery } from './redisOutage';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from './GenerationJobManager';
import { retryRedisFinalization } from './redisOutage';

const outage = new Error('Connection is closed.');

describe('retryRedisFinalization', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('starts the clock on the first transient failure and shares it across settlement phases', async () => {
    const recovery: RedisFinalizationRecovery = { timeoutMs: 350 };
    await jest.advanceTimersByTimeAsync(120_000);
    const claim = jest.fn().mockRejectedValueOnce(outage).mockResolvedValue('claimed');
    const claimed = retryRedisFinalization(recovery, claim);
    await jest.advanceTimersByTimeAsync(100);
    await expect(claimed).resolves.toBe('claimed');
    expect(recovery.deadline).toBe(120_350);

    // Mongo persistence is not retried; its elapsed time also does not reset the budget.
    await jest.advanceTimersByTimeAsync(150);
    const publish = jest.fn().mockRejectedValue(outage);
    await expect(retryRedisFinalization(recovery, publish)).rejects.toBe(outage);
    expect(publish).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    const drain = jest.fn().mockResolvedValue(true);
    await expect(retryRedisFinalization(recovery, drain)).resolves.toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(recovery.deadline).toBe(120_350);
  });

  it('does not arm the window for successful or non-transient operations and honors zero', async () => {
    const recovery: RedisFinalizationRecovery = { timeoutMs: 350 };
    await expect(retryRedisFinalization(recovery, async () => true)).resolves.toBe(true);
    const corruption = new Error('WRONGTYPE');
    await expect(
      retryRedisFinalization(recovery, async () => {
        throw corruption;
      }),
    ).rejects.toBe(corruption);
    expect(recovery.deadline).toBeUndefined();
    const write = jest.fn().mockRejectedValue(outage);
    await expect(retryRedisFinalization({ timeoutMs: 0 }, write)).rejects.toBe(outage);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('markProviderExecutionDrained outage recovery', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('completes and drains a still-running schedule job once Redis recovers after an outage', async () => {
    const store = new InMemoryJobStore();
    const transport = new InMemoryEventTransport();
    const jobs = new GenerationJobManagerClass();
    jobs.configure({ jobStore: store, eventTransport: transport, isRedis: true });
    try {
      const streamId = 'sched-outage-conv';
      const created = await jobs.createJob(streamId, 'user-1', streamId, {
        initialMetadata: {
          scheduleId: 'sched-1',
          scheduledFor: '2026-12-25T20:00:00.000Z',
          preserveForScheduleReconcile: true,
        },
      });
      const provider = created.metadata!.providerExecutionId!;
      expect(
        await jobs.beginProviderExecution(streamId, created.createdAt, provider, undefined, 0),
      ).toBe(true);

      jest.spyOn(store, 'getJob').mockRejectedValueOnce(outage);
      await expect(
        jobs.markProviderExecutionDrained(streamId, created.createdAt, provider),
      ).rejects.toBe(outage);

      expect(await store.getJob(streamId)).toMatchObject({
        status: 'running',
        providerDrained: false,
        preserveForScheduleReconcile: true,
      });

      await (jobs as unknown as { retryFixedDrains: () => Promise<void> }).retryFixedDrains();

      expect(await store.getJob(streamId)).toMatchObject({
        status: 'error',
        error: 'Generation interrupted',
        scheduleOutcome: 'interrupted',
        scheduleOutcomeError: 'Generation interrupted',
        providerDrained: true,
      });
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
    }
  });

  it('does not touch a replacement job when retrying a drain after a Redis outage', async () => {
    const store = new InMemoryJobStore();
    const transport = new InMemoryEventTransport();
    const jobs = new GenerationJobManagerClass();
    jobs.configure({ jobStore: store, eventTransport: transport, isRedis: true });
    try {
      const streamId = 'replaced-outage-conv';
      const first = await jobs.createJob(streamId, 'user-1', streamId);
      const firstProvider = first.metadata!.providerExecutionId!;
      expect(
        await jobs.beginProviderExecution(streamId, first.createdAt, firstProvider, undefined, 0),
      ).toBe(true);

      jest.spyOn(store, 'getJob').mockRejectedValueOnce(outage);
      await expect(
        jobs.markProviderExecutionDrained(streamId, first.createdAt, firstProvider),
      ).rejects.toBe(outage);

      const second = await store.createJob(streamId, 'user-1', streamId);
      expect(second.createdAt).toBeGreaterThan(first.createdAt);

      await (jobs as unknown as { retryFixedDrains: () => Promise<void> }).retryFixedDrains();

      expect(await store.getJob(streamId)).toMatchObject({
        createdAt: second.createdAt,
        status: 'running',
      });
    } finally {
      await jobs.destroy({ settlementBudgetMs: 0 });
    }
  });
});
