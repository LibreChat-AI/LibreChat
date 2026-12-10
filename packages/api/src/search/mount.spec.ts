import express from 'express';
import request from 'supertest';
import { protectedSearchPoolSchema } from 'librechat-data-provider';
import { createSearchAvailability, sendMessageSearch } from './route';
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
      config: { protectedSearch: { enabled: true, intervalMs: 1000, batchSize: 1, pool } },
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
