import { Schema } from 'mongoose';
import { randomUUID } from 'node:crypto';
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
  observeBucket(key: string, bucket: string, observedAt: number, ttl: number): Promise<void>;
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
function replace(next: DiscordPaceState, ttl: number) {
  return {
    $mergeObjects: [
      '$$ROOT',
      {
        state: { $literal: next },
        expires: { $max: ['$expires', { $add: ['$$NOW', ttl] }] },
      },
    ],
  };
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
    async observeBucket(key, bucket, observedAt, ttl) {
      await ready();
      const next = replace({ version: randomUUID(), bucket, observedAt }, ttl);
      // One id-only update orders confirmations across credentials without a client retry loop.
      await model.updateOne(
        { _id: key },
        [
          {
            $replaceWith: {
              $cond: [
                {
                  // Equal server milliseconds across credentials use a stable bucket tie-breaker.
                  $lte: [
                    [{ $ifNull: ['$state.observedAt', -1] }, { $ifNull: ['$state.bucket', ''] }],
                    [observedAt, { $literal: bucket }],
                  ],
                },
                next,
                '$$ROOT',
              ],
            },
          },
        ],
        { upsert: true, updatePipeline: true },
      );
    },
    async write(key, version, next, ttl) {
      await ready();
      const updated = replace(next, ttl);
      // An unversioned contender matches by id, so losing initialization is a no-op.
      const result = await model.updateOne(
        version ? { _id: key, 'state.version': version } : { _id: key },
        [
          {
            $replaceWith: version
              ? updated
              : {
                  $cond: [{ $eq: [{ $type: '$state.version' }, 'missing'] }, updated, '$$ROOT'],
                },
          },
        ],
        { upsert: !version, updatePipeline: true },
      );
      return result.modifiedCount === 1 || result.upsertedCount === 1;
    },
  };
}
