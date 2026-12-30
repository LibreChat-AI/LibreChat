import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LoadQuery } from '../useLoadFailure';
import useLoadFailure, {
  joinFailures,
  retryAction,
  useLoadFailures,
  useQueryFailure,
  useStaleFailure,
} from '../useLoadFailure';
import { HOLD } from '~/components/ui/Refresh';

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } });

describe('useLoadFailure helpers', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('keeps a data-less failure while retrying, sets manualRetryFailed only after user retry fails, and resets on recovery or scope change', async () => {
    let resolveRetry: ((value: unknown) => void) | undefined;
    const refetch = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const initialProps: { query: LoadQuery; scope: string } = {
      scope: 'agent-1',
      query: {
        data: undefined,
        isError: true,
        error: httpError(503),
        isFetching: false,
        refetch,
      },
    };
    const { result, rerender } = renderHook(
      ({ query, scope }: { query: LoadQuery; scope: string }) => useLoadFailure(query, scope),
      { initialProps },
    );

    expect(result.current).not.toBeNull();
    expect(result.current?.manualRetryFailed).toBe(false);
    expect(retryAction(result.current, 'Retry')).toMatchObject({
      label: 'Retry',
      'aria-busy': false,
    });

    // Person starts retry while React Query drops isError during a data-less refetch.
    act(() => {
      result.current?.retry();
    });
    rerender({
      scope: 'agent-1',
      query: {
        data: undefined,
        isError: false,
        error: null,
        isFetching: true,
        refetch,
      },
    });
    expect(result.current).not.toBeNull();
    expect(result.current?.isRetrying).toBe(true);
    expect(result.current?.manualRetryFailed).toBe(false);

    // Duplicate click while busy sends nothing.
    act(() => {
      result.current?.retry();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false });

    // Manual retry settles with a React Query result containing status: 'error' and isError: true.
    await act(async () => {
      resolveRetry?.({ status: 'error', isError: true, error: httpError(503) });
    });
    rerender({
      scope: 'agent-1',
      query: {
        data: undefined,
        isError: true,
        error: httpError(503),
        isFetching: false,
        refetch,
      },
    });
    act(() => {
      jest.advanceTimersByTime(HOLD);
    });
    expect(result.current?.isRetrying).toBe(false);
    expect(result.current?.manualRetryFailed).toBe(true);

    // Changing scope resets the held error and manualRetryFailed.
    rerender({
      scope: 'agent-2',
      query: {
        data: undefined,
        isError: false,
        error: null,
        isFetching: true,
        refetch,
      },
    });
    expect(result.current).toBeNull();

    // Subsequent failure in the new scope starts without manualRetryFailed.
    rerender({
      scope: 'agent-2',
      query: {
        data: undefined,
        isError: true,
        error: httpError(500),
        isFetching: false,
        refetch,
      },
    });
    expect(result.current?.manualRetryFailed).toBe(false);

    // Recovery clears the failure.
    rerender({
      scope: 'agent-2',
      query: {
        data: ['ok'],
        isError: false,
        error: null,
        isFetching: false,
        refetch,
      },
    });
    expect(result.current).toBeNull();
  });

  it('omits Retry via retryAction for HTTP 403 and 404 and preserves stale refresh errors', () => {
    const refetch = jest.fn();
    const { result, rerender } = renderHook(
      ({ query }: { query: LoadQuery }) => useQueryFailure(query),
      {
        initialProps: {
          query: {
            data: ['loaded-item'],
            isError: true,
            error: httpError(500),
            isFetching: false,
            refetch,
          },
        },
      },
    );

    expect(result.current?.stale).toBe(true);
    expect(retryAction(result.current, 'Retry')).toBeDefined();

    for (const status of [403, 404]) {
      rerender({
        query: {
          data: ['loaded-item'],
          isError: true,
          error: httpError(status),
          isFetching: false,
          refetch,
        },
      });
      expect(result.current).not.toBeNull();
      expect(retryAction(result.current, 'Retry')).toBeUndefined();
    }
  });

  it('calls fetchNextPage with cancelRefetch false when the cached query failed on a forward page', () => {
    const client = new QueryClient();
    const err = httpError(503);
    client.setQueryData(['items'], { pages: [{ items: ['a'] }], pageParams: [undefined] });
    const cached = client.getQueryCache().find(['items']);
    if (cached) {
      cached.state.error = err;
      cached.state.fetchMeta = { fetchMore: { direction: 'forward' } };
    }
    const fetchNextPage = jest.fn();
    const refetch = jest.fn();

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useStaleFailure({
          data: { pages: [{ items: ['a'] }] },
          isError: true,
          error: err,
          isFetching: false,
          fetchNextPage,
          refetch,
        }),
      { wrapper },
    );

    act(() => {
      result.current?.retry();
    });
    expect(fetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(refetch).not.toHaveBeenCalled();

    const keyFetchNext = jest.fn();
    const keyRefetch = jest.fn();
    jest
      .spyOn(QueryClient.prototype, 'getQueryState')
      .mockReturnValue({ fetchMeta: { fetchMore: { direction: 'forward' } } } as never);
    const { result: keyed } = renderHook(
      () =>
        useQueryFailure(
          {
            data: { pages: [{ items: ['a'] }] },
            isError: true,
            isFetching: false,
            fetchNextPage: keyFetchNext,
            refetch: keyRefetch,
          },
          undefined,
          ['projects'],
        ),
      { wrapper },
    );
    act(() => {
      keyed.current?.retry();
    });
    expect(keyFetchNext).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(keyRefetch).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    client.clear();
  });

  it('joins per-endpoint failures in useLoadFailures and retries only retryable endpoints', async () => {
    const openaiRefetch = jest.fn();
    const anthropicRefetch = jest
      .fn()
      .mockResolvedValue({ status: 'error', isError: true, error: httpError(503) });

    const initialQueries: { queries: Record<string, LoadQuery> } = {
      queries: {
        openai: {
          data: undefined,
          isError: true,
          error: httpError(403),
          isFetching: false,
          refetch: openaiRefetch,
        },
        anthropic: {
          data: undefined,
          isError: true,
          error: httpError(503),
          isFetching: false,
          refetch: anthropicRefetch,
        },
      },
    };
    const { result, rerender } = renderHook(
      ({ queries }: { queries: Record<string, LoadQuery> }) =>
        useLoadFailures(queries, ['openai', 'anthropic'], 'agent-1'),
      { initialProps: initialQueries },
    );

    expect(result.current).not.toBeNull();
    expect(retryAction(result.current, 'Retry')).toBeDefined();

    await act(async () => {
      result.current?.retry();
    });
    expect(anthropicRefetch).toHaveBeenCalledTimes(1);
    expect(openaiRefetch).not.toHaveBeenCalled();
    expect(result.current?.manualRetryFailed).toBe(true);

    // When only the 403 endpoint remains failed, Retry is suppressed.
    rerender({
      queries: {
        openai: {
          data: undefined,
          isError: true,
          error: httpError(403),
          isFetching: false,
          refetch: openaiRefetch,
        },
        anthropic: {
          data: ['claude'],
          isError: false,
          error: null,
          isFetching: false,
          refetch: anthropicRefetch,
        },
      },
    });
    expect(result.current).not.toBeNull();
    expect(retryAction(result.current, 'Retry')).toBeUndefined();
  });

  it('propagates manualRetryFailed and retryable targets through joinFailures', () => {
    const retry403 = jest.fn();
    const retry503 = jest.fn();
    const joined = joinFailures(
      { error: httpError(403), isRetrying: false, retry: retry403 },
      { error: httpError(503), isRetrying: true, manualRetryFailed: true, retry: retry503 },
    );

    expect(joined?.isRetrying).toBe(true);
    expect(joined?.manualRetryFailed).toBe(true);
    expect(retryAction(joined, 'Retry')).toBeDefined();
    joined?.retry();
    expect(retry503).toHaveBeenCalledTimes(1);
    expect(retry403).not.toHaveBeenCalled();
  });
});
