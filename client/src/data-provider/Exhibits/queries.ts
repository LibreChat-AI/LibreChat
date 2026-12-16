import { QueryKeys, dataService } from 'librechat-data-provider';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TArtifactAddress,
  TArtifactView,
  TArtifactVersionList,
} from 'librechat-data-provider';

/** Going from the page inside the panel to the chat counts as coming back, so not each time. */
const FRESH_MS = 5_000;

/**
 * Where a version can be seen. Asked again each time a version is opened, because access may have
 * ended, and never by itself: a new address loads the page again and loses what was done in it.
 */
export const useArtifactAddressQuery = (id: string, version: number) => {
  const client = useQueryClient();
  return useQuery<TArtifactAddress>(
    [QueryKeys.artifactView, id, version],
    async () => {
      const address = await dataService.getArtifactAddress(id, version);
      const { artifact } = address;
      client.setQueryData<TArtifactView>([QueryKeys.artifact, id], {
        artifact,
        version: address.version,
      });
      return address;
    },
    {
      retry: false,
      cacheTime: 0,
      staleTime: Infinity,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );
};

/**
 * The artifact as it is now. The address brings it along, and it is asked for again when the
 * person comes back to the window: others may have published, renamed it or ended the access.
 */
export const useArtifactQuery = (id: string, enabled: boolean) =>
  useQuery<TArtifactView>([QueryKeys.artifact, id], () => dataService.getArtifact(id), {
    enabled,
    retry: false,
    staleTime: FRESH_MS,
    refetchOnWindowFocus: true,
  });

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
export const useArtifactVersionsQuery = (id: string, enabled: boolean) => {
  const client = useQueryClient();
  return useInfiniteQuery<TArtifactVersionList>(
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
      /** The artifact itself may be gone, which the panel says once it has asked. */
      onError: () => void client.invalidateQueries([QueryKeys.artifact, id]),
    },
  );
};
