import { Schema } from 'mongoose';
import { randomUUID } from 'node:crypto';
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
  revision?: number;
  incarnation?: string;
  members: Record<string, Date>;
  purgeAt: Date;
  earliest?: Date;
  mode?: 'slots' | DiscordBucketStore['backend'];
  recoveryAt?: Date;
  routing?: string;
}

export interface DiscordQuota {
  id: string;
  limit: number;
  expires: Date;
  deadline: Date;
}

export interface DiscordBucketStore<Backend extends 'mongo' | 'redis' = 'mongo' | 'redis'> {
  readonly backend: Backend;
  reserve: (bucket: DiscordQuota, attempt: string) => Promise<boolean>;
  release: (ids: string[], attempt: string) => Promise<void>;
}

/** One atomic counter per tenant/application/scope. Reservations are owned by an admission attempt. */
export function createDiscordBuckets(db: typeof import('mongoose')): DiscordBucketStore<'mongo'> & {
  enter(
    applicationId: string,
    mode: 'slots' | DiscordBucketStore['backend'],
    expires: Date,
    routes: string[],
    compatible: () => Promise<boolean>,
  ): Promise<string | undefined>;
  canRecover(applicationId: string, cooldown: number): Promise<boolean>;
  extend(ids: string[], attempt: string, expires: Date): Promise<boolean>;
} {
  const existing: Model<Bucket> | undefined = db.models.DiscordBucket;
  const schema = new Schema<Bucket>(
    {
      _id: String,
      tenantId: String,
      used: Number,
      revision: Number,
      incarnation: String,
      members: { type: Map, of: Date },
      purgeAt: Date,
      earliest: Date,
      recoveryAt: Date,
      mode: String,
      routing: String,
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
      routes: string[],
      compatible: () => Promise<boolean>,
    ) {
      await ready();
      const id = modeKey(applicationId);
      const now = await readServerTime(db);
      if (expires <= now) return;
      const active = async (at: Date) => {
        if (expires <= at) return null;
        const filter = { _id: id, mode, purgeAt: { $gt: at } };
        const current = await model
          .findOneAndUpdate(
            { ...filter, routing: routes[0] },
            { $max: { purgeAt: expires } },
            { projection: { routing: 1 }, returnDocument: 'after' },
          )
          .lean();
        if (current || routes.length === 1) return current;
        // A rotating writer may share the retiring lane until its existing pin ends.
        // Only a writer still using that generation as primary can extend the drain.
        return model
          .findOne({ ...filter, routing: { $in: routes.slice(1) }, purgeAt: { $gte: expires } })
          .select('routing')
          .read('primary')
          .lean();
      };
      const current = await active(now);
      if (current?.routing) return current.routing;
      // Another writer may have created the pin and published work since our first read.
      if (!(await compatible())) return (await active(await readServerTime(db)))?.routing;
      const partition = tenant() ?? null;
      const created = await runAsSystem(() =>
        model
          .updateOne(
            { _id: id },
            { $setOnInsert: { tenantId: partition, mode, routing: routes[0], purgeAt: expires } },
            { upsert: true },
          )
          .exec(),
      );
      const at = await readServerTime(db);
      if (expires <= at) return;
      if (created.upsertedCount) return routes[0];
      const claimed = await model.updateOne(
        { _id: id, purgeAt: { $lte: at } },
        { $set: { mode, routing: routes[0] }, $max: { purgeAt: expires } },
      );
      return claimed.matchedCount ? routes[0] : (await active(at))?.routing;
    },
    async canRecover(applicationId: string, cooldown: number) {
      const now = await readServerTime(db);
      const until = new Date(+now + cooldown);
      const row = await model.updateOne(
        {
          _id: modeKey(applicationId),
          purgeAt: { $gte: until },
          $or: [{ recoveryAt: { $exists: false } }, { recoveryAt: { $lte: now } }],
        },
        { $set: { recoveryAt: until } },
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
        $inc: { used: 1, revision: 1 },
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
            {
              $setOnInsert: {
                tenantId: partition,
                used: 0,
                incarnation: randomUUID(),
                purgeAt: bucket.expires,
              },
            },
            { upsert: true },
          )
          .exec(),
      );
      // Expired members can outlive their occurrence when the retention TTL runs during downtime.
      // Only a saturated bucket with expired members pays for filtering its bounded member set.
      for (
        let at = now;
        !initialized.upsertedCount && at < bucket.deadline;
        at = await readServerTime(db)
      ) {
        const [snapshot] = await model
          .aggregate<{
            revision?: number;
            incarnation?: string;
            expired: string[];
            earliest?: Date;
          }>([
            { $match: { _id: bucket.id, used: { $gte: bucket.limit }, earliest: { $lte: at } } },
            { $project: { revision: 1, incarnation: 1, members: { $objectToArray: '$members' } } },
            {
              $project: {
                revision: 1,
                incarnation: 1,
                expired: {
                  $filter: { input: '$members', as: 'm', cond: { $lte: ['$$m.v', at] } },
                },
                live: { $filter: { input: '$members', as: 'm', cond: { $gt: ['$$m.v', at] } } },
              },
            },
            {
              $project: {
                revision: 1,
                incarnation: 1,
                expired: '$expired.k',
                earliest: { $min: '$live.v' },
              },
            },
          ])
          .read('primary');
        if (!snapshot) break;

        // A concurrent reserve, release or promotion invalidates the snapshot. Live members
        // stay in Mongo even when every caller hits an out-of-date saturation hint at once.
        const unset = Object.fromEntries(snapshot.expired.map((key) => ['members.' + key, '']));
        if (!snapshot.earliest) unset.earliest = '';
        const cleaned = await model.updateOne(
          {
            _id: bucket.id,
            revision: snapshot.revision ?? { $exists: false },
            incarnation: snapshot.incarnation ?? { $exists: false },
          },
          {
            $inc: { revision: 1, used: -snapshot.expired.length },
            ...(snapshot.earliest && { $set: { earliest: snapshot.earliest } }),
            ...(Object.keys(unset).length && { $unset: unset }),
          },
        );
        if (cleaned.matchedCount) break;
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
        { _id: { $in: ids }, [member]: { $gt: await readServerTime(db) } },
        { $max: { [member]: expires, purgeAt: expires }, $inc: { revision: 1 } },
      );
      return extended.matchedCount === ids.length;
    },
    async release(ids: string[], attempt: string): Promise<void> {
      if (!ids.length) return;
      const member = 'members.' + attempt;
      await model.updateMany(
        { _id: { $in: ids }, [member]: { $exists: true } },
        { $inc: { used: -1, revision: 1 }, $unset: { [member]: '' } },
      );
    },
  };
}
