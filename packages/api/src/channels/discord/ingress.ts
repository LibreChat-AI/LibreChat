import { tenantStorage } from '@librechat/data-schemas';
import type {
  DiscordBucketStore,
  createDiscordAdmissionLookup,
  createDiscordApplicationLookup,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import type { DiscordMetricsSink } from './telemetry';
import type { DiscordChannels } from './normalize';
import type { DiscordKeyring } from './keys';
import { createDiscordComponents } from './component';
import { createDiscordTelemetry } from './telemetry';
import { createDiscordControl } from './control';
import { manifestVersion } from './manifest';
import { discordInboxScope } from './keys';

export function createDiscordIngressRuntime(deps: {
  /** The API's Discord Channels registration; its normalizer maps verified payloads. */
  channels: Pick<DiscordChannels, 'normalize'>;
  readSettings: () => Promise<DiscordChannelConfig>;
  serviceToken: () => string | undefined;
  slackToken: () => string | undefined;
  security: ReturnType<typeof createDiscordApplicationLookup>;
  admission: ReturnType<typeof createDiscordAdmissionLookup>;
  rateStore?: DiscordBucketStore<'redis'>;
  inbox: (
    routing: readonly Buffer[],
    readPolicy: () => Promise<DiscordChannelConfig['inbox']>,
    rateStore?: DiscordBucketStore<'redis'>,
  ) => ReturnType<typeof createDiscordInboxStorage>;
  markFlushed: (applicationId: string, eventId: string) => Promise<void>;
  keys: Pick<DiscordKeyring, 'seal' | 'routes' | 'mac' | 'macs' | 'verify'>;
  sender?: (
    event: AdmittedInteraction,
    admitted: DiscordConsentAuthority | null,
  ) => Promise<AdmittedInteraction['sender'] | null>;
  logger: Parameters<typeof createDiscordTelemetry>[0]['logger'];
  metrics?: DiscordMetricsSink;
  now?: () => number;
}): ReturnType<typeof createDiscordControl> {
  const clock = deps.now ?? Date.now;
  let inbox: ReturnType<typeof createDiscordInboxStorage> | undefined;
  return createDiscordControl({
    channels: deps.channels,
    now: deps.now,
    // A code button opens the modal only while the deployment links in modal_pin mode.
    component: async (id, scope, at) =>
      createDiscordComponents(deps.keys).open(
        (await deps.readSettings()).linking.mode === 'modal_pin' ? id : undefined,
        scope,
        at,
      ),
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
          inbox = deps.inbox(
            deps.keys.routes(),
            async () => (await deps.readSettings()).inbox,
            deps.rateStore,
          );
        }
        const captured = { ...event, applicationRevision: security.revision, ...admission };
        let sender: AdmittedInteraction['sender'] | null;
        if (
          event.ask?.public &&
          clock() < publicCheckDeadline &&
          admission.askAgentId &&
          admission.bindingRevision &&
          admission.registrationGeneration
        ) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            sender = await Promise.race([
              deps.sender?.(captured, {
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
            sender = null;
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
            publicReply: Boolean(sender && event.ask?.public),
            expiresAt,
            encryptedPayload: deps.keys.seal(
              'inbox',
              JSON.stringify({
                ...captured,
                ...(event.ask && { ask: { ...event.ask, public: Boolean(sender) } }),
                // Stored under the name every release reads; see the worker's payload schema.
                ...(sender ? { askOwner: sender } : {}),
              }),
              discordInboxScope(security.tenantId, event.applicationId, event.eventId),
            ),
          },
          now,
        );
        if (result.ok) {
          const state = result.duplicate ? 'duplicate' : 'accepted';
          return result.publicReply ? ({ state, publicReply: true } as const) : state;
        }
        if (result.code === 'capacity' || result.code === 'rate_limited') return result.code;
        return result.code === 'busy' ? 'unavailable' : 'conflict';
      }),
  });
}
