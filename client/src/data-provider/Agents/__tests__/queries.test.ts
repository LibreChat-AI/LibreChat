import { createElement } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys, EModelEndpoint, PermissionBits } from 'librechat-data-provider';
import type { AgentListResponse, AgentSortOption, TUserFavorite } from 'librechat-data-provider';
import type { InfiniteData } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useListAgentsQuery,
  useListAgentsInfiniteQuery,
  useMarketplaceAgentsInfiniteQuery,
  getAgentListQueryData,
  setAgentListQueryData,
} from '../queries';
import { useGetFavoritesQuery, useUpdateFavoritesMutation } from '../../Favorites';
import { withAgentAccess } from 'test/agentAccess';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listAgents: jest.fn(),
      getMarketplaceAgents: jest.fn(),
      getFavorites: jest.fn(),
      updateFavorites: jest.fn(),
    },
  };
});

const listAgents = dataService.listAgents as jest.MockedFunction<typeof dataService.listAgents>;

const page = (ids: string[], after: string | null): AgentListResponse => ({
  object: 'list',
  data: ids.map((id) => ({
    id,
    name: id,
    description: null,
    created_at: 0,
    avatar: null,
    provider: EModelEndpoint.openAI,
    model: 'gpt-4o-mini',
    model_parameters: {
      temperature: null,
      maxContextTokens: null,
      max_context_tokens: null,
      max_output_tokens: null,
      top_p: null,
      frequency_penalty: null,
      presence_penalty: null,
    },
  })),
  has_more: after != null,
  after: after ?? undefined,
  first_id: ids[0] ?? '',
  last_id: ids[ids.length - 1] ?? '',
});

/** The agent list is gated on AGENTS.USE, so every wrapper carries a role granting it. */
const createWrapper = (queryClient: QueryClient, canUseAgents = true) =>
  withAgentAccess(function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  }, canUseAgents);

const renderListAgents = (
  params: Parameters<typeof useListAgentsQuery>[0],
  { canUseAgents = true }: { canUseAgents?: boolean } = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: console.log, warn: console.warn, error: () => {} },
  });
  /** The hook is gated on the agents endpoint being configured. */
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: {} });
  return renderHook(() => useListAgentsQuery(params, { retry: false }), {
    wrapper: createWrapper(queryClient, canUseAgents),
  });
};

