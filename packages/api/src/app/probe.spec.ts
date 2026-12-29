import { logger } from '@librechat/data-schemas';
import { createProbe } from './probe';

type Request = { answer: () => void; fail: () => void };

/** A service whose answers the test gives. */
function createService(silentMs?: number) {
  const requests: Request[] = [];
  const ask = jest.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        requests.push({ answer: resolve, fail: () => reject(new Error('refused')) });
      }),
  );
  return { ask, requests, probe: createProbe('The service', ask, silentMs) };
}

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

describe('createProbe', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('shares one request among all that ask, and its answer for 2 seconds', async () => {
    const { ask, requests, probe } = createService();
    const together = Promise.all([probe(), probe(), probe()]);
    await pass(0);
    requests[0].answer();
    expect(await together).toEqual([true, true, true]);
    await pass(1900);
    expect(await probe()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    await pass(100);
    void probe();
    await pass(0);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('answers within half a second, and stays available, when one answer is slow', async () => {
    const { requests, probe } = createService();
    const done = jest.fn();
    void probe().then(done);
    await pass(499);
    expect(done).not.toHaveBeenCalled();
    await pass(1);
    expect(done).toHaveBeenCalledWith(true);
    await pass(4000);
    expect(await probe()).toBe(true);
    requests[0].answer();
    await pass(10_000);
    void probe().then(done);
    await pass(500);
    expect(done).toHaveBeenLastCalledWith(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is unavailable after 5 seconds of silence, with one request, until the answer comes', async () => {
    const { ask, requests, probe } = createService();
    void probe();
    await pass(5000);
    for (let i = 0; i < 50; i++) {
      expect(await probe()).toBe(false);
      await pass(1000);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    requests[0].answer();
    await pass(0);
    const next = probe();
    await pass(500);
    expect(await next).toBe(true);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('waits as long as configured, and tells the request to end after half of it', async () => {
    const { ask, probe } = createService(20_000);
    void probe();
    await pass(19_000);
    expect(ask).toHaveBeenCalledWith(10_000);
    expect(await probe()).toBe(true);
    await pass(1000);
    expect(await probe()).toBe(false);
  });

  it('stays available after one failed request, and not when they keep failing', async () => {
    const { ask, probe } = createService();
    ask.mockRejectedValueOnce(new Error('refused'));
    expect(await probe()).toBe(true);
    await pass(10_000);
    ask.mockResolvedValueOnce(undefined);
    expect(await probe()).toBe(true);
    await pass(2000);
    ask.mockRejectedValue(new Error('refused'));
    expect(await probe()).toBe(true);
    await pass(3000);
    expect(await probe()).toBe(true);
    await pass(2000);
    expect(await probe()).toBe(false);
    await pass(2000);
    ask.mockResolvedValue(undefined);
    expect(await probe()).toBe(true);
  });
});
