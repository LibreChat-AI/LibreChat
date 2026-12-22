import { z } from 'zod';
import { channelSnowflakeSchema, discordIconHashSchema } from 'librechat-data-provider';
import type { DiscordRegistration, DiscordCommandName } from 'librechat-data-provider';
import type { ApplicationRecord } from '~/models/discord/application';
import type { DiscordApplicationAuthority } from './admission';
import type { DiscordApplicationRemoval } from './removal';
import { consentCleared, createConsentModel } from '~/models/discord/consent';
import { createApplicationModel } from '~/models/discord/application';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { activeDiscordOwners, active, tenant } from './authority';
import { createBindingModel } from '~/models/discord/binding';
import { createDiscordApplicationRemoval } from './removal';
import { createChannelIndexGate } from '../channelIndexes';
import { finishDiscordConfirmation } from './confirmation';
import { createGuildModel } from '~/models/discord/guild';
import { readServerTime } from './clock';

interface Credentials {
  botUserId: string;
  publicKey: string;
  encryptedBotToken: string;
  encryptedClientSecret: string;
  name?: string;
}

interface Application {
  applicationId: string;
  generation: string;
  credentialEpoch: number;
  createdBy: string;
  revision: string;
  botUserId: string;
  publicKey: string;
  name?: string;
  healthStatus?: 'token_invalid';
  /** A takeover is still moving servers and links; saves and connections finish it first. */
  moving?: true;
}

type Write =
  | { ok: true; application: Application }
  | { ok: false; code: 'changed' | 'owner_unavailable' | 'claim_pending' | 'claim_expired' };

function metadata(record: ApplicationRecord): Application {
  if (!record.botUserId || !record.publicKey || record.pendingUntil) {
    throw new Error('Discord application is unpublished');
  }
  return {
    applicationId: record._id,
    generation: record.generation ?? record.revision,
    credentialEpoch: record.credentialEpoch ?? 0,
    createdBy: record.createdBy,
    revision: record.revision,
    botUserId: record.botUserId,
    publicKey: record.publicKey,
    ...(record.healthStatus && { healthStatus: record.healthStatus }),
    ...(record.movedFrom && { moving: true as const }),
    ...(record.name == null ? {} : { name: record.name }),
  };
}

/**
 * Moves servers, channels and member links to the owner and generation a takeover set. Saves,
 * server connections and account erasure call it before relying on where those rows live.
 */
export async function finishDiscordTransfer(
  db: typeof import('mongoose'),
  record: Pick<ApplicationRecord, '_id' | 'tenantId' | 'createdBy' | 'revision' | 'movedFrom'> & {
    generation?: string;
  },
): Promise<void> {
  const applications = createApplicationModel(db);
  const from = record.movedFrom;
  if (!from) return;
  const tenantId = record.tenantId ?? null;
  const owned = { tenantId, applicationId: record._id };
  const options = { overwriteImmutable: true, writeConcern: { w: 'majority' as const, j: true } };
  const guilds = createGuildModel(db);
  // A server still being connected was authorized for the previous owner; it starts over.
  await guilds.deleteMany({ ...owned, generation: from, state: 'pending' });
  await guilds.updateMany(
    { ...owned, generation: from },
    {
      $set: {
        applicationOwner: record.createdBy,
        generation: record.generation ?? record.revision,
      },
    },
    options,
  );
  // Links carry no generation, so they converge on whoever owns the application once written:
  // a sweep resuming after a later takeover reads the new owner and writes it again.
  const [bindings, consents] = [createBindingModel(db), createConsentModel(db)];
  for (let owner: string | undefined = record.createdBy; owner; ) {
    const moved = { ...owned, applicationOwner: { $ne: owner } };
    const update = { $set: { applicationOwner: owner } };
    await Promise.all([
      bindings.updateMany(moved, update, options),
      consents.updateMany(moved, update, options),
    ]);
    const now = await applications
      .findOne({ _id: record._id, tenantId })
      .select('createdBy')
      .read('primary')
      .lean();
    owner = now && now.createdBy !== owner ? now.createdBy : undefined;
  }
  await applications.updateOne(
    { _id: record._id, tenantId, revision: record.revision, movedFrom: from },
    { $unset: { movedFrom: '' } },
    { writeConcern: options.writeConcern },
  );
}

