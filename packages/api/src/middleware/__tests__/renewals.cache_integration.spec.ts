import { randomUUID } from 'node:crypto';
import type { RedisClientsModule } from '~/cache/__tests__/redisClients.helper';
import { closeRedisClients } from '~/cache/__tests__/redisClients.helper';
import { describeRenewals } from './renewals.helper';

/** Set before the cache modules load: they read the connection settings once. */
process.env.USE_REDIS = 'true';
process.env.REDIS_URI = process.env.REDIS_URI || 'redis://127.0.0.1:6379';

let limiterCache: typeof import('~/cache/cacheFactory').limiterCache;
let clients: RedisClientsModule;

beforeAll(async () => {
  clients = await import('~/cache/redisClients');
  ({ limiterCache } = await import('~/cache/cacheFactory'));
});

afterAll(async () => {
  /** The last request takes its count back after its answer, which needs the connection. */
  await new Promise((resolve) => setTimeout(resolve, 200));
  await closeRedisClients(clients);
});

describeRenewals('in Redis', () => {
  const run = `renewal-test-${randomUUID()}`;
  return (namespace) => {
    const store = limiterCache(`${run}-${namespace}`);
    if (!store) {
      throw new Error('expected a Redis store');
    }
    return store;
  };
});
