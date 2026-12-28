jest.mock('~/cache/cacheConfig', () => ({ cacheConfig: { USE_REDIS: true } }));
jest.mock('~/cache/redisClients', () => ({
  ioredisClient: { get: jest.fn(), set: jest.fn(), eval: jest.fn() },
}));
jest.mock('~/cache/redisTelemetry', () => ({
  instrumentIORedisClient: (client: unknown) => client,
  RedisUseCases: { LEADER_ELECTION: 'leader' },
}));

import http from 'http';
import { setupGracefulShutdown, __resetShutdownStateForTests } from '~/app/shutdown';
import { ioredisClient } from '~/cache/redisClients';
import { LeaderElection } from './LeaderElection';

describe('concurrent leader ownership checks', () => {
  const election = new LeaderElection();
  const redis = ioredisClient as jest.Mocked<NonNullable<typeof ioredisClient>>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    election.clearRefreshTimer();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('reports leadership to both startup callers after one wins SET NX', async () => {
    redis.get
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(election.UUID);
    redis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    const result = Promise.all([election.isLeader(), election.isLeader()]);
    await jest.advanceTimersByTimeAsync(0);
    expect(await result).toEqual([true, true]);
    expect(redis.set).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it.each(['another-process', null])(
    'does not claim another or missing lease: %s',
    async (owner) => {
      redis.get.mockResolvedValueOnce(null).mockResolvedValue(owner);
      redis.set.mockResolvedValue(null);
      const result = election.isLeader();
      await jest.advanceTimersByTimeAsync(0);
      expect(await result).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('does not revive ownership without a renewal timer', async () => {
    redis.get.mockResolvedValueOnce(null).mockResolvedValue(election.UUID);
    redis.set.mockResolvedValue(null);
    const result = election.isLeader();
    await jest.advanceTimersByTimeAsync(0);
    expect(await result).toBe(false);
  });
});

describe('a process that never stands for leader', () => {
  it('is not the leader, and does not touch the lock while nobody holds it', async () => {
    jest.clearAllMocks();
    await jest.isolateModulesAsync(async () => {
      const cluster = await import('./index');
      const { ioredisClient: redis } = await import('~/cache/redisClients');
      expect(cluster.isLeaderCandidate()).toBe(true);
      cluster.abstainFromLeadership();
      expect(cluster.isLeaderCandidate()).toBe(false);
      await expect(cluster.isLeader()).resolves.toBe(false);
      expect(redis?.get).not.toHaveBeenCalled();
      expect(redis?.set).not.toHaveBeenCalled();
    });
  });
});

describe('LeaderElection centralized shutdown integration', () => {
  const redis = ioredisClient as jest.Mocked<NonNullable<typeof ioredisClient>>;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    __resetShutdownStateForTests();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('registers resignation with the shutdown coordinator instead of process signal handlers and awaits resign before exit', async () => {
    const beforeSigterm = process.listenerCount('SIGTERM');
    const beforeSigint = process.listenerCount('SIGINT');
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const server = http.createServer();
    Object.defineProperty(server, 'listening', { value: true, configurable: true });
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });

    const originalSigterm = process.listeners('SIGTERM').slice() as NodeJS.SignalsListener[];
    const originalSigint = process.listeners('SIGINT').slice() as NodeJS.SignalsListener[];
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');

    try {
      let releaseResign!: () => void;
      const events: string[] = [];
      redis.eval.mockImplementation(
        () =>
          new Promise<number>((resolve) => {
            events.push('resign-start');
            releaseResign = () => {
              events.push('resign-done');
              resolve(1);
            };
          }),
      );

      let isolatedShutdown!: typeof import('~/app/shutdown');
      await jest.isolateModulesAsync(async () => {
        isolatedShutdown = await import('~/app/shutdown');
        isolatedShutdown.__resetShutdownStateForTests();
        await import('./LeaderElection');
      });

      expect(process.listenerCount('SIGTERM')).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(0);
      expect(beforeSigterm).toBeGreaterThanOrEqual(0);
      expect(beforeSigint).toBeGreaterThanOrEqual(0);

      isolatedShutdown.setupGracefulShutdown(server);
      for (const listener of process.listeners('SIGTERM') as NodeJS.SignalsListener[]) {
        listener('SIGTERM');
      }
      for (const listener of process.listeners('SIGINT') as NodeJS.SignalsListener[]) {
        listener('SIGINT');
      }

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(events).toEqual(['resign-start']);
      expect(exitSpy).not.toHaveBeenCalled();

      releaseResign();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(events).toEqual(['resign-start', 'resign-done']);
      expect(redis.eval).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);

      isolatedShutdown.__resetShutdownStateForTests();
    } finally {
      process.removeAllListeners('SIGTERM');
      process.removeAllListeners('SIGINT');
      originalSigterm.forEach((listener) => process.on('SIGTERM', listener));
      originalSigint.forEach((listener) => process.on('SIGINT', listener));
    }
  });

  it('does not acquire leadership after shutdown starts while waiting on election backoff', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    redis.get.mockResolvedValueOnce(null);
    redis.set.mockResolvedValue('OK');

    const election = new LeaderElection();
    const pending = election.isLeader();
    await Promise.resolve();

    const server = http.createServer();
    Object.defineProperty(server, 'listening', { value: false, configurable: true });
    jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    setupGracefulShutdown(server);
    for (const listener of process.listeners('SIGTERM') as NodeJS.SignalsListener[]) {
      listener('SIGTERM');
    }

    await jest.advanceTimersByTimeAsync(2000);
    expect(await pending).toBe(false);
    expect(redis.set).not.toHaveBeenCalled();
  });
});