describe('useListAgentsQuery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not request the list when the role lacks AGENTS.USE', async () => {
    listAgents.mockResolvedValue(page(['a'], null));

    const { result } = renderListAgents(
      { requiredPermission: PermissionBits.VIEW },
      { canUseAgents: false },
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listAgents).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe('idle');
  });

  it('bounds the first catalog response without waiting for a whole-list walk', async () => {
    listAgents.mockResolvedValue(page(['a', 'b'], null));

    const { result } = renderListAgents({ requiredPermission: PermissionBits.VIEW });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(listAgents.mock.calls[0][0]).not.toHaveProperty('cursor');
    expect(
      new URLSearchParams(
        Object.entries(listAgents.mock.calls[0][0]).map(([key, value]) => [key, String(value)]),
      ).has('cursor'),
    ).toBe(false);
    expect(listAgents).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100, requiredPermission: PermissionBits.VIEW }),
    );
  });

  it.each([undefined, ''])(
    'omits an absent first-page cursor (%s) from the wire request',
    async (cursor) => {
      listAgents.mockResolvedValue(page(['a'], null));
      const { result } = renderListAgents({ cursor, requiredPermission: PermissionBits.VIEW });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      const request = listAgents.mock.calls[0][0];
      expect(request).not.toHaveProperty('cursor');
      expect(
        new URLSearchParams(
          Object.entries(request).map(([key, value]) => [key, String(value)]),
        ).toString(),
      ).not.toContain('cursor=');
    },
  );

  it('preserves an explicitly supplied starting cursor', async () => {
    listAgents.mockResolvedValue(page(['a'], null));
    const { result } = renderListAgents({
      cursor: 'existing-cursor',
      requiredPermission: PermissionBits.VIEW,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listAgents).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'existing-cursor' }));
  });

  it('honors an explicit page size', async () => {
    listAgents.mockResolvedValue(page(['a'], null));

    const { result } = renderListAgents({ limit: 10, requiredPermission: PermissionBits.VIEW });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listAgents).toHaveBeenCalledWith(expect.objectContaining({ limit: 10 }));
  });

  it('still walks every page and flattens the result when the server returns a cursor', async () => {
    listAgents
      .mockResolvedValueOnce(page(['a', 'b'], 'cursor-1'))
      .mockResolvedValueOnce(page(['c'], null));

    const { result } = renderListAgents({ requiredPermission: PermissionBits.VIEW });

    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(listAgents).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor-1' }));
    expect(result.current.data?.data.map((agent) => agent.id)).toEqual(['a', 'b', 'c']);
    expect(result.current.data?.has_more).toBe(false);
  });

  it('publishes the first page while a later page is pending', async () => {
    let resolveNext!: (response: AgentListResponse) => void;
    const next = new Promise<AgentListResponse>((resolve) => {
      resolveNext = resolve;
    });
    listAgents.mockResolvedValueOnce(page(['a'], 'cursor-1')).mockReturnValueOnce(next);
    const { result } = renderListAgents({ requiredPermission: PermissionBits.VIEW });

    await waitFor(() => expect(result.current.isFetchingNextPage).toBe(true));
    expect(result.current.data?.data.map((agent) => agent.id)).toEqual(['a']);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isComplete).toBe(false);
    expect(result.current.data?.has_more).toBe(true);

    await act(async () => {
      resolveNext(page(['b'], null));
    });
    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(result.current.data?.data.map((agent) => agent.id)).toEqual(['a', 'b']);
  });

  it('retains loaded pages after a later failure and retries only that page', async () => {
    const failure = new Error('Page unavailable');
    listAgents.mockResolvedValueOnce(page(['a'], 'cursor-1')).mockRejectedValueOnce(failure);
    const { result } = renderListAgents({ requiredPermission: PermissionBits.VIEW });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data?.data.map((agent) => agent.id)).toEqual(['a']);
    expect(result.current.isComplete).toBe(false);
    expect(listAgents).toHaveBeenCalledTimes(2);

    listAgents.mockResolvedValueOnce(page(['b'], null));
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(result.current.data?.data.map((agent) => agent.id)).toEqual(['a', 'b']);
    expect(listAgents).toHaveBeenCalledTimes(3);
    expect(listAgents).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor-1' }));
  });

  it('shares page requests across compatibility observers', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: {} });
    listAgents
      .mockResolvedValueOnce(page(['a'], 'cursor-1'))
      .mockResolvedValueOnce(page(['b'], null));
    const { result } = renderHook(
      () => ({
        first: useListAgentsQuery({ requiredPermission: PermissionBits.VIEW }),
        second: useListAgentsQuery({ requiredPermission: PermissionBits.VIEW }),
      }),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.first.isComplete).toBe(true));
    expect(result.current.second.data?.data.map((agent) => agent.id)).toEqual(['a', 'b']);
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  it('keeps mutation writes page-aware without changing cursors or legacy flat caches', () => {
    const client = new QueryClient();
    const key = [QueryKeys.agents, { requiredPermission: PermissionBits.VIEW }];
    client.setQueryData<InfiniteData<AgentListResponse>>(key, {
      pages: [page(['a'], 'cursor-1'), page(['b', 'c'], 'cursor-2')],
      pageParams: [undefined, 'cursor-1'],
    });
    const flat = getAgentListQueryData(client, key)!;
    setAgentListQueryData(client, key, {
      ...flat,
      data: [
        page(['new'], null).data[0],
        ...flat.data
          .filter((agent) => agent.id !== 'a')
          .map((agent) => ({ ...agent, name: `${agent.name} updated` })),
      ],
    });
    const cached = client.getQueryData<InfiniteData<AgentListResponse>>(key)!;
    expect(cached.pages.map((entry) => entry.data.map((agent) => agent.id))).toEqual([
      ['new'],
      ['b', 'c'],
    ]);
    expect(cached.pages[1].data[0].name).toBe('b updated');
    expect(cached.pages.map((entry) => entry.after)).toEqual(['cursor-1', 'cursor-2']);
    expect(cached.pageParams).toEqual([undefined, 'cursor-1']);
    expect(getAgentListQueryData(client, key)?.data.map((agent) => agent.id)).toEqual([
      'new',
      'b',
      'c',
    ]);

    const legacy = [QueryKeys.agents, { requiredPermission: PermissionBits.EDIT }];
    client.setQueryData(legacy, page(['legacy'], null));
    setAgentListQueryData(client, legacy, (previous) => previous && { ...previous, data: [] });
    expect(client.getQueryData<AgentListResponse>(legacy)?.data).toEqual([]);
  });
});
describe('marketplace cursor recovery', () => {
  const marketplace = jest.mocked(dataService.getMarketplaceAgents);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('restarts from page one after a cursor ordering mismatch instead of appending it', async () => {
    const mismatch = Object.assign(new Error('Cursor ordering mismatch'), {
      response: {
        status: 409,
        data: { error: 'cursor_ordering_mismatch' },
      },
    });
    marketplace
      .mockResolvedValueOnce(page(['a'], 'foreign-order'))
      .mockRejectedValueOnce(mismatch)
      .mockResolvedValueOnce(page(['b'], null));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: console.log, warn: console.warn, error: () => {} },
    });
    const { result } = renderHook(
      () =>
        useMarketplaceAgentsInfiniteQuery({
          requiredPermission: PermissionBits.VIEW,
          sort: 'popular',
        }),
      { wrapper: createWrapper(queryClient) },
    );

    await waitFor(() =>
      expect(result.current.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a']),
    );
    await act(async () => {
      await result.current.fetchNextPage();
    });

    await waitFor(() => {
      expect(marketplace).toHaveBeenCalledTimes(3);
      expect(result.current.data?.pages).toHaveLength(1);
      expect(result.current.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b']);
      expect(result.current.error).toBeNull();
      expect(result.current.cursorRecovery).toEqual({ id: 1, status: 'succeeded' });
    });
    expect(marketplace.mock.calls[1][0]).toEqual(
      expect.objectContaining({ cursor: 'foreign-order', sort: 'popular' }),
    );
    expect(marketplace.mock.calls[2][0]).not.toHaveProperty('cursor');
  });

  it('resets a summary list once per signature on 409 mismatch and then surfaces the error', async () => {
    const mismatch = Object.assign(new Error('Cursor ordering mismatch'), {
      isAxiosError: true,
      response: { status: 409, data: { error: 'cursor_ordering_mismatch' } },
    });
    listAgents.mockImplementation(async ({ cursor }) => {
      if (cursor) {
        throw mismatch;
      }
      return page(['a'], 'stale-cursor');
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: console.log, warn: console.warn, error: () => {} },
    });
    queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: {} });
    const { result, rerender } = renderHook(
      ({ sort }: { sort?: 'name' }) =>
        useListAgentsInfiniteQuery({
          requiredPermission: PermissionBits.VIEW,
          summary: 1,
          ...(sort && { sort }),
        }),
      { initialProps: {}, wrapper: createWrapper(queryClient) },
    );

    await waitFor(() => expect(result.current.isSuccess && !result.current.isFetching).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => {
      expect(listAgents).toHaveBeenCalledTimes(3);
      expect(result.current.isFetching).toBe(false);
      expect(result.current.data?.pages).toHaveLength(1);
    });
    expect(listAgents.mock.calls[2][0]).not.toHaveProperty('cursor');

    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(listAgents).toHaveBeenCalledTimes(4);
    expect(result.current.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a']);

    rerender({ sort: 'name' });
    await waitFor(() => {
      expect(listAgents).toHaveBeenCalledTimes(5);
      expect(result.current.isFetching).toBe(false);
      expect(result.current.data?.pages).toHaveLength(1);
    });
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => {
      expect(listAgents).toHaveBeenCalledTimes(7);
      expect(result.current.isFetching).toBe(false);
    });
    expect(listAgents.mock.calls[6][0]).toEqual(expect.objectContaining({ sort: 'name' }));
    expect(listAgents.mock.calls[6][0]).not.toHaveProperty('cursor');
  });
});

