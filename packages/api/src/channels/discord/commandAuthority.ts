import { getTenantId } from '@librechat/data-schemas';
import type {
  createDiscordApplicationLookup,
  DiscordApplicationAuthority,
  createDiscordAdmissionLookup,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
} from '@librechat/data-schemas';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import { manifestVersion } from './manifest';

export function createDiscordCommandAuthority(deps: {
  security: ReturnType<typeof createDiscordApplicationLookup>;
  admission: ReturnType<typeof createDiscordAdmissionLookup>;
  bindings: Pick<ReturnType<typeof createDiscordBindingStorage>, 'read'>;
}): (
  event: AdmittedInteraction,
  verified?: DiscordApplicationAuthority,
) => Promise<DiscordConsentAuthority | null> {
  return async (event, verified) => {
    if (!event.bindingRevision || !event.registrationGeneration) return null;
    const application = verified ?? (await deps.security(event.applicationId));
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
      true,
    );
    if (
      !current ||
      current.registrationGeneration !== event.registrationGeneration ||
      current.installationId !== event.installationId ||
      current.installationRevision !== event.installationRevision ||
      current.bindingRevision !== event.bindingRevision
    )
      return null;
    const agentId =
      current.agentId ??
      (
        await deps.bindings.read(
          {
            applicationId: event.applicationId,
            guildId: event.guildId,
            installationId: current.installationId,
            externalChannelId: event.channelId,
          },
          current.bindingRevision,
        )
      )?.agentId;
    if (!agentId) return null;
    return {
      agentId,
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

export function createDiscordAskSender(
  deps: Parameters<typeof createDiscordCommandAuthority>[0] & {
    consent: Pick<ReturnType<typeof createDiscordConsentStorage>, 'actor'>;
    canUse: (userId: string, agentId: string) => Promise<boolean>;
  },
): (
  event: AdmittedInteraction,
  admitted?: DiscordConsentAuthority | null,
) => Promise<{ userId: string; revision: string; agentId: string } | null> {
  const resolve = createDiscordCommandAuthority(deps);
  return async (event, admitted) => {
    const authority = admitted === undefined ? await resolve(event) : admitted;
    if (!authority) return null;
    const link = await deps.consent.actor(authority.destination);
    if (
      link?.state !== 'active' ||
      !link.userId ||
      !(await deps.canUse(link.userId, authority.agentId))
    )
      return null;
    return { userId: link.userId, revision: link.revision, agentId: authority.agentId };
  };
}
