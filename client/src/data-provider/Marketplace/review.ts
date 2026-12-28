import { useRef } from 'react';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import { useQuery, useMutation, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TListingJob,
  TReviewFile,
  TReviewVersion,
  TReportedPage,
  TListingReportPage,
  TReviewQueuePage,
  TListingJobPage,
  TTakedownListingRequest,
  TApproveVersionResponse,
} from 'librechat-data-provider';
import type { InfiniteData, UseMutationOptions } from '@tanstack/react-query';
import { invalidate, invalidateSharing } from './mutations';

type Options<TData, TVars> = Omit<UseMutationOptions<TData, unknown, TVars>, 'mutationFn'>;

/** Pending versions, oldest first. Only a moderator's request is answered; others get 403. */
export const useReviewQueueQuery = (enabled: boolean) =>
  useInfiniteQuery<TReviewQueuePage>(
    [QueryKeys.reviewQueue],
    ({ pageParam }) =>
      dataService.getReviewQueue(typeof pageParam === 'string' ? pageParam : undefined),
    {
      enabled,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

/** Everything a reviewer reads before deciding: the payload, bundled file list and scan. */
export const useReviewVersionQuery = (versionId: string, enabled: boolean) =>
  useQuery<TReviewVersion>(
    [QueryKeys.reviewVersion, versionId],
    () => dataService.getReviewVersion(versionId),
    { enabled, refetchOnWindowFocus: false, retry: false },
  );

/** One bundled file's text, fetched only once the reviewer opens it. */
export const useReviewVersionFileQuery = (versionId: string, path?: string) =>
  useQuery<TReviewFile>(
    [QueryKeys.reviewVersionFile, versionId, path],
    () => dataService.getReviewVersionFile(versionId, path as string),
    { enabled: path != null, refetchOnWindowFocus: false, retry: false },
  );

/** Live listings with reports, most reported first. */
export const useReportedListingsQuery = (enabled: boolean) =>
  useInfiniteQuery<TReportedPage>(
    [QueryKeys.reportedListings],
    ({ pageParam }) =>
      dataService.getReportedListings(typeof pageParam === 'string' ? pageParam : undefined),
    {
      enabled,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

/** Takedowns still running or failed, newest first, with the listing each belongs to. Both
 *  moderation feeds leave removed listings out, so this is where a moderator finds them again. */
export const useIncompleteListingJobsQuery = (enabled: boolean) => {
  const queryClient = useQueryClient();
  const previous = useRef<InfiniteData<TListingJobPage>>();
  return useInfiniteQuery<TListingJobPage>(
    [QueryKeys.incompleteListingJobs],
    ({ pageParam }) =>
      dataService.getIncompleteListingJobs(typeof pageParam === 'string' ? pageParam : undefined),
    {
      enabled,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
      retry: false,
      refetchInterval: (data) => (data?.pages.some((page) => active(page.items)) ? 5000 : false),
      onSuccess: (data) => {
        // A completed job can leave the feed while its copies outlive the feed cache.
        // Refresh once on entry, then only for jobs that disappear or fail.
        const baseline = previous.current;
        previous.current = data;
        if (!baseline) {
          invalidate(queryClient);
          return;
        }
        const prior = new Map(
          baseline.pages.flatMap((page) => page.items.map((job) => [job.id, job] as const)),
        );
        let refresh = false;
        for (const { items } of data.pages) {
          for (const job of items) {
            const last = prior.get(job.id);
            prior.delete(job.id);
            /** A failed run may already have disabled copies. */
            if (
              job.state === 'failed' &&
              (last?.state !== job.state ||
                last.attempts !== job.attempts ||
                last.updatedAt !== job.updatedAt)
            ) {
              refresh = true;
            }
          }
        }
        if (refresh || prior.size > 0) {
          invalidate(queryClient);
        }
      },
    },
  );
};

/** What reporters wrote about one listing, newest first, a page at a time. */
export const useListingReportsQuery = (id: string, enabled: boolean) =>
  useInfiniteQuery<TListingReportPage>(
    [QueryKeys.listingReports, id],
    ({ pageParam }) =>
      dataService.getListingReports(id, typeof pageParam === 'string' ? pageParam : undefined),
    {
      enabled,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

export type ReviewDecision =
  | { versionId: string; decision: 'approve'; notes?: string }
  | { versionId: string; decision: 'reject'; notes: string };

export const useReviewDecisionMutation = (
  options?: Options<TApproveVersionResponse, ReviewDecision>,
) => {
  const queryClient = useQueryClient();
  return useMutation<TApproveVersionResponse, unknown, ReviewDecision>(
    (vars) =>
      vars.decision === 'approve'
        ? dataService.approveListingVersion(vars.versionId, vars.notes ? { notes: vars.notes } : {})
        : dataService.rejectListingVersion(vars.versionId, { notes: vars.notes }),
    {
      mutationKey: [MutationKeys.moderateListing],
      ...options,
      onSettled: (data, error, vars, context) => {
        queryClient.invalidateQueries([QueryKeys.reviewQueue]);
        queryClient.invalidateQueries([QueryKeys.listings]);
        queryClient.invalidateQueries([QueryKeys.promotedListings]);
        queryClient.invalidateQueries([QueryKeys.listing]);
        queryClient.invalidateQueries([QueryKeys.listingReviews]);
        queryClient.invalidateQueries([QueryKeys.mcpServers]);
        queryClient.invalidateQueries([QueryKeys.mcpTools]);
        /* An approved version makes an update available; a decided one no longer reads as pending. */
        queryClient.invalidateQueries([QueryKeys.listingInstall]);
        queryClient.invalidateQueries([QueryKeys.reportedListings]);
        queryClient.invalidateQueries([QueryKeys.reviewVersion, vars.versionId]);
        void invalidateSharing(queryClient);
        return options?.onSettled?.(data, error, vars, context);
      },
    },
  );
};

export type ListingAction =
  | { id: string; action: 'promote'; versionId?: string }
  | { id: string; action: 'demote' }
  | { id: string; action: 'unlist' }
  | { id: string; action: 'relist' }
  | { id: string; action: 'restore' }
  | { id: string; action: 'dismiss' }
  | ({ id: string; action: 'takedown' } & TTakedownListingRequest);

export const useListingActionMutation = (options?: Options<{ ok: true }, ListingAction>) => {
  const queryClient = useQueryClient();
  return useMutation<{ ok: true }, unknown, ListingAction>(
    (vars) => {
      if (vars.action === 'promote') {
        return dataService.promoteListing(
          vars.id,
          vars.versionId ? { versionId: vars.versionId } : undefined,
        );
      }
      if (vars.action === 'demote') {
        return dataService.demoteListing(vars.id);
      }
      if (vars.action === 'unlist') {
        return dataService.unlistListing(vars.id);
      }
      if (vars.action === 'relist') {
        return dataService.relistListing(vars.id);
      }
      if (vars.action === 'restore') {
        return dataService.restoreListing(vars.id);
      }
      if (vars.action === 'dismiss') {
        return dataService.dismissListingReports(vars.id);
      }
      return dataService.takedownListing(vars.id, {
        reason: vars.reason,
        disableCopies: vars.disableCopies,
      });
    },
    {
      mutationKey: [MutationKeys.moderateListing],
      ...options,
      onSuccess: (data, vars, context) => {
        queryClient.invalidateQueries([QueryKeys.reviewQueue]);
        queryClient.invalidateQueries([QueryKeys.listings]);
        queryClient.invalidateQueries([QueryKeys.promotedListings]);
        queryClient.invalidateQueries([QueryKeys.listing]);
        queryClient.invalidateQueries([QueryKeys.reportedListings]);
        queryClient.invalidateQueries([QueryKeys.listingReviews]);
        queryClient.invalidateQueries([QueryKeys.listingJobs, vars.id]);
        queryClient.invalidateQueries([QueryKeys.listingReports, vars.id]);
        queryClient.invalidateQueries([QueryKeys.incompleteListingJobs]);
        /* These change what an install can do: its status and the copies it made. */
        if (
          vars.action === 'takedown' ||
          vars.action === 'unlist' ||
          vars.action === 'relist' ||
          vars.action === 'restore'
        ) {
          invalidate(queryClient, vars.id);
        }
        return options?.onSuccess?.(data, vars, context);
      },
    },
  );
};

const active = (jobs?: TListingJob[]): boolean =>
  jobs?.some((job) => job.state === 'pending' || job.state === 'running') === true;

/**
 * Takedown jobs of a listing; polls while one is still running. When a run it watched finishes,
 * the copies it may have disabled (a failed run included) and their install statuses are refreshed.
 */
export const useListingJobsQuery = (id: string, enabled: boolean) => {
  const queryClient = useQueryClient();
  /** Finished runs already acted on, so each one refreshes the copies once. */
  const seen = useRef(new Set<string>());
  return useQuery<TListingJob[]>(
    [QueryKeys.listingJobs, id],
    () => dataService.getListingJobs(id),
    {
      enabled,
      refetchOnWindowFocus: false,
      refetchInterval: (jobs) => (active(jobs) ? 5000 : false),
      onSuccess: (jobs) => {
        /* A run that failed partway has already disabled some copies, so it refreshes them too. */
        const done = jobs
          .filter((job) => job.state === 'done' || job.state === 'failed')
          .map((job) => `${job.updatedAt ?? ''}:${job.attempts}`)
          .filter((key) => !seen.current.has(key));
        done.forEach((key) => seen.current.add(key));
        /** A run that finished before the first fetch counts too: the takedown may just have landed. */
        if (done.length > 0 && !active(jobs)) {
          invalidate(queryClient, id);
          queryClient.invalidateQueries([QueryKeys.incompleteListingJobs]);
        }
      },
    },
  );
};

export const useRetryListingJobMutation = (id: string) => {
  const queryClient = useQueryClient();
  return useMutation<{ ok: true }, unknown, void>(() => dataService.retryListingJob(id), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.listingJobs, id]);
      queryClient.invalidateQueries([QueryKeys.incompleteListingJobs]);
    },
  });
};
