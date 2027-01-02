/// <reference types="jest" />
import http from 'http';
import type { AddressInfo } from 'net';
import {
  continueStartup,
  createExitSignal,
  getShutdownSignal,
  runStartupCleanup,
  runFailureShutdown,
  runGracefulShutdown,
  setupGracefulShutdown,
  isShutdownInProgress,
  registerShutdownTask,
  getClusterShutdownBudgetMs,
  __resetShutdownStateForTests,
} from './shutdown';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const triggerSignal = (signal: NodeJS.Signals): void => {
  const listeners = process.listeners(signal) as NodeJS.SignalsListener[];
  listeners.forEach((listener) => listener(signal));
};

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('getClusterShutdownBudgetMs', () => {
  it('prefers the primary force-exit deadline over the worker timer', () => {
    expect(
      getClusterShutdownBudgetMs({
        deadlineAt: 14_000,
        forceExitMs: 30_000,
        remainingMs: 60_000,
        elapsedMs: 1_000,
        now: 10_000,
      }),
    ).toBe(4_000);
  });

  it('uses the elapsed estimate when the primary deadline was not received', () => {
    expect(
      getClusterShutdownBudgetMs({
        deadlineAt: null,
        forceExitMs: 30_000,
        remainingMs: 60_000,
        elapsedMs: 2_000,
      }),
    ).toBe(28_000);
  });

  it('honors the tighter local limit and requires an active shutdown', () => {
    expect(
      getClusterShutdownBudgetMs({
        deadlineAt: 15_000,
        forceExitMs: 30_000,
        remainingMs: 1_000,
        elapsedMs: 5_000,
        now: 10_000,
      }),
    ).toBe(1_000);
    expect(
      getClusterShutdownBudgetMs({
        deadlineAt: 15_000,
        forceExitMs: 30_000,
        remainingMs: null,
        elapsedMs: 5_000,
        now: 10_000,
      }),
    ).toBeNull();
  });
});

