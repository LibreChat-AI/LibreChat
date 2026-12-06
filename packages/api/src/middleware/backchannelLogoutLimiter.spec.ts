import express from 'express';
import request from 'supertest';
import type { CreateBackchannelLogoutLimiterDeps } from './backchannelLogoutLimiter';
import { createBackchannelLogoutLimiter } from './backchannelLogoutLimiter';

function createApp(deps: CreateBackchannelLogoutLimiterDeps) {
  const app = express();
  app.post('/', createBackchannelLogoutLimiter(deps), (_req, res) => {
    res.status(204).end();
  });
  const errorHandler: express.ErrorRequestHandler = (err, _req, res, _next) => {
    res.status(500).json({ message: (err as Error).message });
  };
  app.use(errorHandler);
  return app;
}

describe('createBackchannelLogoutLimiter', () => {
  const removePorts = (req: express.Request) => req.ip;
  const limiterCache = jest.fn(() => undefined);

  it('retries the config load on the next request instead of caching the rejection', async () => {
    const getConfig = jest
      .fn()
      .mockRejectedValueOnce(new Error('config unavailable'))
      .mockResolvedValueOnce({ rateLimit: { windowMs: 60000, max: 10 } });
    const app = createApp({ getConfig, removePorts, limiterCache });

    await request(app).post('/').expect(500);
    await request(app).post('/').expect(204);

    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it('builds the limiter once a config load succeeds and reuses it for later requests', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 10 } });
    const app = createApp({ getConfig, removePorts, limiterCache });

    await request(app).post('/').expect(204);
    await request(app).post('/').expect(204);

    expect(getConfig).toHaveBeenCalledTimes(1);
  });

  it('counts only rejected deliveries against the limit', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 2 } });
    const app = express();
    app.post(
      '/',
      createBackchannelLogoutLimiter({ getConfig, removePorts, limiterCache }),
      (req, res) => {
        res.status(req.query.reject === '1' ? 400 : 200).end();
      },
    );

    const statuses: number[] = [];
    for (const path of ['/', '/', '/', '/', '/', '/?reject=1', '/?reject=1', '/']) {
      statuses.push((await request(app).post(path)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 400, 400, 429]);
  });

  it('lets a delivery through once the window has ended, before the memory store cleans up', async () => {
    jest.useFakeTimers({
      now: new Date('2026-01-01T00:00:00Z'),
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'nextTick',
        'queueMicrotask',
      ],
    });
    try {
      const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 1 } });
      const app = express();
      app.post(
        '/',
        createBackchannelLogoutLimiter({ getConfig, removePorts, limiterCache }),
        (req, res) => {
          res.status(req.query.reject === '1' ? 400 : 200).end();
        },
      );

      await request(app).post('/?reject=1').expect(400);
      const limited = await request(app).post('/').expect(429);
      expect(limited.headers['retry-after']).toBe('60');

      jest.setSystemTime(new Date('2026-01-01T00:01:00.400Z'));
      await request(app).post('/').expect(200);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not count concurrent valid deliveries that are still pending', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 2 } });
    const app = express();
    app.post(
      '/',
      createBackchannelLogoutLimiter({ getConfig, removePorts, limiterCache }),
      (_req, res) => {
        setTimeout(() => res.status(200).end(), 50);
      },
    );

    const responses = await Promise.all(Array.from({ length: 10 }, () => request(app).post('/')));

    expect(responses.map((response) => response.status)).toEqual(Array(10).fill(200));
  });

  it('does not count 5xx answers, so the provider retry is not refused', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 1 } });
    const app = express();
    app.post(
      '/',
      createBackchannelLogoutLimiter({ getConfig, removePorts, limiterCache }),
      (req, res) => {
        res.status(req.query.unavailable === '1' ? 503 : 200).end();
      },
    );

    const statuses: number[] = [];
    for (const path of ['/?unavailable=1', '/?unavailable=1', '/?unavailable=1', '/']) {
      statuses.push((await request(app).post(path)).status);
    }

    expect(statuses).toEqual([503, 503, 503, 200]);
  });

  it('does not count its own 429 answers', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 1 } });
    const store = {
      init: jest.fn(),
      get: jest.fn().mockResolvedValue({ totalHits: 1, resetTime: new Date(Date.now() + 30000) }),
      increment: jest.fn().mockResolvedValue({ totalHits: 2 }),
    };
    const app = createApp({
      getConfig,
      removePorts,
      limiterCache: jest.fn(() => store),
    });

    const response = await request(app).post('/').expect(429);

    expect(response.headers['retry-after']).toBe('30');
    expect(store.init).toHaveBeenCalledWith({ windowMs: 60000 });
    expect(store.increment).not.toHaveBeenCalled();
  });

  it('lets the request through when the store cannot be read', async () => {
    const getConfig = jest.fn().mockResolvedValue({ rateLimit: { windowMs: 60000, max: 1 } });
    const logger = { error: jest.fn() };
    const store = {
      init: jest.fn(),
      get: jest.fn().mockRejectedValue(new Error('redis down')),
      increment: jest.fn(),
    };
    const app = createApp({
      getConfig,
      removePorts,
      logger,
      limiterCache: jest.fn(() => store),
    });

    await request(app).post('/').expect(204);
    expect(logger.error).toHaveBeenCalledWith(
      '[backchannelLogoutLimiter] store unavailable',
      expect.any(Object),
    );
  });
});
