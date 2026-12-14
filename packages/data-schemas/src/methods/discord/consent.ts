import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type { ConsentRecord } from '~/models/discord/consent';
import { consentCleared as cleared, createConsentModel } from '~/models/discord/consent';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordInboxModel } from '~/models/discord/inbox';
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
const handle = z.string().regex(/^[a-z0-9_.]{2,32}$/);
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
  | 'actorHandle'
>;
export interface DiscordDirectAdmission {
  eventId: string;
  fingerprint: string;
  remainingMs: () => number;
  authority: string;
}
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
const listed = { $in: ['accepted', 'active', 'revoked'] as Array<ConsentRecord['state']> };
const fields =
  'linkId revision state expiresAt applicationId guildId installationId channelId actorId bindingRevision actorHandle';
const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const bound = z.number().int().min(1).max(1000);

export function createDiscordConsentStorage(db: typeof import('mongoose')) {
  const model = createConsentModel(db);
  const ready = createChannelIndexGate(() => [model]);
  const scope = () => ({ tenantId: tenant() ?? null });
  const locate = (value: DiscordConsentDestination) => ({
    ...scope(),
    ...destination.parse(value),
  });
  /**
   * A slot written while a takeover moved the application's member links can keep the previous
   * owner, which then hides it from every later request. It moves to the application's current
   * owner, never to one a request supplies; true when it moved.
   */
  async function converge(
    key: Omit<ReturnType<typeof locate>, 'bindingRevision' | 'registrationGeneration'>,
  ): Promise<boolean> {
    const app = await createApplicationModel(db)
      .findOne({ ...scope(), _id: key.applicationId })
      .select('createdBy')
      .read('primary')
      .lean();
    if (!app || app.createdBy !== key.applicationOwner) return false;
    const moved = await model.updateOne(
      {
        ...scope(),
        installationId: key.installationId,
        channelId: key.channelId,
        actorId: key.actorId,
        applicationOwner: { $ne: app.createdBy },
      },
      { $set: { applicationOwner: app.createdBy } },
      { overwriteImmutable: true, writeConcern: majority },
    );
    return moved.modifiedCount === 1;
  }
  /**
   * Elects one activation of an accepted consent through a receipt on the application record,
   * which serializes it with registration changes and credential rotation. The elector is a
   * worker lease or a browser proof window; either way it activates only while its lease holds.
   */
  async function elect(
    current: ReturnType<typeof locate>,
    row: ConsentRecord,
    worker: Worker,
    expiresAt: Date,
  ): Promise<ConsentRecord | null> {
    const applications = createApplicationModel(db);
    const partition = { ...scope(), _id: current.applicationId };
    const confirmExpiresAt = z.date().parse(expiresAt);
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
  }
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
            // An activated ticket stays readable so its browser can show that linking finished.
            state: { $in: ['pending', 'accepted', 'staged', 'active'] },
          })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      return row && row.expiresAt > now && (await current(row)) ? row : null;
    },
    issue: async function issue(
      value: DiscordConsentDestination,
      fence: Worker | DiscordDirectAdmission,
      input: {
        ticketHash: string;
        linkId: string;
        expiresAt: Date;
        /** The Discord username shown to the browser user; anything else is dropped. */
        actorHandle?: string;
        /** Lets a newer `/link` replace a ticket the browser accepted but never proved. */
        replace?: boolean;
      },
    ): Promise<ConsentRecord | null> {
      const current = locate(value);
      const { bindingRevision, registrationGeneration, ...key } = current;
      const eventId = channelSnowflakeSchema.parse(fence.eventId);
      let deadline: Date;
      if ('fingerprint' in fence) {
        const now = await readServerTime(db);
        const remaining = z.number().finite().parse(fence.remainingMs());
        if (remaining <= 0) return null;
        deadline = new Date(+now + remaining);
        const admitted = await createDiscordInboxModel(db)
          .exists({
            ...scope(),
            applicationId: value.applicationId,
            eventId,
            fingerprint: digest.parse(fence.fingerprint),
            direct: true,
            state: 'direct',
            directAuthority: digest.parse(fence.authority),
            expiresAt: { $gt: now },
            $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $gt: now } }],
          })
          .read('primary');
        if (!admitted) return null;
      } else {
        deadline = z.date().parse(fence.leaseUntil);
      }
      const ticketHash = digest.parse(input.ticketHash);
      const linkId = z.uuid().parse(input.linkId);
      const expiresAt = z.date().parse(input.expiresAt);
      const actorHandle = handle.safeParse(input.actorHandle).data;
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
              issuedBy: eventId,
              expiresAt,
            },
          },
          { upsert: true, writeConcern: majority },
        );
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
        if (await converge(key)) return issue(value, fence, input);
      }
      const [row, readNow] = await Promise.all([
        model.findOne(key).read('primary').lean(),
        readServerTime(db),
      ]);
      if (!row || BigInt(row.issuedBy) > BigInt(eventId)) return null;
      if (row.issuedBy === eventId && !(row.expiresAt > readNow && deadline > readNow)) return null;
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
      if (row.issuedBy === eventId && row.state !== 'empty')
        return row.bindingRevision === bindingRevision &&
          row.registrationGeneration === registrationGeneration &&
          row.state !== 'revoked'
          ? row
          : null;
      if (!(deadline > publishNow && expiresAt > publishNow)) return null;
      const published = await model
        .findOneAndUpdate(
          {
            ...key,
            revision: row.revision,
            $or: [
              // A staged row approved nothing yet; one an accept left behind must not block /link.
              { state: { $in: ['empty', 'pending', 'staged', 'revoked'] } },
              ...(input.replace ? [{ state: 'accepted' as const }] : []),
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
              issuedBy: eventId,
              expiresAt,
              revision: randomUUID(),
              ...(actorHandle && { actorHandle }),
            },
            $unset: {
              userId: '',
              label: '',
              confirmationHash: '',
              confirmedBy: '',
              acceptedFrom: '',
              pinEvents: '',
              ...(!actorHandle && { actorHandle: '' }),
            },
          },
          { returnDocument: 'after', writeConcern: majority },
        )
        .lean();
      const settledAt = await readServerTime(db);
      if (deadline <= settledAt || expiresAt <= settledAt) return null;
      if (published) return published;
      const winner = await model.findOne(key).read('primary').readConcern('majority').lean();
      if (!winner) return null;
      if (winner.revision !== row.revision && BigInt(winner.issuedBy) < BigInt(eventId))
        return issue(value, fence, input);
      return winner.issuedBy === eventId &&
        winner.bindingRevision === bindingRevision &&
        winner.registrationGeneration === registrationGeneration &&
        winner.state === 'pending' &&
        winner.expiresAt > settledAt
        ? winner
        : null;
    },
    async accept(
      input: {
        ticketHash: string;
        revision: string;
        userId: string;
        label: string;
        confirmationHash?: string;
      },
      permitted: (row: ConsentRecord) => Promise<boolean>,
    ): Promise<ConsentRecord | null> {
      const key = {
        ...scope(),
        ticketHash: digest.parse(input.ticketHash),
        revision: z.uuid().parse(input.revision),
      };
      if (!db.isValidObjectId(input.userId)) return null;
      const confirmationHash = digest.optional().parse(input.confirmationHash);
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
              // A replay of this accept, or a restart from the accepted ticket after its
              // identity proof was cancelled or failed.
              $or: [{ acceptedFrom: key.revision }, { revision: key.revision }],
              userId: input.userId,
              ...(confirmationHash && { confirmationHash }),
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
                  ...(confirmationHash && { confirmationHash }),
                  acceptedFrom: key.revision,
                  revision: randomUUID(),
                  pinEvents: [],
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
      input: { referenceHash?: string; revision: string; expiresAt: Date },
    ): Promise<ConsentRecord | null> {
      const current = locate(value);
      const worker = parseWorker(fence);
      const referenceHash = digest.optional().parse(input.referenceHash);
      const [row, readNow] = await Promise.all([
        model
          .findOne({ ...current, ...(referenceHash && { confirmationHash: referenceHash }) })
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
      return elect(current, row, worker, input.expiresAt);
    },
    /**
     * Activates an accepted consent after the browser that accepted it proved, through Discord
     * OAuth, which Discord account it is signed in to. A different account revokes the ticket and
     * detaches the browser user, so someone else's ticket can never link the account that
     * opened it.
     */
    async prove(
      input: {
        ticketHash: string;
        revision: string;
        userId: string;
        actorId: string;
        expiresAt: Date;
        leaseUntil: Date;
      },
      current: (row: ConsentRecord) => Promise<DiscordConsentDestination | null>,
    ): Promise<
      | { ok: true; row: ConsentRecord }
      | { ok: false; code: 'invalid' | 'identity_mismatch' | 'unavailable' }
    > {
      const invalid = { ok: false, code: 'invalid' } as const;
      const actorId = channelSnowflakeSchema.parse(input.actorId);
      if (!db.isValidObjectId(input.userId)) return invalid;
      const key = { ...scope(), ticketHash: digest.parse(input.ticketHash), userId: input.userId };
      const [row, now] = await Promise.all([
        model
          .findOne({ ...key, state: { $in: ['accepted', 'active'] } })
          .read('primary')
          .lean(),
        readServerTime(db),
      ]);
      if (!row || !(row.expiresAt > now) || !(await active(db, input.userId, tenant())))
        return invalid;
      if (row.state === 'active')
        return row.confirmedBy === row.issuedBy && row.actorId === actorId
          ? { ok: true, row }
          : invalid;
      if (row.revision !== z.uuid().parse(input.revision)) return invalid;
      if (row.actorId !== actorId) {
        await model.updateOne(
          { ...key, revision: row.revision, state: 'accepted' },
          {
            $set: { state: 'revoked', revision: randomUUID() },
            $unset: { ...cleared, userId: '' },
          },
          { writeConcern: majority },
        );
        return { ok: false, code: 'identity_mismatch' };
      }
      const live = await current(row);
      if (!live) return { ok: false, code: 'unavailable' };
      const activated = await elect(
        locate(live),
        row,
        { eventId: row.issuedBy, leaseUntil: z.date().parse(input.leaseUntil) },
        input.expiresAt,
      );
      return activated ? { ok: true, row: activated } : { ok: false, code: 'unavailable' };
    },
    /**
     * Counts one PIN attempt per Discord interaction before the PIN is compared. The counted
     * interaction ids are the counter, so a replayed or interleaved retry of any earlier
     * submission never consumes another attempt. Exhausting the limit revokes the ticket.
     */
    async attempt(
      value: DiscordConsentDestination,
      input: { revision: string; eventId: string; max: number },
    ): Promise<'counted' | 'last' | 'repeat' | 'exhausted' | null> {
      const key = {
        ...locate(value),
        state: 'accepted' as const,
        revision: z.uuid().parse(input.revision),
      };
      const eventId = channelSnowflakeSchema.parse(input.eventId);
      const max = z.number().int().min(1).max(10).parse(input.max);
      const counted = await model
        .findOneAndUpdate(
          // The slot at index max - 1 is free only while fewer than max interactions were counted.
          { ...key, pinEvents: { $ne: eventId }, ['pinEvents.' + (max - 1)]: { $exists: false } },
          { $push: { pinEvents: eventId } },
          { returnDocument: 'after', projection: { pinEvents: 1 }, writeConcern: majority },
        )
        .lean();
      // `last` is the final allowed attempt: a wrong code there ends the ticket.
      if (counted) return (counted.pinEvents?.length ?? 0) >= max ? 'last' : 'counted';
      const row = await model.findOne(key).select('pinEvents').read('primary').lean();
      if (!row) return null;
      // A retried interaction reports what it was counted as, so a final wrong attempt whose
      // exhaustion did not land is still recognized as final.
      if (row.pinEvents?.includes(eventId))
        return row.pinEvents.indexOf(eventId) >= max - 1 ? 'last' : 'repeat';
      await model.updateOne(
        { ...key, ['pinEvents.' + (max - 1)]: { $exists: true } },
        { $set: { state: 'revoked', revision: randomUUID() }, $unset: cleared },
        { writeConcern: majority },
      );
      return 'exhausted';
    },
    /** Ends a ticket whose final allowed code attempt did not match. */
    async exhaust(value: DiscordConsentDestination, revision: string): Promise<void> {
      await model.updateOne(
        { ...locate(value), state: 'accepted', revision: z.uuid().parse(revision) },
        { $set: { state: 'revoked', revision: randomUUID() }, $unset: cleared },
        { writeConcern: majority },
      );
    },
    async personal(userId: string): Promise<PersonalConsent[]> {
      return model
        .find({ ...scope(), userId, state: listed })
        .select(fields + ' -_id')
        .read('primary')
        .lean();
    },
    /** Keyset page by `_id`; `next` is the last returned row's id when more rows follow. */
    async page(
      userId: string,
      input: { after?: string; limit: number },
    ): Promise<{ rows: PersonalConsent[]; next: string | null }> {
      const limit = bound.parse(input.limit);
      const after = input.after === undefined ? undefined : objectId.parse(input.after);
      const found = await model
        .find({
          ...scope(),
          userId,
          state: listed,
          ...(after && { _id: { $gt: new db.Types.ObjectId(after) } }),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .select(fields)
        .read('primary')
        .lean();
      const page = found.slice(0, limit);
      return {
        rows: page.map(({ _id, ...row }) => row),
        next: found.length > limit ? String(page[page.length - 1]._id) : null,
      };
    },
    /**
     * Stored counts over every row: `attention` is the unexpired accepted rows waiting for a
     * code. Whether a live row is usable is the caller's rule; it reads them through `live`.
     */
    async tally(userId: string): Promise<{ total: number; active: number; attention: number }> {
      const now = await readServerTime(db);
      const owner = { ...scope(), userId };
      const [total, active, attention] = await Promise.all([
        model.countDocuments({ ...owner, state: listed }).read('primary'),
        model
          .countDocuments({ ...owner, state: 'active', expiresAt: { $gt: now } })
          .read('primary'),
        model
          .countDocuments({ ...owner, state: 'accepted', expiresAt: { $gt: now } })
          .read('primary'),
      ]);
      return { total, active, attention };
    },
    /** Keyset page of the user's unexpired active rows by `_id`, for a caller's health check. */
    async live(
      userId: string,
      input: { after?: string; limit: number },
    ): Promise<{ rows: PersonalConsent[]; next: string | null }> {
      const limit = bound.parse(input.limit);
      const after = input.after === undefined ? undefined : objectId.parse(input.after);
      const now = await readServerTime(db);
      const found = await model
        .find({
          ...scope(),
          userId,
          state: 'active',
          expiresAt: { $gt: now },
          ...(after && { _id: { $gt: new db.Types.ObjectId(after) } }),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .select(fields)
        .read('primary')
        .lean();
      const page = found.slice(0, limit);
      return {
        rows: page.map(({ _id, ...row }) => row),
        next: found.length > limit ? String(page[page.length - 1]._id) : null,
      };
    },
    /**
     * One keyset batch of the user's unexpired active rows, approved rows still awaiting
     * confirmation and approvals the browser is still saving, after the `after` id when given.
     */
    async revocable(
      userId: string,
      limit: number,
      after?: string,
    ): Promise<Array<{ id: string; revision: string; state: 'staged' | 'accepted' | 'active' }>> {
      const now = await readServerTime(db);
      const start = after === undefined ? undefined : objectId.parse(after);
      const rows = await model
        .find({
          ...scope(),
          userId,
          state: { $in: ['staged', 'accepted', 'active'] },
          expiresAt: { $gt: now },
          ...(start && { _id: { $gt: new db.Types.ObjectId(start) } }),
        })
        .sort({ _id: 1 })
        .limit(bound.parse(limit))
        .select('_id revision state')
        .read('primary')
        .lean();
      return rows.map((row) => ({
        id: String(row._id),
        revision: row.revision,
        state: row.state as 'staged' | 'accepted' | 'active',
      }));
    },
    /** Revokes only the exact (id, revision) snapshot; rows created or renewed since are not matched. */
    async revokeMany(
      userId: string,
      rows: Array<{ id: string; revision: string }>,
    ): Promise<number> {
      if (!rows.length) return 0;
      const result = await model.updateMany(
        {
          ...scope(),
          userId,
          state: { $in: ['staged', 'accepted', 'active'] },
          $or: rows.map((row) => ({
            _id: new db.Types.ObjectId(objectId.parse(row.id)),
            revision: z.uuid().parse(row.revision),
          })),
        },
        {
          $set: { state: 'revoked', revision: randomUUID() },
          $unset: cleared,
        },
        { writeConcern: majority },
      );
      return result.modifiedCount;
    },
    async revoke(userId: string, linkId: string, revision: string): Promise<string | null> {
      const next = randomUUID();
      const result = await model.updateOne(
        {
          ...scope(),
          linkId: z.uuid().parse(linkId),
          userId,
          revision: z.uuid().parse(revision),
          state: { $in: ['accepted', 'active'] },
        },
        {
          $set: { state: 'revoked', revision: next },
          $unset: cleared,
        },
        { writeConcern: majority },
      );
      return result.modifiedCount === 1 ? next : null;
    },
  };
}
