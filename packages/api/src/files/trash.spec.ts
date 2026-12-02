import express from 'express';
import request from 'supertest';
import { FileSources } from 'librechat-data-provider';
import { encodeFileCursor, getTenantId, runAsSystem } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import { createTrashHandlers, startTrashPurge } from './trash';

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
  expect(deps.retryTrashedFile).toHaveBeenCalledWith(file);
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
    const timer = startTrashPurge(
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
      clearInterval(timer);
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
    cursorFormat: 'opaque',
  });

  // Unnegotiated first-page Trash request preserves legacy cursor emission
  await request(app).get('/trash').expect(200);
  expect(deps.listTrashedFiles).toHaveBeenLastCalledWith({
    userId: 'alice',
    tenantId: 'tenant',
    limit: 100,
    includeTotal: true,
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
