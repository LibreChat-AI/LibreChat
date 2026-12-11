import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../packages/api/package.json', import.meta.url));
const { createDiscordQueue } = require('@librechat/api');
const { discordChannelConfigSchema } = require('librechat-data-provider');
const Redis = require('ioredis');

/** Exercise remote notifications, lost notifications, and restart on the durable queue. */
export async function workers(socket) {
  const prefix = 'discord-queue-test:' + randomUUID() + ':';
  const client = socket ? new Redis(socket, { keyPrefix: prefix, maxRetriesPerRequest: 1 }) : null;
  const settings = discordChannelConfigSchema.parse({
    enabled: true,
    worker: { placement: 'external', minPollMs: 20, maxPollMs: 100 },
  });
  const deps = { redis: client, policy: async () => settings, warn: () => {} };
  const writer = createDiscordQueue(deps);
  const reader = createDiscordQueue(deps);
  const waiting = new Set();
  const completed = [];
  let sweeps = 0;
  const until = async (condition) => {
    const signal = AbortSignal.timeout(5000);
    while (!condition()) {
      signal.throwIfAborted();
      await delay(10, undefined, { signal });
    }
  };
  const work = async () => {
    sweeps++;
    const value = waiting.values().next().value;
    if (!value) return false;
    waiting.delete(value);
    completed.push(value);
    return true;
  };
  try {
    if (client) await client.ping();
    reader.start(work, 'worker');
    await until(() => sweeps > 0);
    waiting.add('1');
    writer.wake('101', '1');
    await until(() => completed.length === 1);
    await reader.stop();
    waiting.add('2');
    reader.start(work, 'worker');
    await until(() => completed.length === 2);
    waiting.add('3');
    await until(() => completed.length === 3);
    assert.deepEqual(completed, ['1', '2', '3']);
    if (client) {
      assert.ok((await client.xlen('discord:{inbox}:wake')) > 0);
      const payload = await client.xrange('discord:{inbox}:wake', '-', '+');
      assert.deepEqual(payload[0][1], ['app', '101', 'event', '1']);
    }
    return {
      transport: client ? 'redis-stream' : 'mongo-poll',
      completed: completed.length,
      sweeps,
    };
  } finally {
    await reader.stop();
    await writer.stop();
    if (client) {
      await client.del('discord:{inbox}:wake');
      client.disconnect();
    }
  }
}
