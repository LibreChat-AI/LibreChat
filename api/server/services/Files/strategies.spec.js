const { once } = require('node:events');
const { createServer } = require('node:http');
const { FileSources } = require('librechat-data-provider');

const mockUploadData = jest.fn();
const mockUploadBytes = jest.fn();
const mockGetDownloadURL = jest.fn();
const mockDeleteObject = jest.fn();

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getFirebaseStorage: () => ({}),
  getAzureContainerClient: async () => ({
    createIfNotExists: jest.fn(),
    getBlockBlobClient: (path) => ({
      url: `https://account.blob.core.windows.net/files/${path}`,
      uploadData: mockUploadData,
    }),
  }),
}));

jest.mock('firebase/storage', () => ({
  ...jest.requireActual('firebase/storage'),
  ref: (_storage, path) => ({ path }),
  uploadBytes: (...args) => mockUploadBytes(...args),
  getDownloadURL: (...args) => mockGetDownloadURL(...args),
  deleteObject: (...args) => mockDeleteObject(...args),
}));

jest.mock('~/models', () => ({ updateUser: jest.fn(), updateFile: jest.fn() }));

const { getStrategyFunctions } = require('./strategies');

const PROXY_NAMES = ['PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
const blocked = {
  cause: expect.objectContaining({ message: 'Remote file URL targets a blocked address' }),
};

describe.each([
  [FileSources.azure_blob, mockUploadData],
  [FileSources.firebase, mockUploadBytes],
])('%s saveURL', (source, upload) => {
  const originalEnv = process.env;
  const sockets = new Set();
  let privateRequests;
  let privateServer;
  let privateURL;
  let proxy;

  const save = (URL) =>
    getStrategyFunctions(source).saveURL({ userId: 'owner', URL, fileName: 'file.txt' });

  const listen = async (server) => {
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };

  beforeEach(async () => {
    privateRequests = 0;
    privateServer = createServer((_req, res) => {
      privateRequests++;
      res.end('private');
    });
    privateURL = await listen(privateServer);

    /** Answers for a public address, so the first hop is allowed without leaving the machine. */
    proxy = createServer();
    proxy.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', (request) => {
        const redirect = request.toString().startsWith('GET /redirect ');
        socket.end(
          redirect
            ? `HTTP/1.1 302 Found\r\nLocation: ${privateURL}/file\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
            : 'HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\npublic',
        );
      });
    });

    process.env = { ...originalEnv };
    for (const name of PROXY_NAMES) {
      delete process.env[name];
      delete process.env[name.toLowerCase()];
    }
    process.env.HTTP_PROXY = await listen(proxy);
    process.env.NO_PROXY = '127.0.0.1';
  });

  afterEach(async () => {
    process.env = originalEnv;
    for (const socket of sockets) {
      socket.destroy();
    }
    await Promise.all(
      [privateServer, proxy].map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  it('refuses a private address', async () => {
    await expect(save(`${privateURL}/file`)).rejects.toMatchObject(blocked);
    expect(privateRequests).toBe(0);
    expect(upload).not.toHaveBeenCalled();
  });

  it('refuses a redirect to a private address', async () => {
    await expect(save('http://8.8.8.8/redirect')).rejects.toMatchObject(blocked);
    expect(privateRequests).toBe(0);
    expect(upload).not.toHaveBeenCalled();
  });

  it('stores a file from a public address', async () => {
    await save('http://8.8.8.8/file');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0].find(Buffer.isBuffer).toString()).toBe('public');
  });
});

describe('firebase processAvatar', () => {
  const { updateUser } = require('~/models');
  const pngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWQAAAAASUVORK5CYII=',
    'base64',
  );

  beforeEach(() => {
    jest.clearAllMocks();
    mockUploadBytes.mockResolvedValue(undefined);
    mockDeleteObject.mockResolvedValue(undefined);
  });

  it('rejects without updating the user avatar when Firebase URL lookup fails', async () => {
    mockGetDownloadURL.mockRejectedValueOnce(new Error('url lookup failed'));

    await expect(
      getStrategyFunctions(FileSources.firebase).processAvatar({
        buffer: pngBuffer,
        userId: 'user-1',
        manual: 'true',
      }),
    ).rejects.toThrow('Firebase returned no download URL');

    expect(updateUser).not.toHaveBeenCalled();
    expect(mockDeleteObject).not.toHaveBeenCalled();
  });
});