describe('setupGracefulShutdown', () => {
  let server: http.Server;
  let exitSpy: jest.SpyInstance;
  let originalSigterm: NodeJS.SignalsListener[];
  let originalSigint: NodeJS.SignalsListener[];
  let originalSigquit: NodeJS.SignalsListener[];
  let originalSighup: NodeJS.SignalsListener[];

  beforeEach(() => {
    server = http.createServer();
    // Most tests exercise the close path, so we fake `listening` to true.
    // Tests that want to exercise the not-listening short-circuit override
    // this back to false.
    Object.defineProperty(server, 'listening', { value: true, configurable: true });
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    originalSigterm = process.listeners('SIGTERM').slice() as NodeJS.SignalsListener[];
    originalSigint = process.listeners('SIGINT').slice() as NodeJS.SignalsListener[];
    originalSigquit = process.listeners('SIGQUIT').slice() as NodeJS.SignalsListener[];
    originalSighup = process.listeners('SIGHUP').slice() as NodeJS.SignalsListener[];
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGQUIT');
    process.removeAllListeners('SIGHUP');
    __resetShutdownStateForTests();
  });

  afterEach(() => {
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGQUIT');
    process.removeAllListeners('SIGHUP');
    originalSigterm.forEach((listener) => process.on('SIGTERM', listener));
    originalSigint.forEach((listener) => process.on('SIGINT', listener));
    originalSigquit.forEach((listener) => process.on('SIGQUIT', listener));
    originalSighup.forEach((listener) => process.on('SIGHUP', listener));
    exitSpy.mockRestore();
    if (server.listening) {
      server.close();
    }
    __resetShutdownStateForTests();
    jest.useRealTimers();
  });

  it('registers handlers for SIGTERM, SIGINT, SIGQUIT, and SIGHUP', () => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP'] as NodeJS.Signals[]) {
      expect(process.listenerCount(signal)).toBe(0);
    }
    setupGracefulShutdown(server);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP'] as NodeJS.Signals[]) {
      expect(process.listenerCount(signal)).toBe(1);
    }
  });

  it('closes the server and exits 0 on SIGTERM', async () => {
    const closeSpy = jest
      .spyOn(server, 'close')
      .mockImplementation((cb?: (err?: Error) => void) => {
        if (cb) {
          setImmediate(() => cb());
        }
        return server;
      });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(closeSpy).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('does not wait for a page that goes on asking on a kept connection', async () => {
    let stream: http.ServerResponse | undefined;
    const live = http.createServer((req, res) => {
      if (req.url !== '/stream') return void res.end();
      stream = res;
      res.write('data');
    });
    await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', resolve));
    const { port } = live.address() as AddressInfo;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let left = false;
    const ask = (path: string, begun?: () => void) =>
      new Promise<void>((resolve) => {
        http
          .get({ host: '127.0.0.1', port, path, agent }, (res) => {
            begun?.();
            res.resume().on('end', resolve);
          })
          .on('error', () => {
            left = true;
            resolve();
          });
      });
    let page: Promise<void> | undefined;
    const patience = setTimeout(() => (left = true), 8_000);
    await new Promise<void>((streaming) => {
      page = (async () => {
        await ask('/stream', streaming);
        while (!left) {
          await ask('/status');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })();
    });
    registerShutdownTask('streams', () => void stream?.end(), { phase: 'pre-drain' });

    const started = Date.now();
    await expect(runGracefulShutdown(live)).resolves.toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    left = true;
    clearTimeout(patience);
    await page;
    agent.destroy();
  }, 20_000);

  it('closes the server and exits 0 on SIGINT', async () => {
    const closeSpy = jest
      .spyOn(server, 'close')
      .mockImplementation((cb?: (err?: Error) => void) => {
        if (cb) {
          setImmediate(() => cb());
        }
        return server;
      });
    setupGracefulShutdown(server);
    triggerSignal('SIGINT');
    await flush();
    await flush();
    expect(closeSpy).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('exits 1 if server.close yields an error', async () => {
    const closeErr = new Error('close failed');
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb(closeErr));
      }
      return server;
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('treats ERR_SERVER_NOT_RUNNING from close() as a successful shutdown', async () => {
    const notRunning: NodeJS.ErrnoException = Object.assign(new Error('Server is not running.'), {
      code: 'ERR_SERVER_NOT_RUNNING',
    });
    // Force listening=true so the pre-check doesn't short-circuit;
    // we want to exercise the post-check that ignores ERR_SERVER_NOT_RUNNING.
    Object.defineProperty(server, 'listening', { value: true, configurable: true });
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb(notRunning));
      }
      return server;
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('skips close() entirely when the server is not listening yet', async () => {
    // SIGTERM during the startup window (before app.listen finishes binding
    // the socket) must not be treated as a failed shutdown.
    Object.defineProperty(server, 'listening', { value: false, configurable: true });
    const closeSpy = jest.spyOn(server, 'close');
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('announces a forced exit five seconds ahead', () => {
    jest.useFakeTimers();
    const exiting = createExitSignal();
    jest.advanceTimersByTime(120_000);
    expect(exiting.aborted).toBe(false);
    jest.spyOn(server, 'close').mockImplementation(() => server);
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    jest.advanceTimersByTime(54_999);
    expect(exiting.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(exiting.aborted).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('is idempotent — a second signal does not trigger another shutdown', async () => {
    const closeSpy = jest.spyOn(server, 'close');
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    triggerSignal('SIGTERM');
    await flush();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('exposes shutdown state before pre-drain work begins', async () => {
    let observedDuringPreDrain = false;
    jest.spyOn(server, 'close').mockImplementation(() => server);
    registerShutdownTask(
      'observe-shutdown',
      () => {
        observedDuringPreDrain = isShutdownInProgress();
      },
      { phase: 'pre-drain' },
    );
    setupGracefulShutdown(server);

    expect(isShutdownInProgress()).toBe(false);
    triggerSignal('SIGTERM');
    await flush();

    expect(observedDuringPreDrain).toBe(true);
    expect(isShutdownInProgress()).toBe(true);
  });

  it('force-exits with code 1 if shutdown exceeds the timeout', () => {
    jest.useFakeTimers();
    jest.spyOn(server, 'close').mockImplementation(() => server);
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    jest.advanceTimersByTime(60_000);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs registered tasks after server.close and before exit', async () => {
    const calls: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      calls.push('server.close');
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    registerShutdownTask('task-a', () => {
      calls.push('task-a');
    });
    registerShutdownTask('task-b', () => {
      calls.push('task-b');
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(calls).toEqual(['server.close', 'task-a', 'task-b']);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('runs pre-drain tasks while server.close is pending, then post-drain tasks', async () => {
    const calls: string[] = [];
    let finishClose: (() => void) | undefined;
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      calls.push('server.close');
      finishClose = () => cb?.();
      return server;
    });
    registerShutdownTask(
      'release-held-close',
      () => {
        calls.push('pre-drain');
        finishClose?.();
      },
      { phase: 'pre-drain' },
    );
    registerShutdownTask('post-drain', () => {
      calls.push('post-drain');
    });

    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();

    expect(calls).toEqual(['server.close', 'pre-drain', 'post-drain']);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('runs tasks in registration order', async () => {
    const order: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    ['first', 'second', 'third'].forEach((name) => {
      registerShutdownTask(name, () => {
        order.push(name);
      });
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('runs higher-priority cleanup before telemetry while preserving ties', async () => {
    const order: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    registerShutdownTask('default-first', () => {
      order.push('default-first');
    });
    registerShutdownTask(
      'telemetry',
      () => {
        order.push('telemetry');
      },
      { priority: -100 },
    );
    registerShutdownTask(
      'generation streams',
      () => {
        order.push('generation streams');
      },
      {
        priority: 100,
      },
    );
    registerShutdownTask('default-second', () => {
      order.push('default-second');
    });

    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();

    expect(order).toEqual(['generation streams', 'default-first', 'default-second', 'telemetry']);
  });

  it('continues subsequent tasks and exits nonzero if one task throws', async () => {
    const calls: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    registerShutdownTask('ok-before', () => {
      calls.push('ok-before');
    });
    registerShutdownTask('throws', () => {
      calls.push('throws');
      throw new Error('boom');
    });
    registerShutdownTask('ok-after', () => {
      calls.push('ok-after');
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(calls).toEqual(['ok-before', 'throws', 'ok-after']);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('awaits async tasks before exiting', async () => {
    const calls: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    registerShutdownTask('async-task', async () => {
      await new Promise((resolve) => setImmediate(resolve));
      calls.push('async-done');
    });
    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    await flush();
    expect(calls).toEqual(['async-done']);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
  it('disarms the force-exit timer when shutdown state is reset', async () => {
    jest.useFakeTimers();
    try {
      // A drain that never settles: the server close callback is never invoked,
      // so `shutdown` stays awaiting and never reaches its own `clearTimeout`.
      jest.spyOn(server, 'close').mockImplementation(() => server);
      setupGracefulShutdown(server);
      triggerSignal('SIGTERM');
      await Promise.resolve();

      // The safety net is armed and would exit the process on its own.
      __resetShutdownStateForTests();
      jest.advanceTimersByTime(120_000);

      // Without the reset clearing it, this timer fires long after the suite
      // that armed it has finished, killing the run with code 1.
      expect(exitSpy).not.toHaveBeenCalledWith(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps a later shutdown's safety net when an earlier drain settles late", async () => {
    // `setImmediate` stays real so the first shutdown's continuation can actually
    // reach its `finally`; only the force-exit timer is faked.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      let releaseFirstClose: (() => void) | undefined;
      jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
        if (cb) {
          releaseFirstClose = () => cb();
        }
        return server;
      });
      setupGracefulShutdown(server);
      triggerSignal('SIGTERM');
      await flush();

      // A second shutdown arms its own net after the first is reset away.
      __resetShutdownStateForTests();
      const secondServer = http.createServer();
      Object.defineProperty(secondServer, 'listening', { value: true, configurable: true });
      jest.spyOn(secondServer, 'close').mockImplementation(() => secondServer);
      setupGracefulShutdown(secondServer);
      triggerSignal('SIGTERM');
      await flush();

      // The first drain settles only now; its `finally` must not disarm the second.
      releaseFirstClose?.();
      await flush();
      await flush();
      await flush();

      jest.advanceTimersByTime(120_000);
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs pre-drain, server close, and post-drain via runGracefulShutdown without exiting and deduplicates concurrent calls', async () => {
    const order: string[] = [];
    let releasePreDrain!: () => void;
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      order.push('close-start');
      setImmediate(() => {
        order.push('close-done');
        cb?.();
      });
      return server;
    });
    registerShutdownTask(
      'pre',
      async () => {
        order.push('pre-start');
        await new Promise<void>((resolve) => {
          releasePreDrain = resolve;
        });
        order.push('pre-done');
      },
      { phase: 'pre-drain' },
    );
    registerShutdownTask('post', () => {
      order.push('post');
    });

    const first = runGracefulShutdown(server);
    const second = runGracefulShutdown(server);
    expect(isShutdownInProgress()).toBe(true);
    expect(getShutdownSignal().aborted).toBe(true);

    await flush();
    releasePreDrain();

    await expect(Promise.all([first, second])).resolves.toEqual([0, 0]);
    expect(order).toEqual(['close-start', 'pre-start', 'close-done', 'pre-done', 'post']);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('runs startup cleanup callbacks concurrently and absorbs synchronous throws and rejections', async () => {
    const events: string[] = [];
    let releaseAsync!: () => void;
    const asyncStarted = new Promise<void>((resolve) => {
      events.push('setup');
      releaseAsync = resolve;
    });

    let settled = false;
    const cleanup = runStartupCleanup([
      () => {
        events.push('sync-throw');
        throw new Error('sync boom');
      },
      async () => {
        events.push('async-reject');
        throw new Error('async boom');
      },
      async () => {
        events.push('async-start');
        await asyncStarted;
        events.push('async-done');
      },
    ]).then(() => {
      settled = true;
    });

    await flush();
    expect(events).toEqual(['setup', 'sync-throw', 'async-reject', 'async-start']);
    expect(settled).toBe(false);

    releaseAsync();
    await cleanup;
    expect(settled).toBe(true);
    expect(events).toEqual(['setup', 'sync-throw', 'async-reject', 'async-start', 'async-done']);
  });

  it('installs signal handlers once across repeated setupGracefulShutdown calls and binds the server', async () => {
    const closeSpy = jest
      .spyOn(server, 'close')
      .mockImplementation((cb?: (err?: Error) => void) => {
        if (cb) {
          setImmediate(() => cb());
        }
        return server;
      });
    setupGracefulShutdown();
    setupGracefulShutdown(server);
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP'] as NodeJS.Signals[]) {
      expect(process.listenerCount(signal)).toBe(1);
    }
    triggerSignal('SIGTERM');
    await flush();
    await flush();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('runs registered tasks and unregistered fallbacks once in runFailureShutdown and bounds hangs', async () => {
    const events: string[] = [];
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      events.push('server.close');
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    const registeredFallback = jest.fn(async () => {
      events.push('registered-fallback');
    });
    const unregisteredFallback = jest.fn(async () => {
      events.push('unregistered-fallback');
    });
    registerShutdownTask('failing-task', () => {
      events.push('failing-task');
      throw new Error('cleanup error');
    });
    registerShutdownTask('registered-fallback', registeredFallback, { priority: -100 });

    await runFailureShutdown({
      server,
      fallbackCleanup: [registeredFallback, unregisteredFallback],
    });

    expect(events).toContain('server.close');
    expect(events).toContain('failing-task');
    expect(events).toContain('registered-fallback');
    expect(events).toContain('unregistered-fallback');
    expect(registeredFallback).toHaveBeenCalledTimes(1);
    expect(unregisteredFallback).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('resolves runFailureShutdown when cleanup exceeds timeoutMs', async () => {
    jest.useFakeTimers();
    jest.spyOn(server, 'close').mockImplementation(() => server);
    registerShutdownTask('hung-task', () => new Promise<void>(() => {}));

    let finished = false;
    const promise = runFailureShutdown({ server, timeoutMs: 250 }).then(() => {
      finished = true;
    });

    await Promise.resolve();
    expect(finished).toBe(false);
    jest.advanceTimersByTime(250);
    await promise;
    expect(finished).toBe(true);
  });

  it('preserves non-zero exit when startup failure overlaps an in-flight signal shutdown', async () => {
    let releaseTask!: () => void;
    jest.spyOn(server, 'close').mockImplementation((cb?: (err?: Error) => void) => {
      if (cb) {
        setImmediate(() => cb());
      }
      return server;
    });
    registerShutdownTask(
      'slow-task',
      () =>
        new Promise<void>((resolve) => {
          releaseTask = resolve;
        }),
    );

    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();
    await flush();

    const failureShutdown = runFailureShutdown({ server });
    releaseTask();
    await failureShutdown;
    await flush();
    await flush();

    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('halts startup and closes a late-listening server once shutdown begins', async () => {
    await expect(continueStartup()).resolves.toBeUndefined();

    Object.defineProperty(server, 'listening', { value: false, configurable: true });
    const closeSpy = jest
      .spyOn(server, 'close')
      .mockImplementation((cb?: (err?: Error) => void) => {
        if (cb) {
          setImmediate(() => cb());
        }
        return server;
      });
    let releaseTask!: () => void;
    registerShutdownTask(
      'hold-shutdown',
      () =>
        new Promise<void>((resolve) => {
          releaseTask = resolve;
        }),
    );

    setupGracefulShutdown(server);
    triggerSignal('SIGTERM');
    await flush();

    let advanced = false;
    void continueStartup().then(() => {
      advanced = true;
    });
    Object.defineProperty(server, 'listening', { value: true, configurable: true });
    void continueStartup(server).then(() => {
      advanced = true;
    });
    void continueStartup(server);
    await flush();

    expect(advanced).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    releaseTask();
    await flush();
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
