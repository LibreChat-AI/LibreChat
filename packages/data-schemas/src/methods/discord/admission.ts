import type { DiscordCommandName } from 'librechat-data-provider';
import { createApplicationModel } from '~/models/discord/application';
import { createBindingModel } from '~/models/discord/binding';
import { createGuildModel } from '~/models/discord/guild';
import { active, tenant } from './authority';

export interface DiscordApplicationAuthority {
  tenantId?: string;
  publicKey: string;
  revision: string;
  generation: string;
}

export function createDiscordAdmissionLookup(db: typeof import('mongoose')) {
  const applications = createApplicationModel(db);
  const guilds = createGuildModel(db);
  const bindings = createBindingModel(db);
  return async (
    app: DiscordApplicationAuthority,
    event: { applicationId: string; guildId: string; channelId: string },
    command?: { name: DiscordCommandName; id?: string; version: number },
    includeAgent = false,
  ): Promise<{
    installationId: string;
    installationOwner: string;
    askAgentId?: string;
    agentId?: string;
    applicationOwner: string;
    installationRevision: string;
    bindingRevision: string | null;
    registrationGeneration: string | null;
  } | null> => {
    const tenantId = tenant();
    if (tenantId !== app.tenantId) return null;
    const scope = { tenantId: tenantId ?? null, generation: app.generation };
    const appScope = {
      tenantId: tenantId ?? null,
      // Registry-only installations used their initial revision as the generation.
      generation:
        app.generation === app.revision ? { $in: [null, app.generation] } : app.generation,
    };
    if (command && !command.id) return null;
    const manifest = command
      ? {
          'registration.revision': app.revision,
          'registration.version': command.version,
          'registration.status.state': 'registered',
          ['registration.owned.' + command.name + '.id']: command.id,
        }
      : {};
    const [current, guild] = await Promise.all([
      applications
        .findOne({
          ...appScope,
          ...manifest,
          registrationChange: { $exists: false },
          _id: event.applicationId,
          revision: app.revision,
          pendingUntil: { $exists: false },
        })
        .select(
          'registration.generation registration.token registration.revision registration.status.state',
        )
        .read('primary')
        .lean(),
      guilds
        .findOne({
          ...scope,
          applicationId: event.applicationId,
          guildId: event.guildId,
          state: 'active',
        })
        .select('revision createdBy applicationOwner')
        .read('primary')
        .lean(),
    ]);
    if (!current || !guild) return null;
    const key = {
      tenantId: tenantId ?? null,
      applicationId: event.applicationId,
      guildId: event.guildId,
      installationId: guild._id,
      externalChannelId: event.channelId,
    };
    const [grant, appOwner, guildOwner] = await Promise.all([
      bindings.findOne(key).select('current revision').read('primary').lean(),
      active(db, guild.applicationOwner, tenantId),
      guild.applicationOwner === guild.createdBy ? true : active(db, guild.createdBy, tenantId),
    ]);
    if (!appOwner || !guildOwner) return null;
    const result = {
      installationOwner: guild.createdBy,
      applicationOwner: guild.applicationOwner,
      installationId: guild._id,
      installationRevision: guild.revision,
      bindingRevision: null,
      registrationGeneration:
        current.registration?.revision === app.revision &&
        current.registration.status.state === 'registered'
          ? (current.registration.generation ?? current.registration.token)
          : null,
    };
    if (
      !grant?.current ||
      grant.current.installationRevision !== guild.revision ||
      grant.revision !== grant.current.token
    )
      return result;
    const owner = grant.current.createdBy;
    if (
      owner !== guild.createdBy &&
      owner !== guild.applicationOwner &&
      !(await active(db, owner, tenantId))
    )
      return result;
    const [live, installation, application] = await Promise.all([
      bindings
        .exists({ ...key, revision: grant.current.token, 'current.token': grant.current.token })
        .read('primary'),
      guilds
        .exists({ ...scope, _id: guild._id, revision: guild.revision, state: 'active' })
        .read('primary'),
      applications
        .exists({ ...appScope, ...manifest, _id: event.applicationId, revision: app.revision })
        .read('primary'),
    ]);
    if (!installation || !application) return null;
    return live
      ? {
          ...result,
          bindingRevision: grant.current.token,
          ...(command?.name === 'ask' && { askAgentId: grant.current.agentId }),
          ...(includeAgent && { agentId: grant.current.agentId }),
        }
      : result;
  };
}
