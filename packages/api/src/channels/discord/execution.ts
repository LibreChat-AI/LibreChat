import { createHash } from 'node:crypto';
import { tenantStorage, getTenantId } from '@librechat/data-schemas';
import {
  channelConfigSchema,
  hasPermissions,
  PermissionBits,
  ResourceType,
} from 'librechat-data-provider';
import type {
  createDiscordConsentStorage,
  DiscordApplicationAuthority,
  createDiscordEffectStorage,
  createDiscordWebhookPause,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type {
  createDiscordManagementRuntime,
  createDiscordManagementSettingsReader,
} from './runtime';
import type { DiscordMetricsSink } from './telemetry';
import type { DiscordKeyring } from './keys';
import { createDiscordAskSender, createDiscordCommandAuthority } from './commandAuthority';
import { createDiscordCommandService, discordConsentKey } from './commands';
import { createDiscordAskGeneration } from './generation';
import { acceptsChannelServiceToken } from '../service';
import { createDiscordWebhookClient } from './webhook';
import { createDiscordCommandWorker } from './worker';
import { createDiscordComponents } from './component';
import { createDiscordTelemetry } from './telemetry';

type Management = Parameters<typeof createDiscordManagementRuntime>[0];
type ConfigReader = Parameters<typeof createDiscordManagementSettingsReader>[0];
type Authority = Parameters<typeof createDiscordCommandAuthority>[0];

const askTurnKey = createHash('sha256').update('librechat:discord:ask-turn:v1').digest();

export function createDiscordAgentAccess(
  deps: Pick<Management, 'access' | 'findUser'>,
): (userId: string, agentId: string) => Promise<boolean> {
  return async (userId: string, agentId: string) => {
    const [user, agent] = await Promise.all([
      deps.findUser({ _id: userId }),
      deps.access.findAgentIdentity(agentId),
    ]);
    if (!user || !agent || (user.tenantId || undefined) !== (getTenantId() || undefined))
      return false;
    const principals = await deps.access.getUserPrincipals({
      userId,
      role: user.role ?? null,
      idOnTheSource: user.idOnTheSource ?? null,
    });
    const permissions = await deps.access.getEffectivePermissions(
      principals,
      ResourceType.AGENT,
      agent._id,
    );
    return hasPermissions(permissions, PermissionBits.VIEW);
  };
}

export function createDiscordCommandExecutor(
  deps: Authority &
    ConfigReader &
    Pick<Management, 'access' | 'findUser'> & {
      credentialKey: () => string | undefined;
      previousCredentialKey?: () => string | undefined;
      consent: ReturnType<typeof createDiscordConsentStorage>;
      keys: Pick<DiscordKeyring, 'mac' | 'macs' | 'verify'>;
      webBase?: string;
    },
): (
  ...args: [
    ...Parameters<ReturnType<typeof createDiscordCommandService>>,
    verified?: DiscordApplicationAuthority,
  ]
) => ReturnType<ReturnType<typeof createDiscordCommandService>> {
  const current = createDiscordCommandAuthority(deps);
  const canUse = createDiscordAgentAccess(deps);
  const settings = async () => {
    const config = await deps.readAppConfig({ baseOnly: true, failClosed: true });
    const policy = channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {});
    if (!policy.enabled || !policy.discord?.enabled) throw new Error('Discord disabled');
    return policy;
  };
  return (event, fence, verified) => {
    const key = deps.credentialKey();
    if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new Error('Discord consent key unavailable');
    const previous = deps.previousCredentialKey?.();
    const execute = createDiscordCommandService({
      consent: deps.consent,
      current: (input) => current(input, verified),
      canUse,
      settings: async () => {
        const policy = await settings();
        const linking = policy.discord?.linking;
        return {
          ticketLifetimeMs: policy.ticketLifetimeMs,
          linkLifetimeMs: policy.linkLifetimeMs,
          mode: linking?.mode ?? 'oauth',
          pinAttempts: linking?.pinAttempts ?? 5,
        };
      },
      components: createDiscordComponents(deps.keys),
      webBase: deps.webBase ?? '',
      key: discordConsentKey(key),
      ...(previous &&
        /^[a-f0-9]{64}$/i.test(previous) && { previousKey: discordConsentKey(previous) }),
    });
    return execute(event, fence);
  };
}

