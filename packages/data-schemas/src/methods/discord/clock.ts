import { performance } from 'node:perf_hooks';
import type { mongo } from 'mongoose';

interface Sample {
  offset: number;
  expires: number;
}

interface Clock {
  pending?: Promise<Sample>;
}

const clocks = new WeakMap<mongo.MongoClient, Clock>();
// Clock calibration is shared by all Discord leases on this connection.
const lifetime = 30_000;
// Bound midpoint uncertainty to 125 ms, well below the shortest Discord lease (5 seconds).
const maxRoundTrip = 250;

async function calibrate(db: mongo.Db): Promise<Sample> {
  const options = { readPreference: 'primary' as const };
  let start = performance.now();
  let reply;
  try {
    reply = await db.command({ hello: 1 }, options);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 59)) throw error;
    start = performance.now();
    reply = await db.command({ isMaster: 1 }, options);
  }
  const end = performance.now();
  const time = reply.localTime;
  if (!(time instanceof Date) || !Number.isFinite(time.getTime()) || end - start > maxRoundTrip) {
    throw new Error('Discord database clock unavailable');
  }
  return { offset: time.getTime() - (start + end) / 2, expires: start + lifetime };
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
  for (;;) {
    const pending = (clock.pending ??= calibrate(db));
    try {
      const sample = await pending;
      if (clock.pending !== pending) continue;
      const now = performance.now();
      if (now < sample.expires) return new Date(now + sample.offset);
    } catch (error) {
      if (clock.pending === pending) delete clock.pending;
      throw error;
    }
    delete clock.pending;
  }
}
