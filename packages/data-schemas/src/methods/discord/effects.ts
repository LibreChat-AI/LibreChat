import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import { discordInboxCiphertext, discordInboxRelease } from './inbox';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createChannelIndexGate } from '../channelIndexes';
import { createDiscordReservations } from './reservation';
import { runAsSystem } from '~/config/tenantContext';
import { createDiscordBuckets } from './buckets';
import { readServerTime } from './clock';
import { tenant } from './authority';

interface Candidate {
  expiresAt: Date;
  eventId: string;
  state: 'queued' | 'processing' | 'reply';
}

export interface DiscordEffectLease {
  applicationId: string;
  eventId: string;
  leaseId: string;
}
export interface DiscordEffectClaim extends DiscordEffectLease {
  stage: 'processing' | 'reply';
  clock?: { serverMs: number; monotonicMs: number };
  leaseUntil: Date;
  encryptedPayload: string;
  expiresAt: Date;
  attempts: number;
  /** Failed processing steps, apart from delivery retries; absent on rows older workers wrote. */
  failures?: number;
  ackDeadline?: Date;
  encryptedReply?: string;
}

function due(now: Date) {
  return {
    expiresAt: { $gt: now },
    $and: [
      { $or: [{ availableAt: null }, { availableAt: { $lte: now } }] },
      { $or: [{ ackReadyAt: null }, { ackReadyAt: { $lte: now } }] },
      {
        $or: [
          { state: { $ne: 'reply' as const } },
          { replyReadyAt: null },
          { replyReadyAt: { $lte: now } },
        ],
      },
      { $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] },
    ],
  };
}

