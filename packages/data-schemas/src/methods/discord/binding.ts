import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import type {
  DiscordDestination as Destination,
  DiscordBindingGrant as Grant,
} from 'librechat-data-provider';
import { createDiscordApplicationStorage } from './application';
import { createBindingModel } from '~/models/discord/binding';
import { createChannelIndexGate } from '../channelIndexes';
import { createGuildModel } from '~/models/discord/guild';
import { active, tenant } from './authority';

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

  return {
    /** Management reads the slot revision even after revocation to fence its next assignment. */
    async revision(input: Destination): Promise<string | null> {
      const row = await bindings.findOne(key(input)).select('revision').read('primary').lean();
      return row?.revision ?? null;
    },
    async read(input: Destination, expectedRevision?: string): Promise<Grant | null> {
      const partition = key(input);
      if (expectedRevision != null) z.uuid().parse(expectedRevision);
      const record = await bindings.findOne(partition).read('primary').lean();
      const grant = record?.current;
      if (!grant || (expectedRevision !== undefined && grant.token !== expectedRevision))
        return null;
      const [guild, owner] = await Promise.all([
        installation(input, grant.installationRevision),
        active(db, grant.createdBy, tenant()),
      ]);
      if (!guild || !owner) return null;
      // Re-read the destination after checking its parents so a concurrent unbind
      // or replacement observed during admission invalidates the previously loaded grant.
      return (await bindings
        .exists({ ...partition, revision: grant.token, 'current.token': grant.token })
        .read('primary'))
        ? grant
        : null;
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
      await ready();
      const [guild, actor] = await Promise.all([
        installation(input, input.installationRevision, input.applicationRevision),
        active(db, input.actorId, tenant()),
      ]);
      if (!actor) return { ok: false, code: 'owner_unavailable' };
      if (!guild) return { ok: false, code: 'installation_changed' };
      const next: Grant = {
        token,
        createdBy: input.actorId,
        agentId: input.agentId,
        installationRevision: input.installationRevision,
      };
      const previous = { ...partition, revision: expected ?? { $exists: false } };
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
            $set: { pending: next },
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
        const published = await bindings.updateOne(candidate, {
          $set: { current: next, revision: token },
          $unset: { pending: '' },
        });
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
    /** Management has authorized both sides of this exact slot revision. */
    async replace(input: Assignment & { expectedRevision: string }): Promise<Mutation> {
      const partition = key(input);
      const expected = z.uuid().parse(input.expectedRevision);
      const token = z.uuid().parse(input.operationId);
      if (token === expected) throw new TypeError('Discord replacement needs a fresh revision');
      const [guild, actor] = await Promise.all([
        installation(
          input,
          z.uuid().parse(input.installationRevision),
          z.uuid().parse(input.applicationRevision),
        ),
        active(db, input.actorId, tenant()),
      ]);
      if (!actor) return { ok: false, code: 'owner_unavailable' };
      if (!guild) return { ok: false, code: 'installation_changed' };
      const current: Grant = {
        agentId: z.string().min(1).max(256).parse(input.agentId),
        createdBy: input.actorId,
        installationRevision: input.installationRevision,
        token,
      };
      const published = await bindings.updateOne(
        { ...partition, revision: expected },
        { $set: { current, revision: token }, $unset: { pending: '' } },
      );
      return published.matchedCount
        ? { ok: true, revision: token }
        : { ok: false, code: 'binding_changed' };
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
