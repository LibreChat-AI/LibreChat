import { z } from 'zod';
import { channelSnowflakeSchema, discordIconHashSchema } from 'librechat-data-provider';
import type { GuildRecord } from '~/models/discord/guild';
import { createApplicationModel } from '~/models/discord/application';
import { createDiscordApplicationStorage } from './application';
import { createChannelIndexGate } from '../channelIndexes';
import { createGuildModel } from '~/models/discord/guild';
import { active, tenant } from './authority';

interface Installation {
  applicationId: string;
  applicationRevision: string;
  guildId: string;
  name: string;
  icon?: string;
  actorId: string;
  operationId: string;
  expectedRevision?: string;
  claimTtlMs: number;
}

const installation: z.ZodType<Installation> = z
  .object({
    applicationId: channelSnowflakeSchema,
    applicationRevision: z.uuid(),
    guildId: channelSnowflakeSchema,
    name: z.string().trim().min(1).max(256),
    icon: discordIconHashSchema.optional(),
    actorId: z.string().min(1),
    operationId: z.uuid(),
    expectedRevision: z.uuid().optional(),
    claimTtlMs: z.number().int().min(1000).max(3_600_000),
  })
  .strict();

interface Guild {
  installationId: string;
  applicationId: string;
  guildId: string;
  name: string;
  icon?: string;
  revision: string;
  state: 'active' | 'disconnected';
}

/** A server whose stored icon is missing or older than the refresh window. */
interface StaleIcon {
  installationId: string;
  applicationId: string;
  guildId: string;
}

type Result =
  | { ok: true; guild: Guild }
  | { ok: false; code: 'application_changed' | 'installation_changed' | 'owner_unavailable' };

function view(row: GuildRecord): Guild {
  if (row.state === 'pending' || !row.name) throw new Error('Unpublished Discord guild');
  return {
    installationId: row._id,
    applicationId: row.applicationId,
    guildId: row.guildId,
    name: row.name,
    ...(row.icon && { icon: row.icon }),
    revision: row.revision,
    state: row.state,
  };
}

