import { tenantStorage } from '@librechat/data-schemas';
import type {
  createDiscordAdmissionLookup,
  createDiscordApplicationLookup,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import type { DiscordMetricsSink } from './telemetry';
import type { DiscordKeyring } from './keys';
import { createDiscordComponents } from './component';
import { createDiscordTelemetry } from './telemetry';
import { createDiscordControl } from './control';
import { manifestVersion } from './manifest';
import { discordInboxScope } from './keys';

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
  keys: Pick<DiscordKeyring, 'seal' | 'mac' | 'macs' | 'verify'>;
  askOwner?: (
    event: AdmittedInteraction,
    admitted: DiscordConsentAuthority | null,
  ) => Promise<AdmittedInteraction['askOwner'] | null>;
  logger: Parameters<typeof createDiscordTelemetry>[0]['logger'];
  metrics?: DiscordMetricsSink;
  now?: () => number;
}): ReturnType<typeof createDiscordControl> {
  const clock = deps.now ?? Date.now;
  let inbox: ReturnType<typeof createDiscordInboxStorage> | undefined;
  return createDiscordControl({
    now: deps.now,
    component: async (id, scope, at) => createDiscordComponents(deps.keys).open(id, scope, at),
    observe: createDiscordTelemetry({ logger: deps.logger, metrics: deps.metrics }).ingress,
    serviceToken: deps.serviceToken,
    slackToken: deps.slackToken,
    security: deps.security,
    flushed: (app, event, security) =>
      tenantStorage.run({ tenantId: security.tenantId }, () => deps.markFlushed(app, event)),
    policy: async () => {
      const config = await deps.readSettings();
      return config.enabled ? config.ingress : null;
    },
    submit: (event, security, bodyHash, publicCheckDeadline) =>
      tenantStorage.run({ tenantId: security.tenantId }, async () => {
        const now = new Date(clock());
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
          event.ask?.public &&
          clock() < publicCheckDeadline &&
          admission.askAgentId &&
          admission.bindingRevision &&
          admission.registrationGeneration
        ) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            askOwner = await Promise.race([
              deps.askOwner?.(captured, {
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
              }),
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), Math.max(0, publicCheckDeadline - clock()));
              }),
            ]);
          } catch {
            askOwner = null;
          } finally {
            clearTimeout(timer);
          }
        }
        const result = await inbox.submit(
          {
            applicationId: event.applicationId,
            guildId: event.guildId,
            actorId: event.actorId,
            channelId: event.channelId,
            eventId: event.eventId,
            bodyHash,
            confirmation: event.command === 'confirm' || event.command === 'ask',
            awaitFlush: true,
            publicReply: Boolean(askOwner && event.ask?.public),
            expiresAt,
            encryptedPayload: deps.keys.seal(
              'inbox',
              JSON.stringify({
                ...captured,
                ...(event.ask && { ask: { ...event.ask, public: Boolean(askOwner) } }),
                ...(askOwner ? { askOwner } : {}),
              }),
              discordInboxScope(event.applicationId, event.eventId),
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
