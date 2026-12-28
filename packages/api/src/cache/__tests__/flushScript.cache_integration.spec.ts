import path from 'path';
import IoRedis from 'ioredis';
import { randomUUID } from 'crypto';
import type { Cluster, Redis } from 'ioredis';

const script = path.resolve(__dirname, '../../../../../config/flush-cache.js');

type FlushScript = { flushRedisCache: (dryRun?: boolean) => Promise<boolean> };

const uri = process.env.REDIS_URI ?? 'redis://127.0.0.1:6379';

function connect(): Redis | Cluster {
  const uris = uri.split(',');
  if (uris.length === 1 && process.env.USE_REDIS_CLUSTER !== 'true') {
    return new IoRedis(uris[0]);
  }
  return new IoRedis.Cluster(
    uris.map((entry) => {
      const { hostname, port } = new URL(entry);
      return { host: hostname, port: Number(port) };
    }),
  );
}

describe('flush-cache script', () => {
  const originalEnv = { ...process.env };
  let client: Redis | Cluster;

  const write = (keys: string[]) => Promise.all(keys.map((key) => client.set(key, '1', 'EX', 120)));
  const remaining = async (keys: string[]) => {
    const found = await Promise.all(keys.map((key) => client.exists(key)));
    return found.reduce((sum, count) => sum + count, 0);
  };

  beforeAll(() => {
    client = connect();
  });

  afterAll(async () => {
    process.env = originalEnv;
    await client.quit();
  });

  it.each(['REDIS_KEY_PREFIX', 'REDIS_KEY_PREFIX_VAR'])(
    'deletes only the keys under the prefix set by %s',
    async (setting) => {
      const id = randomUUID();
      /** The brackets are pattern characters to Redis, and have to be matched as written. */
      const prefix = `flush-${id}[x]`;
      const own = Array.from({ length: 1500 }, (_, index) => `${prefix}::cache:${index}`);
      const foreign = [`other-${id}::session`, `flush-${id}x::session`, `unrelated:${id}`];
      process.env = {
        ...originalEnv,
        REDIS_URI: uri,
        REDIS_KEY_PREFIX: setting === 'REDIS_KEY_PREFIX' ? prefix : '',
        REDIS_KEY_PREFIX_VAR: setting === 'REDIS_KEY_PREFIX_VAR' ? 'FLUSH_DEPLOYMENT_ID' : '',
        FLUSH_DEPLOYMENT_ID: prefix,
      };
      await write([...own, ...foreign]);

      let flush: FlushScript | undefined;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        flush = require(script);
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        await expect(flush?.flushRedisCache(true)).resolves.toBe(true);
        const preview = log.mock.calls.join('\n');
        await expect(remaining(own)).resolves.toBe(own.length);

        await expect(flush?.flushRedisCache()).resolves.toBe(true);
        await expect(remaining(foreign)).resolves.toBe(foreign.length);
        await expect(remaining(own)).resolves.toBe(0);
        expect(preview).toContain('Would delete 1500 keys');
      } finally {
        log.mockRestore();
        await Promise.all([...own, ...foreign].map((key) => client.del(key)));
      }
    },
    30000,
  );
});
