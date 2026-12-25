import { useContext, useRef } from 'react';
import { defaultContext } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useRefresh } from '~/components/ui/Refresh';
import { isTransientError } from '~/utils/errors';

/** A failed load as handed from the owner of the queries to whoever shows it. */
export interface LoadFailure {
  error: unknown;
  isRetrying: boolean;
  retry: () => void;
  /** True when what was loaded before is still there to show. */
  stale?: boolean;
}

interface LoadQuery {
  data?: unknown;
  error?: unknown;
  isError?: boolean;
  isFetching?: boolean;
  errorUpdatedAt?: number;
  isPreviousData?: boolean;
  refetch?: (options: { cancelRefetch: boolean }) => unknown;
  fetchNextPage?: (options: { cancelRefetch: boolean }) => unknown;
}

/**
 * Whether the fetch that raised `error` asked for a next page. A React Query v4 result does not
 * say so, but the cached query keeps it until its next fetch, however often the view remounts.
 */
const failedNextPage = (client: QueryClient | undefined, error: unknown) =>
  error != null &&
  client
    ?.getQueryCache()
    .findAll()
    .find(({ state }) => state.error === error)?.state.fetchMeta?.fetchMore?.direction ===
    'forward';

/** The Retry of a failed query: busy while it asks, and for `useRefresh`'s hold at the least. */
function useRetry(query: LoadQuery, failed: boolean) {
  /* Read without `useQueryClient`, which throws where a view is rendered with its data handed in. */
  const client = useContext(defaultContext);
  const { busy, run } = useRefresh({
    isError: failed,
    /* Read only while failed, so React Query does not report every fetch to a healthy list. */
    isFetching: failed && query.isFetching === true,
    refetch: () =>
      failedNextPage(client, query.error)
        ? query.fetchNextPage?.({ cancelRefetch: false })
        : query.refetch?.({ cancelRefetch: false }),
  });
  return { isRetrying: busy, retry: run };
}

/**
 * The failure of a query that has nothing of its own to show, or `null`. React Query puts a query
 * without data back to `loading` and drops its error while it asks again, so a failure this view
 * has seen is kept until data arrives. A view that mounts on a query that failed before shows
 * loading until it has an answer of its own.
 */
export default function useLoadFailure(query: LoadQuery): LoadFailure | null {
  /** Written only from the query itself, so a re-run of this render writes the same value. */
  const seen = useRef<unknown>(null);
  if (query.isError === true) {
    seen.current = query.error;
  }

  let error: unknown = null;
  if (query.data === undefined || query.isPreviousData === true) {
    if (query.isError === true) {
      error = query.error;
    } else if ((query.errorUpdatedAt ?? 0) > 0) {
      error = seen.current;
    }
  }
  const retry = useRetry(query, error != null);
  return error == null ? null : { error, ...retry };
}

/** A refresh or a next page that failed over rows already shown, or `null`. */
export function useStaleFailure(query: LoadQuery): LoadFailure | null {
  const failed =
    query.isError === true && query.data !== undefined && query.isPreviousData !== true;
  const retry = useRetry(query, failed);
  return failed ? { error: query.error, stale: true, ...retry } : null;
}

/**
 * The error that speaks for several failed queries, or `null`. A retry asks all of them again, so
 * one refusal among them is enough to stop the automatic attempts.
 */
export function leadingError(...errors: unknown[]): unknown {
  const failed = errors.filter((error) => error != null);
  return failed.find((error) => !isTransientError(error)) ?? failed[0] ?? null;
}

/** One failure for a page that needs several queries: its Retry asks each failed one again. */
export function joinFailures(...failures: (LoadFailure | null)[]): LoadFailure | null {
  const failed = failures.filter((failure): failure is LoadFailure => failure != null);
  if (failed.length === 0) {
    return null;
  }
  return {
    error: leadingError(...failed.map((failure) => failure.error)),
    isRetrying: failed.some((failure) => failure.isRetrying),
    retry: () => failed.forEach((failure) => failure.retry()),
  };
}

/**
 * The failure of a page that already holds its own `useRefresh`, or `null`. The error is kept
 * while the page asks again, so the automatic retries are not started over by their own request.
 */
export function useKeptFailure(
  error: unknown,
  retry: { failed: boolean; busy: boolean; run: () => void },
): LoadFailure | null {
  const seen = useRef<unknown>(null);
  if (error != null) {
    seen.current = error;
  }
  return retry.failed ? { error: seen.current, isRetrying: retry.busy, retry: retry.run } : null;
}
