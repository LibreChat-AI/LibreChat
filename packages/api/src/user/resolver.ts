import type { TCheckpointerConfig, TMarketplaceConfigInput } from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type {
  UserErasureDeps,
  MCPOAuthErasureHooks,
  ErasureFile,
  UserErasureParams,
} from './erasure';
import type { AdminErasureContext, AdminErasureTarget } from '~/admin/users';
import type { FinalizedDeletion } from '../files/finalize';
import type { MCPServerLookupOptions } from '~/mcp/types';
import type { AgentPictures } from '~/storage/replaced';
import { getAvatarFileStrategy } from '~/storage/avatar';
import { deleteStoredAvatar } from '~/storage/replaced';

type ErasureBaseDeps = Omit<
  UserErasureDeps,
  | 'openCheckpointDeletion'
  | 'deleteSharedLinks'
  | 'deleteStoredFiles'
  | 'invalidateMCPServerTools'
  | 'disconnectMCPServer'
  | 'mcpOAuth'
>;

export type { ErasureFile } from './erasure';

export interface ErasureResolverDeps {
  /** Runs an operation in the given tenant's data scope, or system scope when it has none. */
  withTenant: <T>(tenantId: string | undefined, operation: () => Promise<T>) => Promise<T>;
  /** Shared-server OAuth cleanup is wired only when the host has an MCP OAuth runtime. */
  mcpOAuth?: {
    getRegistry: () => {
      getServerConfig: (
        serverName: string,
        userId: string,
        configServers: undefined,
        role: undefined,
        options: MCPServerLookupOptions,
      ) => ReturnType<NonNullable<MCPOAuthErasureHooks['getServerConfig']>>;
      resolveAllowlists: (options: {
        userId: string;
      }) => ReturnType<MCPOAuthErasureHooks['resolveAllowlists']>;
    };
    getUserPrincipals: (params: {
      userId: string;
    }) => ReturnType<MCPOAuthErasureHooks['getUserPrincipals']>;
    uninstallOAuthMCP: MCPOAuthErasureHooks['uninstallOAuthMCP'];
  };
  /** Data-layer methods used by the cascade. */
  db: Omit<ErasureBaseDeps, 'deleteUserAgents'> & Pick<AllMethods, 'deleteUserAgents'>;
  getAppConfig: (options: {
    role?: string;
    userId: string;
    tenantId?: string;
    idOnTheSource?: string | null;
    failClosed?: boolean;
  }) => Promise<
    | {
        config?: { marketplace?: TMarketplaceConfigInput };
        endpoints?: { agents?: { checkpointer?: TCheckpointerConfig } };
        fileConfig?: UserErasureParams['fileConfig'];
        fileStrategy?: AppConfig['fileStrategy'];
        fileStrategies?: AppConfig['fileStrategies'];
      }
    | undefined
  >;
  isRagEnabled: () => boolean;
  processDeleteRequest: (params: {
    req: Record<string, unknown>;
    files: ErasureFile[];
  }) => Promise<FinalizedDeletion>;
  invalidateCachedTools: (params: { userId: string; serverName: string }) => Promise<unknown>;
  /** The storage strategy when the config names none, usually `CDN_PROVIDER`. */
  fallbackFileStrategy?: string;
  /** The delete operation of a storage strategy, by source. */
  getFileDeleter: Parameters<typeof deleteStoredAvatar>[0]['getDeleter'];
  pictures: Pick<AgentPictures, 'clean'>;
  getMCPManager: () =>
    | { disconnectUserConnection: (userId: string, serverName: string) => Promise<unknown> }
    | null
    | undefined;
  openCheckpointDeletion: UserErasureDeps['openCheckpointDeletion'];
  deleteSharedLinks: UserErasureDeps['deleteSharedLinks'];
  deleteSubscriptions: UserErasureDeps['deleteSubscriptions'];
  withdrawTokenConnections: UserErasureDeps['withdrawTokenConnections'];
}

/**
 * Builds the `eraseUserData` dependencies for an account deleted by someone else. Stored files
 * are removed with a request that carries the target user, since provider clients and
 * credentials are resolved from the request user, not the calling admin.
 */