/** Application generations keep a new owner from inheriting installations after account erasure. */
export function createDiscordGuildStorage(db: typeof import('mongoose')) {
  const guilds = createGuildModel(db);
  const apps = createDiscordApplicationStorage(db);
  const ready = createChannelIndexGate(() => [guilds]);
  return {
    async read(applicationId: string, guildId: string): Promise<Guild | null> {
      channelSnowflakeSchema.parse(guildId);
      const app = await apps.read(applicationId);
      if (!app) return null;
      const row = await guilds
        .findOne({
          tenantId: tenant() ?? null,
          applicationId,
          generation: app.generation,
          guildId,
          state: { $ne: 'pending' },
        })
        .read('primary')
        .lean();
      return row && (await active(db, row.createdBy, row.tenantId)) ? view(row) : null;
    },
    async identify(installationId: string): Promise<Guild | null> {
      z.uuid().parse(installationId);
      const row = await guilds
        .findOne({ _id: installationId, tenantId: tenant() ?? null, state: { $ne: 'pending' } })
        .read('primary')
        .lean();
      if (!row) return null;
      const app = await apps.read(row.applicationId);
      return app?.generation === row.generation && (await active(db, row.createdBy, row.tenantId))
        ? view(row)
        : null;
    },
    async connect(input: Installation): Promise<Result> {
      const command = installation.parse(input);
      if (command.expectedRevision === command.operationId)
        throw new TypeError('Discord installation needs a fresh revision');
      const tenantId = tenant();
      const [app, actor] = await Promise.all([
        apps.read(command.applicationId),
        active(db, command.actorId, tenantId),
        ready(),
      ]);
      if (!actor) return { ok: false, code: 'owner_unavailable' };
      if (!app) return { ok: false, code: 'application_changed' };
      // A takeover still moving servers would leave this one beside its own unmoved row.
      if (app.moving) await apps.settle(app.applicationId);
      const key = {
        tenantId: tenantId ?? null,
        applicationId: app.applicationId,
        generation: app.generation,
        guildId: command.guildId,
      };
      let row = await guilds.findOne(key).read('primary').lean();
      if (row?.state === 'active' && row.revision === command.operationId) {
        return (await active(db, row.createdBy, tenantId))
          ? { ok: true, guild: view(row) }
          : { ok: false, code: 'owner_unavailable' };
      }
      if (app.revision !== command.applicationRevision)
        return { ok: false, code: 'application_changed' };
      if (
        row?.state === 'pending' &&
        row.pendingUntil &&
        row.pendingUntil.getTime() <= Date.now() &&
        command.expectedRevision === undefined
      ) {
        await guilds.deleteOne({
          ...key,
          _id: row._id,
          state: 'pending',
          revision: row.revision,
          pendingUntil: row.pendingUntil,
        });
        row = null;
      }
      if (!row && command.expectedRevision === undefined) {
        try {
          await guilds.create({
            ...key,
            tenantId,
            _id: command.operationId,
            createdBy: command.actorId,
            applicationOwner: app.createdBy,
            credentialEpoch: app.credentialEpoch,
            revision: command.operationId,
            state: 'pending',
            pendingUntil: new Date(Date.now() + command.claimTtlMs),
          });
        } catch (error) {
          if (!(error instanceof db.mongo.MongoServerError && error.code === 11000)) throw error;
        }
        row = await guilds.findOne(key).read('primary').lean();
      }
      if (!row) return { ok: false, code: 'installation_changed' };
      const pending = row.state === 'pending';
      if (
        pending
          ? command.expectedRevision !== undefined ||
            row.revision !== command.operationId ||
            row.createdBy !== command.actorId
          : row.revision !== command.expectedRevision &&
            (row.state !== 'active' || row.revision !== command.operationId)
      )
        return { ok: false, code: 'installation_changed' };
      // The row exists before checking the application, so a concurrent rotation either
      // rejects admission here or advances the fence on this row before returning.
      const [grant, installer] = await Promise.all([
        createApplicationModel(db)
          .exists({
            _id: app.applicationId,
            tenantId: tenantId ?? null,
            // Registry-only installations used their initial revision as the generation.
            ...(app.generation === command.applicationRevision
              ? { generation: { $in: [null, app.generation] } }
              : { generation: app.generation }),
            revision: command.applicationRevision,
            pendingUntil: { $exists: false },
          })
          .read('primary'),
        active(db, row.createdBy, tenantId),
      ]);
      if (!grant || !installer) {
        if (pending) {
          await guilds.deleteOne({
            ...key,
            _id: row._id,
            revision: command.operationId,
            state: 'pending',
          });
        }
        return { ok: false, code: installer ? 'application_changed' : 'owner_unavailable' };
      }
      if (row.state === 'active' && row.revision === command.operationId)
        return { ok: true, guild: view(row) };
      const saved = await guilds
        .findOneAndUpdate(
          {
            ...key,
            _id: row._id,
            revision: row.revision,
            state: row.state,
            credentialEpoch: { $lte: app.credentialEpoch },
            ...(pending ? { pendingUntil: { $gt: new Date() } } : {}),
          },
          {
            $set: {
              state: 'active',
              revision: command.operationId,
              name: command.name,
              iconCheckedAt: new Date(),
              ...(command.icon && { icon: command.icon }),
            },
            $max: { credentialEpoch: app.credentialEpoch },
            $unset: { pendingUntil: '', ...(!command.icon && { icon: '' }) },
          },
          { returnDocument: 'after' },
        )
        .lean();
      const result =
        saved ??
        (await guilds
          .findOne({ ...key, _id: row._id, revision: command.operationId, state: 'active' })
          .read('primary')
          .lean());
      if (!result) {
        const current = await apps.read(command.applicationId);
        return {
          ok: false,
          code:
            current?.revision === command.applicationRevision
              ? 'installation_changed'
              : 'application_changed',
        };
      }
      return { ok: true, guild: view(result) };
    },
    /** Active servers among `installationIds` whose icon was not read since `before`. */
    async stale(installationIds: string[], before: Date): Promise<StaleIcon[]> {
      const ids = z.array(z.uuid()).max(100).parse(installationIds);
      if (ids.length === 0) return [];
      const rows = await guilds
        .find({
          tenantId: tenant() ?? null,
          _id: { $in: ids },
          state: 'active',
          $or: [{ iconCheckedAt: { $exists: false } }, { iconCheckedAt: { $lt: before } }],
        })
        .select('_id applicationId guildId')
        .read('primary')
        .lean();
      return rows.map((row) => ({
        installationId: row._id,
        applicationId: row.applicationId,
        guildId: row.guildId,
      }));
    },
    /**
     * Claims one icon read, so concurrent dialog loads and processes read each server at most
     * once per window. The claim stands even when the read fails.
     */
    async claimIcon(installationId: string, before: Date, at: Date): Promise<boolean> {
      z.uuid().parse(installationId);
      const result = await guilds.updateOne(
        {
          tenantId: tenant() ?? null,
          _id: installationId,
          state: 'active',
          $or: [{ iconCheckedAt: { $exists: false } }, { iconCheckedAt: { $lt: before } }],
        },
        { $set: { iconCheckedAt: at } },
      );
      return result.modifiedCount === 1;
    },
    /** Stores a read made under the claim at `at`; a newer install or claim wins. */
    async storeIcon(installationId: string, at: Date, icon?: string): Promise<boolean> {
      z.uuid().parse(installationId);
      if (icon !== undefined) discordIconHashSchema.parse(icon);
      const result = await guilds.updateOne(
        { tenantId: tenant() ?? null, _id: installationId, state: 'active', iconCheckedAt: at },
        icon ? { $set: { icon } } : { $unset: { icon: '' } },
      );
      return result.matchedCount === 1;
    },
    async disconnect(
      applicationId: string,
      guildId: string,
      expectedRevision: string,
      operationId: string,
    ): Promise<Result> {
      channelSnowflakeSchema.parse(guildId);
      z.uuid().parse(operationId);
      if (operationId === expectedRevision)
        throw new TypeError('Discord disconnection needs a fresh revision');
      const app = await apps.read(applicationId);
      if (!app) return { ok: false, code: 'application_changed' };
      const key = {
        tenantId: tenant() ?? null,
        applicationId,
        generation: app.generation,
        guildId,
      };
      const saved = await guilds
        .findOneAndUpdate(
          { ...key, state: 'active', revision: expectedRevision },
          { $set: { state: 'disconnected', revision: operationId } },
          { returnDocument: 'after' },
        )
        .lean();
      const row =
        saved ??
        (await guilds
          .findOne({ ...key, state: 'disconnected', revision: operationId })
          .read('primary')
          .lean());
      return row ? { ok: true, guild: view(row) } : { ok: false, code: 'installation_changed' };
    },
  };
}
