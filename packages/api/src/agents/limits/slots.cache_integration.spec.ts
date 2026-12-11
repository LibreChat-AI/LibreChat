import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { RedisTestClient } from '~/stream/__tests__/helpers/redis';
import type { AgentRunWorker } from './runs';
import type { RunSlots } from './slots';
import { createRedisTestClient, clearRedisTestPrefix } from '~/stream/__tests__/helpers/redis';
import { createAgentRunConcurrency } from './runs';
import { createRunSlots } from './slots';

const describeRedis = process.env.USE_REDIS === 'true' ? describe : describe.skip;

describeRedis('run slots (real Redis)', () => {
  const keyPrefix = `AgentRunSlots-Integration-Test:${randomUUID()}:`;
  let redis: RedisTestClient;
  let otherRedis: RedisTestClient;
  /** Two replicas sharing one Redis. */
  let replica: RunSlots;
  let otherReplica: RunSlots;
  let owner: string;

  beforeAll(async () => {
    redis = createRedisTestClient(keyPrefix);
    otherRedis = createRedisTestClient(keyPrefix);
    await Promise.all([redis.connect(), otherRedis.connect()]);
    replica = createRunSlots({ redisClient: redis });
    otherReplica = createRunSlots({ redisClient: otherRedis });
  });

  beforeEach(() => {
    owner = `user-${randomUUID()}`;
  });

  afterAll(async () => {
    await clearRedisTestPrefix(redis, keyPrefix);
    redis.disconnect();
    otherRedis.disconnect();
  });

  const key = () => `agent_run_slots:${owner}`;

  test('replicas share one count and admit exactly the limit under a race', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 === 0 ? replica : otherReplica).acquire(owner, `run-${index}`, 5, 60_000),
      ),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(5);
    expect(await redis.zcard(key())).toBe(5);
  });

  test('holding an id again renews it without counting it twice', async () => {
    expect(await replica.acquire(owner, 'run-1', 1, 60_000)).toEqual({ ok: true, held: 1 });
    expect(await otherReplica.acquire(owner, 'run-1', 1, 60_000)).toEqual({ ok: true, held: 1 });
    await otherReplica.adopt(owner, 'run-1', 60_000);

    expect(await replica.acquire(owner, 'run-2', 1, 60_000)).toEqual({ ok: false, held: 1 });
  });

  test('adopting admitted work ignores the limit', async () => {
    await replica.acquire(owner, 'run-1', 1, 60_000);

    await otherReplica.adopt(owner, 'resp_resumed', 60_000);

    expect(await redis.zcard(key())).toBe(2);
  });

  test('a slot whose replica crashed lapses after its lease', async () => {
    await replica.acquire(owner, 'run-crashed', 1, 300);
    expect(await otherReplica.acquire(owner, 'run-2', 1, 60_000)).toEqual({ ok: false, held: 1 });

    await new Promise((done) => setTimeout(done, 400));

    expect(await otherReplica.acquire(owner, 'run-2', 1, 60_000)).toEqual({ ok: true, held: 1 });
  });

  test('the set expires with its longest lease, and goes away once empty', async () => {
    await replica.acquire(owner, 'short', 10, 1_000);
    await replica.acquire(owner, 'long', 10, 60_000);
    await replica.acquire(owner, 'short', 10, 1_000);

    const ttl = await redis.pttl(key());
    expect(ttl).toBeGreaterThan(50_000);
    expect(ttl).toBeLessThanOrEqual(60_000);

    await otherReplica.release(owner, 'short');
    await otherReplica.release(owner, 'long');
    expect(await redis.exists(key())).toBe(0);
  });

  test('a transfer moves the slot to the durable id without changing the count', async () => {
    await replica.acquire(owner, 'request-1', 1, 60_000);

    await replica.transfer(owner, 'request-1', 'resp_1', 60_000);

    expect(await redis.zrange(key(), 0, -1)).toEqual(['resp_1']);
    await otherReplica.release(owner, 'resp_1');
    expect(await otherReplica.acquire(owner, 'run-2', 1, 60_000)).toEqual({ ok: true, held: 1 });
  });

  test('a background response admitted on one replica runs on another without a second slot', async () => {
    const workers = new WeakMap<Request, { userId: string; responseId: string }>();
    const worker: AgentRunWorker = (req) => workers.get(req);
    let finish!: () => void;
    const finished = new Promise<void>((done) => {
      finish = done;
    });
    const app = (slots: RunSlots) => {
      const concurrency = createAgentRunConcurrency({
        slots,
        max: '1',
        onError: (error) => {
          throw error;
        },
        worker,
      });
      const authenticate: RequestHandler = (req, _res, next) => {
        Object.assign(req, { user: { id: owner } });
        const responseId = req.get('x-test-worker');
        if (responseId) workers.set(req, { userId: owner, responseId });
        next();
      };
      const server = express();
      server.post(
        '/runs',
        authenticate,
        concurrency.admit,
        concurrency.run(async (req, res) => {
          if (!req.get('x-test-worker')) {
            await concurrency.transfer(req, 'resp_1');
            res.status(202).json({ id: 'resp_1' });
            return;
          }
          res.status(202).json({ id: 'resp_1' });
          await finished;
        }),
      );
      return server;
    };
    const admitting = app(replica);
    const executing = app(otherReplica);

    await request(admitting).post('/runs').expect(202);
    const work = request(executing)
      .post('/runs')
      .set('x-test-worker', 'resp_1')
      .then((r) => r);
    await new Promise((done) => setTimeout(done, 50));

    expect(await redis.zrange(key(), 0, -1)).toEqual(['resp_1']);
    await request(admitting).post('/runs').expect(429);
    finish();
    await work;
    await new Promise((done) => setTimeout(done, 50));
    expect(await redis.exists(key())).toBe(0);
    await request(admitting).post('/runs').expect(202);
  });
});
