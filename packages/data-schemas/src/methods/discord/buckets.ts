import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '../channelIndexes';
import { runAsSystem } from '~/config/tenantContext';
import { tenant } from './authority';

interface Bucket {
  _id: string;
  tenantId?: string | null;
  used: number;
  members: Record<string, Date>;
  purgeAt: Date;
  earliest?: Date;
  mode?: 'slots' | 'buckets';
  recoveryAt?: Date;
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
export function createDiscordBuckets(db: typeof import('mongoose')): DiscordBucketStore & {
  enter(
    applicationId: string,
    mode: 'slots' | 'buckets',
    expires: Date,
    compatible: () => Promise<boolean>,
  ): Promise<boolean>;
  canRecover(applicationId: string, now: Date): Promise<boolean>;
} {
  const existing: Model<Bucket> | undefined = db.models.DiscordBucket;
  const schema = new Schema<Bucket>(
    {
      _id: String,
      tenantId: String,
      used: Number,
      members: { type: Map, of: Date },
      purgeAt: Date,
      earliest: Date,
      recoveryAt: Date,
      mode: String,
    },
    { versionKey: false, writeConcern: { w: 'majority', j: true } },
  );
  schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  const model: Model<Bucket> = existing ?? db.model('DiscordBucket', schema);
  const ready = createChannelIndexGate(() => [model]);
  const modeKey = (applicationId: string) =>
    JSON.stringify([tenant() ?? null, applicationId]) + '/mode';
  return {
    /** Pin the writer mode through the last live request, including requests still publishing. */
    async enter(
      applicationId: string,
      mode: 'slots' | 'buckets',
      expires: Date,
      compatible: () => Promise<boolean>,
    ) {
      await ready();
      const id = modeKey(applicationId);
      const current = await model.updateOne(
        { _id: id, mode, $expr: { $gt: ['$purgeAt', '$$NOW'] } },
        { $max: { purgeAt: expires } },
      );
      if (current.matchedCount) return true;
      if (!(await compatible())) return false;
      const available = {
        $or: [
          { $eq: ['$mode', mode] },
          { $lte: [{ $ifNull: ['$purgeAt', new Date(0)] }, '$$NOW'] },
        ],
      };
      const partition = tenant() ?? null;
      const row = await runAsSystem(() =>
        model
          .findOneAndUpdate(
            { _id: id },
            [
              {
                $set: {
                  tenantId: { $literal: partition },
                  mode: { $cond: [available, mode, '$mode'] },
                  purgeAt: { $cond: [available, { $max: ['$purgeAt', expires] }, '$purgeAt'] },
                },
              },
            ],
            { upsert: true, updatePipeline: true, returnDocument: 'after' },
          )
          .lean()
          .exec(),
      );
      return row?.mode === mode;
    },
    async canRecover(applicationId: string, now: Date) {
      const row = await model.updateOne(
        {
          _id: modeKey(applicationId),
          $or: [{ recoveryAt: { $exists: false } }, { recoveryAt: { $lte: now } }],
        },
        { $set: { recoveryAt: new Date(+now + 1000) } },
      );
      return row.modifiedCount === 1;
    },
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
        $min: { earliest: bucket.expires },
      };
      if ((await model.updateOne(available, increment)).matchedCount) return true;
      const full = await model
        .exists({
          _id: bucket.id,
          used: { $gte: bucket.limit },
          [member]: { $exists: false },
          $expr: { $gt: ['$earliest', '$$NOW'] },
        })
        .read('primary');
      if (full) return false;
      // Initialize by unique key alone. A full bucket never executes a conditional upsert.
      // The tenant is already part of the id; an extra equality in the upsert filter
      // would prevent MongoDB from retrying a concurrent insert against its unique _id.
      const partition = tenant() ?? null;
      await runAsSystem(() =>
        model
          .updateOne(
            { _id: bucket.id },
            { $setOnInsert: { tenantId: partition, used: 0, purgeAt: bucket.expires } },
            { upsert: true },
          )
          .exec(),
      );
      // Expired members can outlive their occurrence when the retention TTL runs during downtime.
      // Only a saturated bucket with expired members pays for filtering its bounded member set.
      await runAsSystem(() =>
        model
          .updateOne(
            {
              _id: bucket.id,
              tenantId: partition,
              used: { $gte: bucket.limit },
              $expr: { $lte: ['$earliest', '$$NOW'] },
            },
            [
              {
                $set: {
                  live: {
                    $filter: {
                      input: { $objectToArray: { $ifNull: ['$members', {}] } },
                      as: 'm',
                      cond: { $gt: ['$$m.v', '$$NOW'] },
                    },
                  },
                },
              },
              {
                $set: {
                  members: { $arrayToObject: '$live' },
                  used: { $size: '$live' },
                  earliest: { $ifNull: [{ $min: '$live.v' }, '$$REMOVE'] },
                },
              },
              { $unset: 'live' },
            ],
            { updatePipeline: true },
          )
          .exec(),
      );
      if ((await model.updateOne(available, increment)).matchedCount) return true;
      return Boolean(
        await model
          .exists({
            _id: bucket.id,
            $expr: {
              $and: [{ $gt: ['$' + member, '$$NOW'] }, { $gt: [bucket.deadline, '$$NOW'] }],
            },
          })
          .read('primary'),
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
