import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { createChannelIndexGate } from '../channelIndexes';
import { readServerTime } from './clock';

/** Only internal, hashed routing keys and bounded numerical metadata are stored. */
export interface DiscordPaceState {
  version: string;
  permit?: string;
  leasedUntil?: number;
  pausedUntil?: number;
  bucket?: string;
  remaining?: number;
  failures?: number;
  healthPending?: boolean;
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
  readMany(keys: string[]): Promise<(DiscordPaceState | undefined)[]>;
  write(
    key: string,
    version: string | undefined,
    next: DiscordPaceState,
    ttl: number,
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
  return {
    now: async () => +(await readServerTime(db)),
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
    async write(key, version, next, ttl) {
      await ready();
      const expires = new Date(+(await readServerTime(db)) + ttl);
      if (!version) {
        const created = await model.updateOne(
          { _id: key },
          { $setOnInsert: { state: next, expires } },
          { upsert: true },
        );
        if (created.upsertedCount) return true;
      }
      const result = await model.updateOne(
        { _id: key, 'state.version': version ?? { $exists: false } },
        { $set: { state: next }, $max: { expires } },
      );
      return result.modifiedCount === 1;
    },
  };
}
