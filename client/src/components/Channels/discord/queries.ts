import axios from 'axios';
import { useInfiniteQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

export function useDiscordApplications(enabled = true) {
  const { user } = useAuthContext();
  const principal = JSON.stringify([user?.tenantId ?? null, user?.id]);
  const query = useInfiniteQuery(
    [QueryKeys.discordApplications, principal],
    ({ pageParam }) => dataService.getDiscordApplications(pageParam),
    {
      enabled: enabled && !!user,
      retry: false,
      cacheTime: 0,
      getNextPageParam: (page) => page.next,
    },
  );
  const denied =
    axios.isAxiosError(query.error) && [403, 404].includes(query.error.response?.status ?? 0);
  return { query, principal, available: enabled && !!user && !denied };
}
