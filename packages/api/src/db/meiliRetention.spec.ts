import { startMeiliRetention } from './meiliRetention';

const config = { intervalMs: 1_000, batchSize: 2 };

function fixture() {
  return {
    env: { SEARCH: 'true' },
    indexes: {
      Message: { cleanupExpiredMeiliIndex: jest.fn().mockResolvedValue(undefined) },
      Conversation: { cleanupExpiredMeiliIndex: jest.fn().mockResolvedValue(undefined) },
    },
    locks: {
      acquireResourceLock: jest.fn().mockResolvedValue(true),
      renewResourceLock: jest.fn().mockResolvedValue(true),
      releaseResourceLock: jest.fn().mockResolvedValue(true),
    },
    logger: { warn: jest.fn() },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('does not sweep when disabled or Meili startup sync is disabled', async () => {
  const deps = fixture();
  const stop = startMeiliRetention({ ...config, intervalMs: 0 }, deps);
  const stopNoSync = startMeiliRetention(config, {
    ...deps,
    env: { ...deps.env, MEILI_NO_SYNC: 'true' },
  });
  await jest.advanceTimersByTimeAsync(60_000);
  expect(deps.locks.acquireResourceLock).not.toHaveBeenCalled();
  await stop();
  await stopNoSync();
});

it('waits for a lease, retries a failed index, and stops on shutdown', async () => {
  const deps = fixture();
  deps.locks.acquireResourceLock.mockResolvedValueOnce(false);
  deps.indexes.Message.cleanupExpiredMeiliIndex.mockRejectedValueOnce(new Error('Meili down'));
  const stop = startMeiliRetention(config, deps);
  await jest.advanceTimersByTimeAsync(1_000);
  expect(deps.indexes.Message.cleanupExpiredMeiliIndex).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1_000);
  expect(deps.indexes.Conversation.cleanupExpiredMeiliIndex).toHaveBeenCalledTimes(1);
  expect(deps.logger.warn).toHaveBeenCalledWith('[meiliRetention] Sweep failed', { type: 'Error' });
  await jest.advanceTimersByTimeAsync(1_000);
  expect(deps.indexes.Message.cleanupExpiredMeiliIndex).toHaveBeenCalledTimes(2);
  const [limit, fence] = deps.indexes.Message.cleanupExpiredMeiliIndex.mock.calls[1];
  const lease = deps.locks.acquireResourceLock.mock.calls[2][0];
  expect(limit).toBe(config.batchSize);
  await expect(fence()).resolves.toBe(true);
  expect(deps.locks.renewResourceLock).toHaveBeenCalledWith(lease);
  expect(deps.locks.releaseResourceLock).toHaveBeenLastCalledWith(lease);
  await stop();
  await jest.advanceTimersByTimeAsync(1_000);
  expect(deps.locks.acquireResourceLock).toHaveBeenCalledTimes(3);
});
