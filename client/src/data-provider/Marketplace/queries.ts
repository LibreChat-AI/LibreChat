import { useRef } from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useQuery, useQueryClient, useInfiniteQuery } from '@tanstack/react-query';
import type {
  ListingKind,
  TListingPage,
  TListingDetail,
  TListingInstall,
  TListingReview,
  TPromotedListings,
  TListingListParams,
} from 'librechat-data-provider';
import type { UseQueryOptions } from '@tanstack/react-query';
import { getResponseStatus } from '~/utils/errors';
import { invalidate } from './mutations';

/** A pending install is followed at this cadence wherever its status is read, until it settles. */
const PENDING_MS = 5000;
/** An update the repair sweep has yet to finish is followed more slowly: the sweep runs about once a minute. */
const INCOMPLETE_MS = 30_000;

const quiet = { refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

const statusOf = (error: unknown): number | undefined =>
  getResponseStatus(error) ??
  (error as { response?: { status?: number } } | null)?.response?.status;

const retryListing =
  (fallback: UseQueryOptions['retry']) =>
  (failureCount: number, error: unknown): boolean => {
    if (statusOf(error) === 409) {
      return false;
    }
    if (typeof fallback === 'function') {
      return fallback(failureCount, error);
    }
    if (typeof fallback === 'boolean') {
      return fallback;
    }
    return failureCount < (fallback ?? 3);
  };

/** Browse pages, walked by cursor. `params` is every filter, so a change starts a new walk. */
export const useListingsInfiniteQuery = (
  params: Omit<TListingListParams, 'cursor'>,
  config?: { enabled?: boolean },
) => {
  const queryClient = useQueryClient();
  const fallback = queryClient.getDefaultOptions().queries?.retry;
  return useInfiniteQuery<TListingPage>(
    [QueryKeys.listings, params],
    ({ pageParam }) =>
      dataService.listListings(
        typeof pageParam === 'string' && pageParam ? { ...params, cursor: pageParam } : params,
      ),
    {
      getNextPageParam: (last, pages) =>
        last?.nextCursor &&
        !pages.some((page, i) => i < pages.length - 1 && page.nextCursor === last.nextCursor)
          ? last.nextCursor
          : undefined,
      keepPreviousData: true,
      retry: retryListing(fallback),
      ...quiet,
      ...config,
    },
  );
};

export const useListingQuery = (slug: string | undefined, config?: { enabled?: boolean }) =>
  useQuery<TListingDetail>(
    [QueryKeys.listing, slug],
    () => dataService.getListing(slug as string),
    { ...quiet, ...config, enabled: !!slug && config?.enabled !== false },
  );

export const usePromotedListingsQuery = (config?: { enabled?: boolean }) =>
  useQuery<TPromotedListings>(
    [QueryKeys.promotedListings],
    () => dataService.getPromotedListings(),
    {
      ...quiet,
      ...config,
    },
  );

/**
 * The caller's install of one listing: its state and whether an update is waiting. A pending
 * install keeps being polled until it settles; the settle refreshes what the install changed.
 */
export const useListingInstallQuery = (
  id: string | undefined,
  config?: Omit<UseQueryOptions<TListingInstall>, 'queryKey' | 'queryFn'>,
  kind?: ListingKind,
) => {
  const queryClient = useQueryClient();
  const last = useRef<string>();
  const incomplete = useRef(false);
  return useQuery<TListingInstall>(
    [QueryKeys.listingInstall, id],
    () => dataService.getListingInstall(id as string),
    {
      ...quiet,
      refetchInterval: (data) => {
        /* Also sees a pending state written by the install mutation, which onSuccess does not. */
        if (data?.state === 'pending') {
          last.current = 'pending';
          return PENDING_MS;
        }
        return data?.updateIncomplete === true ? INCOMPLETE_MS : false;
      },
      ...config,
      onSuccess: (data) => {
        /**
         * A pending install that settled, whose row went (an uninstall or cleanup), or whose
         * interrupted update the repair sweep finished, refreshes what it changed.
         */
        const finished = incomplete.current && data.updateIncomplete !== true;
        const settled = (last.current === 'pending' && data.state !== 'pending') || finished;
        last.current = data.state;
        incomplete.current = data.updateIncomplete === true;
        if (settled) {
          void invalidate(queryClient, id as string, kind);
        }
        config?.onSuccess?.(data);
      },
      enabled: !!id && config?.enabled !== false,
    },
  );
};

/** The author's review history of one listing; only the owner (or a moderator) may read it. */
export const useListingReviewsQuery = (id: string | undefined, config?: { enabled?: boolean }) =>
  useQuery<TListingReview[]>(
    [QueryKeys.listingReviews, id],
    () => dataService.getListingReviews(id as string),
    { ...quiet, ...config, enabled: !!id && config?.enabled !== false },
  );
