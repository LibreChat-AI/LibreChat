import { randomUUID } from 'node:crypto';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { createDiscordBuckets, DiscordBucketStore, DiscordQuota } from './buckets';
import type { DiscordOccurrence } from '~/models/discord/inbox';
import { readServerTime } from './clock';

type Input = Omit<DiscordOccurrence, 'state' | 'createdAt'> & {
  actorKey: string;
  channelKey: string;
  replay?: string;
};
type Result = 'accepted' | 'capacity' | 'rate_limited' | 'busy';
type Scope = { tenantId: string | null; applicationId: string };
interface Reservations {
  recover: (
    scope: Scope & { eventId?: string },
    now: Date,
    limit: number,
    bucket?: string,
  ) => Promise<void>;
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
  external?: DiscordBucketStore<'redis'>,
): Reservations {
  const rateStore = external ?? counters;
  async function release(row: Row) {
    const reservation = row.reservation;
    if (!reservation) return;
    const { attempt, rates, pending } = reservation;
    const refused = row.state === 'refused';
    await counters.release(refused ? [...pending, ...rates] : pending, attempt);
    if (refused && rates.length && reservation.backend !== 'mongo') {
      // A refused event keeps its recovery marker while its Redis refund is uncertain.
      if (rateStore.backend === 'redis') await rateStore.release(rates, attempt);
      else {
        const reset = Math.ceil(+reservation.deadline / 60_000) * 60_000;
        if (+(await readServerTime(db)) < reset) return;
      }
    }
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

  async function recover(
    scope: Scope & { eventId?: string },
    now: Date,
    limit: number,
    bucket?: string,
  ) {
    const candidates = await model
      .find({
        ...scope,
        'reservation.attempt': { $exists: true },
        ...(bucket && {
          $and: [{ $or: [{ 'reservation.pending': bucket }, { 'reservation.rates': bucket }] }],
        }),
        $or: [
          { state: 'admitting', 'reservation.deadline': { $lte: now } },
          { state: 'direct', leaseUntil: { $lte: now } },
          { state: { $in: ['direct', 'queued', 'processing', 'reply'] }, expiresAt: { $lte: now } },
          { state: { $in: ['refused', 'completed', 'expired'] } },
        ],
      })
      .select('tenantId applicationId eventId state reservation')
      .limit(limit)
      .read('primary')
      .lean();
    await Promise.all(
      candidates.map(async (row) => {
        if (!row.reservation) return;
        if (row.state === 'refused' || row.state === 'completed' || row.state === 'expired') {
          await release(row);
          return;
        }
        const staging = row.state === 'admitting';
        const restore = staging && row.reservation.replay === true;
        let next: Row['state'] = 'expired';
        if (staging) next = restore ? 'completed' : 'refused';
        const changed = await model.updateOne(
          {
            ...scope,
            eventId: row.eventId,
            state: row.state,
            'reservation.attempt': row.reservation.attempt,
            ...(staging
              ? { 'reservation.deadline': { $lte: now } }
              : {
                  $or: [
                    { expiresAt: { $lte: now } },
                    { state: 'direct', leaseUntil: { $lte: now } },
                  ],
                }),
          },
          {
            $set: { state: next },
            $unset: {
              encryptedPayload: '',
              ...(!restore && { encryptedReply: '' }),
              actorKey: '',
              channelKey: '',
              leaseId: '',
              leaseUntil: '',
            },
          },
        );
        if (changed.matchedCount) await release({ ...row, state: next });
      }),
    );
  }

  return {
    recover,
    release,
    async admit(
      row: Input,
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
      const ordered = [...scopes].sort(([a], [b]) => a.localeCompare(b, 'en'));
      const pending = Array.from(ordered, ([id, [limit]]) => ({
        id,
        limit,
        expires: row.expiresAt,
        deadline,
      }));
      const rates = row.replay
        ? []
        : Array.from(ordered, ([id, [, limit]]) => ({
            id: id + '/minute/' + minute,
            limit,
            expires: reset,
            deadline,
          }));
      const reservation = {
        ...(row.replay && { replay: true as const }),
        attempt,
        backend: rateStore.backend,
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
      if (row.replay) {
        const reopened = await model.updateOne(
          {
            ...partition,
            eventId: row.eventId,
            direct: true,
            state: 'completed',
            fingerprint: row.replay,
            reservation: { $exists: false },
            expiresAt: { $gt: await readServerTime(db) },
          },
          {
            $set: {
              state: 'admitting',
              reservation,
              encryptedPayload: row.encryptedPayload,
              actorKey: row.actorKey,
              channelKey: row.channelKey,
              ackDeadline: row.ackDeadline,
              replyReadyAt: row.replyReadyAt,
            },
          },
        );
        if (!reopened.matchedCount) return 'busy';
      } else {
        await model.create({ ...row, state: 'admitting', reservation });
      }
      let repair: Promise<boolean> | undefined;
      const take = async (group: DiscordQuota[], store: DiscordBucketStore) => {
        // Acquire common scopes in the same order so contenders cannot split the last permits.
        const reserve = async (bucket: DiscordQuota) => {
          // A recovered staging writer can only recreate an expired hold. Promotion below
          // can extend an existing member, but cannot recreate one which recovery removed.
          const hold = counters.reserve({ ...bucket, expires: deadline }, attempt);
          if (store.backend === 'mongo') return hold;
          // The durable minute charge remains authoritative across Redis eviction or restart.
          const attempts = await Promise.allSettled([hold, store.reserve(bucket, attempt)]);
          for (const result of attempts) if (result.status === 'rejected') throw result.reason;
          return attempts.every((result) => result.status === 'fulfilled' && result.value);
        };
        const one = async (bucket: DiscordQuota) => {
          if (await reserve(bucket)) return true;
          repair ??= (async () => {
            if (!(await counters.canRecover(partition.applicationId, policy.recoveryCooldownMs)))
              return false;
            await recover(partition, await readServerTime(db), policy.recoveryScanLimit);
            return true;
          })();
          if (!(await repair)) return false;
          await recover(partition, await readServerTime(db), policy.recoveryScanLimit, bucket.id);
          return reserve(bucket);
        };
        for (const bucket of group) if (!(await one(bucket))) return false;
        return true;
      };
      const refuse = async () => {
        const state = row.replay ? 'completed' : 'refused';
        await model.updateOne(owner, {
          $set: { state },
          $unset: {
            encryptedPayload: '',
            actorKey: '',
            channelKey: '',
            ackDeadline: '',
            replyReadyAt: '',
          },
        });
        await release({ ...row, state, reservation });
      };
      let result: 'accepted' | 'capacity' | 'rate_limited' = 'accepted';
      try {
        if (!(await take(rates, rateStore))) result = 'rate_limited';
        else if (!(await take(pending, counters))) result = 'capacity';
      } catch (error) {
        await refuse();
        throw error;
      }
      if (result !== 'accepted') {
        await refuse();
        return (await readServerTime(db)) >= deadline ? 'busy' : result;
      }
      try {
        const extended = await Promise.allSettled([
          counters.extend(reservation.pending, attempt, row.expiresAt),
          counters.extend(reservation.rates, attempt, reset),
        ]);
        for (const result of extended) if (result.status === 'rejected') throw result.reason;
        if (extended.some((result) => result.status === 'fulfilled' && !result.value)) {
          await refuse();
          return 'busy';
        }
        // The primary timestamps admission after all counters are held. Publication
        // below is fenced by this exact attempt, timestamp and the staging deadline.
        const stamped = await model.updateOne(owner, {
          $currentDate: { 'reservation.chargedAt': true },
        });
        if (!stamped.matchedCount) {
          await refuse();
          return 'busy';
        }
      } catch (error) {
        await refuse();
        throw error;
      }
      const at = await readServerTime(db);
      const accepted = await model.updateOne(
        {
          ...owner,
          expiresAt: { $gt: at },
          'reservation.deadline': { $gt: at },
          'reservation.chargedAt': { $lt: deadline },
        },
        row.replay
          ? { $set: { state: 'reply' }, $unset: { direct: '' } }
          : { $set: { state: row.direct ? 'direct' : 'queued' } },
      );
      if (accepted.matchedCount) {
        const published = await readServerTime(db);
        if (row.expiresAt > published) return 'accepted';
        await recover({ ...partition, eventId: row.eventId }, published, policy.recoveryScanLimit);
        return 'busy';
      }
      await refuse();
      return 'busy';
    },
  };
}
