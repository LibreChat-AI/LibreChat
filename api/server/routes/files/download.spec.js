const http = require('http');
const { once } = require('events');
const { Readable } = require('stream');
const { setTimeout: delay } = require('timers/promises');

const mockGetFiles = jest.fn();
const mockGetDownloadStream = jest.fn();

jest.mock('~/models', () => ({ getFiles: (...args) => mockGetFiles(...args) }));
jest.mock('~/server/services/Files/process', () => ({}));
jest.mock('~/server/services/Files/OpenAI', () => ({ getOpenAIFileStream: jest.fn() }));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: () => ({ getDownloadStream: mockGetDownloadStream }),
}));
jest.mock('~/server/services/OpenIDSessionRefresh', () => ({
  createOpenIDSessionTokenProvider: jest.fn(),
}));
jest.mock('~/server/middleware/roles/capabilities', () => ({ hasCapability: jest.fn() }));
jest.mock('~/server/services/PermissionService', () => ({
  checkPermission: jest.fn(),
  getEffectivePermissions: jest.fn(),
  getResourcePermissionsMap: jest.fn(),
}));
jest.mock('~/server/utils/files', () => ({
  cleanFileName: (name) => name,
  getContentDisposition: (name) => `attachment; filename="${name}"`,
}));
jest.mock('~/cache', () => ({ getLogStores: jest.fn() }));

const express = require('express');
const filesRouter = require('./files');

describe('GET /files/download/:userId/:file_id', () => {
  let server;

  beforeEach(async () => {
    mockGetFiles.mockResolvedValue([
      {
        file_id: 'file-1',
        user: 'user-1',
        source: 'local',
        filename: 'large.bin',
        filepath: '/uploads/user-1/large.bin',
      },
    ]);
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 'user-1', role: 'USER' };
      req.config = { fileStrategy: 'local' };
      next();
    });
    app.use('/files', filesRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const open = async () => {
    const request = http.get({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/files/download/user-1/file-1',
    });
    const [response] = await once(request, 'response');
    return response;
  };

  it('closes the source when the client cancels the download', async () => {
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(64 * 1024));
      },
    });
    mockGetDownloadStream.mockResolvedValue(source);

    const response = await open();
    expect(response.statusCode).toBe(200);
    const closed = once(source, 'close');
    response.destroy();
    await Promise.race([closed, delay(2000, undefined, { ref: false })]);

    expect(source.destroyed).toBe(true);
  });

  it('names a WebP record stored as chart.png as chart.webp', async () => {
    mockGetFiles.mockResolvedValue([
      {
        file_id: 'file-1',
        user: 'user-1',
        source: 'local',
        filename: 'chart.png',
        type: 'image/webp',
        filepath: '/uploads/user-1/chart.png',
      },
    ]);
    mockGetDownloadStream.mockResolvedValue(Readable.from(['abc']));

    const response = await open();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('attachment; filename="chart.webp"');
    response.resume();
  });

  it('keeps the name of a record whose type fits its ending', async () => {
    mockGetFiles.mockResolvedValue([
      {
        file_id: 'file-1',
        user: 'user-1',
        source: 'local',
        filename: 'chart.jpg',
        type: 'image/jpeg',
        filepath: '/uploads/user-1/chart.jpg',
      },
    ]);
    mockGetDownloadStream.mockResolvedValue(Readable.from(['abc']));

    const response = await open();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('attachment; filename="chart.jpg"');
    response.resume();
  });

  it('still answers 500 when the source fails before sending data', async () => {
    mockGetDownloadStream.mockResolvedValue(
      new Readable({
        read() {
          this.destroy(new Error('missing'));
        },
      }),
    );

    const response = await open();
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-disposition']).toBeUndefined();
    response.resume();
  });
});
