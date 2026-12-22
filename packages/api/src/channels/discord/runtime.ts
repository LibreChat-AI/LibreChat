import {
  ResourceType,
  PermissionBits,
  hasPermissions,
  channelConfigSchema,
  discordChannelConfigSchema,
} from 'librechat-data-provider';
import type {
  AppConfig,
  AllMethods,
  DiscordBrowserSessionStorage,
  createDiscordDirectoryStorage,
  createDiscordBindingStorage,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  DiscordInstallStorage,
} from '@librechat/data-schemas';
import type { Request as HttpRequest, Response as HttpResponse, RequestHandler } from 'express';
import type { ChannelStorageConfig, DiscordChannelConfig } from 'librechat-data-provider';
import type { DiscordProviderClient, DiscordMetadataCache } from './client';
import type { SlackWorkspaceAdminDependencies } from '../workspaceRuntime';
import type { GetAppConfigOptions } from '~/app/service';
import type { DiscordManagementHandlers } from './http';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { DiscordKeyring } from './keys';
import { createDiscordProviderClient, createDiscordLookupState } from './client';
import { createDiscordManagementHandlers, DISCORD_CALLBACK_PATH } from './http';
import { createSlackWorkspaceAdminGuard } from '../workspaceRuntime';
import { createDiscordManagementService } from './service';
import { getOAuthCallbackUrl } from '~/oauth/url';
import { diagnose } from './diagnostics';

export type DiscordHttpConfig = Omit<
  DiscordChannelConfig,
  'gateway' | 'nativeReviews' | 'inbox' | 'ingress' | 'edge' | 'worker' | 'pacer'
> &
  Partial<Pick<ChannelStorageConfig, 'erasureBatchSize'>>;

export function createDiscordManagementSettingsReader(deps: {
  readAppConfig: (options?: GetAppConfigOptions) => Promise<Pick<AppConfig, 'endpoints'>>;
}): () => Promise<DiscordChannelConfig & Partial<Pick<ChannelStorageConfig, 'erasureBatchSize'>>> {
  return async () => {
    const config = await deps.readAppConfig({ baseOnly: true, failClosed: true });
    const channels = channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {});
    const discord = channels.discord ?? discordChannelConfigSchema.parse({});
    return {
      ...discord,
      enabled: channels.enabled && discord.enabled,
      erasureBatchSize: channels.erasureBatchSize,
    };
  };
}

const refused = { ok: false, error: { code: 'provider_refused' } } as const;
/** Stands in for the provider while Discord is disabled; every OAuth operation is refused. */
const disabledProvider: DiscordProviderClient = {
  verifyApplication: async () => refused,
  commands: async () => refused,
  writeCommand: async () => refused,
  inspectChannel: async () => refused,
  authorizationURL: () => refused,
  exchangeGuild: async () => refused,
  guildIcon: async () => refused,
  applicationIcon: async () => refused,
  identityURL: () => refused,
  exchangeIdentity: async () => refused,
};

export function createDiscordProviderFactory(deps: {
  fetch: (url: string, init: RequestInit, applicationId?: string) => Promise<Response>;
  publicBaseUrl?: string;
  /** Shared metadata cache for read paths, bounded by `management.metadataCacheMs`. */
  cache?: DiscordMetadataCache;
}): (config: DiscordHttpConfig) => DiscordProviderClient {
  const redirectUri = getOAuthCallbackUrl(
    deps.publicBaseUrl || 'http://localhost:3080',
    DISCORD_CALLBACK_PATH,
  );
  const lookups = createDiscordLookupState();
  return (config) =>
    createDiscordProviderClient({
      fetch: deps.fetch,
      cache: deps.cache,
      lookups,
      config: {
        ...config,
        redirectUri,
        metadataCacheMs: config.management.metadataCacheMs,
        refusalMemoryMs: config.management.refusalMemoryMs,
        refusalMemorySize: config.management.refusalMemorySize,
      },
    });
}

