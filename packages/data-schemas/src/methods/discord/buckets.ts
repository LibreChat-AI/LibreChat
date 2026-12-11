import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from '../channelIndexes';
import { runAsSystem } from '~/config/tenantContext';
import { readServerTime } from './clock';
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
  canRecover(applicationId: string, cooldown: number): Promise<boolean>;
  extend(ids: string[], attempt: string, expires: Date): Promise<boolean>;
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
      const now = await readServerTime(db);
      if (expires <= now) return false;
      const current = await model.updateOne(
        {
          _id: id,
          mode,
          purgeAt: { $gt: now },
        },
        { $max: { purgeAt: expires } },
      );
      if (current.matchedCount) return true;
      if (!(await compatible())) return false;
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
      const at = await readServerTime(db);
      if (expires <= at) return false;
      const claimed = await model.updateOne(
        { _id: id, $or: [{ mode }, { purgeAt: { $lte: at } }] },
        { $set: { mode }, $max: { purgeAt: expires } },
      );
      return claimed.matchedCount === 1;
    },
    async canRecover(applicationId: string, cooldown: number) {
      const now = await readServerTime(db);
      const row = await model.updateOne(
        {
          _id: modeKey(applicationId),
          $or: [{ recoveryAt: { $exists: false } }, { recoveryAt: { $lte: now } }],
        },
        { $set: { recoveryAt: new Date(+now + cooldown) } },
      );
      return row.matchedCount === 1;
    },
    async reserve(bucket: DiscordQuota, attempt: string): Promise<boolean> {
      await ready();
      const member = 'members.' + attempt;
      const now = await readServerTime(db);
      if (bucket.deadline <= now) return false;
      const available = {
        _id: bucket.id,
        used: { $lt: bucket.limit },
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
          earliest: { $gt: now },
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
      if (!initialized.upsertedCount) {
        const saturated = await model
          .findOne({
            _id: bucket.id,
            used: { $gte: bucket.limit },
            earliest: { $lte: now },
          })
          .select('members used')
          .read('primary')
          .lean();
        if (saturated) {
          const members = Object.entries(saturated.members ?? {});
          const live = members.filter(([, end]) => end > now);
          const earliest = live.reduce<Date | undefined>(
            (min, [, end]) => (!min || end < min ? end : min),
            undefined,
          );
          // Match the snapshot so a concurrent release or renewal wins. This scan runs only on saturation.
          await model.updateOne(
            { _id: bucket.id, used: saturated.used, members: saturated.members },
            {
              $set: {
                used: live.length,
                members: Object.fromEntries(live),
                ...(earliest && { earliest }),
              },
              ...(!earliest && { $unset: { earliest: '' } }),
            },
          );
        }
      }
      const at = await readServerTime(db);
      if (bucket.deadline <= at) return false;
      if ((await model.updateOne(available, increment)).matchedCount) return true;
      return Boolean(await model.exists({ _id: bucket.id, [member]: { $gt: at } }).read('primary'));
    },
    async extend(ids, attempt, expires) {
      if (!ids.length) return true;
      const member = 'members.' + attempt;
      const extended = await model.updateMany(
        { _id: { $in: ids }, [member]: { $exists: true } },
        { $set: { [member]: expires }, $max: { purgeAt: expires } },
      );
      return extended.matchedCount === ids.length;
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
