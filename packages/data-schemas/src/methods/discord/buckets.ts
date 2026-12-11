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
  mode?: 'slots' | DiscordBucketStore['backend'];
  recoveryAt?: Date;
}

export interface DiscordQuota {
  id: string;
  limit: number;
  expires: Date;
  deadline: Date;
}

export interface DiscordBucketStore {
  readonly backend: 'mongo' | 'redis';
  reserve: (bucket: DiscordQuota, attempt: string) => Promise<boolean>;
  release: (ids: string[], attempt: string) => Promise<void>;
}

/** One atomic counter per tenant/application/scope. Reservations are owned by an admission attempt. */
export function createDiscordBuckets(db: typeof import('mongoose')): DiscordBucketStore & {
  enter(
    applicationId: string,
    mode: 'slots' | DiscordBucketStore['backend'],
    expires: Date,
    compatible: () => Promise<boolean>,
  ): Promise<boolean>;
  canRecover(applicationId: string): Promise<boolean>;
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
    backend: 'mongo',
    /** Pin the writer mode through the last live request, including requests still publishing. */
    async enter(
      applicationId: string,
      mode: 'slots' | DiscordBucketStore['backend'],
      expires: Date,
      compatible: () => Promise<boolean>,
    ) {
      await ready();
      const id = modeKey(applicationId);
      const current = await model.updateOne(
        {
          _id: id,
          mode,
          $expr: { $and: [{ $gt: ['$purgeAt', '$$NOW'] }, { $gt: [expires, '$$NOW'] }] },
        },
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
      await runAsSystem(() =>
        model
          .updateOne(
            { _id: id },
            { $setOnInsert: { tenantId: partition, purgeAt: new Date(0) } },
            { upsert: true },
          )
          .exec(),
      );
      const claimed = await model.updateOne(
        { _id: id, $expr: { $and: [available, { $gt: [expires, '$$NOW'] }] } },
        { $set: { mode }, $max: { purgeAt: expires } },
      );
      return claimed.matchedCount === 1;
    },
    async canRecover(applicationId: string) {
      const row = await model.updateOne(
        {
          _id: modeKey(applicationId),
          $expr: { $lte: [{ $ifNull: ['$recoveryAt', new Date(0)] }, '$$NOW'] },
        },
        [{ $set: { recoveryAt: { $add: ['$$NOW', 1000] } } }],
        { updatePipeline: true },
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
      const initialized = await runAsSystem(() =>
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
      if (!initialized.upsertedCount)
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
