const { once } = require('node:events');
const { createServer } = require('node:http');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const StableDiffusionAPI = require('../StableDiffusion');

describe('StableDiffusion with a user-provided endpoint behind a proxy', () => {
  const requests = [];
  const proxy = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(502).end();
  });

  beforeAll(async () => {
    proxy.on('connect', (req, socket) => {
      requests.push(req.url);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
  });

  beforeEach(() => {
    requests.length = 0;
    const url = `http://127.0.0.1:${proxy.address().port}`;
    const env = { ...process.env };
    for (const name of ['proxy', 'no_proxy', 'http_proxy', 'https_proxy']) {
      delete env[name];
      delete env[name.toUpperCase()];
    }
    jest.replaceProperty(process, 'env', { ...env, HTTP_PROXY: url, HTTPS_PROXY: url });
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => new Promise((resolve) => proxy.close(resolve)));

  const generate = (url) =>
    new StableDiffusionAPI({
      SD_WEBUI_URL: url,
      userProvidedAuthFields: new Set(['SD_WEBUI_URL']),
    })._call({ prompt: 'a box', negative_prompt: 'none' });

  it.each(['http', 'https'])('asks the proxy for no unchecked %s host', async (scheme) => {
    await generate(`${scheme}://sd.invalid`);
    await generate(`${scheme}://localhost:7860`);
    expect(requests).toEqual([]);
  });

  it('reaches a checked address through the proxy', async () => {
    await generate('https://8.8.8.8');
    expect(requests).toEqual(['8.8.8.8:443']);
  });
});
