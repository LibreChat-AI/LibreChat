import { useCallback, useSyncExternalStore } from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import type { QueryCacheNotifyEvent, QueryFilters } from '@tanstack/react-query';

/** Whether an event can change which queries are loading. The others say that a component began or
 *  stopped to watch a query, or was told its result: a chat that opens sends hundreds of them. */
const changesFetching = ({ type }: QueryCacheNotifyEvent): boolean =>
  type === 'updated' || type === 'added' || type === 'removed';

/**
 * Whether a query that matches is loading. `useIsFetching` answers the same, but it looks through
 * the whole cache on every event, which made up most of the calls before a chat showed.
 */
export function useAnyFetching(filters: QueryFilters): boolean {
  const client = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const notify = notifyManager.batchCalls(onChange);
      return client.getQueryCache().subscribe((event) => {
        if (changesFetching(event)) {
          notify();
        }
      });
    },
    [client],
  );
  const read = () => client.isFetching(filters) > 0;
  return useSyncExternalStore(subscribe, read, read);
}