/** Serialize uncommitted effects for one actor and destination. Prepared replies recover separately. */
export function createDiscordEffectStorage(
  db: typeof import('mongoose'),
  readPolicy: () => Promise<Partial<DiscordChannelConfig['inbox']>> = async () => ({}),
) {
  const model = createDiscordInboxModel(db);
  const ready = createChannelIndexGate(() => [model]);
  const reservations = createDiscordReservations(db, model, createDiscordBuckets(db));
  async function releaseTerminal(fence: DiscordEffectLease, state: 'completed' | 'expired') {
    const row = await model
      .findOne({
        tenantId: tenant() ?? null,
        applicationId: fence.applicationId,
        eventId: fence.eventId,
        state,
        'reservation.attempt': { $exists: true },
      })
      .select('tenantId applicationId eventId state reservation')
      .read('primary')
      .lean();
    if (row?.reservation) await reservations.release(row);
  }
  function owned(fence: DiscordEffectLease, now: Date) {
    return {
      tenantId: tenant() ?? null,
      applicationId: channelSnowflakeSchema.parse(fence.applicationId),
      eventId: channelSnowflakeSchema.parse(fence.eventId),
      leaseId: z.uuid().parse(fence.leaseId),
      leaseUntil: { $gt: now },
      expiresAt: { $gt: now },
    };
  }
  return {
    async discover(after?: string): Promise<{ applicationId: string; tenantId?: string } | null> {
      const now = await readServerTime(db);
      const row = await runAsSystem(() =>
        model
          .findOne({
            state: { $in: ['queued', 'processing', 'reply'] },
            ...due(now),
            ...(after ? { applicationId: { $gt: channelSnowflakeSchema.parse(after) } } : {}),
          })
          .select('applicationId tenantId')
          .sort({ applicationId: 1 })
          .read('primary')
          .lean()
          .exec(),
      );
      return row ? { applicationId: row.applicationId, tenantId: row.tenantId ?? undefined } : null;
    },
    async discard(fence: DiscordEffectLease): Promise<boolean> {
      const now = await readServerTime(db);
      const result = await model
        .findOneAndUpdate(
          { ...owned(fence, now), state: { $in: ['processing', 'reply'] } },
          { $set: { state: 'expired' }, $unset: discordInboxRelease },
          {
            returnDocument: 'after',
            projection: { tenantId: 1, applicationId: 1, eventId: 1, state: 1, reservation: 1 },
          },
        )
        .lean();
      if (result?.reservation) await reservations.release(result);
      else if (!result) await releaseTerminal(fence, 'expired');
      return result != null;
    },
    async claim(applicationId: string): Promise<DiscordEffectClaim | null> {
      const partition = {
        tenantId: tenant() ?? null,
        applicationId: channelSnowflakeSchema.parse(applicationId),
      };
      const policy = discordChannelConfigSchema.shape.inbox.parse(await readPolicy());
      await ready();
      const now = await readServerTime(db);
      const expired = await model.updateMany(
        {
          ...partition,
          expiresAt: { $lte: now },
          $or: [
            { applicationSlot: { $exists: true } },
            { 'reservation.attempt': { $exists: true } },
          ],
          state: { $in: ['queued', 'processing', 'reply'] },
        },
        { $set: { state: 'expired' }, $unset: discordInboxRelease },
      );
      if (expired.modifiedCount)
        await reservations.recover(partition, now, policy.recoveryScanLimit);
      // Pick the head of every effect lane before excluding delayed heads. Each prepared reply
      // is independent. Busy lanes never consume the scan budget for eligible work.
      const candidates = await model
        .aggregate<Candidate>([
          {
            $match: {
              ...partition,
              state: { $in: ['queued', 'processing', 'reply'] },
              expiresAt: { $gt: now },
            },
          },
          {
            $project: {
              eventId: 1,
              state: 1,
              actorKey: 1,
              channelKey: 1,
              createdAt: 1,
              leaseUntil: 1,
              availableAt: 1,
              ackReadyAt: 1,
              replyReadyAt: 1,
              expiresAt: 1,
              processing: { $eq: ['$state', 'processing'] },
            },
          },
          { $sort: { processing: -1, createdAt: 1, _id: 1 } },
          {
            $group: {
              _id: {
                $cond: [
                  { $eq: ['$state', 'reply'] },
                  '$eventId',
                  { actor: '$actorKey', channel: '$channelKey' },
                ],
              },
              head: { $first: '$$ROOT' },
            },
          },
          { $replaceRoot: { newRoot: '$head' } },
          { $match: due(now) },
          { $sort: { createdAt: 1, _id: 1 } },
          { $limit: policy.scanLimit },
          {
            $project: {
              eventId: 1,
              state: 1,
              expiresAt: 1,
              _id: 0,
            },
          },
        ])
        .read('primary');
      for (const candidate of candidates) {
        const claimNow = await readServerTime(db);
        const monotonicMs = performance.now();
        const leaseUntil = new Date(
          Math.min(candidate.expiresAt.getTime(), claimNow.getTime() + policy.leaseMs),
        );
        if (leaseUntil <= claimNow) continue;
        const stage = candidate.state === 'reply' ? 'reply' : 'processing';
        const leaseId = randomUUID();
        try {
          const row = await model
            .findOneAndUpdate(
              {
                ...partition,
                ...due(claimNow),
                eventId: candidate.eventId,
                state: candidate.state,
              },
              { $set: { state: stage, leaseId, leaseUntil } },
              { returnDocument: 'after' },
            )
            .select('+encryptedPayload +encryptedReply')
            .lean();
          if (!row) continue;
          if (!row.encryptedPayload || (stage === 'reply' && !row.encryptedReply)) {
            const expired = await model.updateOne(
              { ...partition, eventId: row.eventId, leaseId, state: stage },
              { $set: { state: 'expired' }, $unset: discordInboxRelease },
            );
            if (expired.modifiedCount && row.reservation)
              await reservations.release({ ...row, state: 'expired' });
            continue;
          }
          return {
            applicationId,
            eventId: row.eventId,
            leaseId,
            stage,
            clock: { serverMs: +claimNow, monotonicMs },
            leaseUntil,
            encryptedPayload: row.encryptedPayload,
            expiresAt: row.expiresAt,
            attempts: row.attempts ?? 0,
            failures: row.failures ?? 0,
            ackDeadline: row.ackDeadline,
            encryptedReply: row.encryptedReply,
          };
        } catch (error) {
          if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
        }
      }
      return null;
    },
    async prepare(fence: DiscordEffectLease, encryptedReply: string): Promise<boolean> {
      const ciphertext = discordInboxCiphertext.parse(encryptedReply);
      const now = await readServerTime(db);
      const result = await model.updateOne(
        { ...owned(fence, now), state: 'processing' },
        {
          $set: { state: 'reply', encryptedReply: ciphertext },
          $unset: { leaseUntil: '', leaseId: '', availableAt: '' },
        },
      );
      return result.modifiedCount === 1;
    },
    /** Release a generation poll without charging a retry. Record a delivered input link
     * under the same lease so another worker can continue from the original receipt. */
    async poll(
      fence: DiscordEffectLease,
      availableAt: Date,
      encryptedReply?: string,
    ): Promise<boolean> {
      const now = await readServerTime(db);
      const result = await model.updateOne(
        { ...owned(fence, now), state: 'reply' },
        {
          $set: {
            availableAt: z.date().parse(availableAt),
            ...(encryptedReply != null && {
              encryptedReply: discordInboxCiphertext.parse(encryptedReply),
            }),
          },
          $unset: { leaseId: '', leaseUntil: '' },
        },
      );
      return result.modifiedCount === 1;
    },
    async defer(
      fence: DiscordEffectLease,
      availableAt: Date,
      consumedAckRetry = false,
      countFailure = true,
      /** A failed processing step, counted toward the processing cap as well. */
      processing = false,
    ): Promise<boolean> {
      const nextAvailableAt = z.date().parse(availableAt);
      const now = await readServerTime(db);
      const result = await model.updateOne(
        { ...owned(fence, now), state: { $in: ['processing', 'reply'] } },
        {
          $set: { availableAt: nextAvailableAt },
          ...(countFailure && { $inc: { attempts: 1, ...(processing && { failures: 1 }) } }),
          $unset: { leaseId: '', leaseUntil: '', ...(consumedAckRetry ? { ackDeadline: '' } : {}) },
        },
      );
      return result.modifiedCount === 1;
    },
    async finish(fence: DiscordEffectLease): Promise<boolean> {
      const now = await readServerTime(db);
      const result = await model
        .findOneAndUpdate(
          { ...owned(fence, now), state: 'reply' },
          { $set: { state: 'completed' }, $unset: discordInboxRelease },
          {
            returnDocument: 'after',
            projection: { tenantId: 1, applicationId: 1, eventId: 1, state: 1, reservation: 1 },
          },
        )
        .lean();
      if (result?.reservation) await reservations.release(result);
      else if (!result) await releaseTerminal(fence, 'completed');
      return result != null;
    },
  };
}
