import express from 'express';
import request from 'supertest';
import { encodeFileCursor } from '@librechat/data-schemas';
import { FileContext, FileSources } from 'librechat-data-provider';
import {
  DEFAULT_FILE_LIST_LIMIT,
  handleFileListRequest,
  sendFileList,
  type FileListDependencies,
  type SendFileListDependencies,
} from './list';

const staleFile = {
  file_id: 'f1',
  user: 'user-123',
  source: FileSources.s3,
  filepath: 'https://bucket.s3.amazonaws.com/key?X-Amz-Expires=1',
};
const freshFile = { ...staleFile, filepath: 'https://bucket.s3.amazonaws.com/key?X-Amz-Expires=2' };

function createDependencies(files = [staleFile]) {
  const cache = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  };
  const dependencies: FileListDependencies = {
    getFiles: jest.fn().mockResolvedValue(files),
    batchUpdateFiles: jest.fn().mockResolvedValue(undefined),
    refreshS3FileUrls: jest.fn().mockResolvedValue(files),
    getLogStores: jest.fn().mockReturnValue(cache),
    logger: { warn: jest.fn() },
  };
  return { dependencies, cache };
}

describe('handleFileListRequest', () => {
  it('passes a positive query limit through to the owner-scoped query', async () => {
    const { dependencies } = createDependencies([]);

    await handleFileListRequest({
      userId: 'user-123',
      rawLimit: '5',
      fileStrategy: FileSources.local,
      dependencies,
    });

    expect(dependencies.getFiles).toHaveBeenCalledWith({ user: 'user-123' }, null, null, 5);
  });

  it('caps an explicit query limit at the default deployment limit', async () => {
    const { dependencies } = createDependencies([]);

    await handleFileListRequest({
      userId: 'user-123',
      rawLimit: '100000',
      fileStrategy: FileSources.local,
      dependencies,
    });

    expect(dependencies.getFiles).toHaveBeenCalledWith(
      { user: 'user-123' },
      null,
      null,
      DEFAULT_FILE_LIST_LIMIT,
    );
  });

  it('uses the configured maximum instead of the default cap', async () => {
    const { dependencies } = createDependencies([]);

    await handleFileListRequest({
      userId: 'user-123',
      rawLimit: '100000',
      maxLimit: 250,
      fileStrategy: FileSources.local,
      dependencies,
    });

    expect(dependencies.getFiles).toHaveBeenCalledWith({ user: 'user-123' }, null, null, 250);
  });

  it.each([undefined, 'abc', '0', '-1'])('leaves %p as an unlimited query', async (rawLimit) => {
    const { dependencies } = createDependencies([]);

    await handleFileListRequest({
      userId: 'user-123',
      rawLimit,
      fileStrategy: FileSources.local,
      dependencies,
    });

    expect(dependencies.getFiles).toHaveBeenCalledWith({ user: 'user-123' }, null, null, undefined);
  });

  it('returns refreshed S3 rows and avoids marking a limited request as a full-list check', async () => {
    const { dependencies, cache } = createDependencies([staleFile]);
    dependencies.refreshS3FileUrls = jest.fn().mockResolvedValue([freshFile]);

    const result = await handleFileListRequest({
      userId: 'user-123',
      rawLimit: '5',
      fileStrategy: FileSources.s3,
      dependencies,
    });

    expect(result).toEqual([freshFile]);
    expect(dependencies.refreshS3FileUrls).toHaveBeenCalledWith(
      [staleFile],
      dependencies.batchUpdateFiles,
    );
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('marks the cache after refreshing an unlimited S3 request', async () => {
    const { dependencies, cache } = createDependencies([staleFile]);
    dependencies.refreshS3FileUrls = jest.fn().mockResolvedValue([freshFile]);

    const result = await handleFileListRequest({
      userId: 'user-123',
      fileStrategy: FileSources.s3,
      dependencies,
    });

    expect(result).toEqual([freshFile]);
    expect(cache.set).toHaveBeenCalledWith('user-123', true, expect.any(Number));
  });

  it('skips S3 refresh when the user interval is already marked', async () => {
    const { dependencies, cache } = createDependencies([staleFile]);
    cache.get.mockResolvedValue(true);

    const result = await handleFileListRequest({
      userId: 'user-123',
      fileStrategy: FileSources.s3,
      dependencies,
    });

    expect(dependencies.refreshS3FileUrls).not.toHaveBeenCalled();
    expect(result).toEqual([staleFile]);
  });

  it('keeps original rows when S3 refresh fails and reports the warning', async () => {
    const { dependencies } = createDependencies([staleFile]);
    dependencies.refreshS3FileUrls = jest.fn().mockRejectedValue(new Error('s3 down'));

    const result = await handleFileListRequest({
      userId: 'user-123',
      fileStrategy: FileSources.s3,
      dependencies,
    });

    expect(result).toEqual([staleFile]);
    expect(dependencies.logger.warn).toHaveBeenCalledWith(
      '[/files] Error refreshing S3 file URLs:',
      expect.any(Error),
    );
  });

  it('does not access S3 for local deployments', async () => {
    const { dependencies } = createDependencies([staleFile]);

    await handleFileListRequest({
      userId: 'user-123',
      fileStrategy: FileSources.local,
      dependencies,
    });

    expect(dependencies.refreshS3FileUrls).not.toHaveBeenCalled();
    expect(dependencies.getLogStores).not.toHaveBeenCalled();
  });
});

describe('sendFileList', () => {
  function createApp(
    overrides: Partial<SendFileListDependencies> = {},
    options: {
      user?: { id?: string; tenantId?: string };
      config?: { fileStrategy?: string; fileListLimit?: number; fileSearchMaxLength?: number };
    } = {},
  ) {
    const { dependencies, cache } = createDependencies([staleFile]);
    const deps: SendFileListDependencies = {
      ...dependencies,
      listFilesPage: jest.fn().mockResolvedValue({
        files: [staleFile],
        nextCursor: null,
        total: 1,
        facets: { sources: [FileSources.s3], contexts: [FileContext.message_attachment] },
      }),
      ...overrides,
    };
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, {
        user: 'user' in options ? options.user : { id: 'user-123', tenantId: 'tenant-1' },
        config: options.config ?? { fileStrategy: FileSources.local, fileListLimit: 100 },
      });
      next();
    });
    app.get('/files', (req, res) => sendFileList(req, res, deps));
    return { app, deps, cache };
  }

  it('requires authentication', async () => {
    const { app, deps } = createApp({}, { user: undefined });
    await request(app).get('/files?paged=true').expect(401);
    expect(deps.listFilesPage).not.toHaveBeenCalled();
    expect(deps.getFiles).not.toHaveBeenCalled();
  });

  it.each(['', '?paged=true'])(
    'strips only Azure file URLs on list %p without changing storage',
    async (query) => {
      const azure = {
        ...staleFile,
        source: FileSources.azure_blob,
        filepath: 'https://example.blob.core.windows.net/files/a.png?sv=secret#frag',
      };
      const other = { ...staleFile, file_id: 'f2', source: FileSources.s3 };
      const files = [azure, other];
      const { app } = createApp({
        getFiles: jest.fn().mockResolvedValue(files),
        listFilesPage: jest.fn().mockResolvedValue({ files, nextCursor: null, total: 2 }),
      });
      const res = await request(app).get(`/files${query}`).expect(200);
      const output = query ? res.body.files : res.body;
      expect(output).toEqual([
        { ...azure, filepath: 'https://example.blob.core.windows.net/files/a.png' },
        other,
      ]);
      expect(azure.filepath).toContain('sv=secret');
    },
  );

  it('keeps unpaged GET /files backward compatible by returning a plain array', async () => {
    const { app, deps } = createApp();
    const res = await request(app).get('/files?limit=10').expect(200);
    expect(res.body).toEqual([staleFile]);
    expect(deps.getFiles).toHaveBeenCalledWith({ user: 'user-123' }, null, null, 10);
    expect(deps.listFilesPage).not.toHaveBeenCalled();
  });

  it('returns paged response with filters, sort, opaque cursor, and S3 refresh', async () => {
    const cursor = encodeFileCursor({
      sortBy: 'bytes',
      sortOrder: 'asc',
      value: 512,
      id: '507f1f77bcf86cd799439011',
    });
    const { app, deps } = createApp(
      {
        refreshS3FileUrls: jest.fn().mockResolvedValue([freshFile]),
      },
      { config: { fileStrategy: FileSources.s3, fileListLimit: 50 } },
    );
    const res = await request(app)
      .get('/files')
      .query({
        paged: 'true',
        limit: '25',
        sortBy: 'bytes',
        sortOrder: 'asc',
        search: 'report',
        source: 'unknown',
        context: FileContext.agents,
        cursor,
      })
      .expect(200);

    expect(res.body).toEqual({
      files: [freshFile],
      nextCursor: null,
      total: 1,
      facets: { sources: [FileSources.s3], contexts: [FileContext.message_attachment] },
    });
    expect(deps.listFilesPage).toHaveBeenCalledWith({
      userId: 'user-123',
      tenantId: 'tenant-1',
      limit: 25,
      sortBy: 'bytes',
      sortOrder: 'asc',
      search: 'report',
      source: 'unknown',
      context: FileContext.agents,
      cursor,
    });
  });

  it.each([
    { paged: 'maybe' },
    { paged: 'false', search: 'report' },
    { paged: 'true', sortBy: 'invalid' },
    { paged: 'true', sortOrder: 'sideways' },
    { paged: 'true', source: 'bogus_source' },
    { paged: 'true', context: 'bogus_context' },
    { paged: 'true', limit: '0' },
    { paged: 'true', limit: '-5' },
    { paged: 'true', limit: 'abc' },
    { paged: 'true', cursor: 'not-a-cursor' },
    { paged: 'true', search: 'x'.repeat(501) },
  ])('rejects invalid paged query %p with 400 before hitting storage', async (query) => {
    const { app, deps } = createApp();
    await request(app).get('/files').query(query).expect(400);
    expect(deps.listFilesPage).not.toHaveBeenCalled();
  });

  it('rejects a cursor whose sort key does not match the requested sort', async () => {
    const cursor = encodeFileCursor({
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      value: new Date(1000),
      id: '507f1f77bcf86cd799439011',
    });
    const { app, deps } = createApp();
    await request(app)
      .get('/files')
      .query({ paged: 'true', sortBy: 'filename', sortOrder: 'asc', cursor })
      .expect(400);
    expect(deps.listFilesPage).not.toHaveBeenCalled();
  });

  it('honors configured fileSearchMaxLength overrides', async () => {
    const { app, deps } = createApp(
      {},
      { config: { fileStrategy: FileSources.local, fileListLimit: 100, fileSearchMaxLength: 600 } },
    );
    await request(app)
      .get('/files')
      .query({ paged: 'true', search: 'x'.repeat(550) })
      .expect(200);
    expect(deps.listFilesPage).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'x'.repeat(550) }),
    );
    await request(app)
      .get('/files')
      .query({ paged: 'true', search: 'x'.repeat(601) })
      .expect(400);
  });

  it('returns 500 without leaking raw internal error details when paging fails', async () => {
    const { app } = createApp({
      listFilesPage: jest.fn().mockRejectedValue(new Error('mongo connection secret')),
    });
    const res = await request(app).get('/files?paged=true').expect(500);
    expect(res.text).not.toContain('mongo connection secret');
  });
});

describe('private Azure list responses', () => {
  it.each(['', '?paged=true'])('maps %p file rows without changing persistence', async (query) => {
    const file = {
      ...staleFile,
      source: FileSources.azure_blob,
      filepath: 'https://account.blob.core.windows.net/files/a.png',
    };
    const { dependencies } = createDependencies([file]);
    const deps: SendFileListDependencies = {
      ...dependencies,
      azureResponse: {
        endpoint: 'https://account.blob.core.windows.net/files',
        privateAzure: true,
      },
      listFilesPage: jest.fn().mockResolvedValue({ files: [file], nextCursor: null, total: 1 }),
    };
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'user-123' } });
      next();
    });
    app.get('/files', (req, res) => sendFileList(req, res, deps));
    const res = await request(app).get(`/files${query}`).expect(200);
    expect(query ? res.body.files[0].filepath : res.body[0].filepath).toBe(
      '/api/files/azure-private/file/f1',
    );
    expect(file.filepath).toBe('https://account.blob.core.windows.net/files/a.png');
  });
});
