import { QueryKeys, dataService } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { TArtifactAddress, TArtifactVersionList } from 'librechat-data-provider';

/**
 * Where a version can be seen. Asked again each time a version is opened, because access may have
 * ended, and never by itself: a new address loads the page again and loses what was done in it.
 */
export const useArtifactAddressQuery = (id: string, version: number) =>
  useQuery<TArtifactAddress>(
    [QueryKeys.artifactView, id, version],
    () => dataService.getArtifactAddress(id, version),
    {
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );

/** Newest first. */
export const useArtifactVersionsQuery = (id: string, enabled: boolean) =>
  useInfiniteQuery<TArtifactVersionList>(
    [QueryKeys.artifactVersions, id],
    ({ pageParam }) =>
      dataService.listArtifactVersions(id, {
        ...(typeof pageParam === 'number' && { before: pageParam }),
      }),
    {
      enabled,
      retry: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      getNextPageParam: ({ nextBefore }) => nextBefore ?? undefined,
    },
  );
