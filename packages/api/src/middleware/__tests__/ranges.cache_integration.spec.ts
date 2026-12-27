import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { RedisClientsModule } from '~/cache/__tests__/redisClients.helper';
import { createLoginLimiter, createLoginRangeLimiter } from '~/auth/rateLimits';
import { inRange, closeApps, createApp, describeRanges } from './ranges.helper';
import { closeRedisClients } from '~/cache/__tests__/redisClients.helper';
import { removePorts } from '~/utils/ports';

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
  await closeRedisClients(clients);
});

const stores = () => {
  const run = `range-test-${randomUUID()}`;
  return (namespace: string) => limiterCache(`${run}-${namespace}`);
};

describeRanges('in Redis', stores);

describe('Redis calls per password sign-in', () => {
  afterEach(closeApps);

  it.each([
    ['IPv6, right password', inRange(1), 200, ['EVALSHA', 'EVALSHA', 'DECR']],
    ['IPv6, wrong password', inRange(1), 404, ['EVALSHA', 'EVALSHA']],
    ['IPv4, right password', '198.51.100.4', 200, ['EVALSHA']],
    ['IPv4, wrong password', '198.51.100.4', 404, ['EVALSHA']],
  ])('%s', async (_name, ip, status, expected) => {
    const calls: string[] = [];
    const cache = stores();
    const deps = {
      env: {},
      removePorts,
      logViolation: jest.fn(),
      isOAuthNavigation: () => false,
      redirectOAuthFailure: () => undefined,
      limiterCache: (namespace: string) => {
        const store = cache(namespace);
        if (!store) {
          throw new Error('expected a Redis store');
        }
        const sendCommand = store.sendCommand;
        store.sendCommand = (...args) => {
          calls.push(args[0]);
          return sendCommand(...args);
        };
        return store;
      },
    };
    const app = await createApp(createLoginLimiter(deps), createLoginRangeLimiter(deps));
    await request(app).post('/').set('X-Forwarded-For', ip).send({ status }).expect(status);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toEqual(expected);
  });
});