export function createDiscordManagementRuntime(
  deps: Omit<SlackWorkspaceAdminDependencies, 'findUser'> & {
    findUser: (filter: { _id: string }) => ReturnType<SlackWorkspaceAdminDependencies['findUser']>;
    access: Pick<AllMethods, 'findAgentIdentity' | 'getUserPrincipals' | 'getEffectivePermissions'>;
    bindings: ReturnType<typeof createDiscordBindingStorage>;
    directory: ReturnType<typeof createDiscordDirectoryStorage>;
    applications: ReturnType<typeof createDiscordApplicationStorage>;
    guilds: ReturnType<typeof createDiscordGuildStorage>;
    states: DiscordInstallStorage;
    keys: Pick<DiscordKeyring, 'seal' | 'open' | 'fresh'>;
    browserSessions: DiscordBrowserSessionStorage;
    readSettings: () => Promise<DiscordHttpConfig | undefined>;
    sessionSecret: string;
    /** Finishes account-link proofs that return through the shared OAuth callback. */
    link?: (req: HttpRequest, res: HttpResponse) => Promise<boolean>;
    publicBaseUrl?: string;
    clientBaseUrl?: string;
    fetch: (url: string, init: RequestInit, applicationId?: string) => Promise<Response>;
    cache?: DiscordMetadataCache;
    logger: { error: (message: string, metadata: SafeErrorMetadata) => void };
  },
): DiscordManagementHandlers {
  const publicBaseUrl = deps.publicBaseUrl || 'http://localhost:3080';
  const clientBaseUrl = deps.clientBaseUrl || publicBaseUrl;
  const providerFor = createDiscordProviderFactory(deps);
  const logError = (metadata: SafeErrorMetadata) =>
    deps.logger.error('[DiscordManagement] Operation failed', metadata);
  const canManage = createSlackWorkspaceAdminGuard({
    ...deps,
    findUser: (id) => deps.findUser({ _id: id }),
  });
  const handle =
    (method: keyof DiscordManagementHandlers): RequestHandler =>
    async (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      try {
        const config = (await deps.readSettings()) ?? discordChannelConfigSchema.parse({});
        const cleanup = [
          'cancel',
          'disconnect',
          'applications',
          'guilds',
          'agentBindings',
          'binding',
          'unbind',
        ].includes(method);
        if (!config.enabled && !cleanup) {
          if (method === 'callback') {
            // An account-link callback reports the outage on its own result page.
            if (await deps.link?.(req, res)) return;
            res.redirect(
              getOAuthCallbackUrl(clientBaseUrl, '/oauth/error?error=discord_not_configured'),
            );
          } else res.sendStatus(404);
          return;
        }
        const provider = config.enabled ? providerFor(config) : disabledProvider;
        const service = createDiscordManagementService({
          ...deps,
          provider,
          canManage,
          canShare: async (principal, agentId) => {
            const [user, agent] = await Promise.all([
              deps.findUser({ _id: principal.id }),
              deps.access.findAgentIdentity(agentId),
            ]);
            if (!user || (user.tenantId || undefined) !== principal.tenantId) return false;
            if (!agent) return null;
            const principals = await deps.access.getUserPrincipals({
              userId: principal.id,
              role: user.role ?? null,
              idOnTheSource: user.idOnTheSource ?? null,
            });
            const permissions = await deps.access.getEffectivePermissions(
              principals,
              ResourceType.AGENT,
              agent._id,
            );
            return hasPermissions(permissions, PermissionBits.SHARE);
          },
          directory: deps.directory,
          pageSize: config.managementPageSize,
          settings: async () => {
            const current = await deps.readSettings();
            return {
              enabled: current?.enabled === true,
              flowLifetimeMs: current?.flowLifetimeMs ?? config.flowLifetimeMs,
              commandRecreationTtlMs:
                current?.commandRecreationTtlMs ?? config.commandRecreationTtlMs,
              applicationClaimTtlMs: current?.applicationClaimTtlMs ?? config.applicationClaimTtlMs,
              iconRefreshMs: current?.management.iconRefreshMs ?? config.management.iconRefreshMs,
              iconConcurrency:
                current?.management.iconConcurrency ?? config.management.iconConcurrency,
              erasureBatchSize: current?.erasureBatchSize,
            };
          },
        });
        const handlers = createDiscordManagementHandlers({
          ...deps,
          service,
          logError,
          publicBaseUrl,
          clientBaseUrl,
          requireTrustedUrls: config.enabled,
          flowLifetimeMs: config.flowLifetimeMs,
        });
        await handlers[method](req, res, next);
      } catch (error) {
        logError(diagnose(error));
        if (method === 'callback') {
          res.redirect(
            getOAuthCallbackUrl(clientBaseUrl, '/oauth/error?error=discord_unavailable'),
          );
        } else res.status(503).json({ ok: false, error: { code: 'unavailable' } });
      }
    };
  return {
    agentBindings: handle('agentBindings'),
    binding: handle('binding'),
    bind: handle('bind'),
    unbind: handle('unbind'),
    applications: handle('applications'),
    guilds: handle('guilds'),
    disconnect: handle('disconnect'),
    remove: handle('remove'),
    configure: handle('configure'),
    commands: handle('commands'),
    connect: handle('connect'),
    cancel: handle('cancel'),
    callback: handle('callback'),
  };
}
