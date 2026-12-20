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

interface Measurement {
  start: number;
  time?: Date;
}

async function shardTime(db: mongo.Db): Promise<Measurement> {
  const clocks = db.collection<{ _id: string; now: Date }>('discordClocks');
  const key = { _id: 'clock' };
  const options = { readPreference: 'primary' as const };
  const start = performance.now();
  let rows: { shard?: string; localTime: Date }[];
  try {
    rows = await clocks
      .aggregate<{
        shard?: string;
        localTime: Date;
      }>([{ $collStats: {} }, { $project: { shard: 1, localTime: 1 } }, { $limit: 2 }], options)
      .toArray();
  } catch (error) {
    if (!hasCode(error, 13)) throw error;
    if (!warned) {
      warned = true;
      logger.warn(
        'Discord clock is using a database write. Grant collStats on discordClocks for read-only clock samples.',
      );
    }
    const update = { $currentDate: { now: true as const } };
    let start = performance.now();
    try {
      const row = await clocks.findOneAndUpdate(key, update, {
        upsert: true,
        returnDocument: 'after',
      });
      return { start, time: row?.now };
    } catch (error) {
      if (!hasCode(error, 11000)) throw error;
      start = performance.now();
      const row = await clocks.findOneAndUpdate(key, update, { returnDocument: 'after' });
      return { start, time: row?.now };
    }
  }
  if (rows.length <= 1) return { start, time: rows[0]?.localTime };
  // On a sharded clock collection, use the primary that serves the original v1 singleton.
  const plan = await clocks.find(key, options).explain('executionStats');
  const shards: { shardName?: string; executionStages?: { nReturned?: number } }[] =
    plan.executionStats?.executionStages?.shards ?? [];
  const owners =
    shards.length === 1 ? shards : shards.filter((shard) => shard.executionStages?.nReturned === 1);
  if (owners.length === 0 && plan.executionStats?.nReturned === 0 && shards.length > 1) {
    // Before the singleton exists, v1 could create it on any candidate shard.
    // Accept only a clock range narrow enough for our normal read uncertainty.
    const sampled = performance.now();
    const range = { _id: null, first: { $min: '$localTime' }, last: { $max: '$localTime' } };
    const bounds = await clocks
      .aggregate<{ first: Date; last: Date }>([{ $collStats: {} }, { $group: range }], options)
      .next();
    if (
      bounds?.first instanceof Date &&
      bounds.last instanceof Date &&
      +bounds.last - +bounds.first <= 250
    ) {
      return { start: sampled, time: bounds.first };
    }
  }
  if (owners.length !== 1 || !owners[0].shardName)
    throw new Error('Discord clock shard unavailable');
  const sampled = performance.now();
  const stages = [
    { $collStats: {} },
    { $match: { shard: owners[0].shardName } },
    { $project: { localTime: 1 } },
  ];
  const row = await clocks.aggregate<{ localTime: Date }>(stages, options).next();
  return { start: sampled, time: row?.localTime };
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
    ({ start, time } = await shardTime(db));
  }
  const end = performance.now();
  // A sample delayed by a substantial fraction of the shortest (5 second) lease is unsafe even once.
  if (!(time instanceof Date) || !Number.isFinite(time.getTime()) || end - start >= 1000) {
    throw new Error('Discord database clock unavailable');
  }
  // An asymmetric round trip must never advance a lease clock by half the pool wait: the offset
  // assumes the server read its clock at `end`, so it can only lag. A slow sample, or one from a
  // router (whose monitoring does not report elections on the shard behind it), is reused for at
  // most a second, so a slow primary costs one round trip a second instead of one per read.
  const reuse =
    reply.msg !== 'isdbgrid' && end - start <= 250 ? lifetime : Math.min(lifetime, 1000);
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
      if (clock.pending !== pending) continue;
      delete clock.pending;
      throw error;
    }
    delete clock.pending;
  }
}
