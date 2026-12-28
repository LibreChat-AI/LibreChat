import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  QueryKeys,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
  roleDefaults,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TStartupConfig, TUser } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import {
  useRailReadiness,
  isQueryInitialPending,
  useRoleInitialPending,
  useSearchEnabledStatus,
} from '../useSidebarReadiness';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { AuthContext } from '~/hooks/AuthContext';
import store from '~/store';

function createClient() {
  return new QueryClient({
    logger: {
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    defaultOptions: {
      queries: {
        retry: false,
        cacheTime: Infinity,
      },
    },
  });
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const adminUser = {
  id: 'user-1',
  role: SystemRoles.ADMIN,
} as TUser;

const baseAuth = (overrides: Partial<TAuthContext> = {}): TAuthContext =>
  ({
    user: adminUser,
    token: 'tok',
    isAuthenticated: true,
    roles: {
      [SystemRoles.USER]: roleDefaults[SystemRoles.USER],
      [SystemRoles.ADMIN]: roleDefaults[SystemRoles.ADMIN],
    },
    error: undefined,
    login: jest.fn(),
    logout: jest.fn(),
    setError: jest.fn(),
    ...overrides,
  }) as unknown as TAuthContext;

const endpointsWithParams: TEndpointsConfig = {
  [EModelEndpoint.openAI]: { order: 0, userProvide: true },
  [EModelEndpoint.agents]: { order: 1, disableBuilder: false },
};

const startupWithParams = {
  interface: { parameters: true },
} as unknown as TStartupConfig;

describe('isQueryInitialPending', () => {
  it('uses the first matching hash until that entry is removed', () => {
    const client = createClient();
    const cache = client.getQueryCache();
    const key = [QueryKeys.roles, 'Reviewer'];
    const custom = cache.build(client, {
      queryKey: [QueryKeys.roles, 'REVIEWER'],
      queryKeyHashFn: (parts) => JSON.stringify(parts).toLowerCase(),
    });
    custom.setState({ fetchStatus: 'fetching' });
    cache.build(client, { queryKey: key, initialData: {} });

    expect(isQueryInitialPending(client, key)).toBe(true);
    expect(isQueryInitialPending(client, [QueryKeys.roles, 'Writer'])).toBe(false);
    cache.remove(custom);
    expect(isQueryInitialPending(client, key)).toBe(false);
  });

  it('returns false when query is absent, settled, disabled, or failed', async () => {
    const client = createClient();
    expect(isQueryInitialPending(client, ['missing'], true)).toBe(false);

    client.setQueryData(['settled'], { ok: true });
    expect(isQueryInitialPending(client, ['settled'], true)).toBe(false);

    const deferred = createDeferred<string>();
    const fetchPromise = client.fetchQuery(['inflight'], () => deferred.promise);
    expect(isQueryInitialPending(client, ['inflight'], true)).toBe(true);

    deferred.resolve('done');
    await fetchPromise;
    expect(isQueryInitialPending(client, ['inflight'], true)).toBe(false);

    const failing = createDeferred<string>();
    const failPromise = client.fetchQuery(['failed'], () => failing.promise).catch(() => undefined);
    expect(isQueryInitialPending(client, ['failed'], true)).toBe(true);
    failing.reject(new Error('boom'));
    await failPromise;
    expect(isQueryInitialPending(client, ['failed'], true)).toBe(false);
  });

  it('returns false during background refetches once data has previously settled', async () => {
    const client = createClient();
    client.setQueryData(['refetchable'], { initial: true });
    const deferred = createDeferred<{ initial: boolean }>();
    const refetchPromise = client.fetchQuery(['refetchable'], () => deferred.promise);

    expect(isQueryInitialPending(client, ['refetchable'], true)).toBe(false);

    deferred.resolve({ initial: false });
    await refetchPromise;
  });

  it('returns false immediately on a first failure even while retries remain', () => {
    const client = createClient();
    const query = client.getQueryCache().build(client, { queryKey: ['retrying'] });
    query.setState({
      status: 'loading',
      fetchStatus: 'fetching',
      fetchFailureCount: 1,
    });
    expect(isQueryInitialPending(client, ['retrying'], true)).toBe(false);
  });
});

describe('useRailReadiness', () => {
  it('returns all-ready when rendered without AuthContext roles (standalone harnesses)', () => {
    const client = createClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () => useRailReadiness({ workspace: false, isInsightsRoute: false }),
      { wrapper },
    );

    expect(result.current).toEqual({
      coreReady: true,
      parametersReady: true,
      mcpReady: true,
    });
  });

  it('holds coreReady while role, startupConfig, or endpoints fetch, then releases atomically', async () => {
    const client = createClient();
    const roleDeferred = createDeferred<(typeof roleDefaults)[SystemRoles.ADMIN]>();
    const configDeferred = createDeferred<TStartupConfig>();
    const endpointsDeferred = createDeferred<TEndpointsConfig>();

    const rolePromise = client.fetchQuery(
      [QueryKeys.roles, SystemRoles.ADMIN],
      () => roleDeferred.promise,
    );
    const configPromise = client.fetchQuery(startupConfigKey(true), () => configDeferred.promise);
    const endpointsPromise = client.fetchQuery(
      [QueryKeys.endpoints],
      () => endpointsDeferred.promise,
    );

    let authValue = baseAuth({ roles: {} });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={authValue}>
            <MemoryRouter initialEntries={['/insights']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(
      () => useRailReadiness({ workspace: false, isInsightsRoute: true }),
      { wrapper },
    );

    expect(result.current.coreReady).toBe(false);

    roleDeferred.resolve(roleDefaults[SystemRoles.ADMIN]);
    configDeferred.resolve(startupWithParams);
    endpointsDeferred.resolve(endpointsWithParams);
    await Promise.all([rolePromise, configPromise, endpointsPromise]);

    /** Still held until AuthContext commits `roles[ADMIN]` so AgentMarketplaceButton is in sync. */
    expect(result.current.coreReady).toBe(false);

    authValue = baseAuth();
    rerender();

    await waitFor(() => {
      expect(result.current).toEqual({
        coreReady: true,
        parametersReady: true,
        mcpReady: true,
      });
    });
  });

  it('waits for parent agents link when an active endpoints observer has settled', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), startupWithParams);
    const endpointsDeferred = createDeferred<TEndpointsConfig>();

    const Inner = ({ children }: { children: React.ReactNode }) => {
      useQuery([QueryKeys.endpoints], () => endpointsDeferred.promise, {
        staleTime: Infinity,
      });
      return (
        <RecoilRoot>
          <AuthContext.Provider value={baseAuth()}>
            <MemoryRouter initialEntries={['/insights']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      );
    };

    const { result, rerender } = renderHook(
      ({ hasAgentsLink }: { hasAgentsLink: boolean }) =>
        useRailReadiness({
          workspace: false,
          isInsightsRoute: true,
          hasAgentsLink,
        }),
      {
        initialProps: { hasAgentsLink: false },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <Inner>{children}</Inner>
          </QueryClientProvider>
        ),
      },
    );

    expect(result.current.coreReady).toBe(false);

    await act(async () => {
      endpointsDeferred.resolve(endpointsWithParams);
      await endpointsDeferred.promise;
    });

    /** Endpoints settled in cache, but parent UnifiedSidebar has not passed `agents` yet. */
    expect(result.current.coreReady).toBe(false);

    rerender({ hasAgentsLink: true });
    await waitFor(() => {
      expect(result.current.coreReady).toBe(true);
    });
  });

  it('holds parametersReady until chat endpoint and userProvide key settle and sync into links', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), startupWithParams);
    client.setQueryData([QueryKeys.endpoints], endpointsWithParams);
    const keyDeferred = createDeferred<{ expiresAt: string }>();
    const keyPromise = client.fetchQuery(
      [QueryKeys.name, EModelEndpoint.openAI],
      () => keyDeferred.promise,
    );

    let endpointValue: EModelEndpoint | null = null;
    const Outer = ({ children }: { children: React.ReactNode }) => {
      useQuery([QueryKeys.name, EModelEndpoint.openAI], () => keyDeferred.promise, {
        staleTime: Infinity,
      });
      return (
        <RecoilRoot
          initializeState={({ set }) => {
            if (endpointValue) {
              set(store.conversationByIndex(0), {
                conversationId: 'new',
                endpoint: endpointValue,
                title: 'New Chat',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              });
            }
          }}
        >
          <AuthContext.Provider value={baseAuth()}>
            <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      );
    };

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <Outer>{children}</Outer>
      </QueryClientProvider>
    );

    /** Before endpoint is chosen on /c/new, parametersReady stays false. */
    const beforeEndpoint = renderHook(
      () =>
        useRailReadiness({ workspace: false, isInsightsRoute: false, hasParametersLink: false }),
      { wrapper },
    );
    expect(beforeEndpoint.result.current.coreReady).toBe(true);
    expect(beforeEndpoint.result.current.parametersReady).toBe(false);
    beforeEndpoint.unmount();

    /** Once endpoint is openAI (userProvide: true), parametersReady waits for key + links sync. */
    endpointValue = EModelEndpoint.openAI;
    const { result, rerender } = renderHook(
      ({ hasParametersLink }: { hasParametersLink: boolean }) =>
        useRailReadiness({
          workspace: false,
          isInsightsRoute: false,
          hasParametersLink,
        }),
      { initialProps: { hasParametersLink: false }, wrapper },
    );

    expect(result.current.parametersReady).toBe(false);

    keyDeferred.resolve({ expiresAt: '2030-01-01T00:00:00.000Z' });
    await keyPromise;

    /** Still held until UnifiedSidebar commits the updated `links` containing `parameters`. */
    expect(result.current.parametersReady).toBe(false);

    rerender({ hasParametersLink: true });
    await waitFor(() => {
      expect(result.current.parametersReady).toBe(true);
    });
  });

  describe('while the chat has no endpoint', () => {
    const config = startupConfigKey(true);
    const userRole = [QueryKeys.roles, SystemRoles.USER];
    const adminRole = { [SystemRoles.ADMIN]: roleDefaults[SystemRoles.ADMIN] };
    const convo = [QueryKeys.conversation, 'saved'];
    const parametersReady = (client: QueryClient, path: string, auth = baseAuth()) =>
      renderHook(
        () =>
          useRailReadiness({ workspace: false, isInsightsRoute: false, hasParametersLink: false }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>
              <RecoilRoot>
                <AuthContext.Provider value={auth}>
                  <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
                </AuthContext.Provider>
              </RecoilRoot>
            </QueryClientProvider>
          ),
        },
      ).result.current.parametersReady;
    const fail = (client: QueryClient, key: readonly unknown[]) =>
      client.fetchQuery(key, () => Promise.reject(new Error('500'))).catch(() => undefined);

    it.each(['/c/new', '/c/saved', '/prompts'])('holds on %s while it can start', (path) => {
      const client = createClient();
      client.setQueryData(config, startupWithParams);
      client.setQueryData([QueryKeys.endpoints], endpointsWithParams);
      client.setQueryData(convo, { conversationId: 'saved' });
      expect(parametersReady(client, path)).toBe(false);

      void client.fetchQuery(userRole, () => new Promise(() => undefined));
      expect(parametersReady(client, path, baseAuth({ roles: adminRole }))).toBe(false);
    });

    it.each(['/c/new', '/c/saved', '/prompts'])(
      'releases on %s once a role or the config failed to load',
      async (path) => {
        const roleless = createClient();
        roleless.setQueryData(config, startupWithParams);
        roleless.setQueryData([QueryKeys.endpoints], endpointsWithParams);
        roleless.setQueryData(convo, { conversationId: 'saved' });
        await fail(roleless, userRole);
        expect(parametersReady(roleless, path, baseAuth({ roles: adminRole }))).toBe(true);

        const configless = createClient();
        configless.setQueryData([QueryKeys.endpoints], endpointsWithParams);
        configless.setQueryData(convo, { conversationId: 'saved' });
        await fail(configless, config);
        expect(parametersReady(configless, path)).toBe(true);
      },
    );
  });

  it('fails open for parametersReady when /c/:id lookup fails', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), startupWithParams);
    client.setQueryData([QueryKeys.endpoints], endpointsWithParams);

    const convoId = 'missing-convo-id';
    const failPromise = client
      .fetchQuery([QueryKeys.conversation, convoId], () => Promise.reject(new Error('404')))
      .catch(() => undefined);
    await failPromise;

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={baseAuth()}>
            <MemoryRouter initialEntries={[`/c/${convoId}`]}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useRailReadiness({ workspace: false, isInsightsRoute: false, hasParametersLink: false }),
      { wrapper },
    );

    expect(result.current.coreReady).toBe(true);
    expect(result.current.parametersReady).toBe(true);
  });

  it('holds mcpReady for non-creator MCP users until mcpServers discovery settles', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), { interface: { parameters: false } });
    client.setQueryData([QueryKeys.endpoints], {});
    const mcpDeferred = createDeferred<Record<string, unknown>>();
    const mcpPromise = client.fetchQuery([QueryKeys.mcpServers], () => mcpDeferred.promise);

    const nonCreatorAuth = baseAuth({
      user: { id: 'u2', role: SystemRoles.USER } as TUser,
      roles: {
        [SystemRoles.USER]: {
          ...roleDefaults[SystemRoles.USER],
          permissions: {
            ...roleDefaults[SystemRoles.USER].permissions,
            [PermissionTypes.MCP_SERVERS]: {
              ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MCP_SERVERS],
              [Permissions.USE]: true,
              [Permissions.CREATE]: false,
            },
          },
        },
      },
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={nonCreatorAuth}>
            <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () => useRailReadiness({ workspace: false, isInsightsRoute: false }),
      { wrapper },
    );

    expect(result.current.coreReady).toBe(true);
    expect(result.current.mcpReady).toBe(false);

    mcpDeferred.resolve({});
    await mcpPromise;

    await waitFor(() => {
      expect(result.current.mcpReady).toBe(true);
    });
  });

  it('holds mcpReady across deferred catalog warmup and never retracts once released', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), { interface: { parameters: false } });
    client.setQueryData([QueryKeys.endpoints], {});
    const mcpDeferred = createDeferred<Record<string, unknown>>();

    const nonCreatorAuth = baseAuth({
      user: { id: 'u3', role: SystemRoles.USER } as TUser,
      roles: {
        [SystemRoles.USER]: {
          ...roleDefaults[SystemRoles.USER],
          permissions: {
            ...roleDefaults[SystemRoles.USER].permissions,
            [PermissionTypes.MCP_SERVERS]: {
              ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MCP_SERVERS],
              [Permissions.USE]: true,
              [Permissions.CREATE]: false,
            },
          },
        },
      },
    });

    let warmupReleased = false;
    const WarmedObserver = ({ children }: { children: React.ReactNode }) => {
      useQuery([QueryKeys.mcpServers], () => mcpDeferred.promise, {
        enabled: warmupReleased,
        staleTime: Infinity,
      });
      return (
        <RecoilRoot>
          <AuthContext.Provider value={nonCreatorAuth}>
            <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      );
    };

    const { result, rerender } = renderHook(
      () => useRailReadiness({ workspace: false, isInsightsRoute: false }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <WarmedObserver>{children}</WarmedObserver>
          </QueryClientProvider>
        ),
      },
    );

    /** While catalog warmup keeps `useMCPServersQuery` disabled, mcpReady stays false after observer mounts. */
    await waitFor(() => {
      expect(result.current.mcpReady).toBe(false);
    });

    /** Warmup releases the fetch: mcpReady remains false without flipping true in between. */
    warmupReleased = true;
    rerender();
    expect(result.current.mcpReady).toBe(false);

    await act(async () => {
      mcpDeferred.resolve({});
      await mcpDeferred.promise;
    });

    await waitFor(() => {
      expect(result.current.mcpReady).toBe(true);
    });

    /** Once released for this session, a later query reset/refetch must not retract Insights. */
    const laterDeferred = createDeferred<Record<string, unknown>>();
    const refetchPromise = client.fetchQuery([QueryKeys.mcpServers], () => laterDeferred.promise);
    rerender();
    expect(result.current.mcpReady).toBe(true);
    laterDeferred.resolve({});
    await refetchPromise;
  });

  it('holds mcpReady until parent links include mcp-builder when discovery returns servers', async () => {
    const client = createClient();
    client.setQueryData(startupConfigKey(true), { interface: { parameters: false } });
    client.setQueryData([QueryKeys.endpoints], {});
    const mcpDeferred = createDeferred<Record<string, unknown>>();

    const nonCreatorAuth = baseAuth({
      user: { id: 'u4', role: SystemRoles.USER } as TUser,
      roles: {
        [SystemRoles.USER]: {
          ...roleDefaults[SystemRoles.USER],
          permissions: {
            ...roleDefaults[SystemRoles.USER].permissions,
            [PermissionTypes.MCP_SERVERS]: {
              ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MCP_SERVERS],
              [Permissions.USE]: true,
              [Permissions.CREATE]: false,
            },
          },
        },
      },
    });

    const Observer = ({ children }: { children: React.ReactNode }) => {
      useQuery([QueryKeys.mcpServers], () => mcpDeferred.promise, {
        staleTime: Infinity,
      });
      return (
        <RecoilRoot>
          <AuthContext.Provider value={nonCreatorAuth}>
            <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      );
    };

    const { result, rerender } = renderHook(
      ({ hasMcpLink }: { hasMcpLink: boolean }) =>
        useRailReadiness({ workspace: false, isInsightsRoute: false, hasMcpLink }),
      {
        initialProps: { hasMcpLink: false },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <Observer>{children}</Observer>
          </QueryClientProvider>
        ),
      },
    );

    expect(result.current.mcpReady).toBe(false);

    await act(async () => {
      mcpDeferred.resolve({ 'demo-mcp': { type: 'stdio' } });
      await mcpDeferred.promise;
    });

    /** Cache settled with servers, but parent links have not yet synced `mcp-builder`. */
    expect(result.current.mcpReady).toBe(false);

    rerender({ hasMcpLink: true });
    expect(result.current.mcpReady).toBe(true);
  });

  it('tracks initial role pending state and fails open when the role query errors', async () => {
    const client = createClient();
    const roleDeferred = createDeferred<(typeof roleDefaults)[SystemRoles.ADMIN]>();
    const rolePromise = client
      .fetchQuery([QueryKeys.roles, SystemRoles.ADMIN], () => roleDeferred.promise)
      .catch(() => undefined);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={baseAuth({ roles: {} })}>{children}</AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useRoleInitialPending(), { wrapper });
    expect(result.current).toBe(true);

    await act(async () => {
      roleDeferred.reject(new Error('500'));
      await rolePromise;
    });

    await waitFor(() => {
      expect(result.current).toBe(false);
    });
  });

  it('fails open when role or endpoints queries error', async () => {
    const client = createClient();
    await Promise.all([
      client
        .fetchQuery([QueryKeys.roles, SystemRoles.ADMIN], () => Promise.reject(new Error('500')))
        .catch(() => undefined),
      client
        .fetchQuery([QueryKeys.endpoints], () => Promise.reject(new Error('500')))
        .catch(() => undefined),
    ]);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={baseAuth({ roles: {} })}>
            <MemoryRouter initialEntries={['/c/new']}>{children}</MemoryRouter>
          </AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(
      () => useRailReadiness({ workspace: false, isInsightsRoute: false }),
      { wrapper },
    );

    expect(result.current).toEqual({
      coreReady: true,
      parametersReady: true,
      mcpReady: true,
    });
  });
});

describe('useSearchEnabledStatus', () => {
  it('transitions from pending to enabled or disabled based on the shared searchEnabled query', async () => {
    const client = createClient();
    const deferred = createDeferred<boolean>();
    const fetchPromise = client.fetchQuery([QueryKeys.searchEnabled], () => deferred.promise);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>{children}</RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useSearchEnabledStatus(), { wrapper });
    expect(result.current).toBe('pending');

    await act(async () => {
      deferred.resolve(true);
      await fetchPromise;
    });

    await waitFor(() => {
      expect(result.current).toBe('enabled');
    });
  });

  it('returns disabled when searchEnabled resolves false or fails', async () => {
    const client = createClient();
    const failPromise = client
      .fetchQuery([QueryKeys.searchEnabled], () => Promise.reject(new Error('503')))
      .catch(() => undefined);
    await failPromise;

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <RecoilRoot>{children}</RecoilRoot>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useSearchEnabledStatus(), { wrapper });
    expect(result.current).toBe('disabled');

    act(() => {
      client.setQueryData([QueryKeys.searchEnabled], false);
    });
    await waitFor(() => {
      expect(result.current).toBe('disabled');
    });
  });
});
