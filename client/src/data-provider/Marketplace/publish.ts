import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import type {
  TPublishPreview,
  TPublishListingRequest,
  TPublishVersionRequest,
  TPublishListingResponse,
} from 'librechat-data-provider';
import type { UseMutationOptions } from '@tanstack/react-query';
import { invalidateSharing } from './mutations';

/** What a failed marketplace request carries: the stable code and any scan findings. */
export interface MarketplaceFailure {
  code?: string;
  findings?: Array<{ path: string; rule: string }>;
  listingId?: string;
}

export function readFailure(error: unknown): MarketplaceFailure {
  const data = (error as { response?: { data?: MarketplaceFailure } } | null)?.response?.data;
  return data && typeof data === 'object' ? data : {};
}

type Options<TData, TVars> = Omit<UseMutationOptions<TData, unknown, TVars>, 'mutationFn'>;

export const usePublishListingMutation = (
  options?: Options<TPublishListingResponse, TPublishListingRequest>,
) => {
  const queryClient = useQueryClient();
  return useMutation<TPublishListingResponse, unknown, TPublishListingRequest>(
    (body) => dataService.publishListing(body),
    {
      mutationKey: [MutationKeys.publishListing],
      ...options,
      onSuccess: (data, vars, context) => {
        queryClient.invalidateQueries([QueryKeys.listings]);
        queryClient.invalidateQueries([QueryKeys.agents, { unlisted: 1 }]);
        queryClient.invalidateQueries([QueryKeys.reviewQueue]);
        return options?.onSuccess?.(data, vars, context);
      },
    },
  );
};

export const usePublishVersionMutation = (
  options?: Options<TPublishListingResponse, TPublishVersionRequest & { listingId: string }>,
) => {
  const queryClient = useQueryClient();
  return useMutation<
    TPublishListingResponse,
    unknown,
    TPublishVersionRequest & { listingId: string }
  >(({ listingId, ...body }) => dataService.publishListingVersion(listingId, body), {
    mutationKey: [MutationKeys.publishListingVersion],
    ...options,
    onSuccess: (data, vars, context) => {
      queryClient.invalidateQueries([QueryKeys.listings]);
      queryClient.invalidateQueries([QueryKeys.agents, { unlisted: 1 }]);
      queryClient.invalidateQueries([QueryKeys.listing]);
      queryClient.invalidateQueries([QueryKeys.reviewQueue]);
      queryClient.invalidateQueries([QueryKeys.listingReviews, vars.listingId]);
      /** A new version can change what installed copies offer as an update, and what is promoted. */
      queryClient.invalidateQueries([QueryKeys.listingInstall, vars.listingId]);
      queryClient.invalidateQueries([QueryKeys.promotedListings]);
      void invalidateSharing(queryClient);
      return options?.onSuccess?.(data, vars, context);
    },
  });
};

/** The dry run: what a publish would store, answered without storing it. */
export const usePreviewListingMutation = () =>
  useMutation<
    TPublishPreview,
    unknown,
    { listingId?: string; body: TPublishListingRequest | TPublishVersionRequest }
  >(({ listingId, body }) =>
    listingId
      ? dataService.previewListingVersion(listingId, body as TPublishVersionRequest)
      : dataService.previewListing(body as TPublishListingRequest),
  );
