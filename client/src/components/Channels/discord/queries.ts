import { useState } from 'react';
import axios from 'axios';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthContext } from '~/hooks/AuthContext';
import { directoryOptions } from '../directory';

const isDenied = (error: unknown): boolean =>
  axios.isAxiosError(error) && [403, 404].includes(error.response?.status ?? 0);

export function useDiscordApplicationsQuery(principal: string, enabled = true, page = false) {
  const client = useQueryClient();
  const key = [QueryKeys.discordApplications, principal];
  const query = useInfiniteQuery(
    key,
    ({ pageParam }) => dataService.getDiscordApplications(pageParam),
    {
      enabled,
      // One more try before a first lookup counts as failed; a list already shown says so at once.
      retry: (failures, error) =>
        failures < 1 && !isDenied(error) && client.getQueryData(key) === undefined,
      ...directoryOptions(page),
    },
  );
  const denied = isDenied(query.error);
  /** An unread page may still hold applications: the directory paginates before it filters. */
  const hasApplications =
    (query.data?.pages.some((page) => page.applications.length > 0) ?? false) ||
    Boolean(query.hasNextPage);
  /** A retry clears the error while it runs, so the last outcome is kept until the next one. */
  const [unread, setUnread] = useState(false);
  const failed = query.isError && !denied && query.data === undefined;
  if (!query.isLoading && unread !== failed) {
    setUnread(failed);
  }
  return {
    query,
    available: enabled && !denied,
    hasApplications,
    /** True too while the lookup failed: what is stored is unknown then, not absent. */
    mayHaveApplications: hasApplications || unread,
  };
}

export function useDiscordApplications(enabled = true) {
  const { user } = useAuthContext();
  const principal = JSON.stringify([user?.tenantId ?? null, user?.id]);
  return { ...useDiscordApplicationsQuery(principal, enabled && !!user), principal };
}

/** Whether the stored apps are known to be in no server, which leaves Discord still to connect. */
export function useDiscordServerless(principal: string, enabled: boolean): boolean {
  const guilds = useInfiniteQuery(
    [QueryKeys.discordGuilds, principal],
    ({ pageParam }) => dataService.getDiscordGuilds(pageParam),
    { enabled, retry: false, cacheTime: 0, getNextPageParam: (page) => page.next },
  );
  return (
    guilds.data !== undefined &&
    !guilds.hasNextPage &&
    !guilds.data.pages.some((page) => page.guilds.some((guild) => guild.state === 'active'))
  );
}
