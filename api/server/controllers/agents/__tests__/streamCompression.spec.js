const http = require('http');
const zlib = require('zlib');
const express = require('express');
const compression = require('compression');
const { setupStreamingResponse } = require('@librechat/api');

/** How long a stream waits for its first event to reach the client before it ends anyway. */
const WAIT_MS = 3000;

/** The stream in flight, which the client tells once its first event has arrived. */
let current;

/**
 * The server mounts `compression()` for every route (`api/server/index.js`). The remote agent
 * API's chat completions and Responses streams open with `setupStreamingResponse`, so these
 * requests go through the same middleware the server runs.
 */
function createApp() {
  const app = express();
  app.use(compression());
  app.post('/stream', async (_req, res) => {
    current = res;
    setupStreamingResponse(res);
    res.write('data: {"n":1}\n\n');
    // Hold the stream open until the client has the first event, as a long run does.
    let timer;
    await Promise.race([
      new Promise((resolve) => res.once('client-received', resolve)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    res.locals.ended = true;
    res.write('data: [DONE]\n\n');
    res.end();
  });
  app.get('/json', (_req, res) => res.json({ text: 'x'.repeat(4096) }));
  return app;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

describe('remote agent API streams behind compression', () => {
  let server;

  beforeAll(async () => {
    server = await listen(createApp());
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const request = (method, path, encoding) =>
    new Promise((resolve, reject) => {
      const { port } = server.address();
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: { 'Accept-Encoding': encoding, 'Content-Type': 'application/json' },
        },
        (res) => {
          /** Decoded as a client does, so an event counts only once its text has arrived. */
          const decoders = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress };
          const decoder = decoders[res.headers['content-encoding']];
          const body = decoder ? res.pipe(decoder()) : res;
          let text = '';
          let firstBeforeEnd;
          body.on('data', (chunk) => {
            text += chunk.toString('utf8');
            if (firstBeforeEnd === undefined && text.includes('\n\n')) {
              firstBeforeEnd = current?.locals.ended !== true;
              current?.emit('client-received');
            }
          });
          body.on('end', () => resolve({ headers: res.headers, text, firstBeforeEnd }));
          body.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });

  // What the OpenAI SDKs send by default, with and without brotli support installed.
  const encodings = [
    ['gzip, deflate', 'gzip'],
    ['gzip, deflate, br', 'br'],
  ];

  it.each(encodings)('compresses an ordinary JSON response for "%s"', async (accept, used) => {
    const { headers } = await request('GET', '/json', accept);
    expect(headers['content-encoding']).toBe(used);
  });

  it.each(encodings)('delivers an event before the stream ends for "%s"', async (accept) => {
    const { headers, text, firstBeforeEnd } = await request('POST', '/stream', accept);

    expect(firstBeforeEnd).toBe(true);
    expect(headers['content-encoding']).toBe('identity');
    expect(headers['cache-control']).toBe('no-cache, no-transform');
    expect(headers['content-type']).toBe('text/event-stream');
    expect(text).toBe('data: {"n":1}\n\ndata: [DONE]\n\n');
  });
});
