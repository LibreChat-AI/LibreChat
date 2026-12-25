import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type {
  DiscordAgentBindingsPage,
  DiscordDestination as Destination,
  DiscordBindingGrant as Grant,
} from 'librechat-data-provider';
import { createDiscordApplicationStorage } from './application';
import { createBindingModel } from '~/models/discord/binding';
import { createChannelIndexGate } from '../channelIndexes';
import { createGuildModel } from '~/models/discord/guild';
import { active, tenant } from './authority';
import { readServerTime } from './clock';

const destination: z.ZodType<Destination> = z.object({
  applicationId: channelSnowflakeSchema,
  guildId: channelSnowflakeSchema,
  installationId: z.uuid(),
  externalChannelId: channelSnowflakeSchema,
});

interface Assignment extends Destination {
  actorId: string;
  agentId: string;
  applicationRevision: string;
  installationRevision: string;
  expectedRevision?: string;
  channelName?: string;
  claimTtlMs?: number;
  operationId: string;
}

interface Removal extends Destination {
  expectedRevision: string;
  operationId: string;
}

type Mutation =
  | { ok: true; revision: string }
  | { ok: false; code: 'binding_changed' | 'installation_changed' | 'owner_unavailable' };

/** Callers check agent sharing and installation management permissions before mutation. */
export function createDiscordBindingStorage(db: typeof import('mongoose')) {
  const bindings = createBindingModel(db);
  const guilds = createGuildModel(db);
  const apps = createDiscordApplicationStorage(db);
  const ready = createChannelIndexGate(() => [bindings]);

  function key(input: Destination) {
    return { ...destination.parse(input), tenantId: tenant() ?? null };
  }

  async function installation(input: Destination, revision: string, applicationRevision?: string) {
    const partition = tenant();
    const [app, guild] = await Promise.all([
      apps.read(input.applicationId),
      guilds
        .findOne({
          _id: input.installationId,
          tenantId: partition ?? null,
          guildId: input.guildId,
          applicationId: input.applicationId,
          state: 'active',
          revision,
        })
        .read('primary')
        .lean(),
    ]);
    if (
      !app ||
      !guild ||
      app.generation !== guild.generation ||
      (applicationRevision !== undefined && applicationRevision !== app.revision)
    )
      return null;
    return (await active(db, guild.createdBy, partition)) ? guild : null;
  }

  async function liveInstallation(input: Destination, grant: Grant) {
    const [guild, owner] = await Promise.all([
      installation(input, grant.installationRevision),
      active(db, grant.createdBy, tenant()),
    ]);
    if (!guild || !owner) return null;
    // Re-read the destination after checking its parents so a concurrent unbind
    // or replacement observed during admission invalidates the previously loaded grant.
    return (await bindings
      .exists({ ...key(input), revision: grant.token, 'current.token': grant.token })
      .read('primary'))
      ? guild
      : null;
  }

  return {
    /** Management reads the slot revision even after revocation to fence its next assignment. */
    async revision(input: Destination): Promise<string | null> {
      const row = await bindings.findOne(key(input)).select('revision').read('primary').lean();
      return row?.revision ?? null;
    },
    /** Management reads the stored grant at an expected revision so cleanup works after disconnect. */
    async recorded(input: Destination, expectedRevision: string): Promise<Grant | null> {
      const partition = key(input);
      const rev = z.uuid().parse(expectedRevision);
      const record = await bindings
        .findOne({ ...partition, revision: rev, 'current.token': rev })
        .select('current')
        .read('primary')
        .lean();
      return record?.current ?? null;
    },
    async read(input: Destination, expectedRevision?: string): Promise<Grant | null> {
      const partition = key(input);
      if (expectedRevision != null) z.uuid().parse(expectedRevision);
      const record = await bindings.findOne(partition).read('primary').lean();
      const grant = record?.current;
      if (!grant || (expectedRevision !== undefined && grant.token !== expectedRevision))
        return null;
      return (await liveInstallation(input, grant)) ? grant : null;
    },
    async list(agentId: string, limit: number, cursor?: string): Promise<DiscordAgentBindingsPage> {
      z.number().int().min(1).max(100).parse(limit);
      if (cursor)
        z.string()
          .regex(/^[a-f0-9]{24}$/)
          .parse(cursor);
      await ready();
      const partition = tenant() ?? null;
      const rows = await bindings
        .find({
          tenantId: partition,
          'current.agentId': agentId,
          ...(cursor && { _id: { $gt: new db.Types.ObjectId(cursor) } }),
        })
        .sort({ _id: 1 })
        .limit(limit + 1)
        .read('primary')
        .lean();
      const page = rows.slice(0, limit);
      const parents = new Map<string, ReturnType<typeof installation>>();
      const owners = new Map<string, Promise<boolean>>();
      const visible = await Promise.all(
        page.map(async (row) => {
          const grant = row.current;
          if (!grant) return null;
          const key = row.installationId + ':' + grant.installationRevision;
          const parent = parents.get(key) ?? installation(row, grant.installationRevision);
          parents.set(key, parent);
          const author =
            owners.get(grant.createdBy) ?? active(db, grant.createdBy, partition ?? undefined);
          owners.set(grant.createdBy, author);
          const [guild, owner] = await Promise.all([parent, author]);
          if (!guild || !owner) return null;
          return {
            applicationId: row.applicationId,
            guildId: row.guildId,
            installationId: row.installationId,
            externalChannelId: row.externalChannelId,
            serverName: guild.name || row.guildId,
            ...(grant.channelName ? { channelName: grant.channelName } : {}),
            revision: grant.token,
          };
        }),
      );
      const candidates = visible.filter((row) => row !== null);
      const live = candidates.length
        ? await bindings
            .find({
              tenantId: partition,
              'current.agentId': agentId,
              revision: { $in: candidates.map((row) => row.revision) },
              $expr: { $eq: ['$revision', '$current.token'] },
            })
            .select('installationId externalChannelId revision')
            .read('primary')
            .lean()
        : [];
      const revisions = new Map(
        live.map((row) => [row.installationId + ':' + row.externalChannelId, row.revision]),
      );
      return {
        bindings: candidates.filter(
          (row) => revisions.get(row.installationId + ':' + row.externalChannelId) === row.revision,
        ),
        ...(rows.length > limit && { next: String(page[page.length - 1]._id) }),
      };
    },
    async assign(input: Assignment): Promise<Mutation> {
      const partition = key(input);
      const token = z.uuid().parse(input.operationId);
      const expected = z.uuid().optional().parse(input.expectedRevision);
      if (token === expected) throw new TypeError('Discord binding needs a fresh revision');
      z.uuid().parse(input.applicationRevision);
      z.uuid().parse(input.installationRevision);
      z.string().min(1).max(256).parse(input.agentId);
      z.string().min(1).parse(input.actorId);
      const channelName = z.string().trim().min(1).max(100).optional().parse(input.channelName);
      const lease = z
        .number()
        .int()
        .min(1000)
        .max(3_600_000)
        .parse(input.claimTtlMs ?? 60_000);
      await ready();
      const [guild, actor, stagedNow] = await Promise.all([
        installation(input, input.installationRevision, input.applicationRevision),
        active(db, input.actorId, tenant()),
        readServerTime(db),
      ]);
      if (!actor) return { ok: false, code: 'owner_unavailable' };
      if (!guild) return { ok: false, code: 'installation_changed' };
      const next: Grant = {
        token,
        createdBy: input.actorId,
        agentId: input.agentId,
        installationRevision: input.installationRevision,
        ...(channelName ? { channelName } : {}),
      };
      const previous = { ...partition, revision: expected ?? { $exists: false } };
      const leaseId = randomUUID();
      let staged = false;
      try {
        const result = await bindings.updateOne(
          previous,
          {
            $setOnInsert: {
              ...partition,
              applicationOwner: guild.applicationOwner,
              installationOwner: guild.createdBy,
            },
            $set: {
              pending: { ...next, leaseId, expiresAt: new Date(stagedNow.getTime() + lease) },
            },
          },
          { upsert: expected === undefined },
        );
        staged = result.matchedCount === 1 || result.upsertedCount === 1;
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError && error.code === 11000)) throw error;
      }
      if (staged) {
        const candidate = {
          ...previous,
          'pending.token': token,
          'pending.leaseId': leaseId,
          'pending.createdBy': input.actorId,
          'pending.agentId': input.agentId,
          'pending.installationRevision': input.installationRevision,
        };
        const [live, owner] = await Promise.all([
          installation(input, input.installationRevision, input.applicationRevision),
          active(db, input.actorId, tenant()),
        ]);
        if (!live || !owner) {
          if (expected === undefined) await bindings.deleteOne(candidate);
          else await bindings.updateOne(candidate, { $unset: { pending: '' } });
          return { ok: false, code: owner ? 'installation_changed' : 'owner_unavailable' };
        }
        const publishNow = await readServerTime(db);
        const published = await bindings.updateOne(
          { ...candidate, 'pending.expiresAt': { $gt: publishNow } },
          { $set: { current: next, revision: token }, $unset: { pending: '' } },
        );
        if (published.matchedCount === 1) return { ok: true, revision: token };
      }
      const replay = await bindings
        .exists({
          ...partition,
          revision: token,
          'current.createdBy': input.actorId,
          'current.agentId': input.agentId,
          'current.installationRevision': input.installationRevision,
        })
        .read('primary');
      return replay ? { ok: true, revision: token } : { ok: false, code: 'binding_changed' };
    },
    async remove(input: Removal): Promise<Mutation> {
      const partition = key(input);
      const previous = z.uuid().parse(input.expectedRevision);
      const revision = z.uuid().parse(input.operationId);
      if (previous === revision) throw new TypeError('Discord removal needs a fresh revision');
      const removed = await bindings.updateOne(
        { ...partition, revision: previous, 'current.token': previous },
        {
          $set: { revision },
          $unset: { current: '', pending: '' },
        },
      );
      if (removed.matchedCount === 1) return { ok: true, revision };
      const replay = await bindings
        .exists({ ...partition, revision, current: { $exists: false } })
        .read('primary');
      return replay ? { ok: true, revision } : { ok: false, code: 'binding_changed' };
    },
  };
}
