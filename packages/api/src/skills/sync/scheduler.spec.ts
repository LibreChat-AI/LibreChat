import { logger } from '@librechat/data-schemas';
import type { SkillSyncConfig } from 'librechat-data-provider';
import type { GitHubSkillSyncRunner } from './github';
import {
  runGracefulShutdown,
  registerShutdownTask,
  __resetShutdownStateForTests,
} from '~/app/shutdown';
import { SKILL_SYNC_MAX_TIMER_INTERVAL_MINUTES, startGitHubSkillSyncScheduler } from './scheduler';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const source = {
  id: 'librechat-skills',
  owner: 'LibreChat',
  repo: 'skills',
  ref: 'main',
  paths: ['skills'],
  credentialKey: 'github-skills-prod',
};

function config(intervalMinutes: number, enabled = true, runOnStartup = false): SkillSyncConfig {
  return {
    github: {
      enabled,
      intervalMinutes,
      runOnStartup,
      sources: [source],
    },
  };
}

function runner(
  runOnceImpl: () => Promise<unknown> = async () => ({ status: 'completed', sources: [] }),
): GitHubSkillSyncRunner {
  return {
    getStatus: jest.fn(),
    runOnce: jest.fn(runOnceImpl),
  } as unknown as GitHubSkillSyncRunner;
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('startGitHubSkillSyncScheduler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(logger, 'info').mockImplementation(() => logger);
    jest.spyOn(logger, 'error').mockImplementation(() => logger);
    __resetShutdownStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    __resetShutdownStateForTests();
  });

  it('clamps oversized intervals before scheduling a timer', async () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const scheduler = startGitHubSkillSyncScheduler({
      getConfig: () => config(Number.MAX_SAFE_INTEGER),
      runner: runner(),
    });

    await flushPromises();

    expect(setTimeoutSpy).toHaveBeenLastCalledWith(
      expect.any(Function),
      SKILL_SYNC_MAX_TIMER_INTERVAL_MINUTES * 60 * 1000,
    );
    await scheduler.stop();
  });

  it('uses fresh config when scheduling the next run', async () => {
    let intervalMinutes = 5;
    const skillRunner = runner();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const scheduler = startGitHubSkillSyncScheduler({
      getConfig: () => config(intervalMinutes),
      runner: skillRunner,
    });
    await flushPromises();

    intervalMinutes = 10;
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flushPromises();

    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 10 * 60 * 1000);
    await scheduler.stop();
  });

  it('does not start runOnce or arm a timer when stopped during startup config lookup', async () => {
    const configGate = deferred<SkillSyncConfig | undefined>();
    const skillRunner = runner();
    const scheduler = startGitHubSkillSyncScheduler({
      getConfig: () => configGate.promise,
      runner: skillRunner,
    });

    let stopped = false;
    const stopPromise = scheduler.stop().then(() => {
      stopped = true;
    });

    await flushPromises();
    expect(stopped).toBe(false);

    configGate.resolve(config(5, true, true));
    await stopPromise;

    expect(stopped).toBe(true);
    expect(skillRunner.runOnce).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('awaits an in-flight startup runOnce across concurrent stop calls without scheduling next tick', async () => {
    const runGate = deferred<unknown>();
    const skillRunner = runner(() => runGate.promise);
    const scheduler = startGitHubSkillSyncScheduler({
      getConfig: () => config(5, true, true),
      runner: skillRunner,
    });

    await flushPromises();
    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);

    let firstDone = false;
    let secondDone = false;
    const first = scheduler.stop().then(() => {
      firstDone = true;
    });
    const second = scheduler.stop().then(() => {
      secondDone = true;
    });

    await flushPromises();
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    runGate.resolve({ status: 'completed', sources: [] });
    await Promise.all([first, second]);

    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    await scheduler.stop();
  });

  it('awaits an in-flight scheduled tick, skips post-run config lookup, and handles post-run lookup stop cleanly', async () => {
    const runGate = deferred<unknown>();
    const getConfig = jest.fn(() => config(5, true, false));
    const skillRunner = runner(() => runGate.promise);

    const scheduler = startGitHubSkillSyncScheduler({
      getConfig,
      runner: skillRunner,
    });
    await flushPromises();
    expect(getConfig).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flushPromises();
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopPromise = scheduler.stop().then(() => {
      stopped = true;
    });
    await flushPromises();
    expect(stopped).toBe(false);

    runGate.reject(new Error('github down'));
    await stopPromise;

    expect(stopped).toBe(true);
    // Post-run getConfig is skipped once stop() was called during runOnce().
    expect(getConfig).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    // Stopping during the post-run getConfig() awaits that lookup and suppresses rescheduling.
    const postRunConfigGate = deferred<SkillSyncConfig | undefined>();
    const getConfig2 = jest
      .fn<Promise<SkillSyncConfig | undefined>, []>()
      .mockResolvedValueOnce(config(5, true, false))
      .mockResolvedValueOnce(config(5, true, false))
      .mockReturnValueOnce(postRunConfigGate.promise);
    const scheduler2 = startGitHubSkillSyncScheduler({
      getConfig: getConfig2,
      runner: runner(),
    });
    await flushPromises();

    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flushPromises();
    expect(getConfig2).toHaveBeenCalledTimes(3);

    let stopped2 = false;
    const stop2 = scheduler2.stop().then(() => {
      stopped2 = true;
    });
    await flushPromises();
    expect(stopped2).toBe(false);

    postRunConfigGate.reject(new Error('config store closing'));
    await stop2;
    expect(stopped2).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('refuses starting when isShuttingDown is already true', async () => {
    const getConfig = jest.fn(() => config(5, true, true));
    const skillRunner = runner();
    const registerShutdown = jest.fn();

    const scheduler = startGitHubSkillSyncScheduler({
      getConfig,
      runner: skillRunner,
      isShuttingDown: () => true,
      registerShutdown,
    });

    await flushPromises();
    expect(getConfig).not.toHaveBeenCalled();
    expect(skillRunner.runOnce).not.toHaveBeenCalled();
    expect(registerShutdown).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    await expect(scheduler.stop()).resolves.toBeUndefined();
  });

  it('holds graceful shutdown in pre-drain until in-flight sync finishes before post-drain teardown', async () => {
    const runGate = deferred<unknown>();
    const events: string[] = [];
    const skillRunner = runner(() =>
      runGate.promise.then((val) => {
        events.push('sync:done');
        return val;
      }),
    );

    startGitHubSkillSyncScheduler({
      getConfig: () => config(5, true, false),
      runner: skillRunner,
    });
    await flushPromises();

    registerShutdownTask('post-drain db close', () => {
      events.push('post-drain:db-close');
    });

    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    await flushPromises();
    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);

    const shutdownPromise = runGracefulShutdown();
    await flushPromises();
    expect(events).toEqual([]);

    runGate.resolve({ status: 'completed', sources: [] });
    const exitCode = await shutdownPromise;

    expect(exitCode).toBe(0);
    expect(events).toEqual(['sync:done', 'post-drain:db-close']);
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(skillRunner.runOnce).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
