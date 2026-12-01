import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import { discordInboxCiphertext, discordInboxRelease } from './inbox';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createChannelIndexGate } from '../channelIndexes';
import { tenant } from './authority';

export interface DiscordEffectLease {
  applicationId: string;
  eventId: string;
  leaseId: string;
}
export interface DiscordEffectClaim extends DiscordEffectLease {
  stage: 'processing' | 'reply';
  encryptedPayload: string;
  encryptedReply?: string;
}

/** Serialize uncommitted effects for one actor and destination. Prepared replies recover separately. */
export function createDiscordEffectStorage(
  db: typeof import('mongoose'),
  readPolicy: () => Promise<Partial<DiscordChannelConfig['inbox']>> = async () => ({}),
) {
  const model = createDiscordInboxModel(db);
  const ready = createChannelIndexGate(() => [model]);
  function owned(fence: DiscordEffectLease) {
    return {
      tenantId: tenant() ?? null,
      applicationId: channelSnowflakeSchema.parse(fence.applicationId),
      eventId: channelSnowflakeSchema.parse(fence.eventId),
      leaseId: z.uuid().parse(fence.leaseId),
      $expr: { $and: [{ $gt: ['$leaseUntil', '$$NOW'] }, { $gt: ['$expiresAt', '$$NOW'] }] },
    };
  }
  return {
    async claim(applicationId: string): Promise<DiscordEffectClaim | null> {
      const partition = {
        tenantId: tenant() ?? null,
        applicationId: channelSnowflakeSchema.parse(applicationId),
      };
      const policy = discordChannelConfigSchema.shape.inbox.parse(await readPolicy());
      await ready();
      const now = new Date();
      await model.updateMany(
        {
          ...partition,
          expiresAt: { $lte: now },
          $expr: { $lte: ['$expiresAt', '$$NOW'] },
          applicationSlot: { $exists: true },
          state: { $in: ['queued', 'processing', 'reply'] },
        },
        { $set: { state: 'expired' }, $unset: discordInboxRelease },
      );
      const due = {
        $and: [
          { $or: [{ availableAt: { $exists: false } }, { availableAt: { $lte: now } }] },
          { $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
        ],
      };
      const skipped: Array<{ actorKey: string; channelKey: string; state: { $ne: 'reply' } }> = [];
      for (let scan = 0; scan < policy.scanLimit; scan++) {
        const candidate = await model
          .findOne({
            ...partition,
            ...due,
            state: { $in: ['queued', 'processing', 'reply'] },
            expiresAt: { $gt: now },
            ...(skipped.length ? { $nor: skipped } : {}),
          })
          .sort({ createdAt: 1, _id: 1 })
          .select('state eventId actorKey channelKey')
          .read('primary')
          .lean();
        if (!candidate) return null;
        if (!candidate.actorKey || !candidate.channelKey)
          throw new Error('Pending Discord interaction has no destination');
        const lane = { actorKey: candidate.actorKey, channelKey: candidate.channelKey };
        if (candidate.state !== 'reply') {
          const first = await model
            .findOne({
              ...partition,
              ...lane,
              state: { $in: ['queued', 'processing'] },
              expiresAt: { $gt: now },
            })
            .sort({ createdAt: 1, _id: 1 })
            .select('_id')
            .read('primary')
            .lean();
          if (!first?._id.equals(candidate._id)) {
            skipped.push({ ...lane, state: { $ne: 'reply' } });
            continue;
          }
        }
        const stage = candidate.state === 'reply' ? 'reply' : 'processing';
        const leaseId = randomUUID();
        try {
          const row = await model
            .findOneAndUpdate(
              {
                ...partition,
                ...due,
                _id: candidate._id,
                state: candidate.state,
                $expr: {
                  $and: [
                    { $gt: ['$expiresAt', '$$NOW'] },
                    { $lte: [{ $ifNull: ['$leaseUntil', new Date(0)] }, '$$NOW'] },
                    { $lte: [{ $ifNull: ['$availableAt', new Date(0)] }, '$$NOW'] },
                  ],
                },
              },
              [
                {
                  $set: {
                    state: stage,
                    leaseId,
                    leaseUntil: { $min: ['$expiresAt', { $add: ['$$NOW', policy.leaseMs] }] },
                  },
                },
              ],
              { returnDocument: 'after', updatePipeline: true },
            )
            .select('+encryptedPayload +encryptedReply')
            .lean();
          if (!row) continue;
          if (!row.encryptedPayload || (stage === 'reply' && !row.encryptedReply))
            throw new Error('Incomplete Discord inbox payload');
          return {
            applicationId,
            eventId: row.eventId,
            leaseId,
            stage,
            encryptedPayload: row.encryptedPayload,
            encryptedReply: row.encryptedReply,
          };
        } catch (error) {
          if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
          skipped.push({ ...lane, state: { $ne: 'reply' } });
        }
      }
      return null;
    },
    async prepare(fence: DiscordEffectLease, encryptedReply: string): Promise<boolean> {
      const result = await model.updateOne(
        { ...owned(fence), state: 'processing' },
        {
          $set: { state: 'reply', encryptedReply: discordInboxCiphertext.parse(encryptedReply) },
          $unset: { leaseUntil: '', leaseId: '', availableAt: '' },
        },
      );
      return result.modifiedCount === 1;
    },
    async defer(fence: DiscordEffectLease, availableAt: Date): Promise<boolean> {
      const result = await model.updateOne(
        { ...owned(fence), state: { $in: ['processing', 'reply'] } },
        {
          $set: { availableAt: z.date().parse(availableAt) },
          $unset: { leaseId: '', leaseUntil: '' },
        },
      );
      return result.modifiedCount === 1;
    },
    async finish(fence: DiscordEffectLease): Promise<boolean> {
      const result = await model.updateOne(
        { ...owned(fence), state: 'reply' },
        { $set: { state: 'completed' }, $unset: discordInboxRelease },
      );
      return result.modifiedCount === 1;
    },
  };
}
