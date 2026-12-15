import { QueryKeys, dataService } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  TArtifactAddress,
  TArtifactView,
  TArtifactVersionList,
} from 'librechat-data-provider';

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

/**
 * The artifact as it is now, for a person whose `version` is no longer kept. Loaded when they ask
 * for it. Each version has its own, so a failure is not shown again at another version.
 */
export const useNewestArtifactQuery = (id: string, version: number) =>
  useQuery<TArtifactView>([QueryKeys.artifact, id, version], () => dataService.getArtifact(id), {
    enabled: false,
    retry: false,
    cacheTime: 0,
  });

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