/** The caller verifies Discord credentials and management permissions before configuration. */
export function createDiscordApplicationStorage(db: typeof import('mongoose')) {
  const applications = createApplicationModel(db);
  const ready = createChannelIndexGate(() => [applications]);
  const remove: DiscordApplicationRemoval = createDiscordApplicationRemoval(db);
  async function finishRegistration(row: ApplicationRecord): Promise<void> {
    const change = row.registrationChange;
    if (!change) return;
    const partition = { _id: row._id, tenantId: row.tenantId ?? null };
    await createConsentModel(db).updateMany(
      {
        tenantId: partition.tenantId,
        applicationId: row._id,
        registrationGeneration: change.previous,
        state: { $in: ['pending', 'staged', 'accepted'] },
      },
      { $set: { state: 'revoked' }, $unset: consentCleared },
      { writeConcern: { w: 'majority', j: true } },
    );
    // The marker closes confirmation before the sweep. Only its writer or a retry
    // of that same transition can publish the replacement registration.
    await applications.updateOne(
      { ...partition, revision: row.revision, 'registrationChange.next.token': change.next.token },
      { $set: { registration: change.next }, $unset: { registrationChange: '' } },
      { writeConcern: { w: 'majority', j: true } },
    );
  }
  const finishTransfer = (record: Parameters<typeof finishDiscordTransfer>[1]): Promise<void> =>
    finishDiscordTransfer(db, record);
  async function finishRotation(record: ApplicationRecord): Promise<Write> {
    await finishTransfer(record);
    // Every reserved or published guild must reject callbacks admitted under older credentials
    // before rotation returns. Replays finish interrupted sweeps, including overlapping rotations.
    const guilds = createGuildModel(db);
    const stale = {
      tenantId: record.tenantId ?? null,
      applicationId: record._id,
      generation: record.generation ?? record.revision,
      credentialEpoch: { $lt: record.credentialEpoch },
    };
    await guilds.deleteMany({ ...stale, state: 'pending' });
    await guilds.updateMany(stale, { $max: { credentialEpoch: record.credentialEpoch } });
    return { ok: true, application: metadata(record) };
  }
  return {
    /** Removes an application at the revision the manager saw, with everything it authorized. */
    remove: remove as DiscordApplicationRemoval,
    async read(applicationId: string): Promise<Application | null> {
      channelSnowflakeSchema.parse(applicationId);
      const row = await applications
        .findOne({
          _id: applicationId,
          tenantId: tenant() ?? null,
          pendingUntil: { $exists: false },
        })
        .read('primary')
        .lean();
      return row && (await active(db, row.createdBy, row.tenantId)) ? metadata(row) : null;
    },
    /** Finishes a takeover still moving the application's servers and links. */
    async settle(applicationId: string): Promise<void> {
      const row = await applications
        .findOne({ _id: applicationId, tenantId: tenant() ?? null, movedFrom: { $exists: true } })
        .read('primary')
        .lean();
      if (row) await finishTransfer(row);
    },
    /** Internal operator service only. The caller authorizes the principal before and after network work. */
    async credentials(applicationId: string): Promise<(Application & Credentials) | null> {
      channelSnowflakeSchema.parse(applicationId);
      const row = await applications
        .findOne({
          _id: applicationId,
          tenantId: tenant() ?? null,
          pendingUntil: { $exists: false },
        })
        .select('+encryptedBotToken +encryptedClientSecret')
        .read('primary')
        .lean();
      if (!row || !(await active(db, row.createdBy, row.tenantId))) return null;
      if (!row.encryptedBotToken || !row.encryptedClientSecret)
        throw new Error('Published Discord credentials missing');
      return {
        ...metadata(row),
        encryptedBotToken: row.encryptedBotToken,
        encryptedClientSecret: row.encryptedClientSecret,
      };
    },
    async registration(
      applicationId: string,
      revision: string,
    ): Promise<DiscordRegistration | null> {
      const load = () =>
        applications
          .findOne({
            _id: applicationId,
            tenantId: tenant() ?? null,
            revision,
            pendingUntil: { $exists: false },
          })
          .select('createdBy tenantId revision +registration +registrationChange +confirmation')
          .read('primary')
          .lean();
      let row = await load();
      if (row?.confirmation) {
        await finishDiscordConfirmation(
          db,
          { _id: applicationId, tenantId: tenant() ?? null },
          row.confirmation,
        );
        row = await load();
      }
      if (row?.registrationChange) {
        await finishRegistration(row);
        row = await load();
      }
      return row && (await active(db, row.createdBy, row.tenantId))
        ? (row.registration ?? null)
        : null;
    },
    async saveRegistration(input: {
      applicationId: string;
      expectedToken?: string;
      value: DiscordRegistration;
      intent?: { name: DiscordCommandName; oldId: string };
    }): Promise<boolean> {
      const { applicationId, expectedToken, value, intent } = input;
      const partition = {
        _id: applicationId,
        tenantId: tenant() ?? null,
        revision: value.revision,
        pendingUntil: { $exists: false },
      };
      const load = () =>
        applications
          .findOne(partition)
          .select('createdBy tenantId revision +registration +registrationChange +confirmation')
          .read('primary')
          .lean();
      let row = await load();
      if (row?.confirmation) {
        await finishDiscordConfirmation(
          db,
          { _id: applicationId, tenantId: tenant() ?? null },
          row.confirmation,
        );
        row = await load();
      }
      if (row?.registrationChange) {
        await finishRegistration(row);
        row = await load();
        if (
          row?.registration?.token === value.token &&
          (await active(db, row.createdBy, row.tenantId))
        )
          return true;
      }
      if (!row || !(await active(db, row.createdBy, row.tenantId))) return false;
      const previous = row.registration;
      const change =
        previous?.status.state === 'registered' &&
        (previous.generation ?? previous.token) !== value.generation
          ? { previous: previous.generation ?? previous.token, next: value }
          : undefined;
      const field = intent && 'registration.intents.' + intent.name;
      const now = field && intent ? await readServerTime(db) : undefined;
      const result = await applications.updateOne(
        {
          ...partition,
          createdBy: row.createdBy,
          registrationChange: { $exists: false },
          confirmation: { $exists: false },
          'registration.token': expectedToken ?? { $exists: false },
          ...(field && intent && now
            ? {
                [field + '.oldId']: intent.oldId,
                [field + '.revision']: value.revision,
                [field + '.version']: value.version,
                [field + '.expiresAt']: { $gt: now.getTime() },
              }
            : {}),
        },
        { $set: change ? { registrationChange: change } : { registration: value } },
        { writeConcern: { w: 'majority', j: true } },
      );
      if (!result.modifiedCount) return false;
      if (change)
        await finishRegistration({ ...row, revision: value.revision, registrationChange: change });
      return true;
    },
    /**
     * Replaces the stored credential envelopes with the same secrets sealed under the current
     * key. Revision, generation and credential epoch stay, so registered commands, admission and
     * consent keep matching. Applies only while the revision and both envelopes are the ones read.
     */
    async reseal(input: {
      applicationId: string;
      revision: string;
      stored: Pick<Credentials, 'encryptedBotToken' | 'encryptedClientSecret'>;
      sealed: Pick<Credentials, 'encryptedBotToken' | 'encryptedClientSecret'>;
    }): Promise<{ ok: true; application: Application } | { ok: false; code: 'changed' }> {
      channelSnowflakeSchema.parse(input.applicationId);
      if (!input.sealed.encryptedBotToken || !input.sealed.encryptedClientSecret)
        throw new TypeError('Invalid Discord application credentials');
      await ready();
      const updated = await applications
        .findOneAndUpdate(
          {
            _id: input.applicationId,
            tenantId: tenant() ?? null,
            revision: input.revision,
            encryptedBotToken: input.stored.encryptedBotToken,
            encryptedClientSecret: input.stored.encryptedClientSecret,
            pendingUntil: { $exists: false },
          },
          {
            $set: {
              encryptedBotToken: input.sealed.encryptedBotToken,
              encryptedClientSecret: input.sealed.encryptedClientSecret,
            },
          },
          { returnDocument: 'after' },
        )
        .lean();
      return updated
        ? { ok: true, application: metadata(updated) }
        : { ok: false, code: 'changed' };
    },
    async configure(input: {
      applicationId: string;
      actorId: string;
      expectedRevision?: string;
      credentials: Credentials;
      operationId: string;
      claimTtlMs: number;
    }): Promise<Write> {
      const { applicationId, actorId, expectedRevision, credentials, claimTtlMs } = input;
      channelSnowflakeSchema.parse(applicationId);
      channelSnowflakeSchema.parse(credentials.botUserId);
      if (
        !/^[a-f\d]{64}$/i.test(credentials.publicKey) ||
        !credentials.encryptedBotToken ||
        !credentials.encryptedClientSecret ||
        (credentials.name?.length ?? 0) > 100
      )
        throw new TypeError('Invalid Discord application credentials');
      if (!Number.isSafeInteger(claimTtlMs) || claimTtlMs < 1000 || claimTtlMs > 3_600_000)
        throw new TypeError('Invalid Discord claim lifetime');
      const tenantId = tenant();
      const partition = { _id: applicationId, tenantId: tenantId ?? null };
      const revision = input.operationId;
      if (
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(revision) ||
        revision === expectedRevision
      )
        throw new TypeError('Invalid Discord publication token');
      const fields = {
        botUserId: credentials.botUserId,
        publicKey: credentials.publicKey,
        encryptedBotToken: credentials.encryptedBotToken,
        encryptedClientSecret: credentials.encryptedClientSecret,
        ...(credentials.name == null ? {} : { name: credentials.name }),
      };
      await ready();
      if (!(await active(db, actorId, tenantId))) return { ok: false, code: 'owner_unavailable' };
      if (expectedRevision !== undefined) {
        const current = await applications
          .findOne({
            ...partition,
            revision: expectedRevision,
            pendingUntil: { $exists: false },
            removing: { $exists: false },
          })
          .select('createdBy generation movedFrom +confirmation')
          .read('primary')
          .lean();
        if (!current) {
          const prior = await applications
            .findOne({ ...partition, revision, pendingUntil: { $exists: false } })
            .read('primary')
            .lean();
          return prior && (await active(db, prior.createdBy, tenantId))
            ? finishRotation(prior)
            : { ok: false, code: 'changed' };
        }
        if (current.createdBy !== actorId && !(await active(db, current.createdBy, tenantId)))
          return { ok: false, code: 'owner_unavailable' };
        if (current.confirmation)
          await finishDiscordConfirmation(db, partition, current.confirmation);
        // A takeover still moving rows finishes first, so the next one starts from settled owners.
        await finishTransfer({ ...current, tenantId, revision: expectedRevision });
        // Another manager saving verified credentials takes the application over, under a new
        // generation its credentials are sealed to; its servers, channels and links move with it.
        const generation = current.generation ?? expectedRevision;
        const transfer =
          current.createdBy === actorId
            ? { generation }
            : {
                createdBy: actorId,
                generation: revision,
                movedFrom: generation,
              };
        const updated = await applications
          .findOneAndUpdate(
            {
              ...partition,
              revision: expectedRevision,
              createdBy: current.createdBy,
              botUserId: credentials.botUserId,
              confirmation: { $exists: false },
              pendingUntil: { $exists: false },
              removing: { $exists: false },
            },
            {
              $set: { ...fields, ...transfer, revision },
              $inc: { credentialEpoch: 1 },
              $unset: { registrationChange: '', healthStatus: '', healthObservedAt: '' },
            },
            { returnDocument: 'after', overwriteImmutable: true },
          )
          .lean();
        const accepted =
          updated ??
          (await applications
            .findOne({
              ...partition,
              createdBy: { $in: [current.createdBy, actorId] },
              revision,
              pendingUntil: { $exists: false },
            })
            .read('primary')
            .lean());
        if (!accepted) return { ok: false, code: 'changed' };
        // A takeover can land after the taker's account erasure swept their applications. It is
        // removed then, before moving anything, as that erasure would have had it come first.
        if (
          accepted.createdBy === actorId &&
          current.createdBy !== actorId &&
          !(await active(db, actorId, tenantId))
        ) {
          await remove(applicationId, accepted.revision);
          return { ok: false, code: 'owner_unavailable' };
        }
        return finishRotation(accepted);
      }
      // Reserve without credentials before rechecking owner admission. Erasure deletes this
      // same record, so a delayed publisher can never recreate a removed owner's secrets.
      try {
        await applications.create({
          _id: applicationId,
          tenantId,
          createdBy: actorId,
          generation: revision,
          revision,
          pendingUntil: new Date(Date.now() + claimTtlMs),
        });
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError && error.code === 11000)) throw error;
        const prior = await applications
          .findOne({ ...partition, createdBy: actorId })
          .read('primary')
          .lean();
        if (!prior) return { ok: false, code: 'changed' };
        if (!prior.pendingUntil)
          return prior.revision === revision
            ? { ok: true, application: metadata(prior) }
            : { ok: false, code: 'changed' };
        if (prior.pendingUntil.getTime() <= Date.now()) {
          const acquired = await applications.updateOne(
            {
              ...partition,
              createdBy: actorId,
              revision: prior.revision,
              pendingUntil: prior.pendingUntil,
            },
            // The taker publishes under its own generation, which its credentials are sealed to.
            {
              $set: {
                revision,
                generation: revision,
                pendingUntil: new Date(Date.now() + claimTtlMs),
              },
            },
            { overwriteImmutable: true },
          );
          if (acquired.matchedCount !== 1) return { ok: false, code: 'claim_expired' };
        } else if (prior.revision !== revision) return { ok: false, code: 'claim_pending' };
      }
      if (!(await active(db, actorId, tenantId))) {
        await applications.deleteOne({
          ...partition,
          createdBy: actorId,
          revision,
          pendingUntil: { $exists: true },
        });
        return { ok: false, code: 'owner_unavailable' };
      }
      const published = await applications
        .findOneAndUpdate(
          { ...partition, createdBy: actorId, revision, pendingUntil: { $gt: new Date() } },
          { $set: fields, $unset: { pendingUntil: '' } },
          { returnDocument: 'after' },
        )
        .lean();
      const current =
        published ??
        (await applications
          .findOne({ ...partition, revision, createdBy: actorId, pendingUntil: { $exists: false } })
          .read('primary')
          .lean());
      if (current) return { ok: true, application: metadata(current) };
      return {
        ok: false,
        code: (await active(db, actorId, tenantId)) ? 'claim_expired' : 'owner_unavailable',
      };
    },
    /** Published applications among `applicationIds` whose images were not read since `before`. */
    async staleIcons(applicationIds: string[], before: Date): Promise<string[]> {
      const ids = z.array(channelSnowflakeSchema).max(100).parse(applicationIds);
      if (ids.length === 0) return [];
      const rows = await applications
        .find({
          tenantId: tenant() ?? null,
          _id: { $in: ids },
          pendingUntil: { $exists: false },
          healthStatus: { $exists: false },
          $or: [{ iconCheckedAt: { $exists: false } }, { iconCheckedAt: { $lt: before } }],
        })
        .select('_id')
        .read('primary')
        .lean();
      return rows.map((row) => row._id);
    },
    /** Claims one image read per window; the claim stands even when the read fails. */
    async claimIcon(applicationId: string, before: Date, at: Date): Promise<boolean> {
      channelSnowflakeSchema.parse(applicationId);
      const result = await applications.updateOne(
        {
          tenantId: tenant() ?? null,
          _id: applicationId,
          pendingUntil: { $exists: false },
          $or: [{ iconCheckedAt: { $exists: false } }, { iconCheckedAt: { $lt: before } }],
        },
        { $set: { iconCheckedAt: at } },
      );
      return result.modifiedCount === 1;
    },
    /**
     * Stores the images read at `at`. With `claimed`, only the read that holds the claim at `at`
     * writes, so a later save or claim wins; without it the write is a fresh verified read.
     */
    async storeIcon(
      applicationId: string,
      at: Date,
      images: { icon?: string; avatar?: string },
      claimed = true,
    ): Promise<boolean> {
      channelSnowflakeSchema.parse(applicationId);
      const icon = discordIconHashSchema.optional().parse(images.icon);
      const avatar = discordIconHashSchema.optional().parse(images.avatar);
      const unset = { ...(!icon && { icon: '' }), ...(!avatar && { avatar: '' }) };
      const result = await applications.updateOne(
        {
          tenantId: tenant() ?? null,
          _id: applicationId,
          pendingUntil: { $exists: false },
          ...(claimed && { iconCheckedAt: at }),
        },
        {
          $set: { iconCheckedAt: at, ...(icon && { icon }), ...(avatar && { avatar }) },
          ...(Object.keys(unset).length > 0 && { $unset: unset }),
        },
      );
      return result.matchedCount === 1;
    },
  };
}

