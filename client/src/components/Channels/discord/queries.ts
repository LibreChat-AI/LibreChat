import axios from 'axios';
import { useInfiniteQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

export function useDiscordApplicationsQuery(principal: string, enabled = true) {
  const query = useInfiniteQuery(
    [QueryKeys.discordApplications, principal],
    ({ pageParam }) => dataService.getDiscordApplications(pageParam),
    {
      enabled,
      retry: false,
      cacheTime: 0,
      getNextPageParam: (page) => page.next,
    },
  );
  const denied =
    axios.isAxiosError(query.error) && [403, 404].includes(query.error.response?.status ?? 0);
  /** An unread page may still hold applications: the directory paginates before it filters. */
  const hasApplications =
    (query.data?.pages.some((page) => page.applications.length > 0) ?? false) ||
    Boolean(query.hasNextPage);
  return { query, available: enabled && !denied, hasApplications };
}

export function useDiscordApplications(enabled = true) {
  const { user } = useAuthContext();
  const principal = JSON.stringify([user?.tenantId ?? null, user?.id]);
  const { query, available, hasApplications } = useDiscordApplicationsQuery(
    principal,
    enabled && !!user,
  );
  return { query, principal, available, hasApplications };
}
