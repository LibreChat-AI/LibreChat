import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RedisClientsModule } from '~/cache/__tests__/redisClients.helper';
import { inRange, closeApps, createApp, describeRanges, forwarded } from './ranges.helper';
import { createLoginLimiter, createLoginRangeLimiter } from '~/auth/rateLimits';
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
  /** The last request takes its count back after its answer, which needs the connection. */
  await new Promise((resolve) => setTimeout(resolve, 200));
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
    ['IPv6, right password', inRange(1), 200, 3],
    ['IPv6, wrong password', inRange(1), 404, 2],
    ['IPv4, right password', '198.51.100.4', 200, 1],
    ['IPv4, wrong password', '198.51.100.4', 404, 1],
  ])('%s', async (_name, ip, status, expected) => {
    const { ioredisClient } = clients;
    if (!ioredisClient) {
      throw new Error('expected a Redis client');
    }
    const deps = {
      env: {},
      removePorts,
      logViolation: jest.fn(),
      isOAuthNavigation: () => false,
      redirectOAuthFailure: () => undefined,
      limiterCache: stores(),
    };
    const app = await createApp(createLoginLimiter(deps), createLoginRangeLimiter(deps));
    const call = jest.spyOn(ioredisClient, 'call');
    await request(app).post('/').set('X-Forwarded-For', ip).send({ status }).expect(status);
    await new Promise((resolve) => setTimeout(resolve, 100));
    /** Loading a script names no key, so only the calls about a count are left. */
    const counts = call.mock.calls.filter((args) => args.flat().join(' ').includes('range-test-'));
    call.mockRestore();
    expect(counts).toHaveLength(expected);
  });
});

describe('several servers on one Redis', () => {
  afterEach(closeApps);

  it('share the count of a range, and each logs a refused range once per window', async () => {
    const warn = jest.spyOn(logger, 'warn').mockReturnValue(logger);
    const cache = stores();
    const create = () => {
      const deps = {
        env: {},
        removePorts,
        logViolation: jest.fn(),
        isOAuthNavigation: () => false,
        redirectOAuthFailure: () => undefined,
        limiterCache: cache,
      };
      return createApp(createLoginLimiter(deps), createLoginRangeLimiter(deps));
    };
    const apps = [await create(), await create(), await create()];
    const statuses: number[] = [];
    for (let n = 0; n < 120; n++) {
      statuses.push((await forwarded(apps[n % 3], inRange(n), 404)).status);
    }
    const lines = warn.mock.calls.map(([line]) => String(line));
    warn.mockRestore();
    expect(statuses.filter((status) => status === 404)).toHaveLength(70);
    expect(lines.filter((line) => line.includes('2001:db8:1:200::/56'))).toHaveLength(3);
  });
});
