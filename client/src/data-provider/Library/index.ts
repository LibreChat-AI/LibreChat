import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import { useQuery, useMutation, useQueryClient, useInfiniteQuery } from '@tanstack/react-query';
import type {
  PublishedArtifactsParams,
  PublishArtifactRequest,
  PublishedArtifactsPage,
  PublishedArtifactDetail,
} from 'librechat-data-provider';

/** A page of the artifact library: the requester's own items, or every item for a manager. */
export function usePublishedArtifacts(
  params: Omit<PublishedArtifactsParams, 'cursor'>,
  enabled = true,
) {
  return useInfiniteQuery<PublishedArtifactsPage>(
    [QueryKeys.publishedArtifacts, params],
    ({ pageParam }) =>
      dataService.getPublishedArtifacts({
        ...params,
        cursor: typeof pageParam === 'string' ? pageParam : undefined,
      }),
    {
      enabled,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
    },
  );
}

export function usePublishedArtifact(id?: string) {
  return useQuery<PublishedArtifactDetail>(
    [QueryKeys.publishedArtifact, id],
    () => dataService.getPublishedArtifact(id as string),
    { enabled: Boolean(id), retry: false, refetchOnWindowFocus: false },
  );
}

export function usePublishArtifact() {
  const queryClient = useQueryClient();
  return useMutation<PublishedArtifactDetail, unknown, PublishArtifactRequest>(
    [MutationKeys.publishArtifact],
    (body) => dataService.publishArtifact(body),
    {
      onSuccess: (item) => {
        queryClient.setQueryData([QueryKeys.publishedArtifact, item.id], item);
        queryClient.invalidateQueries([QueryKeys.publishedArtifacts]);
      },
    },
  );
}

export function useUnpublishArtifact() {
  const queryClient = useQueryClient();
  return useMutation<{ id: string }, unknown, string>(
    [MutationKeys.unpublishArtifact],
    (id) => dataService.unpublishArtifact(id),
    {
      onSuccess: (_result, id) => {
        queryClient.removeQueries([QueryKeys.publishedArtifact, id]);
        queryClient.invalidateQueries([QueryKeys.publishedArtifacts]);
      },
    },
  );
}
