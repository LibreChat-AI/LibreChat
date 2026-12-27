import React from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useIsFetching, useQuery } from '@tanstack/react-query';
import type { QueryFilters } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useAnyFetching } from '../fetching';

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** A request the test answers. */
const request = () => {
  let answer: (value: string) => void = () => undefined;
  let refuse: (reason: Error) => void = () => undefined;
  const promise = new Promise<string>((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  return { answer, refuse, load: () => promise };
};

/** The shapes of filter the app asks with, each with a query that matches and one that does not. */
const FILTERS: Array<[string, QueryFilters, string[], string[]]> = [
  ['a key', { queryKey: ['roles'] }, ['roles', 'USER'], ['agents']],
  [
    'a longer key',
    { queryKey: ['conversation', 'a'] },
    ['conversation', 'a'],
    ['conversation', 'b'],
  ],
  [
    'a key and what the query holds',
    { queryKey: ['models'], predicate: ({ state }) => state.data === undefined },
    ['models', 'openAI'],
    ['agents'],
  ],
  [
    'a predicate alone',
    { predicate: ({ queryKey }) => queryKey[0] === 'endpoints' || queryKey[0] === 'agents' },
    ['agents'],
    ['roles'],
  ],
];

describe('useAnyFetching', () => {
  /** Each hook in a tree of its own, so that a render of one cannot make the other look again. */
  const watch = (filters: QueryFilters, { client, wrapper } = setup()) => {
    const any = renderHook(() => useAnyFetching(filters), { wrapper });
    const library = renderHook(() => useIsFetching(filters) > 0, { wrapper });
    return { client, wrapper, says: () => [any.result.current, library.result.current] };
  };
  const LOADING = [true, true];
  const SETTLED = [false, false];

  describe.each(FILTERS)('asked with %s', (_name, filters, key, other) => {
    it('notices a load that starts and one that ends', async () => {
      const { client, says } = watch(filters);
      expect(says()).toEqual(SETTLED);
      const { answer, load } = request();
      act(() => void client.prefetchQuery(key, load));
      await waitFor(() => expect(says()).toEqual(LOADING));
      await act(async () => answer('loaded'));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('notices a load that fails', async () => {
      const { client, says } = watch(filters);
      const { refuse, load } = request();
      act(() => void client.prefetchQuery(key, load));
      await waitFor(() => expect(says()).toEqual(LOADING));
      await act(async () => refuse(new Error('refused')));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('notices a load that is cancelled', async () => {
      const { client, says } = watch(filters);
      act(() => void client.prefetchQuery(key, request().load));
      await waitFor(() => expect(says()).toEqual(LOADING));
      await act(() => client.cancelQueries(key));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('sees a load that was under way before it mounted, and its end', async () => {
      const app = setup();
      const { answer, load } = request();
      void app.client.prefetchQuery(key, load);
      const { says } = watch(filters, app);
      expect(says()).toEqual(LOADING);
      await act(async () => answer('loaded'));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('notices a query that leaves the cache while it loads', async () => {
      const { client, says } = watch(filters);
      act(() => void client.prefetchQuery(key, request().load));
      await waitFor(() => expect(says()).toEqual(LOADING));
      act(() => client.removeQueries(key));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('notices a load that starts because a component changed only its options', async () => {
      const { client, wrapper, says } = watch(filters);
      const { answer, load } = request();
      const { rerender } = renderHook(
        ({ enabled }) => useQuery({ queryKey: key, queryFn: load, enabled }),
        { wrapper, initialProps: { enabled: false } },
      );
      expect(client.getQueryState(key)?.fetchStatus).toBe('idle');
      expect(says()).toEqual(SETTLED);
      rerender({ enabled: true });
      await waitFor(() => expect(says()).toEqual(LOADING));
      await act(async () => answer('loaded'));
      await waitFor(() => expect(says()).toEqual(SETTLED));
    });

    it('leaves out a query that does not match', async () => {
      const { client, says } = watch(filters);
      act(() => void client.prefetchQuery(other, request().load));
      await waitFor(() => expect(client.isFetching()).toBe(1));
      expect(says()).toEqual(SETTLED);
    });
  });

  it('notices data that arrives another way while a first load is under way', async () => {
    const { client, says } = watch({
      queryKey: ['models'],
      predicate: ({ state }) => state.data === undefined,
    });
    act(() => void client.prefetchQuery(['models'], request().load));
    await waitFor(() => expect(says()).toEqual(LOADING));
    act(() => void client.setQueryData(['models'], 'loaded'));
    await waitFor(() => expect(says()).toEqual(SETTLED));
  });

  it('answers for the filters of the latest render', async () => {
    const { client, wrapper } = setup();
    void client.prefetchQuery(['models', 'google'], request().load);
    const { result, rerender } = renderHook(
      ({ endpoint }) => useAnyFetching({ queryKey: ['models', endpoint] }),
      { wrapper, initialProps: { endpoint: 'openAI' } },
    );
    expect(result.current).toBe(false);
    rerender({ endpoint: 'google' });
    expect(result.current).toBe(true);
    act(() => client.removeQueries(['models', 'google']));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('does not look through the cache when components begin or stop to watch loaded queries', async () => {
    const { client, wrapper } = setup();
    const keys = Array.from({ length: 20 }, (_, index) => ['message', index]);
    keys.forEach((key) => client.setQueryData(key, 'loaded'));
    renderHook(() => useAnyFetching({ queryKey: ['roles'] }), { wrapper });
    const looks = jest.spyOn(client, 'isFetching');
    const Row = ({ index }: { index: number }) => (
      <>{useQuery({ queryKey: ['message', index], enabled: false }).data}</>
    );

    const rows = render(
      <>
        {keys.map((_, index) => (
          <Row key={index} index={index} />
        ))}
      </>,
      { wrapper },
    );
    await act(async () => undefined);
    rows.unmount();
    await act(async () => undefined);

    expect(looks).not.toHaveBeenCalled();
  });
});
