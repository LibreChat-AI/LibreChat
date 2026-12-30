import express from 'express';
import request from 'supertest';
import { FileSources } from 'librechat-data-provider';
import { encodeFileCursor, getTenantId, runAsSystem } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { createTrashHandlers, startFileSweeps, startTrashPurge } from './trash';

function setup(
  user?: { id: string; tenantId: string },
  fileTrashBatchSize = 100,
  fileTrashWriteConcurrency?: number,
  fileSearchMaxLength?: number,
) {
  const deps = {
    trashFile: jest.fn().mockResolvedValue(true),
    restoreFile: jest.fn().mockResolvedValue(true),
    listTrashedFiles: jest.fn().mockResolvedValue({ files: [], nextCursor: null }),
    claimTrashedFile: jest.fn(),
    retryTrashedFile: jest.fn(),
    processDeleteRequest: jest.fn(),
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, {
      user,
      config: {
        fileTrashRetentionDays: 5,
        fileTrashBatchSize,
        fileTrashWriteConcurrency,
        fileSearchMaxLength,
      },
    });
    next();
  });
  const handlers = createTrashHandlers(deps);
  app.get('/trash', handlers.list);
  app.post('/trash', handlers.trash);
  app.post('/trash/:fileId', handlers.trash);
  app.post('/trash/:fileId/restore', handlers.restore);
  app.delete('/trash/:fileId', handlers.purge);
  return { app, deps };
}

it('requires authentication before listing, changing, restoring or purging files', async () => {
  const { app, deps } = setup();
  await request(app).get('/trash').expect(401);
  await request(app).post('/trash/report').expect(401);
  await request(app).post('/trash/report/restore').expect(401);
  await request(app).delete('/trash/report').expect(401);
  for (const method of Object.values(deps)) expect(method).not.toHaveBeenCalled();
});

it('uses the authenticated tenant and owner and honors the configured retention', async () => {
  const { app, deps } = setup({ id: 'alice', tenantId: 'tenant' });
  await request(app).post('/trash/report').send({ userId: 'bob' }).expect(204);
  const [target, now, deadline] = deps.trashFile.mock.calls[0];
  expect(target).toEqual({ fileId: 'report', userId: 'alice', tenantId: 'tenant' });
  expect(deadline.getTime() - now.getTime()).toBe(5 * 86400000);
  deps.restoreFile.mockResolvedValue(false);
  await request(app).post('/trash/report/restore').expect(404);
  await request(app).delete('/trash/report').expect(404);
  expect(deps.processDeleteRequest).not.toHaveBeenCalled();
});

it('keeps failed provider deletes retryable and returns success only after confirmed deletion', async () => {
  const { app, deps } = setup({ id: 'alice', tenantId: 'tenant' });
  const file = {
    file_id: 'report',
    user: 'alice',
    source: 'local',
    tenantId: 'tenant',
    purgeStartedAt: new Date(),
  };
  deps.claimTrashedFile.mockResolvedValue(file);
  deps.processDeleteRequest.mockResolvedValueOnce({
    deletedFileIds: [],
    failedFileIds: ['report'],
  });
  await request(app).delete('/trash/report').expect(503);
  expect(deps.retryTrashedFile).toHaveBeenCalledWith(file, false, null);
  deps.processDeleteRequest.mockResolvedValueOnce({
    deletedFileIds: ['report'],
    failedFileIds: [],
  });
  await request(app).delete('/trash/report').expect(204);
  expect(deps.retryTrashedFile).toHaveBeenCalledTimes(1);
});

it.each([undefined, 3])(
  'runs the startup and scheduled sweeps for interval %p and respects tenant scope',
  async (hours) => {
    jest.useFakeTimers();
    const records = Object.values(FileSources).map((source) => ({
      file_id: source,
      source,
      user: 'owner',
      tenantId: 'tenant-' + source,
      purgeStartedAt: new Date(),
    }));
    const deps = {
      claimTrashedFile: jest.fn(async () => records.shift() ?? null),
      retryTrashedFile: jest.fn(),
      processDeleteRequest: jest.fn(async ({ files: [file] }) => {
        expect(getTenantId()).toBe(file.tenantId);
        return { deletedFileIds: [file.file_id], failedFileIds: [] };
      }),
      runAsSystem,
    };
    const handle = startTrashPurge(
      hours ? { appConfig: { fileTrashPurgeIntervalHours: hours } as AppConfig } : {},
      deps,
    );
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(deps.claimTrashedFile).toHaveBeenCalledTimes(Object.values(FileSources).length + 1);
      await jest.advanceTimersByTimeAsync((hours ?? 24) * 3_600_000 - 1);
      expect(deps.claimTrashedFile).toHaveBeenCalledTimes(Object.values(FileSources).length + 1);
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.claimTrashedFile).toHaveBeenCalledTimes(Object.values(FileSources).length + 2);
      expect(deps.processDeleteRequest).toHaveBeenCalledTimes(Object.values(FileSources).length);
      expect(deps.retryTrashedFile).not.toHaveBeenCalled();
    } finally {
      await handle.stop();
      jest.useRealTimers();
    }
  },
);

