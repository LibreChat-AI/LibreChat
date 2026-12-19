const http = require('node:http');
const express = require('express');
const { once } = require('node:events');
const { CacheKeys } = require('librechat-data-provider');
const { logger } = require('@librechat/data-schemas');
const { getSpeechMessageCacheKey } = require('@librechat/api');
const { TTSService } = require('./TTSService');
const { getLogStores } = require('~/cache');

/** The cache automatic playback reads a message from, ahead of the database. */
const messages = getLogStores(CacheKeys.TTS_MESSAGES);

/**
 * A text-to-speech provider that records every text it is asked to speak. A held provider never
 * answers, and emits `canceled` when the caller gives up on a request.
 */
async function startProvider({ hold = false, respond } = {}) {
  const spoken = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const index = spoken.length;
      const input = JSON.parse(body).input;
      spoken.push(input);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      let settled = false;
      const release = () => {
        if (!settled) {
          settled = true;
          inFlight--;
        }
      };
      res.on('finish', release);
      res.on('close', release);
      server.emit('spoken', { index, input });
      if (respond) {
        respond({ index, input, req, res, server });
        return;
      }
      if (hold) {
        res.on('close', () => server.emit('canceled', { index, input }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(`audio-${spoken.length};`);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    spoken,
    get maxInFlight() {
      return maxInFlight;
    },
    port: server.address().port,
  };
}

/** Serves `handle` behind Express body parsing, as the speech routes are. */
async function startApp(provider, handle, ttsOverrides = {}) {
  const app = express();
  const handled = [];
  app.use(express.json());
  app.post(/.*/, (req, res) => {
    req.user = { id: 'user-1' };
    req.config = {
      speech: {
        tts: {
          ...ttsOverrides,
          allowedAddresses: [`127.0.0.1:${provider.port}`],
          openai: {
            url: `http://127.0.0.1:${provider.port}/v1/audio/speech`,
            apiKey: 'sk-test',
            model: 'tts-1',
            voices: ['alloy'],
          },
        },
      },
    };
    handled.push(handle(req, res));
  });
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, handled, port: server.address().port };
}

/**
 * Runs `handle` only once the client is gone, as when it leaves while the route's middleware
 * (authentication, limits, the audio run lock) still runs. `reached` resolves as the request
 * reaches the route, so the caller knows when to leave.
 */
function afterClientLeft(handle) {
  let enter;
  const reached = new Promise((resolve) => (enter = resolve));
  const wrapped = async (req, res) => {
    enter();
    if (!res.destroyed) {
      await once(res, 'close');
    }
    await handle(req, res);
  };
  return { reached, wrapped };
}

function post(port, path, body) {
  const request = http.request({
    port,
    path,
    host: '127.0.0.1',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  request.on('error', () => undefined);
  request.end(JSON.stringify(body));
  return request;
}

/**
 * Counts the reads automatic playback makes of `messageId`, through the real cache. A string is
 * text still being written; `{ text, complete }` is the finished message. `before` runs a step
 * ahead of a given read: playback writes back what it read without waiting, so a change made
 * any earlier could land first and be overwritten.
 */
function watchReads(messageId) {
  const key = getSpeechMessageCacheKey('user-1', messageId);
  const get = messages.get;
  const waiters = new Map();
  const steps = new Map();
  const reads = { count: 0 };
  reads.spy = jest.spyOn(messages, 'get').mockImplementation(async function (...args) {
    if (args[0] === key) {
      reads.count++;
      waiters.get(reads.count)?.();
      await steps.get(reads.count)?.();
    }
    return get.apply(this, args);
  });
  reads.reach = (count) => new Promise((resolve) => waiters.set(count, resolve));
  reads.before = (count, step) => steps.set(count, step);
  reads.write = (value) => messages.set(key, value);
  return reads;
}

describe('TTSService speech for a listener', () => {
  const servers = [];
  const service = new TTSService();
  let reads;

  async function serve(handle, options, ttsOverrides) {
    const provider = await startProvider(options);
    const app = await startApp(provider, handle, ttsOverrides);
    servers.push(provider.server, app.server);
    return { provider, app };
  }

  afterEach(() => {
    reads?.spy.mockRestore();
    reads = undefined;
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  it('speaks every segment of a message in order to a listener who stays', async () => {
    reads = watchReads('message-stays');
    await reads.write('The first sentence is spoken.');
    /** The second read finds nothing new; the reply finishes while playback waits. */
    reads.before(3, () =>
      reads.write({
        text: 'The first sentence is spoken. The second sentence is spoken too.',
        complete: true,
      }),
    );
    const { provider, app } = await serve((req, res) => service.streamAudio(req, res));

    const request = post(app.port, '/', { messageId: 'message-stays', voice: 'alloy' });
    const [response] = await once(request, 'response');
    let audio = '';
    response.on('data', (chunk) => (audio += chunk));
    await once(response, 'end');
    await Promise.all(app.handled);

    expect(response.statusCode).toBe(200);
    expect(audio).toBe('audio-1;audio-2;');
    expect(provider.spoken).toEqual([
      'The first sentence is spoken.',
      'The second sentence is spoken too.',
    ]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('stops reading the message and asks for no more speech once the listener leaves between segments', async () => {
    reads = watchReads('message-leaves');
    await reads.write('The first sentence is spoken.');
    const { provider, app } = await serve((req, res) => service.streamAudio(req, res));
    /** The second read finds nothing new, so playback waits before reading again. */
    const waiting = reads.reach(2);

    const request = post(app.port, '/', { messageId: 'message-leaves', voice: 'alloy' });
    const [response] = await once(request, 'response');
    response.on('error', () => undefined);
    await waiting;
    request.destroy();
    await Promise.all(app.handled);

    expect(provider.spoken).toEqual(['The first sentence is spoken.']);
    expect(reads.count).toBe(2);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('asks for no speech for a listener who left before automatic playback started', async () => {
    reads = watchReads('message-gone');
    await reads.write({ text: 'Nobody is listening.', complete: true });
    const { reached, wrapped } = afterClientLeft((req, res) => service.streamAudio(req, res));
    const { provider, app } = await serve(wrapped);

    const request = post(app.port, '/', { messageId: 'message-gone', voice: 'alloy' });
    await reached;
    request.destroy();
    await Promise.all(app.handled);

    expect(provider.spoken).toEqual([]);
    expect(reads.count).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['a short text', 'Read this aloud.'],
    ['a long text read in chunks', 'Read this long text aloud. '.repeat(160)],
  ])(
    'asks for no speech for a listener who left before read-aloud of %s started',
    async (_, input) => {
      const { reached, wrapped } = afterClientLeft((req, res) =>
        service.processTextToSpeech(req, res),
      );
      const { provider, app } = await serve(wrapped);

      const request = post(app.port, '/manual', { input, voice: 'alloy' });
      await reached;
      request.destroy();
      await Promise.all(app.handled);

      expect(provider.spoken).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it('logs a listener who leaves during a provider request as a disconnect, not an error', async () => {
    reads = watchReads('message-cut');
    await reads.write({ text: 'The listener leaves while this is spoken.', complete: true });
    const { provider, app } = await serve((req, res) => service.streamAudio(req, res), {
      hold: true,
    });

    const request = post(app.port, '/', { messageId: 'message-cut', voice: 'alloy' });
    await once(provider.server, 'spoken');
    const canceled = once(provider.server, 'canceled');
    request.destroy();
    await Promise.all(app.handled);
    await canceled;

    expect(provider.spoken).toEqual(['The listener leaves while this is spoken.']);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringMatching(/Client disconnected$/));
  });

  it('prefetches chunked read-aloud up to prefetchChunks and streams audio in chunk order', async () => {
    const chunkTag = (input) => {
      const match = /^Segment \d+/.exec(input);
      return match ? match[0] : input;
    };
    let heldFirst;
    let arrivedCount = 0;
    const { provider, app } = await serve(
      (req, res) => service.processTextToSpeech(req, res),
      {
        respond: ({ input, res }) => {
          arrivedCount++;
          const tag = chunkTag(input);
          /** Hold Segment 0 until 3 concurrent requests have arrived, proving bounded prefetch. */
          if (tag === 'Segment 0') {
            heldFirst = res;
            if (arrivedCount >= 3) {
              heldFirst = undefined;
              res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
              res.end('Segment 0;');
            }
            return;
          }
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(`${tag};`);
          if (arrivedCount >= 3 && heldFirst) {
            const first = heldFirst;
            heldFirst = undefined;
            first.writeHead(200, { 'Content-Type': 'audio/mpeg' });
            first.end('Segment 0;');
          }
        },
      },
      { prefetchChunks: 3, chunkChars: 1000 },
    );

    const segments = Array.from(
      { length: 5 },
      (_, idx) => `Segment ${idx} ${'word '.repeat(196)}end.`,
    );
    const input = segments.join(' ');
    const request = post(app.port, '/manual', { input, voice: 'alloy' });
    const [response] = await once(request, 'response');
    let audio = '';
    response.on('data', (chunk) => (audio += chunk));
    await once(response, 'end');
    await Promise.all(app.handled);

    expect(response.statusCode).toBe(200);
    expect(provider.spoken).toHaveLength(5);
    expect(provider.maxInFlight).toBeLessThanOrEqual(3);
    expect(provider.maxInFlight).toBeGreaterThan(1);
    expect(audio).toBe('Segment 0;Segment 1;Segment 2;Segment 3;Segment 4;');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('cancels all in-flight prefetched read-aloud requests when the listener leaves mid-stream', async () => {
    let spokenCount = 0;
    let canceledCount = 0;
    let allSpoken;
    const reachedWindow = new Promise((resolve) => (allSpoken = resolve));
    let allCanceled;
    const canceledWindow = new Promise((resolve) => (allCanceled = resolve));

    const { provider, app } = await serve(
      (req, res) => service.processTextToSpeech(req, res),
      {
        respond: ({ res }) => {
          spokenCount++;
          res.on('close', () => {
            canceledCount++;
            if (canceledCount === 3) {
              allCanceled();
            }
          });
          if (spokenCount === 3) {
            allSpoken();
          }
        },
      },
      { prefetchChunks: 3 },
    );

    const input = 'Read this long text aloud. '.repeat(200);
    const request = post(app.port, '/manual', { input, voice: 'alloy' });
    await reachedWindow;
    request.destroy();
    await Promise.all(app.handled);
    await canceledWindow;

    expect(provider.spoken).toHaveLength(3);
    expect(canceledCount).toBe(3);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('cancels in-flight prefetched requests without extra errors when the first chunk fails', async () => {
    logger.error.mockClear();
    logger.debug.mockClear();
    let canceledCount = 0;
    let arrivedCount = 0;
    let failFirst;
    const readyToFail = new Promise((resolve) => (failFirst = resolve));
    let allCanceled;
    const canceledPrefetches = new Promise((resolve) => (allCanceled = resolve));
    let firstRes;

    const { provider, app } = await serve(
      (req, res) => service.processTextToSpeech(req, res),
      {
        respond: ({ input, res }) => {
          arrivedCount++;
          if (input.startsWith('Segment 0 ')) {
            firstRes = res;
          } else {
            res.on('close', () => {
              canceledCount++;
              if (canceledCount === 2) {
                allCanceled();
              }
            });
          }
          if (arrivedCount === 3) {
            failFirst();
          }
        },
      },
      { prefetchChunks: 3 },
    );

    const input = Array.from(
      { length: 5 },
      (_, idx) => `Segment ${idx} ${'word '.repeat(196)}end.`,
    ).join(' ');
    const request = post(app.port, '/manual', { input, voice: 'alloy' });
    await readyToFail;
    firstRes.writeHead(500);
    firstRes.end('provider failure');

    const [response] = await once(request, 'response');
    response.resume();
    await once(response, 'end');
    await Promise.all(app.handled);
    await canceledPrefetches;

    expect(response.statusCode).toBe(500);
    expect(provider.spoken).toHaveLength(3);
    expect(canceledCount).toBe(2);
    /** Only chunk 0 logs errors (provider request + manual update); canceled prefetches log debug. */
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.debug).toHaveBeenCalledWith(expect.stringMatching(/Prefetch canceled$/));
  });
});
