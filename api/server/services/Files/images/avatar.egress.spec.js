const dns = require('node:dns');
const https = require('node:https');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { resizeAvatar } = require('./avatar');

it('rejects a literal loopback avatar before opening a connection', async () => {
  const server = createServer((_req, res) => res.writeHead(404).end());
  const connected = jest.fn();
  server.on('connection', connected);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    await expect(
      resizeAvatar({ userId: 'avatar-test', input: `http://127.0.0.1:${port}/avatar` }),
    ).rejects.toMatchObject({ code: 'ESSRF' });
    expect(connected).not.toHaveBeenCalled();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('HTTPS avatar proxy routing', () => {
  const input = 'https://graph.microsoft.com/v1.0/me/photo/$value';
  const download = () => resizeAvatar({ userId: 'avatar-test', input });
  const targets = [];
  const proxy = createServer();

  beforeAll(async () => {
    proxy.on('connect', (request, socket) => {
      targets.push(request.url);
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
  });

  beforeEach(() => {
    targets.length = 0;
    jest.replaceProperty(process, 'env', {
      ...process.env,
      PROXY: `http://127.0.0.1:${proxy.address().port}`,
      no_proxy: '',
      NO_PROXY: '',
    });
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => new Promise((resolve) => proxy.close(resolve)));

  it('tunnels to the validated IP and propagates proxy refusal', async () => {
    // Keep the direct path offline even if proxy routing regresses.
    jest.spyOn(https.Agent.prototype, 'createConnection').mockImplementation(() => {
      throw new Error('Direct HTTPS connection');
    });
    jest.spyOn(dns, 'lookup').mockImplementation((_host, _options, callback) => {
      callback(null, [{ address: '8.8.8.8', family: 4 }]);
    });
    await expect(download()).rejects.toThrow('Status: 403');
    expect(targets).toEqual(['8.8.8.8:443']);
  });

  function failLookup(code) {
    jest.spyOn(dns, 'lookup').mockImplementation((_host, _options, callback) => {
      process.nextTick(callback, Object.assign(new Error('DNS lookup failed'), { code }));
    });
  }

  it.each(['ENOTFOUND', 'EAI_AGAIN'])('uses hostname CONNECT after %s', async (code) => {
    failLookup(code);
    await expect(download()).rejects.toThrow('Status: 403');
    expect(targets).toEqual(['graph.microsoft.com:443']);
  });

  it.each(['unset', 'bypassed'])('propagates DNS failure when the proxy is %s', async (mode) => {
    if (mode === 'unset') {
      for (const key of [
        'PROXY',
        'proxy',
        'HTTP_PROXY',
        'http_proxy',
        'HTTPS_PROXY',
        'https_proxy',
      ]) {
        delete process.env[key];
      }
    } else {
      process.env.NO_PROXY = 'graph.microsoft.com';
    }
    failLookup('ENOTFOUND');
    await expect(download()).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(targets).toEqual([]);
  });

  it('rejects literal loopback targets before CONNECT', async () => {
    await expect(
      resizeAvatar({ userId: 'avatar-test', input: 'https://127.0.0.1/avatar' }),
    ).rejects.toMatchObject({ code: 'ESSRF' });
    expect(targets).toEqual([]);
  });

  it.each([['10.0.0.1'], ['8.8.8.8', '10.0.0.1']])(
    'rejects private DNS answers before CONNECT (%s)',
    async (...addresses) => {
      jest.spyOn(dns, 'lookup').mockImplementation((_host, _options, callback) => {
        callback(
          null,
          addresses.map((address) => ({ address, family: 4 })),
        );
      });
      await expect(download()).rejects.toMatchObject({ code: 'ESSRF' });
      expect(targets).toEqual([]);
    },
  );
});
