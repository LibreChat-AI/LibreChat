import { randomUUID } from 'node:crypto';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { createDiscordBuckets, DiscordBucketStore, DiscordQuota } from './buckets';
import type { DiscordOccurrence } from '~/models/discord/inbox';
import { readServerTime } from './clock';

type Input = Omit<DiscordOccurrence, 'state' | 'createdAt'> & {
  actorKey: string;
  channelKey: string;
};
type Result = 'accepted' | 'capacity' | 'rate_limited' | 'busy';
type Scope = { tenantId: string | null; applicationId: string };
interface Reservations {
  recover: (scope: Scope, now: Date) => Promise<void>;
  release: (row: Row) => Promise<void>;
  admit: (
    row: Input,
    policy: Policy,
    perMinute: NonNullable<Policy['admissionsPerMinute']>,
    now: Date,
    identities: { actor: string; channel: string }[],
  ) => Promise<Result>;
}
type Row = Pick<
  DiscordOccurrence,
  'tenantId' | 'applicationId' | 'eventId' | 'state' | 'reservation'
>;
type Policy = DiscordChannelConfig['inbox'];

export function createDiscordReservations(
  db: typeof import('mongoose'),
  model: Model<DiscordOccurrence>,
  counters: ReturnType<typeof createDiscordBuckets>,
  rateStore: DiscordBucketStore = counters,
): Reservations {
  async function release(row: Row) {
    const reservation = row.reservation;
    if (!reservation) return;
    const { attempt, rates, pending } = reservation;
    const refused = row.state === 'refused';
    if (refused) await rateStore.release(rates, attempt);
    await counters.release(pending, attempt);
    const key = {
      tenantId: row.tenantId ?? null,
      applicationId: row.applicationId,
      eventId: row.eventId,
      'reservation.attempt': attempt,
      state: row.state,
    };
    if (refused) await model.deleteOne(key);
    else await model.updateOne(key, { $unset: { reservation: '' } });
  }

  async function recover(scope: { tenantId: string | null; applicationId: string }, now: Date) {
    // An expired admission can no longer publish after this state transition.
    await model.updateMany(
      { ...scope, state: 'admitting', 'reservation.deadline': { $lte: now } },
      { $set: { state: 'refused' }, $unset: { encryptedPayload: '' } },
    );
    await model.updateMany(
      {
        ...scope,
        state: { $in: ['queued', 'processing', 'reply'] },
        expiresAt: { $lte: now },
        'reservation.attempt': { $exists: true },
      },
      {
        $set: { state: 'expired' },
        $unset: {
          encryptedPayload: '',
          encryptedReply: '',
          actorKey: '',
          channelKey: '',
          leaseId: '',
          leaseUntil: '',
        },
      },
    );
    const rows = await model
      .find({
        ...scope,
        state: { $in: ['refused', 'completed', 'expired'] },
        'reservation.attempt': { $exists: true },
      })
      .select('tenantId applicationId eventId state reservation')
      .limit(8)
      .lean();
    await Promise.all(rows.map(release));
  }

  return {
    recover,
    release,
    async admit(
      row: Omit<DiscordOccurrence, 'state' | 'createdAt'> & {
        actorKey: string;
        channelKey: string;
      },
      policy: Policy,
      perMinute: NonNullable<Policy['admissionsPerMinute']>,
      now: Date,
      identities: { actor: string; channel: string }[],
    ): Promise<'accepted' | 'capacity' | 'rate_limited' | 'busy'> {
      const partition = { tenantId: row.tenantId ?? null, applicationId: row.applicationId };
      const key = JSON.stringify([partition.tenantId, partition.applicationId]);
      const minute = Math.floor(+now / 60_000);
      const reset = new Date((minute + 1) * 60_000);
      const attempt = randomUUID();
      const scopes = new Map<string, [number, number]>([
        [key, [policy.maxPendingPerApplication, perMinute.application]],
      ]);
      for (const { actor, channel } of identities) {
        scopes.set(key + '/actor/' + actor, [policy.maxPendingPerActor, perMinute.actor]);
        scopes.set(key + '/channel/' + channel, [policy.maxPendingPerChannel, perMinute.channel]);
      }
      const deadline = new Date(Math.min(+row.expiresAt, +now + policy.leaseMs, +reset));
      const pending = Array.from(scopes, ([id, [limit]]) => ({
        id,
        limit,
        expires: row.expiresAt,
        deadline,
      }));
      const rates = Array.from(scopes, ([id, [, limit]]) => ({
        id: id + '/minute/' + minute,
        limit,
        expires: reset,
        deadline,
      }));
      const reservation = {
        attempt,
        pending: pending.map((bucket) => bucket.id),
        rates: rates.map((bucket) => bucket.id),
        deadline,
      };
      const owner = {
        ...partition,
        eventId: row.eventId,
        'reservation.attempt': attempt,
        state: 'admitting' as const,
      };
      await model.create({ ...row, state: 'admitting', reservation });
      let recovered = false;
      const take = async (group: DiscordQuota[], store: DiscordBucketStore) => {
        for (const bucket of group) {
          if (await store.reserve(bucket, attempt)) continue;
          if (!recovered) {
            recovered = true;
            if (!(await counters.canRecover(partition.applicationId, now))) return false;
            await recover(partition, await readServerTime(db));
            if (await store.reserve(bucket, attempt)) continue;
          }
          return false;
        }
        return true;
      };
      let result: 'accepted' | 'capacity' | 'rate_limited' = 'accepted';
      if (!(await take(rates, rateStore))) result = 'rate_limited';
      else if (!(await take(pending, counters))) result = 'capacity';
      if (result !== 'accepted') {
        const refused = await model.updateOne(owner, {
          $set: { state: 'refused' },
          $unset: { encryptedPayload: '' },
        });
        if (refused.matchedCount) await release({ ...row, state: 'refused', reservation });
        return (await readServerTime(db)) >= deadline ? 'busy' : result;
      }
      const accepted = await model.updateOne(
        {
          ...owner,
          $expr: {
            $and: [{ $gt: ['$expiresAt', '$$NOW'] }, { $gt: ['$reservation.deadline', '$$NOW'] }],
          },
        },
        { $set: { state: 'queued' } },
      );
      if (accepted.matchedCount) return 'accepted';
      await rateStore.release(reservation.rates, attempt);
      await counters.release(reservation.pending, attempt);
      return 'busy';
    },
  };
}
