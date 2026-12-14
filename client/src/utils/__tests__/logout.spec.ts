import { setClientLimits } from 'librechat-data-provider';
import {
  retryLogout,
  isLogoutPending,
  markLogoutPending,
  waitForLogoutRetry,
  clearLogoutPending,
} from '../logout';

/** Makes every `localStorage` access throw, as a browser that blocks site data does. */
const blockStorage = (): (() => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get: () => {
      throw new Error('SecurityError');
    },
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(window, 'localStorage', descriptor);
    }
  };
};

describe('logout pending mark', () => {
  afterEach(() => {
    clearLogoutPending();
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it('holds while the browser keeps the hint it had when the logout failed', () => {
    document.cookie = `session_hint=${encodeURIComponent('1900000000000~:user-1')}; path=/`;
    markLogoutPending();

    expect(isLogoutPending()).toBe(true);
  });

  it('ends when a later sign-in set a new hint', () => {
    markLogoutPending();
    document.cookie = `session_hint=${encodeURIComponent('1900000000000~:user-2')}; path=/`;

    expect(isLogoutPending()).toBe(false);
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
    expect(isLogoutPending()).toBe(false);
  });

  it('reports no pending logout and does not throw when storage is blocked', () => {
    const restore = blockStorage();
    try {
      expect(() => markLogoutPending()).not.toThrow();
      expect(isLogoutPending()).toBe(false);
      expect(() => clearLogoutPending()).not.toThrow();
    } finally {
      restore();
    }
  });
});

/** Lets the promise callbacks of a settled request run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A request that answers only when its signal aborts, as axios rejects a canceled request. */
const hangUntilAborted = (signal: AbortSignal): Promise<unknown> =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('canceled')));
  });

describe('logout retry', () => {
  afterEach(() => {
    clearLogoutPending();
    setClientLimits(undefined);
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it('lets later sign-ins continue at once after a 401 when the hint is malformed', async () => {
    document.cookie = 'session_hint=%E0%A4%A; path=/';
    markLogoutPending();

    retryLogout(() => Promise.reject({ response: { status: 401 } }));
    await flush();

    expect(waitForLogoutRetry()).toBeUndefined();
  });

  it('waits for the configured time before it aborts the retry', async () => {
    setClientLimits({ logoutRetryMs: 500 });
    let signal: AbortSignal | undefined;
    jest.useFakeTimers();
    try {
      retryLogout((retrySignal) => {
        signal = retrySignal;
        return hangUntilAborted(retrySignal);
      });
      const wait = waitForLogoutRetry();
      expect(wait).toBeDefined();

      jest.advanceTimersByTime(499);
      expect(signal?.aborted).toBe(false);

      jest.advanceTimersByTime(1);
      expect(signal?.aborted).toBe(true);
      await wait;
    } finally {
      jest.useRealTimers();
    }
    await flush();
    expect(waitForLogoutRetry()).toBeUndefined();
  });
});