/** Resolve a globally unique Discord app without accepting a tenant from the webhook. */
export function createDiscordApplicationLookup(db: typeof import('mongoose')) {
  const model = createApplicationModel(db);
  return async (id: string): Promise<DiscordApplicationAuthority | null> => {
    const row = await runAsSystem(() =>
      model
        .findOne({ _id: channelSnowflakeSchema.parse(id), pendingUntil: { $exists: false } })
        .select('tenantId publicKey revision generation createdBy botUserId')
        .read('primary')
        .lean()
        .exec(),
    );
    if (!row) return null;
    const owner = await tenantStorage.run({ tenantId: row.tenantId }, () =>
      active(db, row.createdBy, row.tenantId),
    );
    const app = owner ? metadata(row) : null;
    return app
      ? {
          tenantId: row.tenantId,
          publicKey: app.publicKey,
          revision: app.revision,
          generation: app.generation,
        }
      : null;
  };
}

/** The edge receives only keys whose application and owner pass the ordinary ingress lookup. */
export function createDiscordPublicKeys(db: typeof import('mongoose')) {
  const model = createApplicationModel(db);
  let resumeAfter: string | undefined;
  return (
    limit: number,
  ): Promise<{ applications: Array<{ id: string; key: string }>; complete: boolean }> =>
    runAsSystem(async () => {
      const result: Array<{ id: string; key: string }> = [];
      let cursor = resumeAfter;
      const whole = !cursor;
      let remaining = Math.max(256, limit * 2);
      while (remaining > 0) {
        const size = Math.min(256, remaining);
        const page = await model
          .find({
            ...(cursor && { _id: { $gt: cursor } }),
            pendingUntil: { $exists: false },
            publicKey: { $exists: true },
            botUserId: { $exists: true },
          })
          .select('tenantId createdBy publicKey botUserId')
          .sort({ _id: 1 })
          .limit(size + 1)
          .read('primary')
          .lean();
        const rows = page.slice(0, size);
        if (!rows.length) {
          resumeAfter = undefined;
          return { applications: result, complete: whole };
        }
        const owners = await activeDiscordOwners(db, rows);
        for (const row of rows) {
          if (
            row.publicKey &&
            row.botUserId &&
            owners.has(row.createdBy) &&
            owners.get(row.createdBy) === (row.tenantId || undefined)
          ) {
            result.push({ id: row._id, key: row.publicKey });
            if (result.length === limit) {
              resumeAfter =
                page.length > size || row !== rows[rows.length - 1] ? row._id : undefined;
              return { applications: result, complete: whole && !resumeAfter };
            }
          }
        }
        if (page.length <= size) {
          resumeAfter = undefined;
          return { applications: result, complete: whole };
        }
        cursor = rows[rows.length - 1]._id;
        remaining -= rows.length;
      }
      // Continue after ineligible owners on the next bounded refresh. Unknown keys relay to core.
      resumeAfter = cursor;
      return { applications: result, complete: false };
    });
}

