import { logger } from '@librechat/data-schemas';
import {
  createOpenIdDiscoveryTrigger,
  registerOpenIdWithRetry,
  resolveOpenIdDiscovery,
} from './retry';

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

const openIdConfig = { issuer: 'https://idp.example.com' };

describe('resolveOpenIdDiscovery', () => {
  afterEach(() => jest.clearAllMocks());

  it('defaults to one startup attempt and a 5000ms delay', () => {
    expect(resolveOpenIdDiscovery()).toEqual({ startupAttempts: 1, retryDelayMs: 5000 });
    expect(resolveOpenIdDiscovery(undefined, { startupAttempts: '', retryDelayMs: ' ' })).toEqual({
      startupAttempts: 1,
      retryDelayMs: 5000,
    });
  });

  it('prefers librechat.yaml values over the environment, per field', () => {
    expect(
      resolveOpenIdDiscovery({ startupAttempts: 0 }, { startupAttempts: '4', retryDelayMs: '750' }),
    ).toEqual({ startupAttempts: 0, retryDelayMs: 750 });
  });

  it.each([
    ['retryDelayMs', '1'],
    ['retryDelayMs', '99999999999'],
    ['retryDelayMs', 'soon'],
    ['startupAttempts', '-1'],
    ['startupAttempts', '1.5'],
  ] as const)('applies the schema bounds to environment %s=%s', (field, raw) => {
    const resolved = resolveOpenIdDiscovery(undefined, { [field]: raw });
    expect(resolved).toEqual({ startupAttempts: 1, retryDelayMs: 5000 });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`"${raw}"`));
  });
});

describe('registerOpenIdWithRetry', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('makes one startup attempt by default, then recovers in the background', async () => {
    const setupOpenId = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(openIdConfig);
    const registerJwtStrategy = jest.fn();

    await registerOpenIdWithRetry({ setupOpenId, registerJwtStrategy, reuseTokens: true });
    expect(setupOpenId).toHaveBeenCalledTimes(1);
    expect(registerJwtStrategy).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5000);
    expect(setupOpenId).toHaveBeenCalledTimes(2);
    expect(registerJwtStrategy).toHaveBeenCalledWith(openIdConfig);

    await jest.advanceTimersByTimeAsync(20000);
    expect(setupOpenId).toHaveBeenCalledTimes(2);
  });

  it('retries during startup when more attempts are configured', async () => {
    const setupOpenId = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(openIdConfig);

    const done = registerOpenIdWithRetry({
      setupOpenId,
      registerJwtStrategy: jest.fn(),
      reuseTokens: false,
      discovery: { startupAttempts: 2, retryDelayMs: 1000 },
    });
    await jest.advanceTimersByTimeAsync(1000);
    await done;

    expect(setupOpenId).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('skips startup attempts when set to zero', async () => {
    const setupOpenId = jest.fn().mockResolvedValue(openIdConfig);
    const registerJwtStrategy = jest.fn();

    await registerOpenIdWithRetry({
      setupOpenId,
      registerJwtStrategy,
      reuseTokens: false,
      discovery: { startupAttempts: 0, retryDelayMs: 1000 },
    });
    expect(setupOpenId).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);
    expect(setupOpenId).toHaveBeenCalledTimes(1);
    expect(registerJwtStrategy).not.toHaveBeenCalled();
  });

  it('continues background retries when strategy registration throws', async () => {
    const setupOpenId = jest.fn().mockResolvedValue(openIdConfig);
    const registerJwtStrategy = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('strategy registration failed');
      })
      .mockImplementationOnce(() => undefined);

    await registerOpenIdWithRetry({
      setupOpenId,
      registerJwtStrategy,
      reuseTokens: true,
      env: { retryDelayMs: '1000' },
    });
    expect(logger.error).toHaveBeenCalledWith(
      'OpenID Connect strategy registration failed.',
      expect.any(Error),
    );

    await jest.advanceTimersByTimeAsync(1000);
    expect(registerJwtStrategy).toHaveBeenCalledTimes(2);
  });

  it('lets the trigger register OpenID before the next background retry, which then stops', async () => {
    const setupOpenId = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(openIdConfig);
    const trigger = createOpenIdDiscoveryTrigger();

    await registerOpenIdWithRetry({
      setupOpenId,
      registerJwtStrategy: jest.fn(),
      reuseTokens: false,
      discovery: { startupAttempts: 1, retryDelayMs: 5000 },
      trigger,
    });
    expect(setupOpenId).toHaveBeenCalledTimes(1);

    await expect(trigger.retry()).resolves.toBe(true);
    expect(setupOpenId).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(20000);
    expect(setupOpenId).toHaveBeenCalledTimes(2);
    await expect(trigger.retry()).resolves.toBe(true);
    expect(setupOpenId).toHaveBeenCalledTimes(2);
  });
});

describe('createOpenIdDiscoveryTrigger', () => {
  it('resolves false before registration sets an attempt', async () => {
    await expect(createOpenIdDiscoveryTrigger().retry()).resolves.toBe(false);
  });

  it('shares one attempt among concurrent callers, and runs a new one after a failure', async () => {
    let finish: (ok: boolean) => void = () => {};
    const attempt = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const trigger = createOpenIdDiscoveryTrigger();
    trigger.setAttempt(attempt);

    const calls = [trigger.retry(), trigger.retry(), trigger.retry()];
    finish(false);
    await expect(Promise.all(calls)).resolves.toEqual([false, false, false]);
    expect(attempt).toHaveBeenCalledTimes(1);

    const next = trigger.retry();
    finish(true);
    await expect(next).resolves.toBe(true);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('waits for the interval after a failed attempt and shares one attempt among the waiters', async () => {
    let clock = 0;
    let elapse: () => void = () => {};
    const waits: number[] = [];
    const wait = jest.fn((ms: number) => {
      waits.push(ms);
      return new Promise<void>((resolve) => {
        elapse = () => {
          clock += ms;
          resolve();
        };
      });
    });
    const attempt = jest.fn().mockResolvedValue(false);
    const trigger = createOpenIdDiscoveryTrigger({ now: () => clock, wait });
    trigger.setAttempt(attempt);

    await expect(trigger.retry(1000)).resolves.toBe(false);
    expect(attempt).toHaveBeenCalledTimes(1);

    clock = 400;
    const waiting = Array.from({ length: 20 }, () => trigger.retry(1000));
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([600]);
    attempt.mockResolvedValueOnce(true);
    elapse();
    await expect(Promise.all(waiting)).resolves.toEqual(Array(20).fill(true));
    expect(attempt).toHaveBeenCalledTimes(2);

    await expect(trigger.retry(1000)).resolves.toBe(true);
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('runs a new attempt at once after the interval, and at once for callers without one', async () => {
    let clock = 0;
    const wait = jest.fn(() => Promise.resolve());
    const attempt = jest.fn().mockResolvedValue(false);
    const trigger = createOpenIdDiscoveryTrigger({ now: () => clock, wait });
    trigger.setAttempt(attempt);

    await trigger.retry(1000);
    clock = 1000;
    await trigger.retry(1000);
    clock = 1001;
    await trigger.retry();

    expect(attempt).toHaveBeenCalledTimes(3);
    expect(wait).not.toHaveBeenCalled();
  });
});