it('returns per-file results for a mixed batch and scopes every write to the signed-in owner', async () => {
  const { app, deps } = setup({ id: 'owner', tenantId: 'tenant' });
  deps.trashFile.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await request(app)
    .post('/trash')
    .send({ fileIds: ['one', 'other', 'one'] })
    .expect(200, { changed: ['one'], failed: ['other'] });
  expect(deps.trashFile).toHaveBeenCalledTimes(2);
  for (const [target] of deps.trashFile.mock.calls)
    expect(target).toMatchObject({ userId: 'owner', tenantId: 'tenant' });
  await request(app)
    .post('/trash')
    .send({ fileIds: ['one', null] })
    .expect(400);
  expect(deps.trashFile).toHaveBeenCalledTimes(2);
});

it.each([undefined, 2])(
  'limits concurrent writes to the configured value %p and preserves request order',
  async (limit) => {
    const { app, deps } = setup({ id: 'alice', tenantId: 'tenant' }, 100, limit);
    const ids = Array.from({ length: 12 }, (_, index) => String(index));
    let active = 0;
    let peak = 0;
    deps.trashFile.mockImplementation(async ({ fileId }) => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return Number(fileId) % 2 === 0;
    });
    const response = await request(app).post('/trash').send({ fileIds: ids }).expect(200);
    expect(peak).toBe(limit ?? 4);
    expect(response.body).toEqual({
      changed: ids.filter((_, i) => i % 2 === 0),
      failed: ids.filter((_, i) => i % 2 === 1),
    });
  },
);

it('returns the configured batch limit before performing any write', async () => {
  const { app, deps } = setup({ id: 'alice', tenantId: 'tenant' }, 1);
  await request(app)
    .post('/trash')
    .send({ fileIds: ['a', 'b'] })
    .expect(413, { maxFiles: 1 });
  expect(deps.trashFile).not.toHaveBeenCalled();
});

it('rejects malformed cursors before querying and accepts opaque and legacy cursors', async () => {
  const { app, deps } = setup({ id: 'alice', tenantId: 'tenant' });
  await request(app).get('/trash?cursor=bad').expect(400);
  await request(app).get('/trash?sortOrder=invalid').expect(400);
  await request(app).get('/trash?limit=0').expect(400);
  expect(deps.listTrashedFiles).not.toHaveBeenCalled();

  const id = '0123456789abcdef01234567';
  const opaque = encodeFileCursor({
    sortBy: 'trashedAt',
    sortOrder: 'desc',
    value: new Date(1000),
    id,
  });
  await request(app)
    .get('/trash')
    .query({ cursor: opaque, search: 'notes', limit: '25' })
    .expect(200);
  expect(deps.listTrashedFiles).toHaveBeenCalledWith({
    userId: 'alice',
    tenantId: 'tenant',
    limit: 25,
    includeTotal: true,
    retentionDays: 5,
    cursorFormat: 'opaque',
    search: 'notes',
    cursor: opaque,
  });

  // Unnegotiated legacy cursor requests keep emitting legacy cursors for rolling-deployment safety
  await request(app)
    .get('/trash')
    .query({ cursor: '1000.' + id })
    .expect(200);
  expect(deps.listTrashedFiles).toHaveBeenLastCalledWith({
    userId: 'alice',
    tenantId: 'tenant',
    limit: 100,
    includeTotal: true,
    retentionDays: 5,
    cursorFormat: 'legacy',
    cursor: '1000.' + id,
  });

  // Explicit paged=true negotiates opaque cursors on first page
  await request(app).get('/trash?paged=true').expect(200);
  expect(deps.listTrashedFiles).toHaveBeenLastCalledWith({
    userId: 'alice',
    tenantId: 'tenant',
    limit: 100,
    includeTotal: true,
    retentionDays: 5,
    cursorFormat: 'opaque',
  });

  // Unnegotiated first-page Trash request preserves legacy cursor emission
  await request(app).get('/trash').expect(200);
  expect(deps.listTrashedFiles).toHaveBeenLastCalledWith({
    userId: 'alice',
    tenantId: 'tenant',
    limit: 100,
    includeTotal: true,
    retentionDays: 5,
    cursorFormat: 'legacy',
  });

  const configured = setup({ id: 'alice', tenantId: 'tenant' }, 100, undefined, 600);
  await request(configured.app)
    .get('/trash')
    .query({ search: 'x'.repeat(550) })
    .expect(200);
  await request(configured.app)
    .get('/trash')
    .query({ search: 'x'.repeat(601) })
    .expect(400);
});

