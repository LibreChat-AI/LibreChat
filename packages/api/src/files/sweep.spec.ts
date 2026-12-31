import { EModelEndpoint, FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import {
  sweepExpiredFiles,
  startExpiredFileSweep,
  createClusteredFileSweep,
  getExpiredFileRetryDelay,
  createOwnerConfigResolver,
  getFileRetentionMaxAttempts,
  getFileRetentionSweepInterval,
  createExpiredFileSweepRequest,
} from './sweep';

describe('expired file sweep helpers', () => {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  let deferExpiredFile: jest.Mock;
  let incrementFileDeletionAttempts: jest.Mock;
  let attemptCount: number;

  beforeEach(() => {
    jest.clearAllMocks();
    attemptCount = 0;
    incrementFileDeletionAttempts = jest.fn().mockImplementation(() => ++attemptCount);
    deferExpiredFile = jest.fn().mockResolvedValue(undefined);
    delete process.env.FILE_RETENTION_SWEEP_INTERVAL_MS;
    delete process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS;
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.FILE_RETENTION_SWEEP_INTERVAL_MS;
    delete process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS;
  });

  it('loads ordinary Azure config for an expired provider file', async () => {
    const getExpiredFiles = jest.fn().mockResolvedValue([
      {
        file_id: 'expired-provider-file',
        source: FileSources.azure,
        user: { toString: () => 'user-123' },
        tenantId: 'tenant-a',
      },
    ]);
    const processDeleteRequest = jest.fn().mockResolvedValue({
      deletedFileIds: ['expired-provider-file'],
      failedFileIds: [],
    });
    const loadAppConfig = jest.fn().mockResolvedValue({
      endpoints: {
        [EModelEndpoint.azureOpenAI]: { modelNames: ['deployment'] },
      },
    } as AppConfig);

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, loadAppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    expect(getExpiredFiles).toHaveBeenCalledWith(1);
    expect(deferExpiredFile).not.toHaveBeenCalled();
    expect(loadAppConfig).toHaveBeenCalledTimes(1);
    expect(processDeleteRequest).toHaveBeenCalledWith({
      req: expect.objectContaining({
        baseUrl: '/api/files',
        originalUrl: '/api/files',
        config: await loadAppConfig.mock.results[0]?.value,
        user: { id: 'user-123', tenantId: 'tenant-a' },
      }),
      files: [expect.objectContaining({ file_id: 'expired-provider-file' })],
    });
    expect(result).toEqual({ scanned: 1, deleted: 1, failed: 0 });
    expect(
      createExpiredFileSweepRequest({
        file: { file_id: 'expired-provider-file', source: FileSources.azure, tenantId: '' },
        userId: 'user-123',
      }).user.tenantId,
    ).toBe('');
  });

  it('uses the settings of each owner, and none in their place', async () => {
    const appConfig = {} as AppConfig;
    const stored: Record<string, AppConfig> = { a: {} as AppConfig, b: {} as AppConfig };
    const loadAppConfig = jest.fn(async ({ tenantId = '' }) => stored[tenantId]);
    const resolve = createOwnerConfigResolver({ appConfig, loadAppConfig });

    for (const tenantId of ['a', 'b', 'a']) {
      expect(await resolve({ user: 'user-1', tenantId })).toBe(stored[tenantId]);
    }
    expect(loadAppConfig.mock.calls).toEqual([
      [expect.objectContaining({ userId: 'user-1', tenantId: 'a', failClosed: true })],
      [expect.objectContaining({ userId: 'user-1', tenantId: 'b', failClosed: true })],
    ]);
    await expect(resolve({ user: 'user-1', tenantId: 'unknown' })).rejects.toThrow(
      'App configuration could not be loaded',
    );
  });

  it('counts files without owners as failed without deleting them', async () => {
    const getExpiredFiles = jest.fn().mockResolvedValue([{ file_id: 'orphaned-file' }]);
    const processDeleteRequest = jest.fn();

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    expect(processDeleteRequest).not.toHaveBeenCalled();
    expect(deferExpiredFile).toHaveBeenCalledWith('orphaned-file', expect.any(Date));
    expect(logger.warn).toHaveBeenCalledWith(
      '[sweepExpiredFiles] Skipping expired file without user: orphaned-file',
    );
    expect(result).toEqual({ scanned: 1, deleted: 0, failed: 1 });
  });

  it.each([
    ['a rejected delete', { failedFileIds: ['stuck-file'], deletedFileIds: [] }],
    ['a delete that resolves nothing', { failedFileIds: [], deletedFileIds: [] }],
  ])('defers the file after %s', async (_case, outcome) => {
    const getExpiredFiles = jest
      .fn()
      .mockResolvedValue([{ file_id: 'stuck-file', user: 'user-1' }]);
    const processDeleteRequest = jest.fn().mockResolvedValue(outcome);

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    const [fileId, retryAt] = deferExpiredFile.mock.calls[0];
    expect(fileId).toBe('stuck-file');
    /* Backoff comes off the attempt the increment returned, not the count
     * the queried snapshot carried. */
    expect(incrementFileDeletionAttempts).toHaveBeenCalledWith('stuck-file');
    expect(retryAt.getTime() - Date.now()).toBeCloseTo(60 * 60 * 1000, -3);
    expect(result).toEqual({ scanned: 1, deleted: 0, failed: 1 });
  });

  it('defers the file when the delete throws', async () => {
    const getExpiredFiles = jest
      .fn()
      .mockResolvedValue([{ file_id: 'stuck-file', user: 'user-1' }]);
    const processDeleteRequest = jest.fn().mockRejectedValue(new Error('storage unreachable'));

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    expect(deferExpiredFile).toHaveBeenCalledWith('stuck-file', expect.any(Date), {
      refusedAt: null,
    });
    expect(result).toEqual({ scanned: 1, deleted: 0, failed: 1 });
  });

  it('continues the pass when grace eligibility throws on one malformed file', async () => {
    const badFile = {
      file_id: 'bad-file',
      user: 'user-1',
      embedded: true,
      deletionAttempts: 1,
      get metadata() {
        throw new Error('corrupt metadata');
      },
    };
    const goodFile = { file_id: 'good-file', user: 'user-1' };
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValue({ deletedFileIds: ['good-file'], failedFileIds: [] });

    const result = await sweepExpiredFiles(
      { appConfig: { fileConfig: { retainedFileCleanup: true } } as AppConfig, limit: 2 },
      {
        getExpiredFiles: jest.fn().mockResolvedValue([badFile, goodFile]),
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        postponeExpiredFileForGrace: jest.fn().mockResolvedValue(true),
        logger,
      },
    );

    expect(result).toEqual({ scanned: 2, deleted: 1, failed: 1 });
    expect(deferExpiredFile).toHaveBeenCalledWith('bad-file', expect.any(Date));
    expect(processDeleteRequest).toHaveBeenCalledTimes(1);
  });

  it('releases the files a departed permanent holder kept before it selects the expired ones', async () => {
    const order: string[] = [];
    const releaseHeldFiles = jest.fn().mockImplementation(async () => {
      order.push('release');
      return { examined: 3, released: 2 };
    });
    const getExpiredFiles = jest.fn().mockImplementation(async () => {
      order.push('select');
      return [];
    });

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 7 },
      {
        getExpiredFiles,
        processDeleteRequest: jest.fn(),
        incrementFileDeletionAttempts,
        deferExpiredFile,
        releaseHeldFiles,
        logger,
      },
    );

    expect(releaseHeldFiles).toHaveBeenCalledWith(7);
    expect(getExpiredFiles).toHaveBeenCalledWith(7);
    expect(order).toEqual(['release', 'select']);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Released 2 files'));
    expect(result).toEqual({ scanned: 0, deleted: 0, failed: 0 });
  });

  it('keeps deleting expired files when releasing the held ones fails', async () => {
    const failure = new Error('database unreachable');
    const releaseHeldFiles = jest.fn().mockRejectedValue(failure);
    const getExpiredFiles = jest.fn().mockResolvedValue([{ file_id: 'due-file', user: 'user-1' }]);
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValue({ deletedFileIds: ['due-file'], failedFileIds: [] });

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        releaseHeldFiles,
        logger,
      },
    );

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('releasing files kept by a permanent holder'),
      failure,
    );
    expect(processDeleteRequest).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ scanned: 1, deleted: 1, failed: 0 });
  });

  it('reports parking once the file reaches the attempt cap', async () => {
    process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS = '3';
    attemptCount = 2;
    deferExpiredFile.mockRejectedValue(new Error('mongo unreachable'));
    const getExpiredFiles = jest
      .fn()
      .mockResolvedValue([{ file_id: 'stranded-file', user: 'user-1' }]);
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValue({ deletedFileIds: [], failedFileIds: ['stranded-file'] });

    await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    /* The counter is durable once the increment lands, so a deferral that
     * fails afterwards must not swallow the notice. */
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Parking expired file stranded-file after 3 failed deletions'),
    );
  });

  it('reports the cap once, on the attempt that reaches it', async () => {
    process.env.FILE_RETENTION_SWEEP_MAX_ATTEMPTS = '3';
    attemptCount = 2;
    const getExpiredFiles = jest.fn().mockResolvedValue([
      { file_id: 'stranded-file', user: 'user-1' },
      { file_id: 'stranded-file', user: 'user-1' },
    ]);
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValue({ deletedFileIds: [], failedFileIds: ['stranded-file'] });

    await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 2 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    /* Increments returned 3 and 4. Only the one that landed on the cap
     * reports it — another node past the threshold would otherwise repeat
     * the notice once per replica, per file. */
    const parked = logger.error.mock.calls.filter(([message]) =>
      String(message).includes('Parking expired file'),
    );
    expect(parked).toHaveLength(1);
  });

  it('anchors retry deadlines to the start of the sweep', async () => {
    const getExpiredFiles = jest.fn().mockImplementation(async () => {
      /* Deletion I/O pushes wall-clock past the sweep's start. Measuring
       * the deadline from here would land it just after the next scheduled
       * pass, costing the file a whole extra interval. */
      jest.setSystemTime(Date.now() + 30_000);
      return [{ file_id: 'stuck-file', user: 'user-1' }];
    });
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValue({ deletedFileIds: [], failedFileIds: ['stuck-file'] });

    jest.useFakeTimers();
    const sweepStartedAt = Date.now();
    await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 1 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    const [, retryAt] = deferExpiredFile.mock.calls[0];
    expect(retryAt.getTime()).toBe(sweepStartedAt + 60 * 60 * 1000);
  });

  it('keeps sweeping the batch when recording a failure fails', async () => {
    const getExpiredFiles = jest.fn().mockResolvedValue([
      { file_id: 'stuck-file', user: 'user-1' },
      { file_id: 'deletable-file', user: 'user-1' },
    ]);
    const processDeleteRequest = jest
      .fn()
      .mockResolvedValueOnce({ deletedFileIds: [], failedFileIds: ['stuck-file'] })
      .mockResolvedValueOnce({ deletedFileIds: ['deletable-file'], failedFileIds: [] });
    incrementFileDeletionAttempts.mockRejectedValue(new Error('mongo unreachable'));

    const result = await sweepExpiredFiles(
      { appConfig: {} as AppConfig, limit: 2 },
      {
        getExpiredFiles,
        processDeleteRequest,
        incrementFileDeletionAttempts,
        deferExpiredFile,
        logger,
      },
    );

    expect(logger.error).toHaveBeenCalledWith(
      '[sweepExpiredFiles] Error recording failed deletion of expired file stuck-file:',
      expect.any(Error),
    );
    expect(result).toEqual({ scanned: 2, deleted: 1, failed: 1 });
  });

  it('climbs to a daily ladder, then parks, and ignores unusable attempt limits', () => {
    expect(getExpiredFileRetryDelay(1, 10)).toBe(60 * 60 * 1000);
    expect(getExpiredFileRetryDelay(4, 10)).toBe(8 * 60 * 60 * 1000);
    expect(getExpiredFileRetryDelay(9, 10)).toBe(24 * 60 * 60 * 1000);

    /* At the cap the file is parked rather than excluded, so a record
     * reused for different content is delayed at worst, never stranded. */
    expect(getExpiredFileRetryDelay(10, 10)).toBe(30 * 24 * 60 * 60 * 1000);
    expect(getExpiredFileRetryDelay(64, 10)).toBe(30 * 24 * 60 * 60 * 1000);

    /* The base tracks the configured cadence rather than a fixed hour. */
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = String(5 * 60 * 1000);
    expect(getExpiredFileRetryDelay(1, 10)).toBe(5 * 60 * 1000);
    expect(getExpiredFileRetryDelay(3, 10)).toBe(20 * 60 * 1000);

    /* ...but never drops below the floor that protects the budget. */
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '5';
    expect(getExpiredFileRetryDelay(1, 10)).toBe(60 * 1000);
    delete process.env.FILE_RETENTION_SWEEP_INTERVAL_MS;

    expect(getFileRetentionMaxAttempts('0')).toBe(10);
    expect(getFileRetentionMaxAttempts('2.5')).toBe(10);
    expect(getFileRetentionMaxAttempts('   ')).toBe(10);
    expect(getFileRetentionMaxAttempts('25')).toBe(25);
  });

  it('falls back to the default interval for sub-millisecond values', () => {
    expect(getFileRetentionSweepInterval('0.5')).toBe(60 * 60 * 1000);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not start the interval when the sweep is disabled', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '0';
    const sweep = jest.fn();
    const isLeader = jest.fn().mockResolvedValue(true);

    const handle = startExpiredFileSweep(
      { appConfig: {} as AppConfig },
      {
        sweepExpiredFiles: sweep,
        runAsSystem: jest.fn((fn) => fn()),
        isLeader,
        logger,
      },
    );

    await jest.advanceTimersByTimeAsync(5_000);
    await handle.stop();
    expect(isLeader).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      '[sweepExpiredFiles] Disabled by FILE_RETENTION_SWEEP_INTERVAL_MS=0',
    );
  });

  it.each([true, false])('joins local assignment and config in either order: %s', (assignFirst) => {
    const start = jest.fn().mockReturnValue({ stop: jest.fn().mockResolvedValue(undefined) });
    const coordinator = createClusteredFileSweep(false, start);
    const options = { appConfig: {} as AppConfig };
    if (assignFirst) coordinator.assign();
    else coordinator.configure(options);
    expect(start).not.toHaveBeenCalled();
    if (assignFirst) coordinator.configure(options);
    else coordinator.assign();
    coordinator.assign();
    coordinator.configure(options);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(options);
  });

  it('registers distributed candidates without primary assignment', () => {
    const start = jest.fn().mockReturnValue({ stop: jest.fn().mockResolvedValue(undefined) });
    const coordinator = createClusteredFileSweep(true, start);
    expect(start).not.toHaveBeenCalled();
    coordinator.configure({ appConfig: {} as AppConfig });
    coordinator.assign();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('propagates stop to the clustered sweep handle and refuses late start after stop or shutdown', async () => {
    let releaseStop!: () => void;
    const underlyingStop = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = resolve;
        }),
    );
    const start = jest.fn().mockReturnValue({ stop: underlyingStop });
    const coordinator = createClusteredFileSweep(false, start);
    coordinator.configure({ appConfig: {} as AppConfig });
    coordinator.assign();

    let stopSettled = false;
    const stop1 = coordinator.stop().then(() => {
      stopSettled = true;
    });
    const stop2 = coordinator.stop();
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseStop();
    await Promise.all([stop1, stop2]);
    expect(stopSettled).toBe(true);
    expect(underlyingStop).toHaveBeenCalledTimes(1);

    const lateStart = jest.fn();
    const unstarted = createClusteredFileSweep(false, lateStart);
    await unstarted.stop();
    unstarted.configure({ appConfig: {} as AppConfig });
    unstarted.assign();
    expect(lateStart).not.toHaveBeenCalled();

    const shuttingDown = createClusteredFileSweep(true, lateStart, () => true);
    shuttingDown.configure({ appConfig: {} as AppConfig });
    await shuttingDown.stop();
    expect(lateStart).not.toHaveBeenCalled();
  });

  it('does not overlap a slow sweep with the next interval', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    let finish!: () => void;
    const sweep = jest.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const isLeader = jest.fn().mockResolvedValue(true);
    const handle = startExpiredFileSweep(
      {},
      {
        sweepExpiredFiles: sweep,
        isLeader,
        runAsSystem: (fn) => fn(),
        logger,
      },
    );
    await jest.advanceTimersByTimeAsync(3000);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(isLeader).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(2);
    finish();
    await handle.stop();
  });

  it('awaits an in-flight sweep on stop, prevents later ticks, and skips work if stopped during isLeader', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    let finishSweep!: () => void;
    let sweepStarted!: () => void;
    const onSweepStarted = new Promise<void>((resolve) => {
      sweepStarted = resolve;
    });
    const sweep = jest.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSweep = resolve;
          sweepStarted();
        }),
    );
    const handle = startExpiredFileSweep(
      {},
      {
        sweepExpiredFiles: sweep,
        isLeader: jest.fn().mockResolvedValue(true),
        runAsSystem: (fn) => fn(),
        logger,
      },
    );
    await onSweepStarted;

    let stopSettled = false;
    const stop1 = handle.stop().then(() => {
      stopSettled = true;
    });
    const stop2 = handle.stop();
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    finishSweep();
    await Promise.all([stop1, stop2]);
    expect(stopSettled).toBe(true);

    await jest.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(1);

    // Stopping while isLeader() is still pending skips starting the sweep once leadership resolves.
    let resolveLeader!: (leader: boolean) => void;
    const skippedSweep = jest.fn();
    const pendingLeaderHandle = startExpiredFileSweep(
      {},
      {
        sweepExpiredFiles: skippedSweep,
        isLeader: () =>
          new Promise<boolean>((resolve) => {
            resolveLeader = resolve;
          }),
        runAsSystem: (fn) => fn(),
        logger,
      },
    );
    const pendingStop = pendingLeaderHandle.stop();
    resolveLeader(true);
    await pendingStop;
    expect(skippedSweep).not.toHaveBeenCalled();
  });

  it('refuses to start expired file sweep when graceful shutdown is already in progress', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    const sweep = jest.fn();
    const isLeader = jest.fn().mockResolvedValue(true);

    const handle = startExpiredFileSweep(
      {},
      {
        sweepExpiredFiles: sweep,
        isLeader,
        isShuttingDown: () => true,
        runAsSystem: (fn) => fn(),
        logger,
      },
    );
    await jest.advanceTimersByTimeAsync(5000);
    await handle.stop();

    expect(isLeader).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('fails closed on leadership errors and retries on the next interval', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    const sweep = jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 });
    const isLeader = jest
      .fn()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValue(true);
    const handle = startExpiredFileSweep(
      {},
      {
        sweepExpiredFiles: sweep,
        isLeader,
        runAsSystem: (fn) => fn(),
        logger,
      },
    );
    await jest.advanceTimersByTimeAsync(0);
    expect(sweep).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(1);
    await handle.stop();
  });

  it('runs the sweep only on the elected leader and permits follower takeover', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    const sweep = jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 });
    const runAsSystem = jest.fn((fn) => fn());
    const isLeader = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const handle = startExpiredFileSweep(
      { appConfig: {} as AppConfig },
      { sweepExpiredFiles: sweep, runAsSystem, isLeader, logger },
    );
    await jest.advanceTimersByTimeAsync(0);

    expect(isLeader).toHaveBeenCalledTimes(1);
    expect(runAsSystem).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);

    expect(isLeader).toHaveBeenCalledTimes(2);
    expect(runAsSystem).toHaveBeenCalledTimes(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    await handle.stop();
  });
});
