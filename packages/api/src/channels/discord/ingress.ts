import { tenantStorage } from '@librechat/data-schemas';
import type {
  createDiscordAdmissionLookup,
  createDiscordApplicationLookup,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordControl } from './control';
import { manifestVersion } from './manifest';

export function createDiscordIngressRuntime(deps: {
  readSettings: () => Promise<DiscordChannelConfig>;
  serviceToken: () => string | undefined;
  slackToken: () => string | undefined;
  security: ReturnType<typeof createDiscordApplicationLookup>;
  admission: ReturnType<typeof createDiscordAdmissionLookup>;
  inbox: (
    key: Buffer,
    readPolicy: () => Promise<DiscordChannelConfig['inbox']>,
  ) => ReturnType<typeof createDiscordInboxStorage>;
  markFlushed: (applicationId: string, eventId: string) => Promise<void>;
  credentialKey: () => string | undefined;
  askOwner?: (
    event: AdmittedInteraction,
    admitted: DiscordConsentAuthority | null,
  ) => Promise<AdmittedInteraction['askOwner'] | null>;
}): ReturnType<typeof createDiscordControl> {
  let inbox: ReturnType<typeof createDiscordInboxStorage> | undefined;
  return createDiscordControl({
    serviceToken: deps.serviceToken,
    slackToken: deps.slackToken,
    security: deps.security,
    flushed: (app, event, security) =>
      tenantStorage.run({ tenantId: security.tenantId }, () => deps.markFlushed(app, event)),
    policy: async () => {
      const config = await deps.readSettings();
      return config.enabled ? config.ingress : null;
    },
    submit: (event, security, bodyHash) =>
      tenantStorage.run({ tenantId: security.tenantId }, async () => {
        const now = new Date();
        const expiresAt = new Date(
          Math.min(Number(BigInt(event.eventId) >> BigInt(22)) + 1420070400000, now.getTime()) +
            900000,
        );
        if (expiresAt <= now) return 'conflict';
        const admission = await deps.admission(
          security,
          event,
          event.command === 'confirm'
            ? undefined
            : { name: event.command, id: event.commandId, version: manifestVersion },
        );
        if (!admission) return 'conflict';
        if (!inbox) {
          const key = deps.credentialKey();
          if (!key || !/^[a-f0-9]{64}$/i.test(key))
            throw new Error('Discord interaction storage key unavailable');
          inbox = deps.inbox(
            Buffer.from(key, 'hex'),
            async () => (await deps.readSettings()).inbox,
          );
        }
        const captured = { ...event, applicationRevision: security.revision, ...admission };
        let askOwner: AdmittedInteraction['askOwner'] | null;
        if (
          event.command === 'ask' &&
          admission.askAgentId &&
          admission.bindingRevision &&
          admission.registrationGeneration
        ) {
          askOwner = await deps.askOwner?.(captured, {
            agentId: admission.askAgentId,
            destination: {
              applicationId: event.applicationId,
              guildId: event.guildId,
              channelId: event.channelId,
              actorId: event.actorId,
              installationId: admission.installationId,
              applicationOwner: admission.applicationOwner,
              installationOwner: admission.installationOwner,
              bindingRevision: admission.bindingRevision,
              registrationGeneration: admission.registrationGeneration,
            },
          });
        }
        const result = await inbox.submit(
          {
            applicationId: event.applicationId,
            guildId: event.guildId,
            actorId: event.actorId,
            channelId: event.channelId,
            eventId: event.eventId,
            bodyHash,
            confirmation: event.command === 'confirm',
            awaitFlush: true,
            publicReply: Boolean(askOwner && event.ask?.public),
            expiresAt,
            encryptedPayload: await encryptCredential(
              JSON.stringify({ ...captured, ...(askOwner ? { askOwner } : {}) }),
            ),
          },
          now,
        );
        if (result.ok) {
          const state = result.duplicate ? 'duplicate' : 'accepted';
          return result.publicReply ? ({ state, publicReply: true } as const) : state;
        }
        if (result.code === 'capacity') return 'capacity';
        return result.code === 'busy' ? 'unavailable' : 'conflict';
      }),
  });
}
