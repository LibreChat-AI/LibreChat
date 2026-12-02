/**
 * GET /files is intentionally covered as wiring only. The list policy lives in
 * packages/api and has its behavioral coverage in files/list.spec.ts.
 */

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), debug: jest.fn(), error: jest.fn(), info: jest.fn() },
  SystemCapabilities: {},
}));

const mockHandleFileListRequest = jest.fn();
const mockRefreshS3FileUrls = jest.fn();
jest.mock('@librechat/api', () => ({
  sendFileCatalog: jest.requireActual('@librechat/api').sendFileCatalog,
  createTrashHandlers: jest.requireActual('@librechat/api').createTrashHandlers,
  createArchiveDownloadHandler: jest.requireActual('@librechat/api').createArchiveDownloadHandler,
  rejectArchiveDownloadUrl: jest.requireActual('@librechat/api').rejectArchiveDownloadUrl,
  checkTrashedCodeOutput: jest.requireActual('@librechat/api').checkTrashedCodeOutput,
  handleFileListRequest: (...args) => mockHandleFileListRequest(...args),
  refreshS3FileUrls: (...args) => mockRefreshS3FileUrls(...args),
  resolveUploadErrorMessage: jest.fn(),
  verifyAgentUploadPermission: jest.fn(),
}));

jest.mock('~/models', () => ({
  findFileById: jest.fn(),
  getFiles: jest.fn(),
  listCatalogFiles: jest.fn(),
  updateFile: jest.fn(),
  getAgents: jest.fn().mockResolvedValue([]),
  batchUpdateFiles: jest.fn(),
}));

jest.mock('~/server/services/Files/process', () => ({
  filterFile: jest.fn(),
  processDeleteRequest: jest.fn().mockResolvedValue({ deletedFileIds: [], failedFileIds: [] }),
  processAgentFileUpload: jest.fn(),
}));

jest.mock('~/server/services/Files/OpenAI', () => ({ getOpenAIFileStream: jest.fn() }));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(() => ({})),
}));

jest.mock('~/server/middleware/roles/capabilities', () => ({
  hasCapability: jest.fn(() => (_req, _res, next) => next()),
}));

jest.mock('~/server/services/PermissionService', () => ({
  checkPermission: jest.fn(() => (_req, _res, next) => next()),
  getEffectivePermissions: jest.fn().mockResolvedValue(0),
}));

const mockGetLogStores = jest.fn();
jest.mock('~/cache', () => ({
  getLogStores: (...args) => mockGetLogStores(...args),
}));

const express = require('express');
const request = require('supertest');
const { FileSources } = require('librechat-data-provider');
const filesRouter = require('./files');

function buildApp(config = { fileStrategy: FileSources.local, fileListLimit: 100 }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'user-123', role: 'user' };
    req.config = config;
    next();
  });
  app.use('/files', filesRouter);
  return app;
}

describe('GET /files wiring', () => {
  beforeEach(() => {
    mockHandleFileListRequest.mockReset();
    mockGetLogStores.mockReset();
  });

  it('sends the list returned by the shared policy and threads request configuration', async () => {
    const files = [{ file_id: 'f1' }];
    mockHandleFileListRequest.mockResolvedValue(files);
    const config = { fileStrategy: FileSources.s3, fileListLimit: 250 };

    const res = await request(buildApp(config)).get('/files?limit=12');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(files);
    expect(mockHandleFileListRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-123',
        rawLimit: '12',
        fileStrategy: FileSources.s3,
        maxLimit: 250,
      }),
    );
    expect(mockHandleFileListRequest.mock.calls[0][0].dependencies).toEqual(
      expect.objectContaining({
        getFiles: expect.any(Function),
        batchUpdateFiles: expect.any(Function),
        refreshS3FileUrls: expect.any(Function),
        getLogStores: expect.any(Function),
        logger: expect.any(Object),
      }),
    );
  });

  it('keeps the route error response when the shared policy rejects', async () => {
    mockHandleFileListRequest.mockRejectedValue(new Error('database unavailable'));

    const res = await request(buildApp()).get('/files');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      message: 'Error in request',
      error: 'database unavailable',
    });
  });
});

describe('GET /files/catalog', () => {
  const { listCatalogFiles } = require('~/models');

  it('accepts filters and resumes the bounded page (@scenario:catalog)', async () => {
    const id = '123456789012345678901234';
    const page = { files: [{ file_id: 'older' }], nextCursor: null };
    listCatalogFiles.mockResolvedValue(page);
    const res = await request(buildApp())
      .get('/files/catalog')
      .query({
        search: 'report+',
        view: 'documents',
        cursor: '42.' + id,
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(page);
    expect(listCatalogFiles).toHaveBeenCalledWith({
      userId: 'user-123',
      tenantId: undefined,
      search: 'report+',
      view: 'documents',
      limit: 100,
      before: { time: 42, id },
    });
  });

  it.each([{ cursor: 'bad' }, { view: 'invalid' }])(
    'rejects invalid catalog input',
    async (query) => {
      const res = await request(buildApp()).get('/files/catalog').query(query);
      expect(res.status).toBe(400);
    },
  );

  it('returns a safe error when a page cannot be loaded', async () => {
    listCatalogFiles.mockRejectedValueOnce(new Error('private diagnostic'));
    const res = await request(buildApp()).get('/files/catalog');
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('private diagnostic');
  });
});
