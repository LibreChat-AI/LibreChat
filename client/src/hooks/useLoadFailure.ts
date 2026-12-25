import { useRef } from 'react';
import { useRefresh } from '~/components/ui/Refresh';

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
  isFetchingNextPage?: boolean;
  refetch?: (options: { cancelRefetch: boolean }) => unknown;
  fetchNextPage?: (options: { cancelRefetch: boolean }) => unknown;
}

/** How many pages an infinite query holds. */
const pagesOf = ({ data }: LoadQuery) =>
  data != null && typeof data === 'object' && 'pages' in data && Array.isArray(data.pages)
    ? data.pages.length
    : null;

/** The Retry of a failed query: busy while it asks, and for `useRefresh`'s hold at the least. */
function useRetry(query: LoadQuery, failed: boolean) {
  /** React Query v4 does not say which fetch failed, so the pages held while a next one is asked
   *  for are noted. As many pages afterwards means that one never arrived. */
  const asked = useRef<number | null>(null);
  if (query.isFetchingNextPage === true) {
    asked.current = pagesOf(query);
  }
  const { busy, run } = useRefresh({
    isError: failed,
    /* Read only while failed, so React Query does not report every fetch to a healthy list. */
    isFetching: failed && query.isFetching === true,
    refetch: () =>
      asked.current != null && asked.current === pagesOf(query)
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
