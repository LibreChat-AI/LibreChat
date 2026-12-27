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

const LOADING = { any: true, library: true };
const SETTLED = { any: false, library: false };

describe('useAnyFetching', () => {
  /** Next to the hook of the library, so both always give the same answer. */
  const watch = (filters: QueryFilters) => {
    const { client, wrapper } = setup();
    const { result } = renderHook(
      () => ({ any: useAnyFetching(filters), library: useIsFetching(filters) > 0 }),
      { wrapper },
    );
    return { client, result };
  };

  it('is true while a matching query loads, again when it refetches, and false once it settles', async () => {
    const { client, result } = watch({ queryKey: ['roles'] });
    await waitFor(() => expect(result.current).toEqual(SETTLED));
    const first = request();
    act(() => void client.prefetchQuery(['roles', 'USER'], first.load));
    await waitFor(() => expect(result.current).toEqual(LOADING));
    await act(async () => first.answer('loaded'));
    await waitFor(() => expect(result.current).toEqual(SETTLED));

    const second = request();
    act(() => void client.prefetchQuery(['roles', 'USER'], second.load, { staleTime: 0 }));
    await waitFor(() => expect(result.current).toEqual(LOADING));
    await act(async () => second.refuse(new Error('refused')));
    await waitFor(() => expect(result.current).toEqual(SETTLED));
  });

  it('leaves out queries that do not match, by key and by predicate', async () => {
    const { client, result } = watch({
      queryKey: ['models'],
      predicate: ({ state }) => state.data === undefined,
    });
    const [other, models] = [request(), request()];
    act(() => void client.prefetchQuery(['agents'], other.load));
    await waitFor(() => expect(result.current).toEqual(SETTLED));
    act(() => void client.prefetchQuery(['models'], models.load));
    await waitFor(() => expect(result.current).toEqual(LOADING));
    /** It has data now, so a refetch is not a first load. */
    act(() => void client.setQueryData(['models'], 'loaded'));
    await waitFor(() => expect(result.current).toEqual(SETTLED));
  });

  it('is false again when the loading query is cancelled or taken away', async () => {
    const { client, result } = watch({ queryKey: ['roles'] });
    act(() => void client.prefetchQuery(['roles'], request().load));
    await waitFor(() => expect(result.current).toEqual(LOADING));
    await act(() => client.cancelQueries(['roles']));
    await waitFor(() => expect(result.current).toEqual(SETTLED));
    act(() => void client.prefetchQuery(['roles'], request().load));
    await waitFor(() => expect(result.current).toEqual(LOADING));
    act(() => client.removeQueries(['roles']));
    await waitFor(() => expect(result.current).toEqual(SETTLED));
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
