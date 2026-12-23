import { useCallback, useState, useMemo, useRef, useEffect } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { useAtom, useStore } from 'jotai';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import {
  Constants,
  dataService,
  QueryKeys,
  MCPOptions,
  Permissions,
  ResourceType,
  PermissionTypes,
} from 'librechat-data-provider';
import {
  useCancelMCPOAuthMutation,
  useUpdateUserPluginsMutation,
  useReinitializeMCPServerMutation,
  useGetAllEffectivePermissionsQuery,
} from 'librechat-data-provider/react-query';
import type {
  TPlugin,
  MCPServersResponse,
  MCPAuthValuesResponse,
  MCPConnectionStatusResponse,
  MCPOAuthStatusResponse,
  SupportContact,
  MCPServerOwnerContact,
} from 'librechat-data-provider';
import type { MCPServerInitState, MCPConnectResult, MCPFailure } from '~/store/mcp';
import type { MCPConnectionView } from './connection';
import type { ConfigFieldDetail } from '~/common';
import {
  getMCPOAuthTimeout,
  getMCPOAuthPollingOutcome,
  isMCPReadyAfterOAuth,
  shouldFailMCPOAuthFallback,
  isTerminalMCPOAuthPollingError,
  shouldUseMCPConnectionStatus,
  applyPendingOAuthState,
  applyMCPDiscoveryAuthorizationState,
} from './polling';
import {
  useLocalize,
  useHasAccess,
  useMCPSelect,
  useCatalogReady,
  useAuthContext,
  useMCPConnectionStatus,
} from '~/hooks';
import {
  getServerInitState,
  mcpDialogServerAtom,
  mcpConnectResultsAtom,
  mcpServerInitStatesAtom,
} from '~/store/mcp';
import { getMCPConnectionView, getMCPConnectKey, reconcileMCPConnectResult } from './connection';
import { useGetStartupConfig, useMCPServersQuery, useMCPToolsQuery } from '~/data-provider';
import { getMCPReinitializeErrorMessage, getMCPFailure } from './errors';
import { compareMCPServerNames } from '~/components/MCP/mcpServerUtils';
import { openInNewTab } from '~/utils';

export interface MCPServerDefinition {
  serverName: string;
  config: MCPOptions;
  dbId?: string; // MongoDB ObjectId for database servers (used for permissions)
  effectivePermissions: number; // Permission bits (VIEW=1, EDIT=2, DELETE=4, SHARE=8)
  consumeOnly?: boolean;
  support_contact?: SupportContact;
  owner_contact?: MCPServerOwnerContact;
  /** True when chat request fields are required before the server can connect. */
  requestScoped?: boolean;
}

// Poll intervals are kept local since they're timer references that can't be serialized
// The init states (isInitializing, isCancellable, etc.) are stored in the global Jotai atom
type PollIntervals = Record<string, NodeJS.Timeout | null>;

export function selectInitializedMCPServer(
  valuesRef: { current: string[] },
  setValues: (values: string[]) => void,
  serverName: string,
) {
  const currentValues = valuesRef.current ?? [];
  if (currentValues.includes(serverName)) {
    return;
  }
  const nextValues = [...currentValues, serverName];
  valuesRef.current = nextValues;
  setValues(nextValues);
}

