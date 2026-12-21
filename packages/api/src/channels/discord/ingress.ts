import { createHash } from 'node:crypto';
import { createPrivateKey, sign } from 'node:crypto';
import { tenantStorage } from '@librechat/data-schemas';
import { discordKeyManifest } from 'librechat-data-provider';
import type {
  DiscordBucketStore,
  DiscordDirectAdmission,
  DiscordApplicationAuthority,
  createDiscordAdmissionLookup,
  createDiscordApplicationLookup,
  createDiscordInboxStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { AdmittedInteraction, DiscordConsentAuthority } from './commands';
import type { DiscordErrorMetadata } from './diagnostics';
import type { DiscordMetricsSink } from './telemetry';
import type { DiscordPrivateReply } from './webhook';
import type { DiscordChannels } from './normalize';
import type { createDiscordQueue } from './queue';
import type { DiscordKeyring } from './keys';
import { createDiscordComponents } from './component';
import { createDiscordTelemetry } from './telemetry';
import { createDiscordControl } from './control';
import { discordPrivateReply } from './webhook';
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
  signingKey?: () => string | undefined;
  publicKeys?: (
    limit: number,
  ) => Promise<{ applications: Array<{ id: string; key: string }>; complete: boolean }>;
  queue?: Pick<ReturnType<typeof createDiscordQueue>, 'wake'>;
  rateStore?: DiscordBucketStore<'redis'>;
  inbox: (
    routing: readonly Buffer[],
    readPolicy: () => Promise<DiscordChannelConfig['inbox']>,
    rateStore?: DiscordBucketStore<'redis'>,
  ) => ReturnType<typeof createDiscordInboxStorage>;
  markFlushed: (applicationId: string, eventId: string) => Promise<void>;
  keys: Pick<DiscordKeyring, 'seal' | 'open' | 'routes' | 'mac' | 'macs' | 'verify'>;
  fast?: (
    event: AdmittedInteraction,
    fence: DiscordDirectAdmission,
    verified?: DiscordApplicationAuthority,
  ) => Promise<DiscordPrivateReply>;
  sender?: (
    event: AdmittedInteraction,
    admitted: DiscordConsentAuthority | null,
  ) => Promise<AdmittedInteraction['sender'] | null>;
  logger: Parameters<typeof createDiscordTelemetry>[0]['logger'] & {
    warn?: (message: string, metadata: DiscordErrorMetadata) => void;
  };
  metrics?: DiscordMetricsSink;
  now?: () => number;
}): ReturnType<typeof createDiscordControl> {
  const clock = deps.now ?? Date.now;
  let inbox: ReturnType<typeof createDiscordInboxStorage> | undefined;
  return createDiscordControl({
    manifest: async () => {
      const policy = await deps.readSettings();
      const encoded = deps.signingKey?.();
      if (!policy.enabled || !encoded || !deps.publicKeys)
        throw new Error('Discord key manifest unavailable');
      const key = createPrivateKey({
        key: Buffer.from(encoded, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
      if (key.asymmetricKeyType !== 'ed25519')
        throw new Error('Invalid Discord manifest signing key');
      const issuedAt = clock();
      const { applications, complete } = await deps.publicKeys(policy.edge.maxApplications);
      const payload = JSON.stringify(
        discordKeyManifest.parse({
          version: 1,
          issuedAt,
          expiresAt: issuedAt + policy.edge.manifestLifetimeMs,
          applications,
          complete,
          rereadIntervalMs: policy.edge.rereadIntervalMs,
          rereadWaitMs: policy.edge.rereadWaitMs,
          maxBodyBytes: policy.ingress.maxBodyBytes,
          signatureToleranceSeconds: policy.ingress.signatureToleranceSeconds,
        }),
      );
      return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64url') };
    },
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
    logError: (metadata) => deps.logger.warn?.('[DiscordControl] Request failed', metadata),
    serviceToken: deps.serviceToken,
    slackToken: deps.slackToken,
    security: deps.security,
    unknown: async () => (await deps.readSettings()).edge,
    flushed: (app, event, security) =>
      tenantStorage.run({ tenantId: security.tenantId }, async () => {
        await deps.markFlushed(app, event);
        deps.queue?.wake(app, event);
      }),
    policy: async () => {
      const config = await deps.readSettings();
      return config.enabled
        ? {
            ...config.ingress,
            workerPlane: Boolean(deps.queue && config.worker.placement !== 'legacy'),
          }
        : null;
    },
    submit: (event, security, bodyHash, publicCheckDeadline, direct) =>
      tenantStorage.run({ tenantId: security.tenantId }, async () => {
        const started = performance.now();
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
        const fast = Boolean(
          direct &&
            deps.fast &&
            clock() < publicCheckDeadline &&
            (event.command === 'status' || event.command === 'link'),
        );
        const seal = () =>
          deps.keys.seal(
            'inbox',
            JSON.stringify({
              ...captured,
              ...(event.ask && { ask: { ...event.ask, public: Boolean(sender) } }),
              // Stored under the name every release reads; see the worker's payload schema.
              ...(sender ? { askOwner: sender } : {}),
            }),
            discordInboxScope(security.tenantId, event.applicationId, event.eventId),
          );
        const directAuthority = createHash('sha256')
          .update(
            JSON.stringify([
              security.revision,
              admission.applicationOwner,
              admission.installationOwner,
              admission.installationId,
              admission.installationRevision,
              admission.registrationGeneration,
              admission.bindingRevision,
            ]),
          )
          .digest('hex');
        const submission = {
          directAuthority,
          applicationId: event.applicationId,
          guildId: event.guildId,
          actorId: event.actorId,
          channelId: event.channelId,
          eventId: event.eventId,
          bodyHash,
          confirmation: event.command === 'confirm' || event.command === 'ask',
          awaitFlush: !fast,
          publicReply: Boolean(sender && event.ask?.public),
          expiresAt,
          ...(fast
            ? { direct: true as const }
            : {
                encryptedPayload: seal(),
              }),
        };
        const result = await inbox.submit(submission, now, !direct);
        if (result.ok) {
          if (result.direct) {
            const aad = discordInboxScope(security.tenantId, event.applicationId, event.eventId);
            const replay = async (value: string) => {
              if (!direct) {
                const restored = await inbox!.submit(
                  { ...submission, direct: undefined, awaitFlush: true, encryptedPayload: seal() },
                  now,
                  true,
                );
                if (restored.ok) {
                  if (restored.direct) return 'unavailable' as const;
                  deps.queue?.wake(event.applicationId, event.eventId);
                  return 'duplicate' as const;
                }
                if (restored.code === 'capacity') return 'capacity' as const;
                return 'unavailable' as const;
              }
              const saved = await deps.keys.open('inbox', value, aad);
              return {
                state: 'direct' as const,
                reply: discordPrivateReply.parse(JSON.parse(saved)),
              };
            };
            if (result.reply) return replay(result.reply);
            const fingerprint = result.direct;
            const storage = inbox;
            const execute = async () => {
              if (!fast || !deps.fast || clock() >= publicCheckDeadline) return;
              const reply = await deps.fast(
                captured,
                {
                  eventId: event.eventId,
                  fingerprint,
                  authority: directAuthority,
                  remainingMs: () => publicCheckDeadline - clock(),
                },
                security,
              );
              if (!reply || clock() >= publicCheckDeadline) return;
              const sealed = deps.keys.seal(
                'inbox',
                JSON.stringify(discordPrivateReply.parse(reply)),
                aad,
              );
              const finished = await storage.finishDirect(
                event.applicationId,
                event.eventId,
                fingerprint,
                sealed,
                directAuthority,
              );
              if (finished?.state === 'queued') return 'duplicate' as const;
              if (finished?.state === 'direct') {
                return finished.reply === sealed
                  ? { state: 'direct' as const, reply }
                  : replay(finished.reply);
              }
            };
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const settled = await Promise.race([
                execute(),
                new Promise<undefined>((resolve) => {
                  timer = setTimeout(
                    () => resolve(undefined),
                    Math.max(0, publicCheckDeadline - clock()),
                  );
                }),
              ]);
              if (settled) return settled;
            } catch {
              // The durable worker rechecks authority and can retry transient execution failures.
            } finally {
              clearTimeout(timer);
            }
            const queued = await inbox.deferDirect(
              event.applicationId,
              event.eventId,
              result.direct,
              seal(),
              () => 3000 - (performance.now() - started),
              directAuthority,
            );
            if (!queued) return 'unavailable';
            if (queued.state === 'direct') return replay(queued.reply);
            deps.queue?.wake(event.applicationId, event.eventId);
            return 'accepted';
          }
          deps.queue?.wake(event.applicationId, event.eventId);
          const state = result.duplicate ? 'duplicate' : 'accepted';
          return result.publicReply ? ({ state, publicReply: true } as const) : state;
        }
        if (result.code === 'capacity' || result.code === 'rate_limited') return result.code;
        return result.code === 'busy' ? 'unavailable' : 'conflict';
      }),
  });
}
