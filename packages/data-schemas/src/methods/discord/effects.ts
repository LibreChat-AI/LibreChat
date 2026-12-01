import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import { discordInboxCiphertext, discordInboxRelease } from './inbox';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createChannelIndexGate } from '../channelIndexes';
import { tenant } from './authority';

interface Candidate {
  leaseUntil: Date;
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
        $expr: {
          $and: [
            { $gt: ['$expiresAt', '$$NOW'] },
            { $lte: [{ $ifNull: ['$availableAt', new Date(0)] }, '$$NOW'] },
            { $lte: [{ $ifNull: ['$leaseUntil', new Date(0)] }, '$$NOW'] },
          ],
        },
      };
      // Pick the head of every effect lane before excluding delayed heads. Each prepared reply
      // is independent. Busy lanes never consume the scan budget for eligible work.
      const candidates = await model
        .aggregate<Candidate>([
          {
            $match: {
              ...partition,
              state: { $in: ['queued', 'processing', 'reply'] },
              $expr: { $gt: ['$expiresAt', '$$NOW'] },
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
          { $match: due },
          { $sort: { createdAt: 1, _id: 1 } },
          { $limit: policy.scanLimit },
          {
            $project: {
              eventId: 1,
              state: 1,
              _id: 0,
              leaseUntil: { $min: ['$expiresAt', { $add: ['$$NOW', policy.leaseMs] }] },
            },
          },
        ])
        .read('primary');
      for (const candidate of candidates) {
        const stage = candidate.state === 'reply' ? 'reply' : 'processing';
        const leaseId = randomUUID();
        try {
          const row = await model
            .findOneAndUpdate(
              {
                ...partition,
                $expr: { $and: [...due.$expr.$and, { $gt: [candidate.leaseUntil, '$$NOW'] }] },
                eventId: candidate.eventId,
                state: candidate.state,
              },
              { $set: { state: stage, leaseId, leaseUntil: candidate.leaseUntil } },
              { returnDocument: 'after' },
            )
            .select('+encryptedPayload +encryptedReply')
            .lean();
          if (!row) continue;
          if (!row.encryptedPayload || (stage === 'reply' && !row.encryptedReply)) {
            await model.updateOne(
              { ...partition, eventId: row.eventId, leaseId, state: stage },
              { $set: { state: 'expired' }, $unset: discordInboxRelease },
            );
            continue;
          }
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