export function useMCPServerManager({
  conversationId,
  storageContextKey,
  specName,
  ownsChatSelection = false,
  observeToolAuthorization = false,
}: {
  conversationId?: string | null;
  storageContextKey?: string;
  specName?: string | null;
  /**
   * Opt in to managing the chat MCP selection. Most callers mount this hook for
   * the catalog, the server actions, or the status icons and never read the
   * selection, so it defaults off: every instance keyed to a conversation shares
   * one selection, and only the one rendering the picker knows the spec context
   * needed to prune it correctly.
   */
  ownsChatSelection?: boolean;
  /** Allows hosts that suppress MCP catalog work (such as ephemeral agents) to reuse the manager. */
  observeToolAuthorization?: boolean;
} = {}) {
  const localize = useLocalize();
  const sessionStore = useStore();
  const { user } = useAuthContext();
  const ownerKey = JSON.stringify([user?.id, user?.tenantId]);
  const [connectResults, setConnectResults] = useAtom(mcpConnectResultsAtom);
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  /** Retained for `interface.mcpServers.placeholder` used by `placeholderText` below */
  const { data: startupConfig } = useGetStartupConfig();
  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  /** MCP catalogs are background-warmed: the server list powers nav-link
   * visibility and the chat-menu select, none of which gate first paint. */
  const mcpServersReady = useCatalogReady('mcpServers');
  const mcpEnabled = canUseMcp && mcpServersReady;

  const { data: loadedServers, isLoading } = useMCPServersQuery({ enabled: mcpEnabled });
  const mcpToolsReady = useCatalogReady('mcpTools');
  const { data: discoveredMCPTools } = useMCPToolsQuery({
    enabled:
      observeToolAuthorization &&
      mcpEnabled &&
      mcpToolsReady &&
      Object.keys(loadedServers ?? {}).length > 0,
  });

  const contextRef = useRef({ servers: loadedServers, owner: ownerKey });
  contextRef.current = { servers: loadedServers, owner: ownerKey };
  /** For copy only: the key stays the identifier in requests, storage and logs. */
  const titleOf = useCallback(
    (serverName: string) => contextRef.current.servers?.[serverName]?.title?.trim() || serverName,
    [],
  );

  // Fetch effective permissions for all MCP servers
  const { data: permissionsMap } = useGetAllEffectivePermissionsQuery(ResourceType.MCPSERVER, {
    enabled: mcpEnabled,
  });

  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [selectedToolForConfig, setSelectedToolForConfig] = useState<TPlugin | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const availableMCPServers: MCPServerDefinition[] = useMemo<MCPServerDefinition[]>(() => {
    const definitions: MCPServerDefinition[] = [];
    if (loadedServers) {
      for (const [serverName, metadata] of Object.entries(loadedServers)) {
        const { dbId, consumeOnly, requestScoped, support_contact, owner_contact, ...config } =
          metadata;

        // Get effective permissions from the permissions map using _id
        // Fall back to 1 (VIEW) for YAML-based servers without _id
        const effectivePermissions = dbId && permissionsMap?.[dbId] ? permissionsMap[dbId] : 1;

        definitions.push({
          serverName,
          dbId,
          effectivePermissions,
          consumeOnly,
          support_contact,
          owner_contact,
          requestScoped,
          config: { ...config, support_contact },
        });
      }
    }
    definitions.sort((a, b) =>
      compareMCPServerNames(
        a.config.title || a.serverName,
        a.serverName,
        b.config.title || b.serverName,
        b.serverName,
      ),
    );
    return definitions;
  }, [loadedServers, permissionsMap]);

  // Memoize filtered servers for useMCPSelect to prevent infinite loops
  const selectableServers = useMemo(
    () => availableMCPServers.filter((s) => s.config.chatMenu !== false && !s.consumeOnly),
    [availableMCPServers],
  );

  const { mcpValues, setMCPValues, isPinned, setIsPinned } = useMCPSelect({
    conversationId,
    storageContextKey,
    servers: selectableServers,
    allServers: availableMCPServers,
    specName,
    ownsChatSelection,
  });
  const mcpValuesRef = useRef(mcpValues);

  // fixes the issue where OAuth flows would deselect all the servers except the one that is being authenticated on success
  useEffect(() => {
    mcpValuesRef.current = mcpValues;
  }, [mcpValues]);

  // Check if specific permission bit is set
  const checkEffectivePermission = useCallback(
    (effectivePermissions: number, permissionBit: number): boolean => {
      return (effectivePermissions & permissionBit) !== 0;
    },
    [],
  );

  /* Destructured to the callables: react-query hands back a fresh result
     object every render, and the callbacks below that depended on the whole
     object were new identities each time, which is what kept this hook's
     return, and `BadgeRowProvider`'s context value with it, changing on every
     keystroke in the composer. */
  const { mutateAsync: reinitializeServer } = useReinitializeMCPServerMutation();
  const { mutate: cancelMCPOAuth } = useCancelMCPOAuthMutation();

  const { mutateAsync: updateUserPlugins } = useUpdateUserPluginsMutation();

  // Global atom for init states - shared across all useMCPServerManager instances
  // This enables canceling OAuth from both chat dropdown and settings panel
  const [serverInitStates, setServerInitStates] = useAtom(mcpServerInitStatesAtom);

  // Poll intervals are kept local (not serializable)
  const pollIntervalsRef = useRef<PollIntervals>({});

  const { connectionStatus: polledConnectionStatus, readStartedAt } = useMCPConnectionStatus({
    enabled: observeToolAuthorization && !isLoading && availableMCPServers.length > 0,
  });
  // Keep server observations intact for polling and legacy consumers.
  const connectionStatus = polledConnectionStatus;
  const connectionViews = useMemo(() => {
    const normalized = Object.fromEntries(
      Object.entries(polledConnectionStatus ?? {}).map(([name, status]) => [
        name,
        loadedServers?.[name]?.requestScoped ? { ...status, requestScoped: true } : status,
      ]),
    );
    const operations: Record<string, MCPConnectResult> = {};
    const generations: Record<string, string> = {};
    for (const [name, result] of Object.entries(connectResults)) {
      if (loadedServers && !loadedServers[name]) continue;
      const relevant = reconcileMCPConnectResult(
        result,
        normalized[name],
        loadedServers?.[name],
        ownerKey,
        readStartedAt,
      );
      if (!relevant) continue;
      operations[name] = relevant;
      if (relevant.authorizationGeneration) generations[name] = relevant.authorizationGeneration;
    }
    const readiness = applyPendingOAuthState(
      applyMCPDiscoveryAuthorizationState(normalized, discoveredMCPTools, generations),
      serverInitStates,
    );
    const names = new Set([
      ...Object.keys(loadedServers ?? {}),
      ...Object.keys(polledConnectionStatus ?? {}),
      ...Object.keys(connectResults),
    ]);
    const views: Record<string, MCPConnectionView> = {};
    for (const name of names) {
      const result = operations[name];
      const operation =
        result && readiness?.[name] !== normalized[name]
          ? reconcileMCPConnectResult(result, readiness?.[name], loadedServers?.[name], ownerKey)
          : result;
      views[name] = getMCPConnectionView(
        polledConnectionStatus?.[name],
        readiness?.[name],
        operation,
        {
          initializing: serverInitStates[name]?.isInitializing,
          configured: loadedServers ? loadedServers[name] != null : undefined,
          readStartedAt,
          requestScoped: loadedServers?.[name]?.requestScoped,
          hasCustomUserVars: Object.keys(loadedServers?.[name]?.customUserVars ?? {}).length > 0,
        },
      );
    }
    return views;
  }, [
    polledConnectionStatus,
    loadedServers,
    discoveredMCPTools,
    serverInitStates,
    connectResults,
    ownerKey,
    readStartedAt,
  ]);

  const updateServerInitState = useCallback(
    (serverName: string, updates: Partial<MCPServerInitState>) => {
      setServerInitStates((prev) => {
        const currentState = getServerInitState(prev, serverName);
        return {
          ...prev,
          [serverName]: { ...currentState, ...updates },
        };
      });
    },
    [setServerInitStates],
  );

  /** Read from the store, so two presses in one render and other instances see the same entry. */
  const readServer = useCallback(
    (serverName: string) =>
      getServerInitState(sessionStore.get(mcpServerInitStatesAtom), serverName),
    [sessionStore],
  );

  /** An open dialog shows its server's outcomes, so only the others need a toast. */
  const notify = useCallback(
    (serverName: string, message: string, status: 'success' | 'warning' | 'error') => {
      if (sessionStore.get(mcpDialogServerAtom) !== serverName) {
        showToast({ message, status });
      }
    },
    [sessionStore, showToast],
  );

  const fail = useCallback(
    (serverName: string, failure: MCPFailure, message: string) => {
      updateServerInitState(serverName, { failure });
      notify(serverName, message, 'error');
    },
    [notify, updateServerInitState],
  );

  const refreshServers = useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries([QueryKeys.mcpServers]),
        queryClient.invalidateQueries([QueryKeys.mcpTools]),
        queryClient.invalidateQueries([QueryKeys.mcpAuthValues]),
        queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]),
      ]),
    [queryClient],
  );

  useEffect(() => {
    for (const [name, result] of Object.entries(connectResults)) {
      if (
        result.configKey === getMCPConnectKey(loadedServers?.[name], ownerKey) &&
        (result.state === 'connecting' || connectionViews[name]?.operation)
      ) {
        continue;
      }
      setConnectResults((previous) => {
        if (previous[name]?.id !== result.id) return previous;
        const next = { ...previous };
        delete next[name];
        return next;
      });
      updateServerInitState(name, {
        isInitializing: false,
        oauthUrl: null,
        oauthStartTime: null,
        isCancellable: false,
      });
    }
  }, [
    loadedServers,
    ownerKey,
    connectResults,
    setConnectResults,
    updateServerInitState,
    connectionViews,
    polledConnectionStatus,
    readStartedAt,
  ]);

  const cleanupServerState = useCallback(
    (serverName: string) => {
      // Clear local poll interval
      const pollInterval = pollIntervalsRef.current[serverName];
      if (pollInterval) {
        clearTimeout(pollInterval);
        pollIntervalsRef.current[serverName] = null;
      }
      setConnectResults((previous) => {
        if (previous[serverName]?.state !== 'connecting') return previous;
        const next = { ...previous };
        delete next[serverName];
        return next;
      });
      // Reset global init state
      updateServerInitState(serverName, {
        isInitializing: false,
        oauthUrl: null,
        oauthStartTime: null,
        isCancellable: false,
      });
    },
    [updateServerInitState, setConnectResults],
  );

  const startServerPolling = useCallback(
    (serverName: string, flowId?: string, initialOAuthTimeout?: number, connectId?: string) => {
      const previous = pollIntervalsRef.current[serverName];
      if (previous) clearTimeout(previous);
      pollIntervalsRef.current[serverName] = null;
      let pollAttempts = 0;
      let timeoutId: NodeJS.Timeout | null = null;
      const releaseLocalPoll = () => {
        if (timeoutId) clearTimeout(timeoutId);
        if (pollIntervalsRef.current[serverName] === timeoutId) {
          pollIntervalsRef.current[serverName] = null;
        }
        timeoutId = null;
      };
      const isCurrent = () => {
        const current =
          connectId == null ||
          sessionStore.get(mcpConnectResultsAtom)[serverName]?.id === connectId;
        if (!current) releaseLocalPoll();
        return current;
      };
      const pollingStartedAt = Date.now();

      /** OAuth can take several minutes if the user steps away from the consent screen.
       * Poll for the full server-side handling window (MCP_OAUTH_HANDLING_TIMEOUT
       * default = 10 minutes) with gradual backoff, so the button stays usable as long
       * as the server will accept the callback.
       */
      const getPollInterval = (attempt: number): number => {
        if (attempt < 12) return 5000; // First minute: every 5s (12 polls)
        if (attempt < 22) return 6000; // Second minute: every 6s (10 polls)
        return 7500; // Thereafter: every 7.5s
      };

      /** Honor the server's configured MCP_OAUTH_HANDLING_TIMEOUT from the
       * reinitialize response. The connection-status cache remains a fallback for
       * rolling deployments where the backend does not yet return a flow ID. */
      const connectionData = queryClient.getQueryData<MCPConnectionStatusResponse>([
        QueryKeys.mcpConnectionStatus,
      ]);
      let oauthTimeoutMs = getMCPOAuthTimeout(initialOAuthTimeout, connectionData?.oauthTimeout);
      // Backstop only; the elapsed-time guard governs. Sized above the worst-case poll count.
      let maxAttempts = Math.ceil(oauthTimeoutMs / 5000) + 5;
      const stopForOAuthTimeout = (elapsedTime: number) => {
        if (!isCurrent()) return;
        console.warn(
          `[MCP Manager] OAuth timeout for ${serverName} after ${(elapsedTime / 1000).toFixed(0)}s (attempt ${pollAttempts})`,
        );
        fail(
          serverName,
          'timeout',
          localize('com_ui_mcp_oauth_timeout', { 0: titleOf(serverName) }),
        );
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        cleanupServerState(serverName);
      };

      const pollOnce = async () => {
        if (!isCurrent()) return;
        try {
          pollAttempts++;
          const elapsedTime = Date.now() - pollingStartedAt;

          let flowStatus: MCPOAuthStatusResponse | null = null;
          let terminalFlowError = false;
          if (flowId) {
            try {
              flowStatus = await dataService.getMCPOAuthStatus(flowId);
            } catch (error) {
              if (!isTerminalMCPOAuthPollingError(error)) {
                throw error;
              }
              terminalFlowError = true;
            }
          }
          if (!isCurrent()) return;
          const flowOutcome = flowStatus ? getMCPOAuthPollingOutcome(flowStatus) : null;
          const canUseConnectionStatus = shouldUseMCPConnectionStatus(flowId, terminalFlowError);
          let isReady = false;
          if (flowOutcome === 'completed') {
            /** Flow completion is durable credential readiness, not proof that tool discovery
             * finished on this pod. Reinitialize once more through the normal API so the
             * selected server and its tools are usable before the UI reports success. */
            const readiness = await reinitializeServer(serverName);
            if (!isCurrent()) return;
            if (!isMCPReadyAfterOAuth(readiness)) {
              fail(
                serverName,
                getMCPFailure(readiness.failureReason),
                getMCPReinitializeErrorMessage(readiness, localize, titleOf(serverName)),
              );
              if (timeoutId) {
                clearTimeout(timeoutId);
              }
              cleanupServerState(serverName);
              return;
            }
            isReady = true;
          }
          if (canUseConnectionStatus) {
            // The flow record may have expired or been denied on another pod. Re-read
            // durable connection state before deciding whether the UI can finish.
            await queryClient.refetchQueries([QueryKeys.mcpConnectionStatus]);
          }

          if (!isCurrent()) return;
          const freshConnectionData = queryClient.getQueryData<MCPConnectionStatusResponse>([
            QueryKeys.mcpConnectionStatus,
          ]);
          // Pick up the configured timeout when the attempt response had no deadline.
          // A reused flow's remaining lifetime must stay authoritative over this global value.
          if (typeof freshConnectionData?.oauthTimeout === 'number') {
            oauthTimeoutMs = getMCPOAuthTimeout(
              initialOAuthTimeout,
              freshConnectionData.oauthTimeout,
              oauthTimeoutMs,
            );
            maxAttempts = Math.ceil(oauthTimeoutMs / 5000) + 5;
          }
          const freshConnectionStatus = freshConnectionData?.connectionStatus || {};

          const serverStatus = freshConnectionStatus[serverName];
          if (canUseConnectionStatus) {
            isReady =
              serverStatus?.authorizationState === 'authorized' ||
              serverStatus?.connectionState === 'connected';
          }

          if (isReady) {
            if (timeoutId) {
              clearTimeout(timeoutId);
            }

            /** Dialogs that only sign in close now, so the result is said outside them too. */
            showToast({
              message: localize('com_ui_mcp_authenticated_success', { 0: titleOf(serverName) }),
              status: 'success',
            });

            selectInitializedMCPServer(mcpValuesRef, setMCPValues, serverName);

            await refreshServers();

            // This delay is to ensure UI has updated with new connection status before cleanup
            // Otherwise servers will show as disconnected for a second after OAuth flow completes
            setTimeout(() => {
              if (isCurrent()) cleanupServerState(serverName);
            }, 1000);
            return;
          }

          if (shouldFailMCPOAuthFallback(terminalFlowError, serverStatus)) {
            fail(serverName, 'connect', localize('com_ui_mcp_error_connect'));
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            cleanupServerState(serverName);
            return;
          }

          if (flowOutcome === 'failed') {
            fail(serverName, 'connect', localize('com_ui_mcp_error_connect'));
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            cleanupServerState(serverName);
            return;
          }

          /** Make one final shared-state read before declaring a short reused attempt timed out. */
          if (pollAttempts > maxAttempts || elapsedTime > oauthTimeoutMs) {
            stopForOAuthTimeout(elapsedTime);
            return;
          }

          if (
            !terminalFlowError &&
            canUseConnectionStatus &&
            (serverStatus?.authorizationState === 'error' ||
              serverStatus?.connectionState === 'error')
          ) {
            fail(serverName, 'connect', localize('com_ui_mcp_error_connect'));
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            cleanupServerState(serverName);
            return;
          }

          // Schedule next poll with smart intervals based on OAuth timing
          const nextInterval = getPollInterval(pollAttempts);

          // Log progress periodically
          if (pollAttempts % 5 === 0 || pollAttempts <= 2) {
            console.debug(
              `[MCP Manager] Polling ${serverName} attempt ${pollAttempts}/${maxAttempts}, next in ${nextInterval / 1000}s`,
            );
          }

          timeoutId = setTimeout(pollOnce, nextInterval);
          pollIntervalsRef.current[serverName] = timeoutId;
        } catch (error) {
          if (!isCurrent()) return;
          console.warn(`[MCP Manager] Transient error polling server ${serverName}:`, error);
          const elapsedTime = Date.now() - pollingStartedAt;
          if (pollAttempts > maxAttempts || elapsedTime > oauthTimeoutMs) {
            stopForOAuthTimeout(elapsedTime);
            return;
          }
          const nextInterval = getPollInterval(pollAttempts);
          timeoutId = setTimeout(pollOnce, nextInterval);
          pollIntervalsRef.current[serverName] = timeoutId;
        }
      };

      // Start the first poll
      timeoutId = setTimeout(pollOnce, getPollInterval(0));
      pollIntervalsRef.current[serverName] = timeoutId;
    },
    [
      fail,
      showToast,
      queryClient,
      localize,
      setMCPValues,
      refreshServers,
      cleanupServerState,
      reinitializeServer,
      sessionStore,
      titleOf,
    ],
  );

  const initializeServer = useCallback(
    async (serverName: string, autoOpenOAuth: boolean = true) => {
      /** A save connects on its own once the values are stored, and a removal has to finish. */
      const { attempt, removing } = readServer(serverName);
      if (attempt != null || removing != null) return;
      const id = uuidv4();
      const initialServer = contextRef.current.servers?.[serverName];
      const configKey = getMCPConnectKey(initialServer, contextRef.current.owner);
      const isCurrent = () =>
        sessionStore.get(mcpConnectResultsAtom)[serverName]?.id === id &&
        getMCPConnectKey(contextRef.current.servers?.[serverName], contextRef.current.owner) ===
          configKey;
      setConnectResults((previous) => ({
        ...previous,
        [serverName]: {
          id,
          configKey,
          configurationUpdatedAt: initialServer?.updatedAt,
          state: 'connecting',
        },
      }));
      const settle = async (
        state: 'connected' | 'error',
        authorizationGeneration?: string,
        configurationUpdatedAt = initialServer?.updatedAt,
      ) => {
        await queryClient.cancelQueries([QueryKeys.mcpConnectionStatus]);
        if (!isCurrent()) return;
        setConnectResults((previous) => ({
          ...previous,
          [serverName]: {
            id,
            configKey,
            state,
            authorizationGeneration,
            requestedConfigurationUpdatedAt: initialServer?.updatedAt,
            configurationUpdatedAt,
            settledAt: performance.now(),
          },
        }));
      };
      /** connectionDeferred is reset up front so a stale value from a previous
       * attempt can never be mistaken for this attempt's outcome. */
      updateServerInitState(serverName, {
        failure: null,
        isInitializing: true,
        connectionDeferred: false,
      });
      try {
        const response = await reinitializeServer(serverName);
        if (!isCurrent()) return response;
        const currentRevision = contextRef.current.servers?.[serverName]?.updatedAt;
        const usedRevision = response.configurationUpdatedAt ?? initialServer?.updatedAt;
        if (
          currentRevision != null &&
          currentRevision !== initialServer?.updatedAt &&
          currentRevision !== usedRevision
        ) {
          cleanupServerState(serverName);
          return response;
        }
        /** Record whether this attempt deferred to a chat turn (request-scoped
         * server) so consumers that didn't await this call (e.g. the agent
         * builder behind the customUserVars config dialog) can react to it. */
        updateServerInitState(serverName, {
          connectionDeferred: Boolean(response.connectionDeferred),
        });
        if (!response.success || (response.oauthRequired && !response.oauthUrl)) {
          await settle('error', response.authorizationGeneration, response.configurationUpdatedAt);
          if (!isCurrent()) return response;
          fail(
            serverName,
            getMCPFailure(response.failureReason),
            getMCPReinitializeErrorMessage(response, localize, titleOf(serverName)),
          );
          cleanupServerState(serverName);
          return response;
        }

        if (response.oauthRequired && response.oauthUrl) {
          updateServerInitState(serverName, {
            oauthUrl: response.oauthUrl,
            oauthStartTime: Date.now(),
            isCancellable: true,
            isInitializing: true,
          });

          if (autoOpenOAuth) {
            openInNewTab(response.oauthUrl);
          }

          startServerPolling(serverName, response.flowId, response.oauthTimeout, id);
        } else {
          if (response.connectionDeferred) {
            setConnectResults((previous) => {
              const next = { ...previous };
              delete next[serverName];
              return next;
            });
          } else {
            await settle(
              'connected',
              response.authorizationGeneration,
              response.configurationUpdatedAt,
            );
            if (!isCurrent()) return response;
          }
          cleanupServerState(serverName);
          void refreshServers().catch((error) => {
            console.error(`[MCP Manager] Failed to refresh queries for ${serverName}:`, error);
          });

          notify(
            serverName,
            localize('com_ui_mcp_connected_success', { 0: titleOf(serverName) }),
            'success',
          );

          selectInitializedMCPServer(mcpValuesRef, setMCPValues, serverName);
        }
        return response;
      } catch (error) {
        if (!isCurrent()) return;
        await settle('error');
        if (!isCurrent()) return;
        console.error(`[MCP Manager] Failed to initialize ${serverName}:`, error);
        fail(serverName, 'connect', localize('com_ui_mcp_error_connect'));
        cleanupServerState(serverName);
      }
    },
    [
      fail,
      notify,
      readServer,
      updateServerInitState,
      sessionStore,
      setConnectResults,
      reinitializeServer,
      refreshServers,
      startServerPolling,
      queryClient,
      localize,
      cleanupServerState,
      setMCPValues,
      titleOf,
    ],
  );

  const cancelOAuthFlow = useCallback(
    (serverName: string) => {
      const cancelledId = sessionStore.get(mcpConnectResultsAtom)[serverName]?.id;
      const isCurrent = () =>
        sessionStore.get(mcpConnectResultsAtom)[serverName]?.id === cancelledId;
      cancelMCPOAuth(serverName, {
        onSuccess: () => {
          if (!isCurrent()) return;
          cleanupServerState(serverName);
          void refreshServers();
          notify(
            serverName,
            localize('com_ui_mcp_oauth_cancelled', { 0: titleOf(serverName) }),
            'warning',
          );
        },
        onError: (error) => {
          if (!isCurrent()) return;
          console.error(`[MCP Manager] Failed to cancel OAuth for ${serverName}:`, error);
          fail(serverName, 'connect', localize('com_ui_mcp_error_connect'));
        },
      });
    },
    [
      fail,
      notify,
      refreshServers,
      cleanupServerState,
      localize,
      cancelMCPOAuth,
      sessionStore,
      titleOf,
    ],
  );

  const isInitializing = useCallback(
    (serverName: string) => {
      return getServerInitState(serverInitStates, serverName).isInitializing;
    },
    [serverInitStates],
  );

  const isCancellable = useCallback(
    (serverName: string) => {
      return getServerInitState(serverInitStates, serverName).isCancellable;
    },
    [serverInitStates],
  );

  const isConnectionDeferred = useCallback(
    (serverName: string) => {
      return getServerInitState(serverInitStates, serverName).connectionDeferred;
    },
    [serverInitStates],
  );

  /** Clear a recorded deferred outcome without starting a new attempt: used
   * before routing into the customUserVars config dialog so a stale flag from
   * an earlier attempt can't trigger consumers while the dialog is open. */
  const resetConnectionDeferred = useCallback(
    (serverName: string) => {
      updateServerInitState(serverName, { connectionDeferred: false });
    },
    [updateServerInitState],
  );

  const getOAuthUrl = useCallback(
    (serverName: string) => {
      return getServerInitState(serverInitStates, serverName).oauthUrl;
    },
    [serverInitStates],
  );

  const placeholderText = useMemo(
    () => startupConfig?.interface?.mcpServers?.placeholder || localize('com_ui_mcp_servers'),
    [startupConfig?.interface?.mcpServers?.placeholder, localize],
  );

  const toggleServerSelection = useCallback(
    (serverName: string) => {
      if (isInitializing(serverName)) {
        return;
      }

      const currentValues = mcpValues ?? [];
      const isCurrentlySelected = currentValues.includes(serverName);

      if (isCurrentlySelected) {
        const filteredValues = currentValues.filter((name) => name !== serverName);
        setMCPValues(filteredValues);
      } else {
        setMCPValues([...currentValues, serverName]);
      }
    },
    [mcpValues, setMCPValues, isInitializing],
  );

  const forgetConnectResult = useCallback(
    (serverName: string) => {
      cleanupServerState(serverName);
      updateServerInitState(serverName, { failure: null, attempt: null });
      setConnectResults((previous) => {
        const next = { ...previous };
        delete next[serverName];
        return next;
      });
    },
    [setConnectResults, cleanupServerState, updateServerInitState],
  );

  /** Writes what a mutation stored over the saved values, once no older read can replace it. */
  const writeSaved = useCallback(
    async (
      serverName: string,
      isCurrent: () => boolean,
      update: (saved: MCPAuthValuesResponse) => MCPAuthValuesResponse,
    ) => {
      const key = [QueryKeys.mcpAuthValues, serverName];
      await queryClient.cancelQueries(key);
      if (isCurrent()) {
        queryClient.setQueryData<MCPAuthValuesResponse>(key, (saved) => saved && update(saved));
      }
      void refreshServers();
    },
    [queryClient, refreshServers],
  );

  /**
   * Stores the changed values, then connects. `auth` holds only the changes: a string replaces
   * the saved value, `null` removes it, and nothing to change means nothing to save. A failed save
   * never connects. Does nothing while the server is already busy.
   */
  const connectServer = useCallback(
    async (serverName: string, auth: Record<string, string | null> = {}, onSaved?: () => void) => {
      const current = readServer(serverName);
      if (current.isInitializing || current.removing != null || current.attempt != null) return;
      if (Object.keys(auth).length > 0) {
        const attempt = uuidv4();
        const isCurrent = () => readServer(serverName).attempt === attempt;
        forgetConnectResult(serverName);
        updateServerInitState(serverName, {
          attempt,
          isInitializing: true,
          connectionDeferred: false,
        });
        try {
          await updateUserPlugins({
            pluginKey: `${Constants.mcp_prefix}${serverName}`,
            action: 'install',
            auth,
          });
        } catch (error) {
          console.error(`[MCP Manager] Failed to save values for ${serverName}:`, error);
          /** A batch can be stored in part, and any stored value ends the open connection. */
          void refreshServers();
          if (!isCurrent()) return;
          updateServerInitState(serverName, { attempt: null, isInitializing: false });
          fail(serverName, 'save', localize('com_ui_mcp_error_save'));
          return;
        }
        await writeSaved(serverName, isCurrent, (saved) => {
          const authValueFlags = { ...saved.authValueFlags };
          const authValues = { ...saved.authValues };
          const fields = contextRef.current.servers?.[serverName]?.customUserVars;
          for (const [name, value] of Object.entries(auth)) {
            authValueFlags[name] = value != null;
            delete authValues[name];
            if (value != null && fields?.[name]?.sensitive === false) authValues[name] = value;
          }
          return { ...saved, authValueFlags, authValues };
        });
        if (!isCurrent()) return;
        onSaved?.();
        updateServerInitState(serverName, { attempt: null });
      }
      return initializeServer(serverName, false);
    },
    [
      fail,
      localize,
      readServer,
      writeSaved,
      refreshServers,
      initializeServer,
      updateUserPlugins,
      forgetConnectResult,
      updateServerInitState,
    ],
  );

  /** Removes everything the user has stored for the server: its values and its sign-in. */
  const disconnectServer = useCallback(
    async (serverName: string, failure: 'disconnect' | 'remove' = 'disconnect') => {
      const { attempt, removing } = readServer(serverName);
      /** A save still on its way could be stored after the removal and bring the values back. */
      if (removing != null || attempt != null) return;
      const removal = uuidv4();
      const isCurrent = () => readServer(serverName).removing === removal;
      forgetConnectResult(serverName);
      updateServerInitState(serverName, { removing: removal });
      try {
        await updateUserPlugins({
          pluginKey: `${Constants.mcp_prefix}${serverName}`,
          action: 'uninstall',
          auth: {},
        });
      } catch (error) {
        console.error(`[MCP Manager] Failed to remove access to ${serverName}:`, error);
        void refreshServers();
        if (!isCurrent()) return;
        updateServerInitState(serverName, { removing: null });
        fail(
          serverName,
          failure,
          localize(
            failure === 'remove' ? 'com_ui_mcp_error_remove' : 'com_ui_mcp_error_disconnect',
          ),
        );
        return;
      }
      if (!isCurrent()) return;
      setMCPValues((mcpValuesRef.current ?? []).filter((name) => name !== serverName));
      await writeSaved(serverName, isCurrent, (saved) => ({
        ...saved,
        authValueFlags: {},
        authValues: {},
        signedIn: false,
      }));
      if (!isCurrent()) return;
      updateServerInitState(serverName, { removing: null });
      notify(
        serverName,
        localize('com_ui_mcp_disconnected_success', { 0: titleOf(serverName) }),
        'success',
      );
    },
    [
      fail,
      notify,
      titleOf,
      localize,
      readServer,
      writeSaved,
      setMCPValues,
      refreshServers,
      updateUserPlugins,
      forgetConnectResult,
      updateServerInitState,
    ],
  );

  const isRemoving = useCallback(
    (serverName: string) => getServerInitState(serverInitStates, serverName).removing != null,
    [serverInitStates],
  );

  const getFailure = useCallback(
    (serverName: string) => getServerInitState(serverInitStates, serverName).failure,
    [serverInitStates],
  );

  const clearFailure = useCallback(
    (serverName: string) => {
      updateServerInitState(serverName, { failure: null });
    },
    [updateServerInitState],
  );

  const handleDialogOpenChange = useCallback((open: boolean) => {
    setIsConfigModalOpen(open);

    if (!open && previousFocusRef.current) {
      setTimeout(() => {
        if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
          previousFocusRef.current.focus();
        }
        previousFocusRef.current = null;
      }, 0);
    }
  }, []);

  const getServerStatusIconProps = useCallback(
    (serverName: string) => {
      const mcpData = queryClient.getQueryData<MCPServersResponse | undefined>([
        QueryKeys.mcpTools,
      ]);
      const serverData = mcpData?.servers?.[serverName];
      const serverStatus = connectionStatus?.[serverName];
      const serverConfig = loadedServers?.[serverName];

      const handleConfigClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();

        previousFocusRef.current = document.activeElement as HTMLElement;

        /** Minimal TPlugin object for the config dialog */
        const configTool: TPlugin = {
          name: serverName,
          pluginKey: `${Constants.mcp_prefix}${serverName}`,
          authConfig:
            serverData?.authConfig ||
            (serverConfig?.customUserVars
              ? Object.entries(serverConfig.customUserVars).map(([key, config]) => ({
                  authField: key,
                  label: config.title,
                  description: config.description,
                  sensitive: config.sensitive,
                  optional: config.optional,
                }))
              : []),
          authenticated: serverData?.authenticated ?? false,
        };
        setSelectedToolForConfig(configTool);
        setIsConfigModalOpen(true);
      };

      const handleCancelClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();
        cancelOAuthFlow(serverName);
      };

      const hasCustomUserVars =
        serverConfig?.customUserVars && Object.keys(serverConfig.customUserVars).length > 0;
      const hasPendingOAuth =
        serverStatus?.requiresOAuth === true && serverStatus.connectionState === 'connecting';
      const canCancelOAuth = isCancellable(serverName) || hasPendingOAuth;

      return {
        serverName,
        serverStatus,
        view: connectionViews[serverName],
        tool: serverData
          ? ({
              name: serverName,
              pluginKey: `${Constants.mcp_prefix}${serverName}`,
              icon: serverData.icon,
              authenticated: serverData.authenticated,
            } as TPlugin)
          : undefined,
        onConfigClick: handleConfigClick,
        isInitializing: isInitializing(serverName) || hasPendingOAuth,
        canCancel: canCancelOAuth,
        onCancel: handleCancelClick,
        hasCustomUserVars,
      };
    },
    [
      queryClient,
      isCancellable,
      isInitializing,
      cancelOAuthFlow,
      connectionStatus,
      connectionViews,
      loadedServers,
    ],
  );

  const getConfigDialogProps = useCallback(() => {
    if (!selectedToolForConfig) return null;

    const fieldsSchema: Record<string, ConfigFieldDetail> = {};
    if (selectedToolForConfig?.authConfig) {
      selectedToolForConfig.authConfig.forEach((field) => {
        fieldsSchema[field.authField] = {
          title: field.label || field.authField,
          description: field.description,
          sensitive: field.sensitive,
          optional: field.optional,
        };
      });
    }

    const initialValues: Record<string, string> = {};
    if (selectedToolForConfig?.authConfig) {
      selectedToolForConfig.authConfig.forEach((field) => {
        initialValues[field.authField] = '';
      });
    }

    const { name } = selectedToolForConfig;
    return {
      serverName: name,
      serverStatus: connectionStatus?.[name],
      view: connectionViews[name],
      isOpen: isConfigModalOpen,
      onOpenChange: handleDialogOpenChange,
      fieldsSchema,
      initialValues,
      onSave: (auth: Record<string, string | null>) => void connectServer(name, auth),
      onRevoke: () => void disconnectServer(name),
      isSubmitting: isInitializing(name) || isRemoving(name),
    };
  }, [
    selectedToolForConfig,
    connectionStatus,
    connectionViews,
    isConfigModalOpen,
    handleDialogOpenChange,
    connectServer,
    disconnectServer,
    isInitializing,
    isRemoving,
  ]);

  /* Memoized because `BadgeRowProvider` carries this straight into its context
     value: a fresh object here changed that value on every keystroke in the
     composer, rebuilding the palette's whole server catalog per character. */
  return useMemo(
    () => ({
      availableMCPServers,
      /** MCP servers filtered for chat menu selection (chatMenu !== false && !consumeOnly) */
      selectableServers,
      availableMCPServersMap: loadedServers,
      isLoading,
      connectionStatus,
      connectionViews,
      initializeServer,
      cancelOAuthFlow,
      isInitializing,
      isCancellable,
      isConnectionDeferred,
      resetConnectionDeferred,
      getOAuthUrl,
      mcpValues,
      setMCPValues,

      isPinned,
      setIsPinned,
      placeholderText,
      toggleServerSelection,
      localize,

      connectServer,
      disconnectServer,
      isRemoving,
      getFailure,
      clearFailure,
      getServerStatusIconProps,
      getConfigDialogProps,
      checkEffectivePermission,
    }),
    [
      availableMCPServers,
      selectableServers,
      loadedServers,
      isLoading,
      connectionStatus,
      connectionViews,
      initializeServer,
      cancelOAuthFlow,
      isInitializing,
      isCancellable,
      isConnectionDeferred,
      resetConnectionDeferred,
      getOAuthUrl,
      mcpValues,
      setMCPValues,
      isPinned,
      setIsPinned,
      placeholderText,
      toggleServerSelection,
      localize,
      connectServer,
      disconnectServer,
      isRemoving,
      getFailure,
      clearFailure,
      getServerStatusIconProps,
      getConfigDialogProps,
      checkEffectivePermission,
    ],
  );
}