export function createErasureResolver(deps: ErasureResolverDeps) {
  return async function resolveErasure({
    id,
    role,
    tenantId,
    idOnTheSource,
    profile,
  }: AdminErasureTarget): Promise<AdminErasureContext> {
    /** The calling admin's tenant context must not decide whose rows an id-keyed lookup reads. */
    const inTargetTenant = <T>(operation: () => Promise<T>): Promise<T> =>
      deps.withTenant(tenantId, operation);
    /** A failed override lookup must abort the deletion, not fall back to a base config that cannot reach the target's storage. */
    const appConfig = await inTargetTenant(async () =>
      deps.getAppConfig({
        role,
        userId: id,
        tenantId,
        idOnTheSource,
        failClosed: true,
      }),
    );
    const oauth = deps.mcpOAuth;
    const fileRequest = {
      user: { ...profile, id, _id: id, role, tenantId },
      config: appConfig,
    };
    return {
      checkpointer: appConfig?.endpoints?.agents?.checkpointer,
      fileConfig: appConfig?.fileConfig,
      reportRecountAttempts: appConfig?.config?.marketplace?.moderation?.reportRecountAttempts,
      ragEnabled: deps.isRagEnabled(),
      deps: {
        ...deps.db,
        openCheckpointDeletion: deps.openCheckpointDeletion,
        deleteSharedLinks: deps.deleteSharedLinks,
        deleteSubscriptions: (userId) =>
          inTargetTenant(async () => deps.deleteSubscriptions(userId)),
        withdrawTokenConnections: deps.withdrawTokenConnections,
        deleteUserIntegrationAccounts: (userId) =>
          inTargetTenant(async () => deps.db.deleteUserIntegrationAccounts?.(userId)),
        deleteUserToolFavorites: (userId, deletionAttemptId) =>
          inTargetTenant(async () =>
            deletionAttemptId === undefined
              ? deps.db.deleteUserToolFavorites(userId)
              : deps.db.deleteUserToolFavorites(userId, deletionAttemptId),
          ),
        cancelUserToolFavoriteDeletion: (userId, deletionAttemptId) =>
          inTargetTenant(async () =>
            deps.db.cancelUserToolFavoriteDeletion?.(userId, deletionAttemptId),
          ),
        deleteConfig: (principalType, principalId) =>
          inTargetTenant(async () => deps.db.deleteConfig(principalType, principalId)),
        deleteLegacyAssistants: (userId) =>
          inTargetTenant(async () => deps.db.deleteLegacyAssistants(userId)),
        eraseOwnerListings: (userId, attempts) =>
          inTargetTenant(async () => deps.db.eraseOwnerListings?.(userId, attempts)),
        deleteUserInstalls: (userId) =>
          inTargetTenant(async () => deps.db.deleteUserInstalls?.(userId)),
        deleteUserPlugins: (userId) =>
          inTargetTenant(async () => deps.db.deleteUserPlugins(userId)),
        deleteUserAgents: (userId) =>
          inTargetTenant(async () =>
            deps.db.deleteUserAgents(
              userId,
              deps.pictures.clean(appConfig as AppConfig | undefined),
            ),
          ),
        deleteUserSkillUploadIntents: (userId) =>
          inTargetTenant(async () => deps.db.deleteUserSkillUploadIntents(userId)),
        findMCPServerOAuthTokenUserIds: (serverName) =>
          inTargetTenant(async () => deps.db.findMCPServerOAuthTokenUserIds(serverName)),
        findMCPServerViewerEntries: (serverId) =>
          inTargetTenant(async () => deps.db.findMCPServerViewerEntries(serverId)),
        findMCPServerViewerUserIds: (entries) =>
          inTargetTenant(async () => deps.db.findMCPServerViewerUserIds(entries)),
        deleteStoredFiles: (files) =>
          inTargetTenant(async () => deps.processDeleteRequest({ req: fileRequest, files })),
        deleteAvatar: () =>
          inTargetTenant(async () =>
            deleteStoredAvatar({
              previous: profile?.avatar,
              user: { id, tenantId },
              config: appConfig as AppConfig | undefined,
              strategy: getAvatarFileStrategy(appConfig, deps.fallbackFileStrategy),
              getDeleter: deps.getFileDeleter,
            }),
          ),
        invalidateMCPServerTools: (serverName) =>
          deps.invalidateCachedTools({ userId: id, serverName }),
        disconnectMCPServer: async (serverName) => {
          await deps.getMCPManager()?.disconnectUserConnection(id, serverName);
        },
        mcpOAuth: oauth && {
          getServerConfig: (serverName) =>
            inTargetTenant(async () =>
              oauth
                .getRegistry()
                .getServerConfig(serverName, id, undefined, undefined, { includeHidden: true }),
            ),
          getUserPrincipals: (candidateId) =>
            inTargetTenant(async () => oauth.getUserPrincipals({ userId: candidateId })),
          resolveAllowlists: (candidateId) =>
            inTargetTenant(async () =>
              oauth.getRegistry().resolveAllowlists({ userId: candidateId }),
            ),
          uninstallOAuthMCP: (candidateId, pluginKey, cleanupConfig, serverConfig, teardown) =>
            inTargetTenant(async () =>
              oauth.uninstallOAuthMCP(
                candidateId,
                pluginKey,
                cleanupConfig,
                serverConfig,
                teardown,
              ),
            ),
          invalidateUserTools: (candidateId, serverName) =>
            inTargetTenant(async () =>
              deps.invalidateCachedTools({ userId: candidateId, serverName }),
            ),
          disconnectUser: (candidateId, serverName) =>
            inTargetTenant(async () =>
              deps.getMCPManager()?.disconnectUserConnection(candidateId, serverName),
            ),
        },
      },
    };
  };
}
