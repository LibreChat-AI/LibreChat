import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RedisTestClient } from './helpers/redis';
import { clearRedisTestPrefix, createRedisTestClient } from './helpers/redis';
import { RedisEventTransport } from '../implementations/RedisEventTransport';
import { GenerationJobManagerClass } from '../GenerationJobManager';
import { RedisJobStore } from '../implementations/RedisJobStore';
import { waitUntil } from '~/cache/__tests__/outage.helper';

const CLEANUP_INTERVAL_MS = 60_000;
const CLEANUP_ERROR = '[GenerationJobManager] Cleanup error:';

const prefix = `cleanup-shutdown:${randomUUID()}:`;
const unhandled = jest.fn();
let redis: RedisTestClient;
let subscriber: RedisTestClient;
let manager: GenerationJobManagerClass;
/** Lets the held cleanup send its next Redis command. */
let release: () => void;
let finished: jest.Mock;
let logged: jest.SpyInstance;

beforeEach(async () => {
  redis = createRedisTestClient(prefix);
  subscriber = createRedisTestClient(prefix);
  await Promise.all([redis.ping(), subscriber.ping()]);

  const ticks: Array<() => void> = [];
  const start = global.setInterval;
  jest.spyOn(global, 'setInterval').mockImplementation((callback, ms, ...args) => {
    if (ms === CLEANUP_INTERVAL_MS) {
      ticks.push(callback);
    }
    return start(callback, ms, ...args);
  });
  logged = jest.spyOn(logger, 'error').mockImplementation(() => logger);

  const store = new RedisJobStore(redis);
  /** The store has a cleanup timer of its own; only the manager's matters here. */
  jest.spyOn(store, 'initialize').mockResolvedValue();
  const cleanup = store.cleanup.bind(store);
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  finished = jest.fn();
  const entered = jest.spyOn(store, 'cleanup').mockImplementation(async () => {
    await held;
    const count = await cleanup();
    finished();
    return count;
  });

  manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: store,
    eventTransport: new RedisEventTransport(redis, subscriber),
    isRedis: true,
  });
  manager.initialize();

  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
  ticks.forEach((tick) => tick());
  await waitUntil(() => entered.mock.calls.length === 1);
});

afterEach(async () => {
  release();
  process.off('unhandledRejection', unhandled);
  jest.restoreAllMocks();
  await manager.destroy();
  redis.disconnect();
  subscriber.disconnect();
  const admin = createRedisTestClient(prefix);
  await admin.ping();
  await clearRedisTestPrefix(admin, prefix);
  admin.disconnect();
});

test('reports a cleanup that loses Redis instead of leaving an unhandled rejection', async () => {
  await redis.quit();
  release();

  await waitUntil(() =>
    logged.mock.calls.some(([message]) => String(message).startsWith(CLEANUP_ERROR)),
  );
  await new Promise((resolve) => setImmediate(resolve));

  expect(finished).not.toHaveBeenCalled();
  expect(unhandled).not.toHaveBeenCalled();
});

test('lets a running cleanup finish before shutdown gives up Redis', async () => {
  const closed = manager.destroy({ settlementBudgetMs: 5_000 }).then(() => redis.quit());
  release();
  await closed;

  expect(finished).toHaveBeenCalledTimes(1);
  expect(logged).not.toHaveBeenCalled();
  expect(unhandled).not.toHaveBeenCalled();
});
