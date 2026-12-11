import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { Cluster, Redis } from 'ioredis';
import { duplicateIoRedisClient } from '~/cache/redisUtils';
import { evalScript } from '~/cache/redisScript';

type RedisClient = Redis | Cluster;
type Settings = Pick<DiscordChannelConfig, 'enabled' | 'worker'>;
const stream = 'discord:{inbox}:wake';
const group = 'workers';
const entries = z.array(z.tuple([z.string(), z.array(z.string())]));
const claimed = z.tuple([z.string(), entries]).rest(z.unknown());
const messages = z.array(z.tuple([z.string(), entries])).nullable();

interface DiscordQueue {
  wake(application: string, event: string): void;
  start(work: () => Promise<boolean>, role?: string): void;
  stop(): Promise<void>;
}
export function createDiscordQueue(deps: {
  redis: RedisClient | null;
  policy: () => Promise<Settings>;
  warn: (event: string) => void;
}): DiscordQueue {
  // The consumer group distributes wakeups. Mongo leases identify individual job owners.
  const name = 'inbox';
  let policy = discordChannelConfigSchema.shape.worker.parse({});
  let settingsKnown = false;
  let initial: Promise<Settings> | undefined;
  let enabled = false;
  let placement: Settings['worker']['placement'] = 'api';
  let reader: RedisClient | undefined;
  let initialized = false;
  let cursor = '0-0';
  let writes = 0;
  let warning = false;
  let awaken: (() => void) | undefined;
  let generation = 0;
  function failed() {
    if (!warning) deps.warn('discord_worker_stream_unavailable');
    warning = true;
  }
  function release() {
    reader?.disconnect();
    reader = undefined;
    initialized = false;
    cursor = '0-0';
  }
  async function read(policy: Settings['worker'], wait: number, drain: boolean): Promise<string[]> {
    if (!deps.redis || deps.redis.status !== 'ready')
      throw new Error('Discord worker stream unavailable');
    if (!reader) {
      const connection = duplicateIoRedisClient(deps.redis, {
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      reader = connection;
      await connection.connect();
      if (reader !== connection) throw new Error('Discord worker stream closed');
    }
    const client = reader;
    if (!initialized) {
      try {
        // ioredis does not identify XGROUP's stream argument as a key for prefixing or cluster routing.
        await evalScript(
          client,
          "return redis.call('XGROUP','CREATE',KEYS[1],ARGV[1],'0','MKSTREAM')",
          1,
          stream,
          group,
        );
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith('BUSYGROUP'))) throw error;
      }
      if (client !== reader) throw new Error('Discord worker stream closed');
      initialized = true;
    }
    const recovered = claimed.parse(
      await client.xautoclaim(
        stream,
        group,
        name,
        policy.reclaimMs,
        cursor,
        'COUNT',
        drain ? 16 : 1,
      ),
    );
    if (client !== reader) throw new Error('Discord worker stream closed');
    cursor = recovered[0];
    if (recovered[1].length) return recovered[1].map(([id]) => id);
    const args = ['GROUP', group, name] as const;
    const tail = ['STREAMS', stream, '>'] as const;
    // A previous wakeup with no Mongo work identifies a stale backlog. Coalesce only
    // already-available hints; blocking consumers each take one fresh wakeup.
    if (drain) {
      const queued = messages.parse(await client.xreadgroup(...args, 'COUNT', 16, ...tail));
      if (queued?.[0]?.[1].length) return queued[0][1].map(([id]) => id);
    }
    const response =
      wait < 200
        ? await client.xreadgroup(...args, 'COUNT', 1, ...tail)
        : await client.xreadgroup(...args, 'COUNT', 1, 'BLOCK', wait - 150, ...tail);
    const received = messages.parse(response);
    return received?.[0]?.[1].map(([id]) => id) ?? [];
  }
  async function bounded<T>(pending: Promise<T>, wait: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Discord worker stream timed out')), wait);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
    }
  }
  async function rest(ms: number, signal: AbortSignal) {
    const sleeper = new AbortController();
    awaken = () => sleeper.abort();
    try {
      await delay(ms, undefined, { signal: AbortSignal.any([signal, sleeper.signal]) });
    } catch (error) {
      if (!sleeper.signal.aborted && !signal.aborted) throw error;
    } finally {
      awaken = undefined;
    }
  }
  let controller: AbortController | undefined;
  let running: Promise<void> | undefined;
  return {
    wake(application: string, event: string) {
      void (async () => {
        if (!settingsKnown || !enabled) {
          initial ??= deps.policy().finally(() => {
            initial = undefined;
          });
          const settings = await initial;
          policy = settings.worker;
          enabled = settings.enabled;
          settingsKnown = true;
        }
        if (!enabled || policy.placement === 'legacy') return;
        if (placement === policy.placement) {
          generation++;
          awaken?.();
        }
        if (deps.redis?.status !== 'ready' || writes >= policy.maxPendingSignals) return;
        writes++;
        try {
          await deps.redis.xadd(
            stream,
            'MAXLEN',
            '~',
            policy.streamLength,
            '*',
            'app',
            application,
            'event',
            event,
          );
        } finally {
          writes--;
        }
      })().catch(failed);
    },
    start(work: () => Promise<boolean>, role?: string) {
      if (running) return;
      placement = role === 'worker' ? 'external' : 'api';
      controller = new AbortController();
      const signal = controller.signal;
      signal.addEventListener('abort', release, { once: true });
      running = (async () => {
        let backoff = 0;
        let batch: string[] = [];
        let drain = false;
        while (!signal.aborted) {
          let wait = 2000;
          try {
            const settings = await deps.policy();
            policy = settings.worker;
            enabled = settings.enabled;
            settingsKnown = true;
            if (signal.aborted) break;
            wait = policy.maxPollMs;
            if (!settings.enabled || policy.placement !== placement) {
              if (reader) release();
              await rest(settings.enabled ? wait : Math.max(30_000, wait), signal);
              continue;
            }
            const before = generation;
            const worked = await work();
            drain = batch.length > 0 && !worked;
            if (batch.length && reader) {
              try {
                await bounded(reader.xack(stream, group, ...batch), wait);
              } catch {
                failed();
                release();
              }
              batch = [];
            }
            if (signal.aborted) break;
            if (worked || generation !== before) {
              backoff = 0;
              continue;
            }
            backoff = Math.min(wait, Math.max(policy.minPollMs, backoff * 2));
            const nextSweep = performance.now() + backoff;
            if (deps.redis) {
              try {
                batch = await bounded(read(policy, backoff, drain), backoff);
                warning = false;
                if (batch.length) continue;
              } catch {
                if (!signal.aborted) failed();
                release();
              }
            }
            const remaining = nextSweep - performance.now();
            if (remaining > 0 && generation === before && !signal.aborted)
              await rest(remaining, signal);
          } catch {
            if (!signal.aborted) {
              deps.warn('discord_worker_step_unavailable');
              await rest(wait, signal);
            }
          }
        }
      })().finally(() => {
        release();
        running = undefined;
      });
    },
    async stop() {
      controller?.abort();
      await running;
    },
  };
}
