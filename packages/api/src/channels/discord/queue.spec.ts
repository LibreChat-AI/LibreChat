import { createDiscordQueue } from './queue';

it('keeps working other jobs while one step waits on a slow call', async () => {
  let release: (() => void) | undefined;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let quick = 0;
  const work = jest.fn(async () => {
    calls++;
    if (calls === 1) {
      await slow;
      return true;
    }
    if (quick < 3) {
      quick++;
      return true;
    }
    return false;
  });
  const queue = createDiscordQueue({
    redis: null,
    policy: async () => ({
      enabled: true,
      worker: {
        placement: 'api',
        minPollMs: 20,
        maxPollMs: 100,
        reclaimMs: 30_000,
        streamLength: 4096,
        maxPendingSignals: 64,
        concurrency: 4,
        maxAttempts: 5,
      },
    }),
    warn: jest.fn(),
  });
  queue.start(work);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(quick).toBe(3);
    // Idle steps back off instead of spinning while the slow one is held.
    expect(calls).toBeLessThan(20);
  } finally {
    release?.();
    await queue.stop();
  }
});

it('stops draining a backlog once Discord is turned off', async () => {
  let enabled = true;
  let calls = 0;
  const work = jest.fn(async () => {
    calls++;
    if (calls === 3) enabled = false;
    return calls < 50;
  });
  const queue = createDiscordQueue({
    redis: null,
    policy: async () => ({
      enabled,
      worker: {
        placement: 'api',
        minPollMs: 20,
        maxPollMs: 100,
        reclaimMs: 30_000,
        streamLength: 4096,
        maxPendingSignals: 64,
        concurrency: 1,
        maxAttempts: 5,
      },
    }),
    warn: jest.fn(),
  });
  queue.start(work);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toBe(3);
  } finally {
    await queue.stop();
  }
});

it('starts no step once stopped while a draining slot re-reads the policy', async () => {
  let calls = 0;
  let stopping: Promise<void> | undefined;
  const queue: ReturnType<typeof createDiscordQueue> = createDiscordQueue({
    redis: null,
    policy: async () => {
      // The draining slot reads first after a step; stop lands while that read is pending.
      if (calls > 0 && !stopping) {
        stopping = queue.stop();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return {
        enabled: true,
        worker: {
          placement: 'api',
          minPollMs: 20,
          maxPollMs: 100,
          reclaimMs: 30_000,
          streamLength: 4096,
          maxPendingSignals: 64,
          concurrency: 1,
          maxAttempts: 5,
        },
      };
    },
    warn: jest.fn(),
  });
  queue.start(async () => {
    calls++;
    return true;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await stopping;
  expect(calls).toBe(1);
});

it('acknowledges wakeups Redis 6.2 reclaims after their entries were trimmed', async () => {
  const xack = jest.fn(async () => 2);
  const reader = {
    status: 'ready',
    connect: async () => undefined,
    disconnect: jest.fn(),
    evalsha: async () => 'OK',
    xautoclaim: jest
      .fn()
      .mockResolvedValueOnce(['0-0', [null, ['1-0', null], ['2-0', ['app', '1', 'event', '2']]]])
      .mockResolvedValue(['0-0', []]),
    xreadgroup: async () => null,
    xack,
  };
  const warn = jest.fn();
  const queue = createDiscordQueue({
    redis: { status: 'ready', duplicate: () => reader } as unknown as Parameters<
      typeof createDiscordQueue
    >[0]['redis'],
    policy: async () => ({
      enabled: true,
      worker: {
        placement: 'api',
        minPollMs: 20,
        maxPollMs: 100,
        reclaimMs: 30_000,
        streamLength: 4096,
        maxPendingSignals: 64,
        concurrency: 1,
        maxAttempts: 5,
      },
    }),
    warn,
  });
  queue.start(async () => false);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(xack).toHaveBeenCalledWith('discord:{inbox}:wake', 'workers', '1-0', '2-0');
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await queue.stop();
  }
});
