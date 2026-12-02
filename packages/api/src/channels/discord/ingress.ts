import { tenantStorage } from '@librechat/data-schemas';
import type {
  createDiscordAdmissionLookup,
  createDiscordApplicationLookup,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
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
            expiresAt,
            encryptedPayload: await encryptCredential(
              JSON.stringify({
                ...event,
                applicationRevision: security.revision,
                ...admission,
              }),
            ),
          },
          now,
        );
        if (result.ok) return result.duplicate ? 'duplicate' : 'accepted';
        if (result.code === 'capacity') return 'capacity';
        return result.code === 'busy' ? 'unavailable' : 'conflict';
      }),
  });
}
