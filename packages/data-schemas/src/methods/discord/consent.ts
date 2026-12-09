import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { ConsentRecord } from '~/models/discord/consent';
import { createApplicationModel } from '~/models/discord/application';
import { createConsentModel } from '~/models/discord/consent';
import { createChannelIndexGate } from '../channelIndexes';
import { finishDiscordConfirmation } from './confirmation';
import { active, tenant } from './authority';
import { readServerTime } from './clock';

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
type PersonalConsent = Pick<
  ConsentRecord,
  | 'linkId'
  | 'revision'
  | 'state'
  | 'expiresAt'
  | 'applicationId'
  | 'guildId'
  | 'installationId'
  | 'channelId'
  | 'actorId'
  | 'bindingRevision'
>;
interface Worker {
  eventId: string;
  leaseUntil: Date;
}
function parseWorker(fence: Worker): { eventId: string; leaseUntil: Date } {
  return {
    eventId: channelSnowflakeSchema.parse(fence.eventId),
    leaseUntil: z.date().parse(fence.leaseUntil),
  };
}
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
      const [row, now] = await Promise.all([
        model
          .findOne({
            ...key,
            $or: [
              { state: 'active' },
              { state: { $in: ['pending', 'accepted'] }, registrationGeneration },
            ],
          })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      return row && row.expiresAt > now && (!row.userId || (await active(db, row.userId, tenant())))
        ? row
        : null;
    },
    async ticket(
      ticketHash: string,
      current: (row: ConsentRecord) => Promise<boolean>,
    ): Promise<ConsentRecord | null> {
      const [row, now] = await Promise.all([
        model
          .findOne({
            ...scope(),
            ticketHash: digest.parse(ticketHash),
            state: { $in: ['pending', 'accepted', 'staged'] },
          })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      return row && row.expiresAt > now && (await current(row)) ? row : null;
    },
    async issue(
      value: DiscordConsentDestination,
      fence: Worker,
      input: { ticketHash: string; linkId: string; expiresAt: Date },
    ): Promise<ConsentRecord | null> {
      const current = locate(value);
      const { bindingRevision, registrationGeneration, ...key } = current;
      const worker = parseWorker(fence);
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
              issuedBy: worker.eventId,
              expiresAt,
            },
          },
          { upsert: true, writeConcern: majority },
        );
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
      }
      const [row, readNow] = await Promise.all([
        model.findOne(key).read('primary').lean(),
        readServerTime(db),
      ]);
      if (!row || BigInt(row.issuedBy) > BigInt(worker.eventId)) return null;
      if (
        row.issuedBy === worker.eventId &&
        !(row.expiresAt > readNow && worker.leaseUntil > readNow)
      )
        return null;
      const [applicationOwner, installationOwner, publishNow] = await Promise.all([
        active(db, value.applicationOwner, tenant()),
        value.applicationOwner === value.installationOwner
          ? true
          : active(db, value.installationOwner, tenant()),
        readServerTime(db),
      ]);
      if (!applicationOwner || !installationOwner) {
        if (row.state === 'empty')
          await model.deleteOne(
            { ...key, revision: row.revision, state: 'empty' },
            { writeConcern: majority },
          );
        return null;
      }
      if (row.issuedBy === worker.eventId && row.state !== 'empty')
        return row.bindingRevision === bindingRevision &&
          row.registrationGeneration === registrationGeneration &&
          row.state !== 'revoked'
          ? row
          : null;
      if (!(worker.leaseUntil > publishNow && expiresAt > publishNow)) return null;
      return model
        .findOneAndUpdate(
          {
            ...key,
            revision: row.revision,
            $or: [
              { state: { $in: ['empty', 'pending', 'revoked'] } },
              { bindingRevision: { $ne: bindingRevision } },
              { state: { $ne: 'active' }, registrationGeneration: { $ne: registrationGeneration } },
              { expiresAt: { $lte: publishNow } },
            ],
          },
          {
            $set: {
              state: 'pending',
              bindingRevision,
              registrationGeneration,
              ticketHash,
              issuedBy: worker.eventId,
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
      const stageNow = await readServerTime(db);
      const stage = await model
        .findOneAndUpdate(
          {
            ...key,
            state: { $in: ['pending', 'staged'] },
            $or: [{ state: 'pending' }, { userId: input.userId }],
            expiresAt: { $gt: stageNow },
          },
          { $set: { state: 'staged', userId: input.userId } },
          { returnDocument: 'after', writeConcern: majority },
        )
        .lean();
      if (!stage) {
        const [accepted, retryNow] = await Promise.all([
          model
            .findOne({
              ...scope(),
              ticketHash: key.ticketHash,
              acceptedFrom: key.revision,
              userId: input.userId,
              confirmationHash,
              state: 'accepted',
            })
            .read('primary')
            .lean(),
          readServerTime(db),
        ]);
        return accepted &&
          accepted.expiresAt > retryNow &&
          (await active(db, input.userId, tenant())) &&
          (await permitted(accepted))
          ? accepted
          : null;
      }
      const staged = { ...key, state: 'staged' as const, userId: input.userId };
      const release = () =>
        model.updateOne(
          staged,
          { $set: { state: 'pending' }, $unset: { userId: '' } },
          { writeConcern: majority },
        );
      try {
        if ((await active(db, input.userId, tenant())) && (await permitted(stage))) {
          const acceptNow = await readServerTime(db);
          return await model
            .findOneAndUpdate(
              { ...staged, expiresAt: { $gt: acceptNow } },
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
      const worker = parseWorker(fence);
      const referenceHash = digest.parse(input.referenceHash);
      const [row, readNow] = await Promise.all([
        model
          .findOne({ ...current, confirmationHash: referenceHash })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      if (
        !row ||
        !(row.expiresAt > readNow) ||
        !row.userId ||
        !(await active(db, row.userId, tenant()))
      )
        return null;
      if (row.state === 'active' && row.confirmedBy === worker.eventId) return row;
      if (row.state !== 'accepted' || row.revision !== z.uuid().parse(input.revision)) return null;
      const applications = createApplicationModel(db);
      const partition = { ...scope(), _id: current.applicationId };
      const confirmExpiresAt = z.date().parse(input.expiresAt);
      const filter = {
        ...partition,
        registrationChange: { $exists: false },
        pendingUntil: { $exists: false },
        'registration.status.state': 'registered',
        $expr: {
          $and: [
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
      let epoch = row.confirmationEpoch ?? 0;
      for (;;) {
        const loopNow = await readServerTime(db);
        if (!(worker.leaseUntil > loopNow)) return null;
        const receipt = {
          token: randomUUID(),
          linkId: row.linkId,
          generation: current.registrationGeneration,
          revision: row.revision,
          epoch,
          eventId: worker.eventId,
          leaseUntil: worker.leaseUntil,
          expiresAt: confirmExpiresAt,
        };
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
        const refreshed = await model
          .findOne({ ...current, linkId: row.linkId, revision: row.revision, state: 'accepted' })
          .select('confirmationEpoch')
          .read('primary')
          .lean();
        if (!refreshed) break;
        epoch = refreshed.confirmationEpoch ?? 0;
      }
      const [confirmed, finalNow] = await Promise.all([
        model
          .findOne({
            ...current,
            linkId: row.linkId,
            userId: row.userId,
            state: 'active',
            confirmedBy: worker.eventId,
          })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      return confirmed && confirmed.expiresAt > finalNow ? confirmed : null;
    },
    async personal(userId: string): Promise<PersonalConsent[]> {
      return model
        .find({ ...scope(), userId, state: { $in: ['accepted', 'active', 'revoked'] } })
        .select(
          'linkId revision state expiresAt applicationId guildId installationId channelId actorId bindingRevision -_id',
        )
        .read('primary')
        .lean();
    },
    async revoke(userId: string, linkId: string, revision: string): Promise<boolean> {
      const result = await model.updateOne(
        {
          ...scope(),
          linkId: z.uuid().parse(linkId),
          userId,
          revision: z.uuid().parse(revision),
          state: { $in: ['accepted', 'active'] },
        },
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
