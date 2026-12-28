import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation } from 'react-router-dom';
import { hashQueryKey, notifyManager, useQueryClient } from '@tanstack/react-query';
import {
  Constants,
  QueryKeys,
  SystemRoles,
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  isParamEndpoint,
  isAgentsEndpoint,
  getConfigDefaults,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TStartupConfig } from 'librechat-data-provider';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { TAuthContext } from '~/common';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import { AuthContext } from '~/hooks/AuthContext';
import store from '~/store';

const defaultInterface = getConfigDefaults().interface;

const CHAT_ROUTE = /^\/c\/([^/]+)/;
const PANEL_CHAT_REDIRECT = /^\/(?:skills|prompts)(?:\/|$)/;

const CORE_READY_BIT = 1;
const PARAMETERS_READY_BIT = 2;
const MCP_READY_BIT = 4;

export interface RailReadiness {
  /** Role permissions, startup config, and endpoints config have settled for this session. */
  coreReady: boolean;
  /** Initial `parameters` link eligibility (chat endpoint and optional user key) has settled. */
  parametersReady: boolean;
  /** Non-creator MCP server discovery has settled so links below `mcp-builder` stay anchored. */
  mcpReady: boolean;
}

export type SearchEnabledStatus = 'pending' | 'enabled' | 'disabled';

/** TanStack v4 hashes the same key for each entry in an exact search. */
function findQuery<T>(client: QueryClient, key: QueryKey) {
  const cache = client.getQueryCache();
  let hash: string | undefined;
  for (const query of cache.getAll()) {
    // A custom hash can match before the default entry, even for a different key.
    if (query.options.queryKeyHashFn != null) {
      return cache.find<T>(key, { exact: true });
    }
    hash ??= hashQueryKey(key);
    if (query.queryHash === hash) {
      return cache.get<T>(hash);
    }
  }
  return undefined;
}

/**
 * Observes whether a React Query entry is still performing its first load without
 * triggering a fetch. Returns `false` once cached data settles, once a first fetch
 * failure occurs (so retry backoff never stalls navigation), and when no active
 * observer exists (e.g. disabled queries or standalone tests).
 */
export function isQueryInitialPending(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  expectActive = false,
): boolean {
  const query = findQuery(queryClient, queryKey);
  if (
    query == null ||
    query.state.status !== 'loading' ||
    query.state.fetchFailureCount > 0 ||
    query.state.errorUpdatedAt > 0
  ) {
    return false;
  }
  if (query.state.fetchStatus === 'fetching') {
    return true;
  }
  return expectActive && query.state.dataUpdatedAt === 0 && !query.isDisabled();
}

function hasParamEndpoint(endpointsConfig: TEndpointsConfig | undefined): boolean {
  if (!endpointsConfig) {
    return false;
  }
  return Object.entries(endpointsConfig).some(
    ([name, config]) =>
      config != null && !isAgentsEndpoint(name) && isParamEndpoint(name, config.type ?? ''),
  );
}

function useQueryCacheValue<T>(read: () => T): T {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe(notifyManager.batchCalls(onChange)),
    [queryClient],
  );
  return useSyncExternalStore(subscribe, read, read);
}

function isRoleInitialPending(
  queryClient: QueryClient,
  auth: TAuthContext | undefined,
  roleName: string = auth?.user?.role ?? '',
): boolean {
  if (auth?.roles == null || !auth.isAuthenticated) {
    return false;
  }
  if (!roleName || auth.roles[roleName] != null) {
    return false;
  }
  const roleQuery = findQuery(queryClient, [QueryKeys.roles, roleName]);
  return (
    isQueryInitialPending(queryClient, [QueryKeys.roles, roleName], true) ||
    (roleQuery?.state.status === 'success' && roleQuery.state.data != null)
  );
}

/**
 * Whether the chat route can still give this chat an endpoint. It waits for the startup config,
 * the default role and the user's own role, so once one of them failed to load no endpoint comes.
 */
function canStartChat(
  queryClient: QueryClient,
  auth: TAuthContext,
  startupConfig: TStartupConfig | undefined,
): boolean {
  const names = [SystemRoles.USER, auth.user?.role].filter((name): name is string => !!name);
  return (
    startupConfig != null &&
    names.every(
      (name) => auth.roles?.[name] != null || isRoleInitialPending(queryClient, auth, name),
    )
  );
}