describe('trash purge and composite file sweep shutdown lifecycle', () => {
  afterEach(() => {
    delete process.env.FILE_RETENTION_SWEEP_INTERVAL_MS;
    jest.useRealTimers();
  });

  it('awaits the in-flight claimed file on stop, stops claiming further files, and prevents later ticks', async () => {
    jest.useFakeTimers();
    const records = [
      { file_id: 'first', source: FileSources.local, user: 'owner', purgeStartedAt: new Date() },
      { file_id: 'second', source: FileSources.local, user: 'owner', purgeStartedAt: new Date() },
    ];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const onFirstStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const deps = {
      claimTrashedFile: jest.fn(async () => records.shift() ?? null),
      retryTrashedFile: jest.fn(),
      processDeleteRequest: jest.fn(
        ({ files: [file] }) =>
          new Promise<{ deletedFileIds: string[]; failedFileIds: string[] }>((resolve) => {
            releaseFirst = () => resolve({ deletedFileIds: [file.file_id], failedFileIds: [] });
            firstStarted();
          }),
      ),
      runAsSystem,
    };

    const handle = startTrashPurge(
      { appConfig: { fileTrashPurgeIntervalHours: 1 } as AppConfig },
      deps,
    );
    await onFirstStarted;

    let stopSettled = false;
    const stop1 = handle.stop().then(() => {
      stopSettled = true;
    });
    const stop2 = handle.stop();
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseFirst();
    await Promise.all([stop1, stop2]);
    expect(stopSettled).toBe(true);
    // The second trashed file was never claimed after stop began.
    expect(deps.claimTrashedFile).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(deps.claimTrashedFile).toHaveBeenCalledTimes(1);
  });

  it('startFileSweeps stops and drains both trash purge and expired file sweep, even when expired sweep is disabled', async () => {
    jest.useFakeTimers();
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '1000';
    let releaseTrash!: () => void;
    let trashStarted!: () => void;
    const onTrashStarted = new Promise<void>((resolve) => {
      trashStarted = resolve;
    });
    let releaseExpired!: () => void;
    let expiredStarted!: () => void;
    const onExpiredStarted = new Promise<void>((resolve) => {
      expiredStarted = resolve;
    });

    const handle = startFileSweeps(
      { appConfig: { fileTrashPurgeIntervalHours: 1 } as AppConfig },
      {
        claimTrashedFile: jest
          .fn()
          .mockResolvedValueOnce({
            file_id: 'trashed-1',
            source: FileSources.local,
            user: 'owner',
            purgeStartedAt: new Date(),
          })
          .mockResolvedValue(null),
        retryTrashedFile: jest.fn(),
        processDeleteRequest: jest.fn(
          () =>
            new Promise((resolve) => {
              releaseTrash = () => resolve({ deletedFileIds: ['trashed-1'], failedFileIds: [] });
              trashStarted();
            }),
        ),
        sweepExpiredFiles: jest.fn(
          () =>
            new Promise((resolve) => {
              releaseExpired = () => resolve({ scanned: 1, deleted: 1, failed: 0 });
              expiredStarted();
            }),
        ),
        runAsSystem,
        isLeader: jest.fn().mockResolvedValue(true),
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    );

    await Promise.all([onTrashStarted, onExpiredStarted]);

    let stopSettled = false;
    const stopPromise = handle.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseExpired();
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
    // Must still wait for trash purge to finish even after expired sweep drained.
    expect(stopSettled).toBe(false);

    releaseTrash();
    await stopPromise;
    expect(stopSettled).toBe(true);

    // Even when expired sweep is disabled, startFileSweeps still drains trash purge.
    process.env.FILE_RETENTION_SWEEP_INTERVAL_MS = '0';
    let releaseTrashOnly!: () => void;
    let trashOnlyStarted!: () => void;
    const onTrashOnlyStarted = new Promise<void>((resolve) => {
      trashOnlyStarted = resolve;
    });
    const disabledExpiredHandle = startFileSweeps(
      { appConfig: { fileTrashPurgeIntervalHours: 1 } as AppConfig },
      {
        claimTrashedFile: jest
          .fn()
          .mockResolvedValueOnce({
            file_id: 'trashed-2',
            source: FileSources.local,
            user: 'owner',
            purgeStartedAt: new Date(),
          })
          .mockResolvedValue(null),
        retryTrashedFile: jest.fn(),
        processDeleteRequest: jest.fn(
          () =>
            new Promise((resolve) => {
              releaseTrashOnly = () =>
                resolve({ deletedFileIds: ['trashed-2'], failedFileIds: [] });
              trashOnlyStarted();
            }),
        ),
        sweepExpiredFiles: jest.fn(),
        runAsSystem,
        isLeader: jest.fn().mockResolvedValue(true),
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    );
    await onTrashOnlyStarted;
    let disabledStopSettled = false;
    const disabledStop = disabledExpiredHandle.stop().then(() => {
      disabledStopSettled = true;
    });
    await Promise.resolve();
    expect(disabledStopSettled).toBe(false);
    releaseTrashOnly();
    await disabledStop;
    expect(disabledStopSettled).toBe(true);
  });

  it('refuses to start trash purge once graceful shutdown has begun', async () => {
    jest.useFakeTimers();
    const claimTrashedFile = jest.fn();
    const handle = startTrashPurge(
      { appConfig: { fileTrashPurgeIntervalHours: 1 } as AppConfig },
      {
        claimTrashedFile,
        retryTrashedFile: jest.fn(),
        processDeleteRequest: jest.fn(),
        runAsSystem,
        isShuttingDown: () => true,
      },
    );
    await jest.advanceTimersByTimeAsync(2 * 3_600_000);
    await handle.stop();
    expect(claimTrashedFile).not.toHaveBeenCalled();
  });

  it('starts both sweeps without logging a waiting line when getCleanupGraceSummary times out', async () => {
    const claimTrashedFile = jest.fn().mockResolvedValue(null);
    const sweepExpiredFiles = jest.fn().mockResolvedValue({ scanned: 0, deleted: 0, failed: 0 });
    const sweepLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const handle = startFileSweeps(
      { appConfig: { fileTrashPurgeIntervalHours: 1 } as AppConfig },
      {
        claimTrashedFile,
        retryTrashedFile: jest.fn(),
        processDeleteRequest: jest.fn(),
        sweepExpiredFiles,
        getCleanupGraceSummary: jest
          .fn()
          .mockRejectedValue(new Error('operation exceeded time limit')),
        runAsSystem,
        isLeader: jest.fn().mockResolvedValue(true),
        logger: sweepLogger,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    await handle.stop();
    expect(sweepLogger.warn).not.toHaveBeenCalled();
    expect(sweepLogger.error).toHaveBeenCalledWith(
      '[files/cleanup] Could not check waiting grace files:',
      expect.any(Error),
    );
    expect(claimTrashedFile).toHaveBeenCalledTimes(1);
    expect(sweepExpiredFiles).toHaveBeenCalledTimes(1);
  });
});

it('says which files an upload still holds, but only when moving to Trash', async () => {
  const { app, deps } = setup({ id: 'owner', tenantId: 'tenant' });
  const getClaimedFiles = jest.fn(async () => [
    { file_id: 'held', storageOperations: { provisioning: ['old'] } },
  ]);
  Object.assign(deps, { getClaimedFiles });
  deps.trashFile.mockResolvedValue(false);
  await request(app)
    .post('/trash')
    .send({ fileIds: ['held', 'gone'] })
    .expect(200, { changed: [], failed: ['held', 'gone'], lockedFiles: [{ file_id: 'held' }] });
  expect(getClaimedFiles.mock.calls).toEqual([
    [{ userId: 'owner', tenantId: 'tenant', fileIds: ['held', 'gone'] }],
  ]);
});
