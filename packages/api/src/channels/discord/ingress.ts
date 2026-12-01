import { tenantStorage } from '@librechat/data-schemas';
import type {
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordBindingStorage,
  createDiscordGuildStorage,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordControl } from './control';

export function createDiscordIngressRuntime(deps: {
  readSettings: () => Promise<DiscordChannelConfig>;
  serviceToken: () => string | undefined;
  slackToken: () => string | undefined;
  security: ReturnType<typeof createDiscordApplicationLookup>;
  applications: ReturnType<typeof createDiscordApplicationStorage>;
  guilds: ReturnType<typeof createDiscordGuildStorage>;
  bindings: ReturnType<typeof createDiscordBindingStorage>;
  inbox: (
    key: Buffer,
    readPolicy: () => Promise<DiscordChannelConfig['inbox']>,
  ) => ReturnType<typeof createDiscordInboxStorage>;
  credentialKey: () => string | undefined;
}): ReturnType<typeof createDiscordControl> {
  let inbox: ReturnType<typeof createDiscordInboxStorage> | undefined;
  return createDiscordControl({
    serviceToken: deps.serviceToken,
    slackToken: deps.slackToken,
    security: deps.security,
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
        const [app, guild] = await Promise.all([
          deps.applications.read(event.applicationId),
          deps.guilds.read(event.applicationId, event.guildId),
        ]);
        if (!app || app.revision !== security.revision || !guild || guild.state !== 'active')
          return 'conflict';
        const binding = await deps.bindings.read({
          applicationId: event.applicationId,
          guildId: event.guildId,
          installationId: guild.installationId,
          externalChannelId: event.channelId,
        });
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
            expiresAt,
            encryptedPayload: await encryptCredential(
              JSON.stringify({
                ...event,
                applicationRevision: app.revision,
                installationRevision: guild.revision,
                installationId: guild.installationId,
                bindingRevision: binding?.token ?? null,
              }),
            ),
          },
          now,
        );
        if (result.ok) return 'accepted';
        if (result.code === 'capacity') return 'capacity';
        return result.code === 'busy' ? 'unavailable' : 'conflict';
      }),
  });
}
