import { performance } from 'node:perf_hooks';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { mongo } from 'mongoose';
import logger from '~/config/winston';

interface Sample {
  offset: number;
  received: number;
  expires: number;
}

interface Clock {
  pending?: Promise<Sample>;
}

const clocks = new WeakMap<mongo.MongoClient, Clock>();
type Settings = () => Promise<Pick<DiscordChannelConfig, 'inbox'>>;
const settings = new WeakMap<typeof import('mongoose'), Settings>();
const defaults = discordChannelConfigSchema.shape.inbox.parse({});

/** The runtime supplies the base deployment policy. Calibration reads it once per refresh. */
export function configureDiscordClock(db: typeof import('mongoose'), read: Settings): void {
  settings.set(db, read);
}

let warned = false;

function hasCode(error: unknown, code: number): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function shardTime(db: mongo.Db): Promise<Date | undefined> {
  const clocks = db.collection<{ _id: string; now: Date }>('discordClocks');
  try {
    const stages = [
      { $collStats: {} },
      { $sort: { shard: 1 } },
      { $limit: 1 },
      { $project: { localTime: 1 } },
    ];
    const row = await clocks
      .aggregate<{ localTime: Date }>(stages, { readPreference: 'primary' })
      .next();
    return row?.localTime;
  } catch (error) {
    if (!hasCode(error, 13)) throw error;
  }

  if (!warned) {
    warned = true;
    logger.warn(
      'Discord clock is using a database write. Grant collStats on discordClocks for read-only clock samples.',
    );
  }
  const key = { _id: 'clock' };
  const update = { $currentDate: { now: true as const } };
  try {
    return (await clocks.findOneAndUpdate(key, update, { upsert: true, returnDocument: 'after' }))
      ?.now;
  } catch (error) {
    if (!hasCode(error, 11000)) throw error;
    return (await clocks.findOneAndUpdate(key, update, { returnDocument: 'after' }))?.now;
  }
}

async function calibrate(db: mongo.Db, policy?: Settings): Promise<Sample> {
  const lifetime = policy ? (await policy()).inbox.clockRefreshMs : defaults.clockRefreshMs;
  const options = { readPreference: 'primary' as const };
  let start = performance.now();
  let reply;
  try {
    reply = await db.command({ hello: 1 }, options);
  } catch (error) {
    if (!hasCode(error, 59)) throw error;
    start = performance.now();
    reply = await db.command({ isMaster: 1 }, options);
  }
  if (!(reply.isWritablePrimary ?? reply.ismaster)) {
    throw new Error('Discord database primary unavailable');
  }
  let time = reply.localTime;
  if (reply.msg === 'isdbgrid') {
    // All routers must consult the same shard clock, even when their own clocks differ.
    start = performance.now();
    time = await shardTime(db);
  }
  const end = performance.now();
  // A sample delayed by a substantial fraction of the shortest (5 second) lease is unsafe even once.
  if (!(time instanceof Date) || !Number.isFinite(time.getTime()) || end - start >= 1000) {
    throw new Error('Discord database clock unavailable');
  }
  // An asymmetric round trip must never advance a lease clock by half the pool wait.
  // Slow reads retain the server's timestamp for their waiters, without caching the offset.
  const reuse = end - start <= 250 ? lifetime : 0;
  return { offset: time.getTime() - end, received: end, expires: end + reuse };
}

export async function readServerTime(mongoose: typeof import('mongoose')): Promise<Date> {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) {
    throw new Error('Discord database clock unavailable');
  }
  const client = mongoose.connection.getClient();
  let clock = clocks.get(client);
  if (!clock) {
    const state: Clock = {};
    const invalidate = () => {
      delete state.pending;
    };
    client.on('topologyDescriptionChanged', invalidate);
    client.on('topologyClosed', invalidate);
    clocks.set(client, state);
    clock = state;
  }
  const started = performance.now();
  for (;;) {
    const pending = (clock.pending ??= calibrate(db, settings.get(mongoose)));
    try {
      const sample = await pending;
      if (clock.pending !== pending) continue;
      const now = performance.now();
      if (started <= sample.received || now < sample.expires) return new Date(now + sample.offset);
    } catch (error) {
      if (clock.pending === pending) delete clock.pending;
      throw error;
    }
    delete clock.pending;
  }
}