describe('marketplace popularity cache', () => {
  const marketplace = jest.mocked(dataService.getMarketplaceAgents);
  const getFavorites = jest.mocked(dataService.getFavorites);
  const updateFavorites = jest.mocked(dataService.updateFavorites);
  let queryClient: QueryClient;
  let popularOrder: string[];
  let newestOrder: string[];
  let favorites: TUserFavorite[];

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
      logger: { log: console.log, warn: console.warn, error: () => {} },
    });
    popularOrder = ['a', 'b'];
    newestOrder = ['b', 'a'];
    favorites = [{ agentId: 'a' }];
    marketplace.mockImplementation(async ({ sort }) =>
      page(sort === 'popular' ? popularOrder : newestOrder, null),
    );
    getFavorites.mockImplementation(async () => favorites);
    updateFavorites.mockImplementation(async (nextFavorites) => {
      favorites = nextFavorites;
      return favorites;
    });
  });

  afterEach(() => {
    queryClient.clear();
  });

  const renderMarketplace = () =>
    renderHook(
      ({ sort }: { sort: AgentSortOption }) => ({
        query: useMarketplaceAgentsInfiniteQuery({
          requiredPermission: PermissionBits.VIEW,
          sort,
        }),
        favorites: useGetFavoritesQuery(),
        updateFavorites: useUpdateFavoritesMutation(),
      }),
      {
        initialProps: { sort: 'popular' as AgentSortOption },
        wrapper: createWrapper(queryClient),
      },
    );

  it('keeps a pin from reordering the active list, then refreshes popularity on return', async () => {
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);
      expect(result.current.favorites.data).toEqual([{ agentId: 'a' }]);
    });

    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']),
    );

    popularOrder = ['b', 'a'];
    newestOrder = ['a', 'b'];
    const requestsBeforePin = marketplace.mock.calls.length;
    await act(async () => {
      await result.current.updateFavorites.mutateAsync([{ agentId: 'a' }, { agentId: 'b' }]);
    });
    expect(marketplace).toHaveBeenCalledTimes(requestsBeforePin);
    expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);

    rerender({ sort: 'newest' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']);
    });
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']);
    });
  });

  it('does not invalidate popularity when only favorite order and model pins change', async () => {
    favorites = [{ agentId: 'a' }, { agentId: 'b' }];
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.isSuccess).toBe(true);
      expect(result.current.favorites.data).toEqual(favorites);
    });

    popularOrder = ['b', 'a'];
    await act(async () => {
      await result.current.updateFavorites.mutateAsync([
        { agentId: 'b' },
        { model: 'gpt-4o-mini', endpoint: EModelEndpoint.openAI },
        { agentId: 'a' },
      ]);
    });
    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);
    });
  });

  it('refreshes popularity on return after favourites reconcile from another tab', async () => {
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);
      expect(result.current.favorites.data).toEqual([{ agentId: 'a' }]);
    });

    favorites = [{ agentId: 'a' }, { agentId: 'b' }];
    popularOrder = ['b', 'a'];
    const requestsBeforeReconcile = marketplace.mock.calls.length;
    await act(async () => {
      await result.current.favorites.refetch();
    });
    await waitFor(() => expect(result.current.favorites.data).toEqual(favorites));
    expect(marketplace).toHaveBeenCalledTimes(requestsBeforeReconcile);
    expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);

    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']);
    });
  });

  it('keeps the cached ranking when favourites reconcile to the same agents', async () => {
    favorites = [{ agentId: 'a' }, { agentId: 'b' }];
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.isSuccess).toBe(true);
      expect(result.current.favorites.data).toEqual(favorites);
    });

    favorites = [
      { agentId: 'b' },
      { model: 'gpt-4o-mini', endpoint: EModelEndpoint.openAI },
      { agentId: 'a' },
    ];
    popularOrder = ['b', 'a'];
    await act(async () => {
      await result.current.favorites.refetch();
    });
    await waitFor(() => expect(result.current.favorites.data).toEqual(favorites));
    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);
    });
  });

  it('refreshes popularity when favourites first load after a failed read', async () => {
    getFavorites.mockRejectedValueOnce(new Error('favorites unavailable'));
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.isSuccess).toBe(true);
      expect(result.current.favorites.isError).toBe(true);
    });

    favorites = [{ agentId: 'a' }, { agentId: 'b' }];
    popularOrder = ['b', 'a'];
    await act(async () => {
      await result.current.favorites.refetch();
    });
    await waitFor(() => expect(result.current.favorites.data).toEqual(favorites));
    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']);
    });
  });

  it('rolls back rejected pins without invalidating the cached ranking', async () => {
    const { result, rerender } = renderMarketplace();
    await waitFor(() => {
      expect(result.current.query.isSuccess).toBe(true);
      expect(result.current.favorites.data).toEqual([{ agentId: 'a' }]);
    });
    updateFavorites.mockRejectedValueOnce(new Error('Pin rejected'));
    popularOrder = ['b', 'a'];

    await act(async () => {
      await expect(result.current.updateFavorites.mutateAsync([])).rejects.toThrow('Pin rejected');
    });
    expect(result.current.favorites.data).toEqual([{ agentId: 'a' }]);
    rerender({ sort: 'newest' });
    await waitFor(() =>
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['b', 'a']),
    );
    rerender({ sort: 'popular' });
    await waitFor(() => {
      expect(result.current.query.isFetching).toBe(false);
      expect(result.current.query.data?.pages[0].data.map((agent) => agent.id)).toEqual(['a', 'b']);
    });
  });
});