/**
 * Observes whether the authenticated user's role query is still settling for the
 * first time without initiating a fetch. Fails open immediately on errors.
 */
export function useRoleInitialPending(): boolean {
  const queryClient = useQueryClient();
  const auth = useContext(AuthContext);
  return useQueryCacheValue(() => isRoleInitialPending(queryClient, auth));
}

/**
 * Tracks when the desktop sidebar rail's capability-gated items have settled so
 * `ExpandedPanel` can commit them without moving established actions vertically.
 * Reads existing query cache entries passively, never starting extra requests, and
 * fails open on query errors so a failed API never leaves navigation hidden.
 */
export function useRailReadiness({
  workspace,
  isInsightsRoute,
  hasAgentsLink = true,
  hasParametersLink = true,
  hasMcpLink = true,
}: {
  workspace: boolean;
  isInsightsRoute: boolean;
  hasAgentsLink?: boolean;
  hasParametersLink?: boolean;
  hasMcpLink?: boolean;
}): RailReadiness {
  const queryClient = useQueryClient();
  const auth = useContext(AuthContext);
  const location = useLocation();
  const endpoint = useRecoilValue(store.conversationEndpointByIndex(0)) ?? undefined;
  const sessionKey = `${auth?.user?.id ?? ''}:${auth?.user?.role ?? ''}`;
  const mcpReleasedRef = useRef<{ session: string; released: boolean }>({
    session: sessionKey,
    released: false,
  });
  if (mcpReleasedRef.current.session !== sessionKey) {
    mcpReleasedRef.current = { session: sessionKey, released: false };
  }

  const mask = useQueryCacheValue(() => {
    /** Standalone harnesses without `AuthContextProvider` pass static links and no `roles` map. */
    if (auth?.roles == null) {
      return CORE_READY_BIT | PARAMETERS_READY_BIT | MCP_READY_BIT;
    }

    const roleName = auth.user?.role ?? '';
    const role = roleName ? auth.roles[roleName] : undefined;
    const rolePending = isRoleInitialPending(queryClient, auth);
    const configKey = startupConfigKey(Boolean(auth.user));
    const startupPending = isQueryInitialPending(queryClient, configKey, true);
    const endpointsQuery = findQuery<TEndpointsConfig>(queryClient, [QueryKeys.endpoints]);
    const endpointsPending = isQueryInitialPending(queryClient, [QueryKeys.endpoints], true);
    const endpointsConfig = endpointsQuery?.state.data;
    const agentsPermissions = role?.permissions?.[PermissionTypes.AGENTS];
    const expectsAgentsLink = Boolean(
      endpointsQuery != null &&
        endpointsQuery.getObserversCount() > 0 &&
        endpointsQuery.state.status === 'success' &&
        endpointsConfig?.[EModelEndpoint.agents] &&
        endpointsConfig[EModelEndpoint.agents].disableBuilder !== true &&
        agentsPermissions?.[Permissions.USE] === true &&
        (agentsPermissions?.[Permissions.CREATE] === true || workspace),
    );
    const coreReady =
      !rolePending && !startupPending && !endpointsPending && (!expectsAgentsLink || hasAgentsLink);

    if (!coreReady) {
      return 0;
    }

    const startupConfig = findQuery<TStartupConfig>(queryClient, configKey)?.state.data;

    let parametersReady = true;
    const interfaceConfig = startupConfig?.interface ?? defaultInterface;
    const paramsEnabled = !workspace && interfaceConfig.parameters === true;

    if (paramsEnabled && hasParamEndpoint(endpointsConfig)) {
      if (endpoint != null) {
        const endpointConfig = endpointsConfig?.[endpoint];
        const isEligibleParamEndpoint =
          !isAgentsEndpoint(endpoint) && isParamEndpoint(endpoint, endpointConfig?.type ?? '');
        const userProvidesKey = Boolean(endpointConfig?.userProvide);
        if (isEligibleParamEndpoint) {
          if (userProvidesKey) {
            const keyQuery = findQuery<{ expiresAt?: string }>(queryClient, [
              QueryKeys.name,
              endpoint,
            ]);
            const keyReadyInCache = Boolean(
              keyQuery != null &&
                keyQuery.getObserversCount() > 0 &&
                keyQuery.state.status === 'success' &&
                keyQuery.state.data?.expiresAt,
            );
            if (
              isQueryInitialPending(queryClient, [QueryKeys.name, endpoint], true) ||
              (keyReadyInCache && !hasParametersLink)
            ) {
              parametersReady = false;
            }
          } else if (
            endpointsQuery != null &&
            endpointsQuery.getObserversCount() > 0 &&
            !hasParametersLink
          ) {
            parametersReady = false;
          }
        }
      } else if (canStartChat(queryClient, auth, startupConfig)) {
        const chatMatch = CHAT_ROUTE.exec(location.pathname);
        if (chatMatch != null) {
          const convoId = chatMatch[1];
          const convoQuery =
            convoId !== Constants.NEW_CONVO
              ? findQuery(queryClient, [QueryKeys.conversation, convoId])
              : undefined;
          const convoSettledWithoutEndpoint =
            convoId !== Constants.NEW_CONVO &&
            (convoQuery?.state.status === 'error' ||
              (convoQuery?.state.fetchFailureCount ?? 0) > 0 ||
              (convoQuery?.state.status === 'success' && convoQuery.state.data == null));
          if (!convoSettledWithoutEndpoint) {
            parametersReady = false;
          }
        } else if (role != null && PANEL_CHAT_REDIRECT.test(location.pathname)) {
          parametersReady = false;
        }
      }
    }

    let mcpReady = true;
    const mcpPermissions = role?.permissions?.[PermissionTypes.MCP_SERVERS];
    const needsMcpDiscovery =
      mcpPermissions?.[Permissions.USE] === true && mcpPermissions?.[Permissions.CREATE] !== true;
    if (needsMcpDiscovery && !isInsightsRoute && !mcpReleasedRef.current.released) {
      const mcpQuery = findQuery<Record<string, unknown>>(queryClient, [QueryKeys.mcpServers]);
      /** Keep Insights held across both catalog warmup (query created while disabled)
       *  and the initial fetch so deferred discovery never renders Insights and retracts it. */
      const mcpDiscoveryPending =
        mcpQuery != null &&
        mcpQuery.state.status === 'loading' &&
        mcpQuery.state.dataUpdatedAt === 0 &&
        mcpQuery.state.errorUpdatedAt === 0 &&
        mcpQuery.state.fetchFailureCount === 0;
      const mcpServers = mcpQuery?.state.data;
      const mcpReadyInCache = Boolean(
        mcpQuery != null &&
          mcpQuery.getObserversCount() > 0 &&
          mcpQuery.state.status === 'success' &&
          mcpServers != null &&
          typeof mcpServers === 'object' &&
          Object.keys(mcpServers).length > 0,
      );
      if (mcpDiscoveryPending || (mcpReadyInCache && !hasMcpLink)) {
        mcpReady = false;
      }
    }

    return (
      CORE_READY_BIT | (parametersReady ? PARAMETERS_READY_BIT : 0) | (mcpReady ? MCP_READY_BIT : 0)
    );
  });

  const coreReady = (mask & CORE_READY_BIT) !== 0;
  const parametersReady = (mask & PARAMETERS_READY_BIT) !== 0;
  const mcpReady = (mask & MCP_READY_BIT) !== 0;
  useEffect(() => {
    if (coreReady && parametersReady && mcpReady) {
      mcpReleasedRef.current = { session: sessionKey, released: true };
    }
  }, [coreReady, parametersReady, mcpReady, sessionKey]);

  return {
    coreReady,
    parametersReady,
    mcpReady,
  };
}

/**
 * Resolves desktop search availability directly from Recoil and the shared
 * `[QueryKeys.searchEnabled]` cache entry so `ConversationsSection` does not
 * paint the scroll pane at `y=0` and jump `+36px` once `/api/search/enable`
 * arrives, nor collapse an empty spacer when search is disabled or errors.
 */
export function useSearchEnabledStatus(): SearchEnabledStatus {
  const queryClient = useQueryClient();
  const search = useRecoilValue(store.search);

  return useQueryCacheValue<SearchEnabledStatus>(() => {
    if (search.enabled === true) {
      return 'enabled';
    }
    if (search.enabled === false) {
      return 'disabled';
    }
    const query = findQuery<boolean>(queryClient, [QueryKeys.searchEnabled]);
    if (query == null) {
      return 'disabled';
    }
    if (query.state.status === 'success') {
      return query.state.data === true ? 'enabled' : 'disabled';
    }
    if (query.state.status === 'error') {
      return 'disabled';
    }
    return isQueryInitialPending(queryClient, [QueryKeys.searchEnabled], true)
      ? 'pending'
      : 'disabled';
  });
}
