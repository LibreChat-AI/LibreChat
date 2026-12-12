import { Schema } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { Model } from 'mongoose';
import { createChannelIndexGate } from '../channelIndexes';
import { readServerTime } from './clock';

/** Only internal, hashed routing keys and bounded numerical metadata are stored. */
export interface DiscordPaceState {
  version: string;
  permit?: string;
  writer?: { permit: string; until: number };
  readers?: {
    permit: string;
    until: number;
    threshold?: number;
    instance?: string;
    concurrency?: number;
    bucket: string;
    route: string;
    hint?: string;
    resource?: string;
  }[];
  leasedUntil?: number;
  pausedUntil?: number;
  bucket?: string;
  remaining?: number;
  failures?: number;
  healthPending?: boolean;
  healthObservedAt?: number;
  healthPausedUntil?: number;
  healthKnown?: boolean;
  healthTarget?: string;
  observedAt?: number;
  openings?: number;
  invalid401?: number;
  invalid403?: number;
  invalid429?: number;
}
export interface DiscordPaceStore {
  now(): Promise<number>;
  read(key: string): Promise<DiscordPaceState | null>;
  increment(
    key: string,
    field: 'invalid401' | 'invalid403' | 'invalid429',
    now: number,
    ttl: number,
  ): Promise<void>;
  observeBucket(
    key: string,
    bucket: string,
    observedAt: number,
    ttl: number,
    now?: number,
  ): Promise<void>;
  readMany(keys: string[]): Promise<(DiscordPaceState | undefined)[]>;
  write(
    key: string,
    version: string | undefined,
    next: DiscordPaceState,
    ttl: number,
    now?: number,
  ): Promise<boolean>;
}
interface Document {
  _id: string;
  state?: DiscordPaceState;
  expires: Date;
}
export function createDiscordPaceStore(db: typeof import('mongoose')): DiscordPaceStore {
  const schema = new Schema<Document>(
    { _id: String, state: Schema.Types.Mixed, expires: Date },
    { versionKey: false, writeConcern: { w: 'majority', j: true } },
  );
  schema.index({ expires: 1 }, { expireAfterSeconds: 0 });
  const model: Model<Document> =
    db.models.DiscordPacer ?? db.model<Document>('DiscordPacer', schema);
  const ready = createChannelIndexGate(() => [model]);
  const expiresAt = async (ttl: number, now?: number) =>
    new Date((now ?? +(await readServerTime(db))) + ttl);
  // Upsert by the unique id alone so concurrent first writers cannot collide on a conditional filter.
  const initialize = (key: string, state: DiscordPaceState, expires: Date) =>
    model.updateOne({ _id: key }, { $setOnInsert: { state, expires } }, { upsert: true });
  return {
    now: async () => +(await readServerTime(db)),
    async increment(key, field, now, ttl) {
      await ready();
      await model.updateOne(
        { _id: key },
        {
          $inc: { ['state.' + field]: 1 },
          $set: { 'state.version': randomUUID() },
          $max: { expires: new Date(now + ttl) },
        },
        { upsert: true },
      );
    },
    async read(key) {
      await ready();
      const row = await model.findById(key).read('primary').readConcern('majority').lean();
      return row?.state ?? null;
    },
    async readMany(keys) {
      await ready();
      const rows = await model
        .find({ _id: { $in: keys } }, { state: 1 })
        .read('primary')
        .readConcern('majority')
        .lean();
      const byId = new Map(rows.map((row) => [row._id, row.state]));
      return keys.map((key) => byId.get(key));
    },
    async observeBucket(key, bucket, observedAt, ttl, now) {
      await ready();
      const state = { version: randomUUID(), bucket, observedAt };
      const expires = await expiresAt(ttl, now);
      const filter = {
        _id: key,
        $or: [
          { 'state.observedAt': { $exists: false } },
          { 'state.observedAt': { $lt: observedAt } },
          { 'state.observedAt': observedAt, 'state.bucket': { $exists: false } },
          { 'state.observedAt': observedAt, 'state.bucket': { $lte: bucket } },
        ],
      };
      // An existing mapping normally takes one update. A racing insert must still honor observation order.
      const update = { $set: { state }, $max: { expires } };
      if ((await model.updateOne(filter, update)).matchedCount) return;
      const previous = await model
        .findOneAndUpdate(
          { _id: key },
          { $setOnInsert: { state, expires } },
          {
            upsert: true,
            returnDocument: 'before',
            projection: { 'state.observedAt': 1, 'state.bucket': 1 },
          },
        )
        .lean();
      if (!previous) return;
      const at = previous.state?.observedAt;
      if (
        at != null &&
        (at > observedAt || (at === observedAt && (previous.state?.bucket ?? '') > bucket))
      )
        return;
      // The row was inserted between our first update and initialization.
      await model.updateOne(filter, update);
    },
    async write(key, version, next, ttl, now) {
      await ready();
      const expires = await expiresAt(ttl, now);
      if (!version && (await initialize(key, next, expires)).upsertedCount) return true;
      const result = await model.updateOne(
        { _id: key, 'state.version': version ?? { $exists: false } },
        { $set: { state: next }, $max: { expires } },
      );
      return result.matchedCount === 1;
    },
  };
}
