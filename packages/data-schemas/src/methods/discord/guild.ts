import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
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
  revision: string;
  state: 'active' | 'disconnected';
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
      if (!app || app.revision !== command.applicationRevision)
        return { ok: false, code: 'application_changed' };
      const key = {
        tenantId: tenantId ?? null,
        applicationId: app.applicationId,
        generation: app.generation,
        guildId: command.guildId,
      };
      let row = await guilds.findOne(key).read('primary').lean();
      if (!row && command.expectedRevision === undefined) {
        try {
          await guilds.create({
            ...key,
            tenantId,
            _id: command.operationId,
            createdBy: command.actorId,
            applicationOwner: app.createdBy,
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
      // Linearize callback authorization against credential rotation. The guild revision below
      // separately fences concurrent disconnect/reconnect, and a new app generation cannot
      // resolve a grant created under an erased application.
      const [grant, installer] = await Promise.all([
        createApplicationModel(db).updateOne(
          {
            _id: app.applicationId,
            tenantId: tenantId ?? null,
            generation: app.generation,
            revision: command.applicationRevision,
            pendingUntil: { $exists: false },
          },
          { $inc: { installationWrites: 1 } },
        ),
        active(db, row.createdBy, tenantId),
      ]);
      if (grant.matchedCount !== 1) return { ok: false, code: 'application_changed' };
      if (!installer) return { ok: false, code: 'owner_unavailable' };
      if (row.state === 'active' && row.revision === command.operationId)
        return { ok: true, guild: view(row) };
      const saved = await guilds
        .findOneAndUpdate(
          {
            ...key,
            _id: row._id,
            revision: row.revision,
            state: row.state,
            ...(pending ? { pendingUntil: { $gt: new Date() } } : {}),
          },
          {
            $set: { state: 'active', revision: command.operationId, name: command.name },
            $unset: { pendingUntil: '' },
          },
          { new: true },
        )
        .lean();
      const result =
        saved ??
        (await guilds
          .findOne({ ...key, _id: row._id, revision: command.operationId, state: 'active' })
          .read('primary')
          .lean());
      if (!result) return { ok: false, code: 'installation_changed' };
      return { ok: true, guild: view(result) };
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
          { new: true },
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
