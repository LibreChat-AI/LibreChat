import { useMemo } from 'react';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import LoadError from '~/components/ui/LoadError';
import { useLocalize, useOnline } from '~/hooks';

interface Query {
  isLoading: boolean;
  isFetching: boolean;
  fetchStatus: string;
  refetch: () => unknown;
}

export function useOffline(query: Query, nothing: boolean): LoadFailure | null {
  const online = useOnline();
  const { isLoading, isFetching, fetchStatus, refetch } = query;
  const offline = nothing && (fetchStatus === 'paused' || (!online && isLoading));
  return useMemo(
    () =>
      offline
        ? {
            error: { code: 'ERR_NETWORK' },
            isRetrying: isFetching,
            retry: () => void refetch(),
          }
        : null,
    [offline, isFetching, refetch],
  );
}

export function Problem({
  title,
  offline,
  failure,
  delays,
}: {
  title: string;
  offline: LoadFailure | null;
  failure: LoadFailure | null;
  delays?: readonly number[];
}) {
  const localize = useLocalize();
  const shown = offline ?? failure;
  if (shown == null) {
    return null;
  }
  return (
    <LoadError
      title={offline ? localize('com_agents_error_network_title') : title}
      failure={shown}
      retryDelaysMs={delays}
    />
  );
}
