import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '../channelIndexes';

interface Bucket {
  _id: string;
  tenantId?: string;
  used: number;
  members: Record<string, Date>;
  purgeAt: Date;
}

export interface DiscordQuota {
  id: string;
  limit: number;
  expires: Date;
  deadline: Date;
}

export interface DiscordBucketStore {
  reserve: (bucket: DiscordQuota, attempt: string) => Promise<boolean>;
  release: (ids: string[], attempt: string) => Promise<void>;
}

/** One atomic counter per tenant/application/scope. Reservations are owned by an admission attempt. */
export function createDiscordBuckets(db: typeof import('mongoose')): DiscordBucketStore {
  const existing: Model<Bucket> | undefined = db.models.DiscordBucket;
  const schema = new Schema<Bucket>(
    {
      _id: String,
      tenantId: String,
      used: Number,
      members: { type: Map, of: Date },
      purgeAt: Date,
    },
    { versionKey: false, writeConcern: { w: 'majority', j: true } },
  );
  schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  const model: Model<Bucket> = existing ?? db.model('DiscordBucket', schema);
  const ready = createChannelIndexGate(() => [model]);
  return {
    async reserve(bucket: DiscordQuota, attempt: string): Promise<boolean> {
      await ready();
      const member = 'members.' + attempt;
      const available = {
        _id: bucket.id,
        used: { $lt: bucket.limit },
        $expr: { $lt: ['$$NOW', bucket.deadline] },
        [member]: { $exists: false },
      };
      const increment = {
        $inc: { used: 1 },
        $set: { [member]: bucket.expires },
        $max: { purgeAt: bucket.expires },
      };
      if ((await model.updateOne(available, increment)).matchedCount) return true;
      // Initialize by unique key alone. A full bucket never executes a conditional upsert.
      await model.updateOne(
        { _id: bucket.id },
        { $setOnInsert: { used: 0, purgeAt: bucket.expires } },
        { upsert: true },
      );
      if ((await model.updateOne(available, increment)).matchedCount) return true;
      return Boolean(
        await model.findOne({ _id: bucket.id, [member]: { $exists: true } }, { _id: 1 }),
      );
    },
    async release(ids: string[], attempt: string): Promise<void> {
      if (!ids.length) return;
      const member = 'members.' + attempt;
      await model.updateMany(
        { _id: { $in: ids }, [member]: { $exists: true } },
        { $inc: { used: -1 }, $unset: { [member]: '' } },
      );
    },
  };
}
