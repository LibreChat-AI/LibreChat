import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** Keep the viewer's directories across quick agent switches. Changes in Settings
 * invalidate the same cache entries. */
export function directoryOptions(page: boolean) {
  return {
    cacheTime: page ? 60_000 : 0,
    staleTime: page ? 60_000 : 0,
    getNextPageParam: (last: { next?: string }, pages: { next?: string }[]) => {
      const cursor = last.next;
      if (!cursor || pages.some((part, i) => i < pages.length - 1 && part.next === cursor)) {
        return undefined;
      }
      return cursor;
    },
  };
}

/** A refetch only reloads pages already stored. A failed next page is not one of them. */
export function retryDirectory(
  client: QueryClient,
  key: QueryKey,
  query: { fetchNextPage: () => unknown; refetch: () => unknown },
) {
  if (client.getQueryState(key)?.fetchMeta?.fetchMore?.direction === 'forward') {
    void query.fetchNextPage();
    return;
  }
  void query.refetch();
}
