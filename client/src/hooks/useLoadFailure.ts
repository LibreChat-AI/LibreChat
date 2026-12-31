import { useContext, useEffect, useRef, useState } from 'react';
import { defaultContext } from '@tanstack/react-query';
import type { ErrorCardAction } from '@librechat/client';
import type { QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { getResponseStatus, isTransientError } from '~/utils/errors';
import { useRefresh } from '~/components/ui/Refresh';

/** A failed load as handed from the owner of the queries to whoever shows it. */
export interface LoadFailure {
  error: unknown;
  isRetrying: boolean;
  retry: () => void;
  /** True when what was loaded before is still there to show. */
  stale?: boolean;
  /** True after a retry the person started failed; cleared on recovery or scope change. */
  manualRetryFailed?: boolean;
}

export interface LoadQuery {
  data?: unknown;
  error?: unknown;
  isError?: boolean;
  isFetching?: boolean;
  errorUpdatedAt?: number;
  isPreviousData?: boolean;
  refetch?: (options: { cancelRefetch: boolean }) => unknown;
  fetchNextPage?: (options: { cancelRefetch: boolean }) => unknown;
}

/** HTTP 403 and 404 mean access or the target is missing, so offering Retry cannot help. */
export const canRetryError = (error: unknown): boolean => {
  const status = getResponseStatus(error);
  return status !== 403 && status !== 404;
};

/** Turns a `LoadFailure` into an `ErrorCard` Retry action, omitting it on HTTP 403 and 404. */
export function retryAction(
  failure: LoadFailure | null | undefined,
  label: ReactNode,
  extra?: Partial<Omit<ErrorCardAction, 'label'>>,
): ErrorCardAction | undefined {
  if (failure == null || !canRetryError(failure.error)) {
    return undefined;
  }
  return { label, onClick: failure.retry, 'aria-busy': failure.isRetrying, ...extra };
}

/**
 * Whether the fetch that raised `error` asked for a next page. A React Query v4 result does not
 * say so, but the cached query keeps it until its next fetch, however often the view remounts.
 */
const failedNextPage = (
  client: QueryClient | undefined,
  error: unknown,
  queryKey?: readonly unknown[],
) => {
  const meta = ((queryKey != null ? client?.getQueryState(queryKey)?.fetchMeta : undefined) ??
    (error != null
      ? client
          ?.getQueryCache()
          .findAll()
          .find(({ state }) => state.error === error)?.state.fetchMeta
      : undefined)) as { fetchMore?: { direction?: string } } | undefined;
  return meta?.fetchMore?.direction === 'forward';
};

const askQuery = (
  client: QueryClient | undefined,
  query: LoadQuery,
  queryKey?: readonly unknown[],
) =>
  failedNextPage(client, query.error, queryKey)
    ? query.fetchNextPage?.({ cancelRefetch: false })
    : query.refetch?.({ cancelRefetch: false });

const parseOutcome = (value: unknown): { settled: boolean; failed: boolean } => {
  if (value == null || typeof value !== 'object') {
    return { settled: false, failed: false };
  }
  if ('isError' in value) {
    const res = value as { isError?: boolean; error?: unknown };
    return { settled: true, failed: res.isError === true && canRetryError(res.error) };
  }
  if ('status' in value) {
    const entry = value as PromiseSettledResult<unknown>;
    if (entry.status === 'rejected') {
      return { settled: true, failed: canRetryError(entry.reason) };
    }
    if (entry.status === 'fulfilled') {
      return parseOutcome(entry.value);
    }
  }
  return { settled: false, failed: false };
};

/** The Retry of a failed query: busy while it asks, and for `useRefresh`'s hold at the least. */
function useRetry(isFetching: boolean, failed: boolean, ask: () => unknown, scope?: string) {
  const [manualRetryFailed, setManualRetryFailed] = useState(false);
  const epoch = useRef(0);
  useEffect(() => {
    const ref = epoch;
    ref.current += 1;
    setManualRetryFailed(false);
    return () => {
      ref.current += 1;
    };
  }, [scope, failed]);

  const { busy, run } = useRefresh(
    {
      isError: failed,
      /* Read only while failed, so React Query does not report every fetch to a healthy list. */
      isFetching: failed && isFetching,
      refetch: async () => {
        const token = epoch.current;
        try {
          const result = await ask();
          if (epoch.current !== token) {
            return result;
          }
          const list = (Array.isArray(result) ? result : [result]).map(parseOutcome);
          if (list.some((entry) => entry.settled)) {
            setManualRetryFailed(list.some((entry) => entry.failed));
          }
          return result;
        } catch (err) {
          if (epoch.current === token) {
            setManualRetryFailed(canRetryError(err));
          }
          return undefined;
        }
      },
    },
    scope,
  );
  return { isRetrying: busy, retry: run, manualRetryFailed };
}

/**
 * Whether a previously seen failure may stay visible while `query.isError` is false.
 * Real React Query results carry `errorUpdatedAt` (`0` on a new query key, `> 0` on a retry of
 * the same failed key); only hand-built queries without `errorUpdatedAt` fall back to `isFetching`.
 */
const canHold = (query: LoadQuery, seenErrorAt: number | undefined, hasData: boolean): boolean => {
  if (query.errorUpdatedAt !== undefined) {
    if (hasData && query.isFetching !== true) {
      return false;
    }
    return (
      query.errorUpdatedAt > 0 &&
      (seenErrorAt === undefined || query.errorUpdatedAt === seenErrorAt)
    );
  }
  return query.isFetching === true;
};

function useObservedFailure(
  query: LoadQuery,
  active: boolean,
  hasData: boolean,
  scope?: string,
  queryKey?: readonly unknown[],
): LoadFailure | null {
  const client = useContext(defaultContext);
  /** Written only from the query itself, so a re-run of this render writes the same value. */
  const seen = useRef<{
    scope?: string;
    failed: boolean;
    error: unknown;
    errorUpdatedAt?: number;
    hasData: boolean;
  }>({
    scope,
    failed: false,
    error: null,
    errorUpdatedAt: undefined,
    hasData,
  });
  if (
    seen.current.scope !== scope ||
    !active ||
    seen.current.hasData !== hasData ||
    (!query.isError && !canHold(query, seen.current.errorUpdatedAt, hasData))
  ) {
    seen.current = { scope, failed: false, error: null, errorUpdatedAt: undefined, hasData };
  }
  if (active && query.isError === true) {
    seen.current = {
      scope,
      failed: true,
      error: query.error ?? null,
      errorUpdatedAt: query.errorUpdatedAt,
      hasData,
    };
  }
  const failed = active && (query.isError === true || seen.current.failed);
  const error = query.isError === true ? (query.error ?? null) : seen.current.error;
  const retry = useRetry(
    query.isFetching === true,
    failed,
    () => askQuery(client, query, queryKey),
    scope,
  );
  return failed ? { error, ...retry } : null;
}

/**
 * The failure of a query that has nothing of its own to show, or `null`. React Query puts a query
 * without data back to `loading` and drops its error while it asks again, so a failure this view
 * has seen is kept until data arrives. A view that mounts on a query that failed before shows
 * loading until it has an answer of its own.
 */
export default function useLoadFailure(
  query: LoadQuery,
  scope?: string,
  queryKey?: readonly unknown[],
): LoadFailure | null {
  const missing = query.data === undefined || query.isPreviousData === true;
  return useObservedFailure(query, missing, false, scope, queryKey);
}

/** A refresh or a next page that failed over rows already shown, or `null`. */
export function useStaleFailure(
  query: LoadQuery,
  scope?: string,
  queryKey?: readonly unknown[],
): LoadFailure | null {
  const hasData = query.data !== undefined && query.isPreviousData !== true;
  const failure = useObservedFailure(query, hasData, true, scope, queryKey);
  return failure ? { ...failure, stale: true } : null;
}

/** Any failure of a query, whether on its first load or on a later refresh or page. */
export function useQueryFailure(
  query: LoadQuery,
  scope?: string,
  queryKey?: readonly unknown[],
): LoadFailure | null {
  const hasData = query.data !== undefined && query.isPreviousData !== true;
  const failure = useObservedFailure(query, true, hasData, scope, queryKey);
  return failure && hasData ? { ...failure, stale: true } : failure;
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
export function joinFailures(...failures: (LoadFailure | null | undefined)[]): LoadFailure | null {
  const failed = failures.filter((failure): failure is LoadFailure => failure != null);
  if (failed.length === 0) {
    return null;
  }
  const retryable = failed.filter((failure) => canRetryError(failure.error));
  const targets = retryable.length > 0 ? retryable : failed;
  return {
    error: leadingError(...targets.map((failure) => failure.error)),
    isRetrying: failed.some((failure) => failure.isRetrying),
    stale: failed.every((failure) => failure.stale === true) ? true : undefined,
    manualRetryFailed: targets.some((failure) => failure.manualRetryFailed === true),
    retry: () => targets.forEach((failure) => failure.retry()),
  };
}

/** One joined failure across a dynamic map of keyed queries (such as model catalogs). */
export function useLoadFailures(
  queries: Record<string, LoadQuery | undefined>,
  keys: readonly string[],
  scope?: string,
): LoadFailure | null {
  const client = useContext(defaultContext);
  const seen = useRef<{
    scope?: string;
    entries: Map<string, { error: unknown; errorUpdatedAt?: number }>;
  }>({
    scope,
    entries: new Map(),
  });
  if (seen.current.scope !== scope) {
    seen.current = { scope, entries: new Map() };
  }
  const keySet = new Set(keys);
  for (const key of seen.current.entries.keys()) {
    if (!keySet.has(key)) {
      seen.current.entries.delete(key);
    }
  }
  const errors: unknown[] = [];
  const targets: LoadQuery[] = [];
  for (const key of keys) {
    const query = queries[key];
    const missing = query != null && (query.data === undefined || query.isPreviousData === true);
    if (query?.isError === true && missing) {
      seen.current.entries.set(key, {
        error: query.error ?? null,
        errorUpdatedAt: query.errorUpdatedAt,
      });
    } else {
      const prev = seen.current.entries.get(key);
      if (!query || !missing || !prev || !canHold(query, prev.errorUpdatedAt, false)) {
        seen.current.entries.delete(key);
      }
    }
    const held = seen.current.entries.get(key);
    if (query == null || !missing || (query.isError !== true && !held)) {
      continue;
    }
    const error = query.isError === true ? (query.error ?? null) : held?.error;
    errors.push(error);
    if (canRetryError(error)) {
      targets.push(query);
    }
  }
  const retry = useRetry(
    targets.some((query) => query.isFetching === true),
    errors.length > 0,
    () => Promise.allSettled(targets.map((query) => askQuery(client, query))),
    scope,
  );
  if (errors.length === 0) {
    return null;
  }
  const retryable = errors.filter(canRetryError);
  return { error: leadingError(...(retryable.length > 0 ? retryable : errors)), ...retry };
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
