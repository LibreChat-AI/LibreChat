import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { ConsentRecord } from '~/models/discord/consent';
import { createApplicationModel } from '~/models/discord/application';
import { createConsentModel } from '~/models/discord/consent';
import { createChannelIndexGate } from '../channelIndexes';
import { finishDiscordConfirmation } from './confirmation';
import { active, tenant } from './authority';

const destination = z.strictObject({
  applicationId: channelSnowflakeSchema,
  guildId: channelSnowflakeSchema,
  installationId: z.uuid(),
  installationOwner: z.string().regex(/^[a-f0-9]{24}$/i),
  applicationOwner: z.string().regex(/^[a-f0-9]{24}$/i),
  channelId: channelSnowflakeSchema,
  actorId: channelSnowflakeSchema,
  bindingRevision: z.uuid(),
  registrationGeneration: z.uuid(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export interface DiscordConsentDestination {
  applicationId: string;
  guildId: string;
  installationId: string;
  installationOwner: string;
  applicationOwner: string;
  channelId: string;
  actorId: string;
  bindingRevision: string;
  registrationGeneration: string;
}
interface Worker {
  eventId: string;
  leaseUntil: Date;
}
function lease(fence: Worker) {
  channelSnowflakeSchema.parse(fence.eventId);
  return { $gt: [z.date().parse(fence.leaseUntil), '$$NOW'] };
}
const live = { $gt: ['$expiresAt', '$$NOW'] };
const majority = { w: 'majority', j: true } as const;

export function createDiscordConsentStorage(db: typeof import('mongoose')) {
  const model = createConsentModel(db);
  const ready = createChannelIndexGate(() => [model]);
  const scope = () => ({ tenantId: tenant() ?? null });
  const locate = (value: DiscordConsentDestination) => ({
    ...scope(),
    ...destination.parse(value),
  });
  return {
    async actor(value: DiscordConsentDestination): Promise<ConsentRecord | null> {
      const { registrationGeneration, ...key } = locate(value);
      const row = await model
        .findOne({
          ...key,
          $or: [
            { state: 'active' },
            { state: { $in: ['pending', 'accepted'] }, registrationGeneration },
          ],
          $expr: live,
        })
        .read('primary')
        .lean();
      return row && (!row.userId || (await active(db, row.userId, tenant()))) ? row : null;
    },
    async ticket(
      ticketHash: string,
      current: (row: ConsentRecord) => Promise<boolean>,
    ): Promise<ConsentRecord | null> {
      const row = await model
        .findOne({
          ...scope(),
          ticketHash: digest.parse(ticketHash),
          state: { $in: ['pending', 'accepted', 'staged'] },
          $expr: live,
        })
        .read('primary')
        .lean();
      return row && (await current(row)) ? row : null;
    },
    async issue(
      value: DiscordConsentDestination,
      fence: Worker,
      input: { ticketHash: string; linkId: string; expiresAt: Date },
    ): Promise<ConsentRecord | null> {
      const current = locate(value);
      const { bindingRevision, registrationGeneration, ...key } = current;
      const ticketHash = digest.parse(input.ticketHash);
      const linkId = z.uuid().parse(input.linkId);
      const expiresAt = z.date().parse(input.expiresAt);
      await ready();
      // Insert only an empty, expiring slot. Publication checks database time even for the first ticket.
      try {
        await model.updateOne(
          key,
          {
            $setOnInsert: {
              bindingRevision,
              registrationGeneration,
              linkId,
              state: 'empty',
              ticketHash,
              revision: randomUUID(),
              issuedBy: fence.eventId,
              expiresAt,
            },
          },
          { upsert: true, writeConcern: majority },
        );
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
      }
      const row = await model
        .findOne({
          ...key,
          $or: [{ issuedBy: { $ne: fence.eventId } }, { $expr: { $and: [live, lease(fence)] } }],
        })
        .read('primary')
        .lean();
      if (!row || BigInt(row.issuedBy) > BigInt(fence.eventId)) return null;
      const [applicationOwner, installationOwner] = await Promise.all([
        active(db, value.applicationOwner, tenant()),
        value.applicationOwner === value.installationOwner
          ? true
          : active(db, value.installationOwner, tenant()),
      ]);
      if (!applicationOwner || !installationOwner) {
        if (row.state === 'empty')
          await model.deleteOne(
            { ...key, revision: row.revision, state: 'empty' },
            { writeConcern: majority },
          );
        return null;
      }
      if (row.issuedBy === fence.eventId && row.state !== 'empty')
        return row.bindingRevision === bindingRevision &&
          row.registrationGeneration === registrationGeneration &&
          row.state !== 'revoked'
          ? row
          : null;
      return model
        .findOneAndUpdate(
          {
            ...key,
            revision: row.revision,
            $expr: { $and: [lease(fence), { $gt: [expiresAt, '$$NOW'] }] },
            $or: [
              { state: { $in: ['empty', 'pending', 'revoked'] } },
              { bindingRevision: { $ne: bindingRevision } },
              { state: { $ne: 'active' }, registrationGeneration: { $ne: registrationGeneration } },
              { $expr: { $lte: ['$expiresAt', '$$NOW'] } },
            ],
          },
          {
            $set: {
              state: 'pending',
              bindingRevision,
              registrationGeneration,
              ticketHash,
              issuedBy: fence.eventId,
              expiresAt,
              revision: randomUUID(),
            },
            $unset: {
              userId: '',
              label: '',
              confirmationHash: '',
              confirmedBy: '',
              acceptedFrom: '',
            },
          },
          { returnDocument: 'after', writeConcern: majority },
        )
        .lean();
    },
    async accept(
      input: {
        ticketHash: string;
        revision: string;
        userId: string;
        label: string;
        confirmationHash: string;
      },
      permitted: (row: ConsentRecord) => Promise<boolean>,
    ): Promise<ConsentRecord | null> {
      const key = {
        ...scope(),
        ticketHash: digest.parse(input.ticketHash),
        revision: z.uuid().parse(input.revision),
      };
      if (!db.isValidObjectId(input.userId)) return null;
      const confirmationHash = digest.parse(input.confirmationHash);
      const label = z.string().min(1).max(200).parse(input.label);
      const stage = await model
        .findOneAndUpdate(
          {
            ...key,
            state: { $in: ['pending', 'staged'] },
            $or: [{ state: 'pending' }, { userId: input.userId }],
            $expr: live,
          },
          { $set: { state: 'staged', userId: input.userId } },
          { returnDocument: 'after', writeConcern: majority },
        )
        .lean();
      if (!stage) {
        const accepted = await model
          .findOne({
            ...scope(),
            ticketHash: key.ticketHash,
            acceptedFrom: key.revision,
            userId: input.userId,
            confirmationHash,
            state: 'accepted',
            $expr: live,
          })
          .read('primary')
          .lean();
        return accepted && (await active(db, input.userId, tenant())) && (await permitted(accepted))
          ? accepted
          : null;
      }
      const staged = { ...key, state: 'staged', userId: input.userId };
      const release = () =>
        model.updateOne(
          staged,
          { $set: { state: 'pending' }, $unset: { userId: '' } },
          { writeConcern: majority },
        );
      try {
        if ((await active(db, input.userId, tenant())) && (await permitted(stage))) {
          return await model
            .findOneAndUpdate(
              { ...staged, $expr: live },
              {
                $set: {
                  state: 'accepted',
                  label,
                  confirmationHash,
                  acceptedFrom: key.revision,
                  revision: randomUUID(),
                },
              },
              { returnDocument: 'after', writeConcern: majority },
            )
            .lean();
        }
      } catch (error) {
        try {
          await release();
        } catch {
          // A retry by the same browser user can recover the staged ticket.
        }
        throw error;
      }
      await release();
      return null;
    },
    async confirm(
      value: DiscordConsentDestination,
      fence: Worker,
      input: { referenceHash: string; revision: string; expiresAt: Date },
    ): Promise<ConsentRecord | null> {
      const current = locate(value);
      const referenceHash = digest.parse(input.referenceHash);
      const row = await model
        .findOne({ ...current, confirmationHash: referenceHash, $expr: live })
        .read('primary')
        .lean();
      if (!row?.userId || !(await active(db, row.userId, tenant()))) return null;
      if (row.state === 'active' && row.confirmedBy === fence.eventId) return row;
      if (row.state !== 'accepted' || row.revision !== z.uuid().parse(input.revision)) return null;
      const applications = createApplicationModel(db);
      const partition = { ...scope(), _id: current.applicationId };
      const receipt = {
        token: randomUUID(),
        linkId: row.linkId,
        generation: current.registrationGeneration,
        revision: row.revision,
        eventId: fence.eventId,
        leaseUntil: fence.leaseUntil,
        expiresAt: z.date().parse(input.expiresAt),
      };
      const filter = {
        ...partition,
        registrationChange: { $exists: false },
        pendingUntil: { $exists: false },
        'registration.status.state': 'registered',
        $expr: {
          $and: [
            lease(fence),
            { $eq: ['$registration.revision', '$revision'] },
            {
              $eq: [
                { $ifNull: ['$registration.generation', '$registration.token'] },
                current.registrationGeneration,
              ],
            },
          ],
        },
      };
      for (;;) {
        const admitted = await applications.updateOne(
          { ...filter, confirmation: { $exists: false } },
          { $set: { confirmation: receipt } },
          { writeConcern: majority },
        );
        if (admitted.modifiedCount) {
          await finishDiscordConfirmation(db, partition, receipt);
          break;
        }
        const previous = await applications
          .findOne(filter)
          .select('+confirmation')
          .read('primary')
          .lean();
        if (!previous) return null;
        if (previous.confirmation)
          await finishDiscordConfirmation(db, partition, previous.confirmation);
      }
      return model
        .findOne({
          ...current,
          linkId: row.linkId,
          userId: row.userId,
          state: 'active',
          confirmedBy: fence.eventId,
          $expr: live,
        })
        .read('primary')
        .lean();
    },
    async revoke(userId: string, linkId: string, revision: string): Promise<boolean> {
      const result = await model.updateOne(
        { ...scope(), linkId: z.uuid().parse(linkId), userId, revision: z.uuid().parse(revision) },
        {
          $set: { state: 'revoked', revision: randomUUID() },
          $unset: { confirmationHash: '', confirmedBy: '', acceptedFrom: '', label: '' },
        },
        { writeConcern: majority },
      );
      return result.modifiedCount === 1;
    },
  };
}
