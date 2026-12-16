import type { DiscordBucketStore } from '@librechat/data-schemas';
import type { RedisScriptClient } from '~/cache/redisScript';
import { evalScript } from '~/cache/redisScript';

const acquire = `
local now = redis.call('TIME')
if tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000) >= tonumber(ARGV[4]) then return 0 end
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 1 end
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('PEXPIREAT', KEYS[1], ARGV[3])
return 1
`;

const refund = "return redis.call('SREM', KEYS[1], ARGV[1])";

/** An absent Redis deployment uses Mongo. A failed configured Redis deployment must fail closed. */
export function createDiscordRateStore(
  client: RedisScriptClient | null,
): DiscordBucketStore<'redis'> | undefined {
  if (!client) return;
  const key = (id: string) => 'discord:admission:' + id;
  return {
    backend: 'redis',
    async reserve(bucket, attempt) {
      return (
        (await evalScript(
          client,
          acquire,
          1,
          key(bucket.id),
          attempt,
          bucket.limit,
          +bucket.expires,
          +bucket.deadline,
        )) === 1
      );
    },
    async release(ids, attempt) {
      await Promise.all(ids.map((id) => evalScript(client, refund, 1, key(id), attempt)));
    },
  };
}
