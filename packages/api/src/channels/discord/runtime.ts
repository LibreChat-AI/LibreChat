import { channelConfigSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type {
  AppConfig,
  DiscordBrowserSessionStorage,
  createDiscordDirectoryStorage,
  createDiscordApplicationStorage,
  createDiscordGuildStorage,
  DiscordInstallStorage,
} from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { SlackWorkspaceAdminDependencies } from '../workspaceRuntime';
import type { GetAppConfigOptions } from '~/app/service';
import type { DiscordManagementHandlers } from './http';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { DiscordProviderClient } from './client';
import { createDiscordManagementHandlers, DISCORD_CALLBACK_PATH } from './http';
import { encryptCredential, decryptCredential } from '~/crypto/credentials';
import { createSlackWorkspaceAdminGuard } from '../workspaceRuntime';
import { createDiscordManagementService } from './service';
import { createDiscordProviderClient } from './client';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getOAuthCallbackUrl } from '~/oauth/url';

export type DiscordHttpConfig = Omit<DiscordChannelConfig, 'gateway' | 'nativeReviews'>;

export function createDiscordManagementSettingsReader(deps: {
  readAppConfig: (options?: GetAppConfigOptions) => Promise<Pick<AppConfig, 'endpoints'>>;
}): () => Promise<DiscordHttpConfig | undefined> {
  return async () => {
    const config = await deps.readAppConfig({ baseOnly: true, failClosed: true });
    const channels = channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {});
    const discord = channels.discord ?? discordChannelConfigSchema.parse({});
    return { ...discord, enabled: channels.enabled && discord.enabled };
  };
}

const refused = { ok: false, error: { code: 'provider_refused' } } as const;
/** Stands in for the provider while Discord is disabled; every OAuth operation is refused. */
const disabledProvider: DiscordProviderClient = {
  verifyApplication: async () => refused,
  authorizationURL: () => refused,
  exchangeGuild: async () => refused,
};

export function createDiscordManagementRuntime(
  deps: Omit<SlackWorkspaceAdminDependencies, 'findUser'> & {
    findUser: (filter: { _id: string }) => ReturnType<SlackWorkspaceAdminDependencies['findUser']>;
    directory: ReturnType<typeof createDiscordDirectoryStorage>;
    applications: ReturnType<typeof createDiscordApplicationStorage>;
    guilds: ReturnType<typeof createDiscordGuildStorage>;
    states: DiscordInstallStorage;
    browserSessions: DiscordBrowserSessionStorage;
    readSettings: () => Promise<DiscordHttpConfig | undefined>;
    sessionSecret: string;
    publicBaseUrl?: string;
    clientBaseUrl?: string;
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    logger: { error: (message: string, metadata: SafeErrorMetadata) => void };
  },
): DiscordManagementHandlers {
  const publicBaseUrl = deps.publicBaseUrl || 'http://localhost:3080';
  const clientBaseUrl = deps.clientBaseUrl || publicBaseUrl;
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
        const cleanup = ['cancel', 'disconnect', 'applications', 'guilds'].includes(method);
        if (!config.enabled && !cleanup) {
          if (method === 'callback') {
            res.redirect(
              getOAuthCallbackUrl(clientBaseUrl, '/oauth/error?error=discord_not_configured'),
            );
          } else res.sendStatus(404);
          return;
        }
        const provider = config.enabled
          ? createDiscordProviderClient({
              fetch: deps.fetch,
              config: {
                ...config,
                redirectUri: getOAuthCallbackUrl(publicBaseUrl, DISCORD_CALLBACK_PATH),
              },
            })
          : disabledProvider;
        const service = createDiscordManagementService({
          ...deps,
          provider,
          canManage,
          directory: deps.directory,
          pageSize: config.managementPageSize,
          encrypt: encryptCredential,
          decrypt: decryptCredential,
          settings: async () => {
            const current = await deps.readSettings();
            return {
              enabled: current?.enabled === true,
              flowLifetimeMs: current?.flowLifetimeMs ?? config.flowLifetimeMs,
              applicationClaimTtlMs: current?.applicationClaimTtlMs ?? config.applicationClaimTtlMs,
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
        logError(getSafeErrorMetadata(error));
        if (method === 'callback') {
          res.redirect(
            getOAuthCallbackUrl(clientBaseUrl, '/oauth/error?error=discord_unavailable'),
          );
        } else res.status(503).json({ ok: false, error: { code: 'unavailable' } });
      }
    };
  return {
    applications: handle('applications'),
    guilds: handle('guilds'),
    disconnect: handle('disconnect'),
    configure: handle('configure'),
    connect: handle('connect'),
    cancel: handle('cancel'),
    callback: handle('callback'),
  };
}
