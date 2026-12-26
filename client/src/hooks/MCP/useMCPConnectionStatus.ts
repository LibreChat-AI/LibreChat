import { useMCPConnectionStatusQuery } from '~/data-provider/Tools/queries';

export function useMCPConnectionStatus({ enabled }: { enabled?: boolean } = {}) {
  const { data, isInitialLoading } = useMCPConnectionStatusQuery({
    enabled,
  });

  return {
    connectionStatus: data?.connectionStatus,
    readStartedAt: data?.readStartedAt,
    /** No answer yet, so nothing is known about any server. */
    pending: isInitialLoading,
  };
}
