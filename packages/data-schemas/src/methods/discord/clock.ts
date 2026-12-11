import { performance } from 'node:perf_hooks';
import type { mongo } from 'mongoose';

interface Sample {
  offset: number;
  expires: number;
}

const samples = new WeakMap<mongo.Db, Promise<Sample>>();
// Clock calibration is shared by all Discord leases on this connection.
const lifetime = 30_000;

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
  if (!(time instanceof Date) || !Number.isFinite(time.getTime()) || end - start >= lifetime) {
    throw new Error('Discord database clock unavailable');
  }
  return { offset: time.getTime() - (start + end) / 2, expires: start + lifetime };
}

export async function readServerTime(mongoose: typeof import('mongoose')): Promise<Date> {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) {
    throw new Error('Discord database clock unavailable');
  }
  for (;;) {
    let pending = samples.get(db);
    if (!pending) {
      pending = calibrate(db);
      samples.set(db, pending);
    }
    try {
      const sample = await pending;
      const now = performance.now();
      if (now < sample.expires) return new Date(now + sample.offset);
    } catch (error) {
      if (samples.get(db) === pending) samples.delete(db);
      throw error;
    }
    if (samples.get(db) === pending) samples.delete(db);
  }
}
