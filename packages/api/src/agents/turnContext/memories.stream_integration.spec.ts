import Redis from 'ioredis';
import type { TurnContextPin } from './pin';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { buildToolApprovalPayload } from '../hitl/__fixtures__/approval';
import { createPauseCheck, createPausedMemoryCleaner } from './memories';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { startRedis } from '~/cache/__tests__/outage.helper';
import { buildPendingAction } from '../hitl/policy';

const TEXT = 'lives in Lisbon';
const user = 'user-1';
const pin: TurnContextPin = {
  messageId: null,
  withheld: [],
  anchor: [
    { key: 'artifacts', value: 'kept' },
    { key: 'memory', value: TEXT, sources: ['one'] },
  ],
  memory: { userId: user, sources: ['one'] },
  memoryUpdates: [TEXT],
  hasMemoryUpdates: true,
};

let redis: Awaited<ReturnType<typeof startRedis>>;
let client: Redis;
let subscriber: Redis;
let manager: GenerationJobManagerClass;

const pause = async (id: string) => {
  await manager.createJob(id, user, id);
  const payload = buildToolApprovalPayload([{ name: 'shell', arguments: {}, tool_call_id: 'c' }]);
  const action = buildPendingAction(payload, { streamId: id, conversationId: id });
  expect(await manager.approvals.pause(id, action, { turnContextPin: pin })).toBe(true);
};
/** Everything Redis holds, whatever its type. */
async function dump(): Promise<string> {
  const keys = await client.keys('*');
  const values = await Promise.all(
    keys.map(async (key) => {
      const type = await client.type(key);
      if (type === 'hash') return client.hgetall(key);
      if (type === 'string') return client.get(key);
      if (type === 'set') return client.smembers(key);
      if (type === 'zset') return client.zrange(key, 0, -1);
      return type === 'stream' ? client.xrange(key, '-', '+') : client.lrange(key, 0, -1);
    }),
  );
  return JSON.stringify(values);
}

beforeAll(async () => {
  redis = await startRedis(false);
}, 30_000);
afterAll(() => redis?.close());

beforeEach(async () => {
  client = new Redis(redis.url);
  subscriber = new Redis(redis.url);
  await client.flushall();
  manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new RedisJobStore(client),
    eventTransport: new RedisEventTransport(client, subscriber),
    isRedis: true,
  });
  manager.initialize();
});
afterEach(async () => {
  await manager.destroy();
  client.disconnect();
  subscriber.disconnect();
});

it('a paused run keeps no memory that is gone', async () => {
  await pause('chat');
  expect(await dump()).toContain(TEXT);
  const clean = createPausedMemoryCleaner(manager);
  await clean(user, undefined, ['one']);
  expect(await dump()).toContain(TEXT);

  await clean(user, undefined, ['two']);
  expect(await dump()).not.toContain(TEXT);
  const job = await manager.getJob('chat');
  expect(job?.status).toBe('requires_action');
  expect(job?.metadata.turnContextPin).toEqual({
    messageId: null,
    withheld: [],
    anchor: [{ key: 'artifacts', value: 'kept' }],
    keepLiveMemory: true,
  });
});

it('a pause that is stored after the memory went does not keep it', async () => {
  manager.setPauseCheck(createPauseCheck({ recheckMemory: (_told, takeOut) => takeOut().then() }));
  await pause('chat');
  expect(await dump()).not.toContain(TEXT);
  expect(await manager.getJobStatus('chat')).toBe('requires_action');
});
