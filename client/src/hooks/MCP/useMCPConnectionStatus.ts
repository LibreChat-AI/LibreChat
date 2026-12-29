import { Permissions, PermissionTypes } from 'librechat-data-provider';
import { useMCPConnectionStatusQuery } from '~/data-provider/Tools/queries';
import { useHasAccess } from '~/hooks';

export function useCanUseMCP(): boolean {
  return useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
}

export function useMCPConnectionStatus({ enabled }: { enabled?: boolean } = {}) {
  const canUseMcp = useCanUseMCP();
  const { data, isInitialLoading } = useMCPConnectionStatusQuery({
    enabled: canUseMcp && (enabled ?? true),
  });

  return {
    connectionStatus: data?.connectionStatus,
    readStartedAt: data?.readStartedAt,
    /** No answer yet, so nothing is known about any server. */
    pending: isInitialLoading,
  };
}
