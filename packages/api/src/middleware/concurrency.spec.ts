import type * as Concurrency from './concurrency';

const MINUTE = 60_000;

describe('concurrent message limit', () => {
  const env = process.env;
  let limiter: typeof Concurrency;

  beforeEach(async () => {
    process.env = {
      ...env,
      USE_REDIS: 'false',
      LIMIT_CONCURRENT_MESSAGES: 'true',
      CONCURRENT_MESSAGE_MAX: '2',
    };
    jest.resetModules();
    limiter = await import('./concurrency');
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = env;
  });

  const request = () => ({ user: { id: 'user-1' } });

  it('counts a run for as long as it lasts and frees only that run’s slot', async () => {
    const first = request();
    const second = request();
    await limiter.checkAndIncrementPendingRequest(first);
    await limiter.checkAndIncrementPendingRequest(second);

    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await limiter.checkAndIncrementPendingRequest(request())).toEqual({
      allowed: false,
      pendingRequests: 2,
      limit: 2,
    });

    await limiter.decrementPendingRequest(first);
    await limiter.decrementPendingRequest(first);
    expect((await limiter.checkAndIncrementPendingRequest(request())).allowed).toBe(true);
    expect((await limiter.checkAndIncrementPendingRequest(request())).allowed).toBe(false);
  });
});
