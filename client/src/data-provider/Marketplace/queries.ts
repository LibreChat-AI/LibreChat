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
import { invalidate } from './mutations';

/** A pending install is followed at this cadence wherever its status is read, until it settles. */
const PENDING_MS = 5000;

const quiet = { refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/** Browse pages, walked by cursor. `params` is every filter, so a change starts a new walk. */
export const useListingsInfiniteQuery = (
  params: Omit<TListingListParams, 'cursor'>,
  config?: { enabled?: boolean },
) =>
  useInfiniteQuery<TListingPage>(
    [QueryKeys.listings, params],
    ({ pageParam }) =>
      dataService.listListings(
        typeof pageParam === 'string' && pageParam ? { ...params, cursor: pageParam } : params,
      ),
    {
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      keepPreviousData: true,
      ...quiet,
      ...config,
    },
  );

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
  /** A fetch returned the pending row itself, so a later missing row was removed, not yet created. */
  const seen = useRef(false);
  return useQuery<TListingInstall>(
    [QueryKeys.listingInstall, id],
    () => dataService.getListingInstall(id as string),
    {
      ...quiet,
      refetchInterval: (data) => {
        /* Also sees a pending state written by the install mutation, which onSuccess does not. */
        if (data?.state === 'pending') {
          last.current = 'pending';
        }
        /* A row-less response before any pending row was fetched (the install lock is held) keeps polling. */
        return data?.state === 'pending' ||
          (last.current === 'pending' && !data?.state && !seen.current)
          ? PENDING_MS
          : false;
      },
      ...config,
      onSuccess: (data) => {
        if (!data.state && last.current === 'pending') {
          if (seen.current) {
            /* The pending row was removed by an uninstall or cleanup: nothing is left to wait for. */
            last.current = undefined;
            seen.current = false;
            void invalidate(queryClient, id as string, kind);
          }
          config?.onSuccess?.(data);
          return;
        }
        seen.current = data.state === 'pending';
        const settled = last.current === 'pending' && !!data.state && data.state !== 'pending';
        last.current = data.state;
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
