import { ResourceType, PermissionBits, ListingErrorCodes } from 'librechat-data-provider';
import type { MarketplaceInstaller, InstallTarget } from './types';
import type { PermissionParams } from '../publish/service';
import type { ListingMCP } from '../mcp';
import { assertHeld } from './types';

export interface MCPServerInstallDeps {
  listingMCP: Pick<ListingMCP, 'serverFor' | 'current' | 'grant' | 'revoke' | 'needsAuth'> &
    Partial<Pick<ListingMCP, 'serverIdsFor' | 'accessibleServers'>>;
  /** The ACL check: whether the user holds VIEW on the server. */
  checkPermission: (params: PermissionParams) => Promise<boolean>;
  /** Every resource id the user holds the permission on, from one principal lookup. */
  findAccessibleResources?: (params: {
    userId: string;
    resourceType: ResourceType;
    requiredPermissions: number;
  }) => Promise<Array<{ toString(): string }>>;
}

/**
 * Installing an MCP listing gives the user VIEW on the listing's marketplace-owned server, which
 * only the marketplace writes. The user then connects with their own credentials, so an install
 * whose server's materialized config needs a key or a sign-in lands `needs_auth`. Updates follow
 * the server itself.
 */
export function createMCPServerInstaller(deps: MCPServerInstallDeps): MarketplaceInstaller {
  const serverOf = async (target: InstallTarget) => deps.listingMCP.serverFor(target.listingId);
  const exists = async (target: InstallTarget) => {
    const server = await serverOf(target);
    return server
      ? deps.checkPermission({
          userId: target.userId,
          resourceType: ResourceType.MCPSERVER,
          resourceId: server.id,
          requiredPermission: PermissionBits.VIEW,
        })
      : false;
  };
  return {
    kind: 'mcpServer',
    resourceType: ResourceType.MCPSERVER,
    sharedTarget: true,
    exists,
    /** One projected bulk server lookup and one candidate-bounded ACL check for the whole page. */
    async existing(targetIds, userId, listingIds = []) {
      if (targetIds.length === 0 || listingIds.length === 0) {
        return new Set<string>();
      }
      if (!deps.listingMCP.accessibleServers && !deps.findAccessibleResources) {
        const flags = await Promise.all(
          listingIds.map((listingId, i) => exists({ targetId: targetIds[i], userId, listingId })),
        );
        return new Set(targetIds.filter((_, i) => flags[i]));
      }
      const byListing = deps.listingMCP.serverIdsFor
        ? await deps.listingMCP.serverIdsFor(listingIds)
        : new Map(
            (
              await Promise.all(
                [...new Set(listingIds)].map(
                  async (id) => [id, (await deps.listingMCP.serverFor(id))?.id] as const,
                ),
              )
            ).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          );
      const serverIds = [...new Set(byListing.values())];
      if (serverIds.length === 0) {
        return new Set<string>();
      }
      const held = deps.listingMCP.accessibleServers
        ? await deps.listingMCP.accessibleServers(userId, serverIds)
        : new Set(
            (
              await deps.findAccessibleResources!({
                userId,
                resourceType: ResourceType.MCPSERVER,
                requiredPermissions: PermissionBits.VIEW,
              })
            ).map(String),
          );
      return new Set(
        targetIds.filter((_, i) => {
          const serverId = byListing.get(listingIds[i]);
          return serverId != null && held.has(serverId);
        }),
      );
    },
    async auth(target) {
      return { pending: await deps.listingMCP.needsAuth(target.listingId, target.userId) };
    },
    async create(context) {
      const server = await deps.listingMCP.current(context.listingId);
      /** A server still on an older config would record this version as applied when it is not. */
      if (!server || server.behind) {
        return { ok: false, code: ListingErrorCodes.SERVER_UNAVAILABLE };
      }
      assertHeld(context);
      await deps.listingMCP.grant(server.id, server.serverName, context.user.id);
      return { ok: true, needsAuth: server.needsAuth === true };
    },
    /**
     * The shared server follows approvals; an update repairs it first if an approval's commit
     * failed. A version that needs credentials moves an install that did not need them to
     * `needs_auth`; an install already in that state stays there, so an update never asks a
     * connected user to sign in again.
     */
    async update(context) {
      const server = await deps.listingMCP.current(context.listingId);
      /** The install keeps its recorded version until the server's repair succeeds. */
      if (!server || server.behind) {
        return { ok: false, code: ListingErrorCodes.SERVER_UNAVAILABLE };
      }
      return { ok: true, needsAuth: server.needsAuth === true };
    },
    async describe(target) {
      const server = await serverOf(target);
      return server ? { serverName: server.serverName } : {};
    },
    async remove(target) {
      const server = await serverOf(target);
      if (server) {
        await deps.listingMCP.revoke(server.id, server.serverName, target.userId);
      }
    },
  };
}