export function createDiscordExecutionRuntime(
  deps: Authority &
    ConfigReader &
    Pick<Management, 'access' | 'findUser'> & {
      effects: (
        read: () => Promise<Partial<DiscordChannelConfig['inbox']>>,
      ) => ReturnType<typeof createDiscordEffectStorage>;
      consent: ReturnType<typeof createDiscordConsentStorage>;
      pause: ReturnType<typeof createDiscordWebhookPause>;
      fetch: (input: string, init?: RequestInit) => Promise<Response>;
      serviceToken: () => string | undefined;
      slackToken: () => string | undefined;
      credentialKey: () => string | undefined;
      previousCredentialKey?: () => string | undefined;
      keys: Pick<DiscordKeyring, 'seal' | 'open' | 'mac' | 'macs' | 'verify'>;
      generation?: Parameters<typeof createDiscordAskGeneration>[0];
      webBase?: string;
      logger: Parameters<typeof createDiscordTelemetry>[0]['logger'] & {
        warn: (message: string, metadata?: Record<string, string>) => void;
      };
      metrics?: DiscordMetricsSink;
    },
): RequestHandler & { run: () => Promise<boolean> } {
  const telemetry = createDiscordTelemetry({ logger: deps.logger, metrics: deps.metrics });
  const settings = async () => {
    const config = await deps.readAppConfig({ baseOnly: true, failClosed: true });
    return channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {});
  };
  const webhook = createDiscordWebhookClient({
    ...deps,
    rate: (route, scope) => {
      deps.logger.warn('Discord interaction rate limited', { route, scope });
      telemetry.rate(scope);
    },
  });
  const canUse = createDiscordAgentAccess(deps);
  const work = createDiscordCommandWorker({
    effects: deps.effects(async () => (await settings()).discord?.inbox ?? {}),
    webhook,
    ...(deps.generation && {
      ask: {
        generation: createDiscordAskGeneration(deps.generation),
        timing: async () => {
          const policy = (await settings()).discord;
          if (!policy?.enabled) throw new Error('Discord disabled');
          return {
            workerPollMs: policy.ingress.workerPollMs,
            requestTimeoutMs: policy.requestTimeoutMs,
          };
        },
        authorize: createDiscordAskSender({ ...deps, canUse }),
        // The turn id must stay the same for a retried interaction across a CREDS_KEY rotation;
        // the chat controller scopes it to the owner, so it needs no deployment secret. A job
        // queued before this release keeps the key it may already have started a turn with.
        key: (legacy) => {
          if (!legacy) return askTurnKey;
          const secret = deps.credentialKey();
          if (!secret || !/^[a-f0-9]{64}$/i.test(secret))
            throw new Error('Discord ask key unavailable');
          return discordConsentKey(secret);
        },
        canUse,
        webBase: deps.webBase ?? '',
      },
    }),
    execute: createDiscordCommandExecutor(deps),
    keys: deps.keys,
    scoped: (tenantId, run) => tenantStorage.run({ tenantId }, run),
    timeoutMs: async () => {
      const policy = await settings();
      if (!policy.enabled || !policy.discord?.enabled) throw new Error('Discord disabled');
      return policy.discord.requestTimeoutMs;
    },
    attempts: async () => (await settings()).discord?.worker.maxAttempts ?? 5,
    dropped: () => deps.logger.warn('Discord private interaction expired or unavailable'),
    telemetry,
  });
  const handler: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const header = req.get('authorization');
    if (
      !acceptsChannelServiceToken(header, deps.serviceToken()) ||
      acceptsChannelServiceToken(header, deps.slackToken())
    ) {
      res.sendStatus(401);
      return;
    }
    try {
      const config = await settings();
      if (!config.enabled || !config.discord?.enabled) res.sendStatus(404);
      else if (config.discord.worker.placement !== 'legacy') res.json({ worked: false });
      else res.json({ worked: await work() });
    } catch {
      res.sendStatus(503);
    }
  };
  return Object.assign(handler, { run: work });
}
