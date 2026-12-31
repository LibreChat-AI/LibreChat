import React, { createContext, useContext, useState, useMemo, useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { useLocation } from 'react-router-dom';
import type { MCP, Action, TPlugin } from 'librechat-data-provider';
import type { AgentPanelContextType, MCPServerInfo } from '~/common';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import {
  useAvailableToolsQuery,
  useGetActionsQuery,
  useGetStartupConfig,
  useMCPToolsQuery,
} from '~/data-provider';
import { useMCPServerManager, useGetAgentsConfig, activateCatalog, useCatalogReady } from '~/hooks';
import { isMCPServerReadyForAgent } from '~/components/MCP/mcpServerUtils';
import { INSIGHTS_PATH, isPagePath } from '~/components/Workspace/paths';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';
import useRevealChat from '~/hooks/Nav/useRevealChat';
import useKnownTools from '~/hooks/MCP/useKnownTools';
import { getMCPOwner } from '~/hooks/MCP/connection';
import { useAuthContext } from '~/hooks/AuthContext';
import { isTransientError } from '~/utils/errors';
import { Panel } from '~/common';
import store from '~/store';

const AgentPanelContext = createContext<AgentPanelContextType | undefined>(undefined);

export function useAgentPanelContext() {
  const context = useContext(AgentPanelContext);
  if (context === undefined) {
    throw new Error('useAgentPanelContext must be used within an AgentPanelProvider');
  }
  return context;
}

/** Any part of the tool catalog that failed to load leaves it short: one failure for all of them. */
function joinCatalog(parts: (LoadFailure | null | undefined)[]): LoadFailure | null {
  const failures = parts.filter((failure): failure is LoadFailure => failure != null);
  if (failures.length === 0) {
    return null;
  }
  return {
    /* One refusal among them is enough to stop the automatic attempts, which repeat all. */
    error: (failures.find((failure) => !isTransientError(failure.error)) ?? failures[0]).error,
    isRetrying: failures.some((failure) => failure.isRetrying),
    stale: failures.every((failure) => failure.stale === true),
    retry: () => failures.forEach((failure) => failure.retry()),
  };
}

/** Houses relevant state for the Agent Form Panels (formerly 'commonProps') */
export function AgentPanelProvider({
  children,
  observeToolAuthorization = true,
  initialAgentId,
}: {
  children: React.ReactNode;
  observeToolAuthorization?: boolean;
  initialAgentId?: string;
}) {
  const location = useLocation();
  const revealChat = useRevealChat();
  /** The panel stays mounted while the sidebar is hidden (collapsed, mobile
   * drawer, or the insights route collapsing it), so only a visible form
   * releases the MCP catalogs ahead of the background warmup schedule */
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const workspace = useWorkspace();
  const panelVisible =
    workspace || (sidebarExpanded && !isPagePath(location.pathname, INSIGHTS_PATH));
  useEffect(() => {
    if (panelVisible) {
      activateCatalog('mcpServers');
      activateCatalog('mcpTools');
    }
  }, [panelVisible]);
  const observeVisibleToolAuthorization = panelVisible && observeToolAuthorization;
  const [mcp, setMcp] = useState<MCP | undefined>(undefined);
  const [mcps, setMcps] = useState<MCP[] | undefined>(undefined);
  const [action, setAction] = useState<Action | undefined>(undefined);
  const [activePanel, setActivePanel] = useState<Panel>(Panel.builder);
  const [agent_id, setCurrentAgentId] = useState<string | undefined>(initialAgentId);
  const {
    availableMCPServers,
    isLoading,
    availableMCPServersMap,
    connectionStatus,
    connectionViews,
    loadError: serversFailure,
    staleError: serversStale,
  } = useMCPServerManager({ observeToolAuthorization: observeVisibleToolAuthorization });
  const { data: startupConfig } = useGetStartupConfig();
  const actionsQuery = useGetActionsQuery({
    enabled: observeToolAuthorization,
  });
  const { data: actions } = actionsQuery;

  const toolsQuery = useAvailableToolsQuery();
  const { data: regularTools } = toolsQuery;

  /** The tools query keeps its own warmup gate: the servers list resolving
   * alone must not pull the heavier tools request ahead of its stagger. */
  const mcpToolsReady = useCatalogReady('mcpTools');
  useMCPRefresh({
    enabled:
      mcpToolsReady &&
      observeVisibleToolAuthorization &&
      !isLoading &&
      availableMCPServers.length > 0,
    tools: true,
  });
  const mcpToolsQuery = useMCPToolsQuery({
    enabled:
      mcpToolsReady &&
      observeVisibleToolAuthorization &&
      !isLoading &&
      availableMCPServers != null &&
      availableMCPServers.length > 0,
  });
  const { data: mcpData, isFetching: mcpToolsFetching } = mcpToolsQuery;
  /** Tools are still arriving when the query is in flight and nothing is cached
   * yet (e.g., right after a hard refresh). Lets the MCP dialog show a skeleton. */
  const mcpToolsLoading = mcpToolsFetching && mcpData == null;

  const missingTools = useLoadFailure(mcpToolsQuery);
  const staleTools = useStaleFailure(mcpToolsQuery);
  const mcpToolsFailure = missingTools ?? staleTools;

  const catalogFailure = joinCatalog([
    useLoadFailure(toolsQuery),
    useLoadFailure(actionsQuery),
    mcpToolsFailure,
    serversFailure,
    useStaleFailure(toolsQuery),
    useStaleFailure(actionsQuery),
    serversStale,
  ]);

  const { agentsConfig, endpointsConfig } = useGetAgentsConfig();
  const mcpServerNames = useMemo(
    () => availableMCPServers.map((s) => s.serverName),
    [availableMCPServers],
  );

  //TODO to refactor when tools come from tool box
  const mcpServersMap = useMemo(() => {
    const configuredServers = new Set(mcpServerNames);
    const serversMap = new Map<string, MCPServerInfo>();

    if (mcpData?.servers) {
      for (const [serverName, serverData] of Object.entries(mcpData.servers)) {
        // Get title and description from config with fallbacks
        const serverConfig = availableMCPServersMap?.[serverName];
        const serverStatus = connectionStatus?.[serverName];
        const displayName = serverConfig?.title || serverName;
        const displayDescription = serverConfig?.description?.trim() ?? '';

        const metadata = {
          name: displayName,
          pluginKey: serverName,
          description: displayDescription,
          icon: serverData.icon || '',
          authConfig: serverData.authConfig,
          authenticated: serverData.authenticated,
        } as TPlugin;

        const tools = serverData.tools.map((tool) => ({
          tool_id: tool.pluginKey,
          metadata: {
            ...tool,
            icon: serverData.icon,
            authConfig: serverData.authConfig,
            authenticated: serverData.authenticated,
          } as TPlugin,
        }));

        serversMap.set(serverName, {
          serverName,
          tools,
          isConfigured: configuredServers.has(serverName),
          isConnected: serverStatus?.connectionState === 'connected',
          isReadyForAgent: isMCPServerReadyForAgent(
            serverStatus,
            serverConfig?.requestScoped === true,
            Object.keys(serverConfig?.customUserVars ?? {}).length > 0,
            connectionViews?.[serverName],
          ),
          requestScoped: serverConfig?.requestScoped,
          metadata,
          dbId: serverConfig?.dbId,
          consumeOnly: serverConfig?.consumeOnly,
          support_contact: serverConfig?.support_contact,
          owner_contact: serverConfig?.owner_contact,
        });
      }
    }

    // Add configured servers that don't have tools yet
    for (const mcpServerName of mcpServerNames) {
      if (serversMap.has(mcpServerName)) {
        continue;
      }
      // Get title and description from config with fallbacks
      const serverConfig = availableMCPServersMap?.[mcpServerName];
      const serverStatus = connectionStatus?.[mcpServerName];
      const displayName = serverConfig?.title || mcpServerName;
      const displayDescription = serverConfig?.description?.trim() ?? '';

      const metadata = {
        icon: serverConfig?.iconPath || '',
        name: displayName,
        pluginKey: mcpServerName,
        description: displayDescription,
      } as TPlugin;

      serversMap.set(mcpServerName, {
        tools: [],
        metadata,
        isConfigured: true,
        serverName: mcpServerName,
        isConnected: serverStatus?.connectionState === 'connected',
        isReadyForAgent: isMCPServerReadyForAgent(
          serverStatus,
          serverConfig?.requestScoped === true,
          Object.keys(serverConfig?.customUserVars ?? {}).length > 0,
          connectionViews?.[mcpServerName],
        ),
        requestScoped: serverConfig?.requestScoped,
        dbId: serverConfig?.dbId,
        consumeOnly: serverConfig?.consumeOnly,
        support_contact: serverConfig?.support_contact,
        owner_contact: serverConfig?.owner_contact,
      });
    }

    return serversMap;
  }, [mcpData, mcpServerNames, connectionStatus, connectionViews, availableMCPServersMap]);

  const { user } = useAuthContext();
  const knownTools = useKnownTools(
    mcpServersMap,
    availableMCPServersMap,
    connectionStatus,
    getMCPOwner(user),
    mcpData,
    mcpToolsQuery.dataUpdatedAt,
    mcpData != null && !mcpToolsQuery.isFetchedAfterMount,
  );

  /** Opening or closing the sidebar renders this provider, and the form has nothing to draw for it. */
  const value = useMemo<AgentPanelContextType>(
    () => ({
      knownTools,
      revealChat,
      mcp,
      mcps,
      action,
      setMcp,
      actions,
      setMcps,
      agent_id,
      setAction,
      activePanel,
      regularTools,
      agentsConfig,
      startupConfig,
      mcpServersMap,
      mcpToolsLoading,
      mcpToolsFailure,
      refreshMCPTools: mcpToolsQuery.refetch,
      mcpToolsPending: mcpToolsFetching,
      catalogFailure,
      setActivePanel,
      endpointsConfig,
      setCurrentAgentId,
      availableMCPServers,
      availableMCPServersMap,
    }),
    [
      knownTools,
      revealChat,
      mcp,
      mcps,
      action,
      actions,
      agent_id,
      activePanel,
      regularTools,
      agentsConfig,
      startupConfig,
      mcpServersMap,
      mcpToolsLoading,
      mcpToolsFailure,
      mcpToolsQuery.refetch,
      mcpToolsFetching,
      catalogFailure,
      endpointsConfig,
      availableMCPServers,
      availableMCPServersMap,
    ],
  );

  return <AgentPanelContext.Provider value={value}>{children}</AgentPanelContext.Provider>;
}
