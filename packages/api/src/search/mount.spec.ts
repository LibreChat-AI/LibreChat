import express from 'express';
import request from 'supertest';
import { configSchema, protectedSearchPoolSchema } from 'librechat-data-provider';
import { createSearchAvailability, sendMessageSearch } from './route';
import { startProtectedSearchHost } from './host';
import { mountProtectedSearch } from './mount';

const options = {
  storage: { read: async () => [], async *scan() {} },
  readTitles: async () => new Map<string, string>(),
  readOwner: async () => null,
  readConfig: async () => undefined,
  warn: jest.fn(),
};

function fixture() {
  const app = express();
  const legacy = jest.fn(async () => ({ messages: [], nextCursor: null }));
  app.get('/messages', async (req, res, next) => {
    await sendMessageSearch(req, res, 'query', 25, legacy).catch(next);
  });
  app.get(
    '/enable',
    createSearchAvailability(async () => true),
  );
  return { app, legacy };
}

it('leaves search unmounted when startup config is missing', async () => {
  const { app, legacy } = fixture();
  const open = jest.fn(() => {
    throw new Error('unexpected database open');
  });
  await mountProtectedSearch(app, {}, options, open);
  await request(app).get('/messages').expect(200, { messages: [], nextCursor: null });
  await request(app).get('/enable').expect(200, 'true');
  expect(open).not.toHaveBeenCalled();
  expect(legacy).toHaveBeenCalledTimes(1);
});

it('passes configured pool options to the caller factory and withholds on failure', async () => {
  const { app, legacy } = fixture();
  const pool = protectedSearchPoolSchema.parse({ max: 3, queryTimeoutMs: 123 });
  const open = jest.fn(() => {
    throw new Error('private connection detail');
  });
  await mountProtectedSearch(
    app,
    {
      config: {
        protectedSearch: {
          enabled: true,
          intervalMs: 1000,
          batchSize: 1,
          startupRetryMaxMs: 60_000,
          pool,
        },
      },
    },
    options,
    open,
    'postgresql://fixture',
  );
  expect(open).toHaveBeenCalledWith({
    connectionString: 'postgresql://fixture',
    max: 3,
    maxWaiting: 24,
    acquireTimeoutMs: 2000,
    queryTimeoutMs: 123,
    idleTimeoutMs: 5000,
  });
  await request(app).get('/messages').expect(503, { error: 'Protected search is unavailable' });
  await request(app).get('/enable').expect(200, 'false');
  expect(legacy).not.toHaveBeenCalled();
});

it.each<[number, number[]]>([
  [1000, [1000, 2000, 2500, 2500]],
  [5000, [2500, 2500]],
])(
  'caps the startup retry delays independently of the %i ms rebuild interval',
  async (intervalMs, delays) => {
    jest.useFakeTimers();
    const open = jest.fn(() => {
      throw new Error('PostgreSQL unavailable');
    });
    const config = configSchema.parse({
      version: '1.0.0',
      protectedSearch: { enabled: true, intervalMs, startupRetryMaxMs: 2500 },
    }).protectedSearch;
    try {
      const host = await startProtectedSearchHost({ ...options, config, open });
      if (!host) throw new Error('Expected a fail-closed host');
      try {
        for (const [index, delay] of delays.entries()) {
          await jest.advanceTimersByTimeAsync(delay - 1);
          expect(open).toHaveBeenCalledTimes(index + 1);
          await jest.advanceTimersByTimeAsync(1);
          expect(open).toHaveBeenCalledTimes(index + 2);
          expect(host.available).toBe(false);
        }
      } finally {
        await host.close();
      }
      await jest.advanceTimersByTimeAsync(2500);
      expect(open).toHaveBeenCalledTimes(delays.length + 1);
    } finally {
      jest.useRealTimers();
    }
  },
);
