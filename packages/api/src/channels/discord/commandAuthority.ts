import { getTenantId } from '@librechat/data-schemas';
import type {
  createDiscordApplicationLookup,
  createDiscordAdmissionLookup,
  createDiscordBindingStorage,
} from '@librechat/data-schemas';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import { manifestVersion } from './manifest';

export function createDiscordCommandAuthority(deps: {
  security: ReturnType<typeof createDiscordApplicationLookup>;
  admission: ReturnType<typeof createDiscordAdmissionLookup>;
  bindings: Pick<ReturnType<typeof createDiscordBindingStorage>, 'read'>;
}): (event: AdmittedInteraction) => Promise<DiscordConsentAuthority | null> {
  return async (event) => {
    if (!event.bindingRevision || !event.registrationGeneration) return null;
    const application = await deps.security(event.applicationId);
    if (
      !application ||
      application.revision !== event.applicationRevision ||
      application.tenantId !== (getTenantId() || undefined)
    )
      return null;
    const current = await deps.admission(
      application,
      event,
      event.command === 'confirm'
        ? undefined
        : { name: event.command, id: event.commandId, version: manifestVersion },
    );
    if (
      !current ||
      current.registrationGeneration !== event.registrationGeneration ||
      current.installationId !== event.installationId ||
      current.installationRevision !== event.installationRevision ||
      current.bindingRevision !== event.bindingRevision
    )
      return null;
    const grant = await deps.bindings.read(
      {
        applicationId: event.applicationId,
        guildId: event.guildId,
        installationId: current.installationId,
        externalChannelId: event.channelId,
      },
      current.bindingRevision,
    );
    if (!grant) return null;
    return {
      agentId: grant.agentId,
      destination: {
        applicationId: event.applicationId,
        guildId: event.guildId,
        actorId: event.actorId,
        channelId: event.channelId,
        installationId: current.installationId,
        applicationOwner: current.applicationOwner,
        installationOwner: current.installationOwner,
        bindingRevision: current.bindingRevision,
        registrationGeneration: current.registrationGeneration,
      },
    };
  };
}
