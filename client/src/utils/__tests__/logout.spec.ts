import { setClientLimits } from 'librechat-data-provider';
import {
  retryLogout,
  isLogoutPending,
  markLogoutPending,
  waitForLogoutRetry,
  clearLogoutPending,
} from '../logout';

/** Makes every `localStorage` access throw, as a browser that blocks site data does. */
const blockStorage = (): { restore: () => void; deny: jest.Mock<never, []> } => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const deny = jest.fn((): never => {
    throw new Error('SecurityError');
  });
  const blocked: Storage = {
    get length(): number {
      return deny();
    },
    key: deny,
    getItem: deny,
    setItem: deny,
    removeItem: deny,
    clear: deny,
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: blocked,
  });
  return {
    deny,
    restore: () => {
      if (descriptor) {
        Object.defineProperty(window, 'localStorage', descriptor);
      }
    },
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
    const { restore, deny } = blockStorage();
    try {
      expect(() => markLogoutPending()).not.toThrow();
      expect(isLogoutPending()).toBe(false);
      expect(() => clearLogoutPending()).not.toThrow();
      expect(deny).toHaveBeenCalledTimes(3);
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

/** Shared and exclusive locks as a browser grants them: in order, and for every tab. */
function createLocks() {
  const held = new Set<{ shared: boolean }>();
  const queue: Array<{ shared: boolean; grant: () => void }> = [];
  const drain = () => {
    while (queue.length > 0) {
      const [next] = queue;
      const free = held.size === 0 || (next.shared && [...held].every((lock) => lock.shared));
      if (!free) {
        return;
      }
      queue.shift();
      next.grant();
    }
  };
  return {
    request: (_name: string, options: LockOptions, work: () => unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const lock = { shared: options.mode === 'shared' };
        const entry = {
          ...lock,
          grant: () => {
            held.add(lock);
            void Promise.resolve(work())
              .then(resolve, reject)
              .finally(() => {
                held.delete(lock);
                drain();
              });
          },
        };
        queue.push(entry);
        options.signal?.addEventListener('abort', () => {
          if (queue.includes(entry)) {
            queue.splice(queue.indexOf(entry), 1);
            reject(new Error('AbortError'));
            drain();
          }
        });
        drain();
      }),
  };
}

describe('logout retry in another tab', () => {
  const channels = new Set<FakeChannel>();
  class FakeChannel {
    private listener?: () => void;
    constructor() {
      channels.add(this);
    }

    addEventListener(_type: string, listener: () => void) {
      this.listener = listener;
    }

    postMessage() {
      const others = [...channels].filter((channel) => channel !== this);
      setTimeout(() => others.forEach((channel) => channel.listener?.()), 20);
    }

    close() {
      channels.delete(this);
    }
  }
  /** Each tab loads the module for itself; only the browser's locks and channels are shared. */
  const openTab = (): typeof import('../logout') => {
    let tab: typeof import('../logout') | undefined;
    jest.isolateModules(() => {
      tab = jest.requireActual<typeof import('../logout')>('../logout');
    });
    if (!tab) {
      throw new Error('The tab did not load');
    }
    return tab;
  };

  beforeEach(() => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: createLocks() });
    Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: FakeChannel });
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'locks');
    Reflect.deleteProperty(window, 'BroadcastChannel');
    channels.clear();
  });

  it('holds a sign-in until the retry has settled, and no longer', async () => {
    const [retrying, signing] = [openTab(), openTab()];
    let answer: () => void = () => undefined;
    retrying.retryLogout(() => new Promise<void>((resolve) => (answer = resolve)));
    const signedIn = jest.fn();
    void signing.waitForLogoutRetry(60_000)?.then(signedIn);

    await flush();
    expect(signedIn).not.toHaveBeenCalled();
    answer();
    await flush();
    expect(signedIn).toHaveBeenCalledTimes(1);

    await expect(signing.waitForLogoutRetry(60_000)).resolves.toBeUndefined();
    expect(channels.size).toBe(0);
  });

  it('gives up on a tab that does not react to the abort', async () => {
    const [retrying, signing] = [openTab(), openTab()];
    retrying.retryLogout(() => new Promise(() => undefined));

    await expect(signing.waitForLogoutRetry(50)).resolves.toBeUndefined();
  });

  it('aborts the retry when the wait runs out, and continues only once it is', async () => {
    const [retrying, signing] = [openTab(), openTab()];
    let signal: AbortSignal | undefined;
    retrying.retryLogout((retrySignal) => {
      signal = retrySignal;
      return hangUntilAborted(retrySignal);
    });

    await signing.waitForLogoutRetry(50);
    expect(signal?.aborted).toBe(true);
    await flush();
    await expect(signing.waitForLogoutRetry(60_000)).resolves.toBeUndefined();
  });
});

describe('logout retry', () => {
  afterEach(() => {
    clearLogoutPending();
    setClientLimits(undefined);
    document.cookie = 'session_hint=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it('keeps a later logout pending when a retry from the previous session finishes', async () => {
    const answer = Promise.withResolvers<void>();
    document.cookie = 'session_hint=1800000000000~:alice; path=/';
    markLogoutPending();
    retryLogout(() => answer.promise);

    document.cookie = 'session_hint=1900000000000~:bob; path=/';
    markLogoutPending();
    answer.resolve();
    await flush();

    expect(isLogoutPending()).toBe(true);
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
