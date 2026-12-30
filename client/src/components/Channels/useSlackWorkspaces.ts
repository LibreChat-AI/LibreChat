import { useEffect } from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useQuery, useInfiniteQuery } from '@tanstack/react-query';

/** How often a setup waiting for Slack asks again. */
const WATCH_MS = 4000;

/** Share paged installation metadata without sharing cache entries between accounts/tenants. */
export function useSlackWorkspaces(principalKey: string, enabled = true, watch = false) {
  return useInfiniteQuery(
    [QueryKeys.slackWorkspaces, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackWorkspaces(pageParam),
    {
      enabled,
      retry: false,
      cacheTime: 0,
      refetchInterval: watch ? WATCH_MS : false,
      /** A row mounting under the list that already read an error must not read it again. */
      retryOnMount: false,
      getNextPageParam: (page) => page.next,
    },
  );
}

/**
 * The saved Slack apps, every page of them. Read again each time the person comes back to the tab,
 * so an app removed elsewhere is noticed; with `watch`, also on a calm interval while it is visible.
 */
export function useSlackApps(
  principalKey: string,
  { enabled = true, watch = false }: { enabled?: boolean; watch?: boolean } = {},
) {
  const query = useInfiniteQuery(
    [QueryKeys.slackApps, principalKey],
    ({ pageParam }: { pageParam?: string }) => dataService.getSlackApps(pageParam),
    {
      enabled,
      getNextPageParam: (page) => page.next,
      refetchInterval: watch ? WATCH_MS : false,
      refetchOnWindowFocus: 'always',
    },
  );
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage && !isError)
      void fetchNextPage({ cancelRefetch: false });
  }, [enabled, hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  return query;
}

/** The workspace's routing table, one entry shared by the table and by what depends on it. */
export function useSlackRoutes(principalKey: string, workspaceId: string) {
  return useInfiniteQuery(
    [QueryKeys.slackWorkspaceRoutes, principalKey, workspaceId],
    ({ pageParam }: { pageParam?: string }) =>
      dataService.getSlackWorkspaceRoutes(workspaceId, pageParam),
    {
      getNextPageParam: (page) => page.next,
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
}

/** One workspace as the caller may see it, one entry shared by the page and its title. */
export function useSlackWorkspaceDetail(principalKey: string, workspaceId: string) {
  return useQuery(
    [QueryKeys.slackWorkspaces, principalKey, 'detail', workspaceId],
    () => dataService.getSlackWorkspace(workspaceId),
    { retry: false, refetchOnWindowFocus: false },
  );
}
