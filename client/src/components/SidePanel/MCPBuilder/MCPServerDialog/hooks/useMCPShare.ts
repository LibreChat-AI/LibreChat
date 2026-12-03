import {
  SystemRoles,
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { MCPServerDefinition } from '~/hooks';
import { useAuthContext, useHasAccess, useResourcePermissions } from '~/hooks';

/** Whether the viewer may share this stored server: an admin, or anyone holding the share bit
 *  on the server while the role allows sharing MCP servers. */
export function useMCPShare(server?: MCPServerDefinition | null): boolean {
  const { user } = useAuthContext();
  const hasAccessToShareMcpServers = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.SHARE,
  });
  const { hasPermission, isLoading } = useResourcePermissions(
    ResourceType.MCPSERVER,
    server?.dbId || '',
  );
  return Boolean(
    server &&
      (user?.role === SystemRoles.ADMIN || hasPermission(PermissionBits.SHARE)) &&
      hasAccessToShareMcpServers &&
      !isLoading,
  );
}
