import { tenantStorage } from '@librechat/data-schemas';
import type { PluginServerRecord } from '@librechat/data-schemas';
import { cleanupDeletedMCPServerOAuthUsers } from '~/mcp/oauth/cleanup';

type CleanupParams = Parameters<typeof cleanupDeletedMCPServerOAuthUsers>[0];

export interface SignInCleanerDeps {
  /** Everybody with something stored for the sign-in to this server. */
  findHolders: (serverName: string, tenantId?: string) => Promise<string[]>;
  resolveAllowlists: CleanupParams['resolveAllowlists'];
  uninstallOAuthMCP: NonNullable<CleanupParams['uninstallOAuthMCP']>;
  /** Ends the connection of this person and drops the tools it had. */
  disconnect: (userId: string, serverName: string) => Promise<void>;
}

export interface SignInScope {
  /** The tenant of the plugin, where the caller works outside of any. */
  tenantId?: string;
  /** Only this person's. Left out, those of everybody. */
  userId?: string;
}

/**
 * Removes what people have stored for the sign-in to servers of a plugin, and asks the provider to
 * revoke it. Repeating it changes nothing.
 */
export type ClearSignIns = (
  servers: readonly PluginServerRecord[],
  scope: SignInScope,
) => Promise<void>;

export const createSignInCleaner =
  ({ findHolders, disconnect, ...deps }: SignInCleanerDeps): ClearSignIns =>
  async (servers, { tenantId, userId }) => {
    const clear = async () => {
      for (const { name, type, url } of servers) {
        const holders = userId === undefined ? await findHolders(name, tenantId) : [userId];
        if (holders.length === 0) {
          continue;
        }
        await cleanupDeletedMCPServerOAuthUsers({
          ...deps,
          serverName: name,
          /** The server is in no list any more. Only one with a sign-in has something stored. */
          serverConfig: { type, url, requiresOAuth: true },
          snapshot: { tokenUserIds: [], aclEntries: [], viewerUserIds: holders },
          getUserPrincipals: async () => [],
          fenceAndDisconnectUser: (holder) => disconnect(holder, name),
        });
      }
    };
    await (tenantId ? tenantStorage.run({ tenantId }, clear) : clear());
  };