/** A delayed breaker transition can update only the sealed credential it examined. */
/** Whether the user owns a published Discord application, which account deletion by an admin keeps. */
export async function ownsDiscordApplication(
  db: typeof import('mongoose'),
  userId: string,
  tenantId?: string | null,
): Promise<boolean> {
  const found = await runAsSystem(() =>
    createApplicationModel(db)
      .exists({
        createdBy: userId,
        tenantId: tenantId || { $in: [null, ''] },
        pendingUntil: { $exists: false },
      })
      .read('primary'),
  );
  return found != null;
}

export function createDiscordHealthWriter(db: typeof import('mongoose')) {
  const model = createApplicationModel(db);
  return async (
    id: string,
    revision: string,
    seal: string,
    invalid: boolean,
    observedAt: number,
  ): Promise<boolean> => {
    const result = await model.updateOne(
      {
        tenantId: tenant() ?? null,
        _id: id,
        revision,
        encryptedBotToken: seal,
        pendingUntil: { $exists: false },
        $or: [{ healthObservedAt: { $exists: false } }, { healthObservedAt: { $lte: observedAt } }],
      },
      {
        $set: { healthObservedAt: observedAt, ...(invalid && { healthStatus: 'token_invalid' }) },
        ...(!invalid && { $unset: { healthStatus: '' } }),
      },
      { writeConcern: { w: 'majority', j: true } },
    );
    return result.matchedCount === 1;
  };
}
