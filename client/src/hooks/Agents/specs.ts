import { useMemo } from 'react';
import {
  QueryKeys,
  PermissionBits,
  isAgentsEndpoint,
  isEphemeralAgentId,
} from 'librechat-data-provider';
import type { Agent, TAgentsMap, TStartupConfig, AgentListResponse } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { AgentListCache } from '~/data-provider/Agents/queries';
import { getAgentListQueryData, useListAgentsQuery } from '~/data-provider/Agents/queries';
import { useCatalogReady } from '~/hooks/useCatalogWarmup';
import { getResponseStatus } from '~/utils/errors';

const viewAgents = { requiredPermission: PermissionBits.VIEW };
const selectIds = (response: AgentListResponse) => new Set(response.data.map((agent) => agent.id));

/** A 403 or 404 proves the saved agent is deleted or no longer VIEW-accessible. */
export function isUnavailableAgentError(error: unknown): boolean {
  const status = getResponseStatus(error);
  return status === 403 || status === 404;
}

/**
 * Resolves confirmed availability for one saved agent from already-cached query state:
 * either the single-agent lookup (`[QueryKeys.agent, id]`) or a complete, settled VIEW
 * catalog (`[QueryKeys.agents, { requiredPermission: VIEW }]`). Returns `undefined` when
 * availability is still unknown (not loaded, still fetching, or failed transiently).
 */
export function getCachedVisibleAgentMap(
  queryClient: QueryClient,
  agentId?: string | null,
): TAgentsMap | undefined {
  if (!agentId || isEphemeralAgentId(agentId)) {
    return undefined;
  }
  const single = queryClient.getQueryState<Agent>([QueryKeys.agent, agentId]);
  const catalogKey = [QueryKeys.agents, viewAgents];
  const catalogState = queryClient.getQueryState<AgentListCache>(catalogKey);
  const catalogComplete =
    catalogState?.status === 'success' &&
    catalogState.fetchStatus !== 'fetching' &&
    catalogState.data != null;
  const catalogList = catalogComplete ? getAgentListQueryData(queryClient, catalogKey) : undefined;
  const completeCatalogReady = catalogList != null && !catalogList.has_more;
  const singleUpdatedAt = Math.max(single?.dataUpdatedAt ?? 0, single?.errorUpdatedAt ?? 0);

  if (
    completeCatalogReady &&
    (single == null || singleUpdatedAt <= (catalogState?.dataUpdatedAt ?? 0))
  ) {
    const found = catalogList.data.find((agent) => agent.id === agentId);
    return found ? { [found.id]: found } : {};
  }

  if (single?.status === 'success' && single.data) {
    return { [single.data.id]: single.data };
  }
  if (single?.status === 'error' && isUnavailableAgentError(single.error)) {
    return {};
  }

  if (completeCatalogReady) {
    const found = catalogList.data.find((agent) => agent.id === agentId);
    return found ? { [found.id]: found } : {};
  }

  return undefined;
}

/** Only a complete VIEW catalog can prove an agent-backed spec is unavailable. */
export default function useModelSpecs(startupConfig?: TStartupConfig) {
  const ready = useCatalogReady('agents');
  const specs = startupConfig?.modelSpecs?.list;
  const needsAgents =
    specs?.some(
      (spec) =>
        isAgentsEndpoint(spec.preset.endpoint) &&
        !!spec.preset.agent_id &&
        !isEphemeralAgentId(spec.preset.agent_id),
    ) ?? false;
  const agents = useListAgentsQuery(viewAgents, {
    select: selectIds,
    enabled: ready && needsAgents,
  });
  return useMemo(() => {
    if (!specs) return [];
    const visibleIds = agents.data;
    if (!agents.isComplete || agents.isFetching || !visibleIds) return specs;
    return specs.filter(
      (spec) =>
        !isAgentsEndpoint(spec.preset.endpoint) ||
        !spec.preset.agent_id ||
        isEphemeralAgentId(spec.preset.agent_id) ||
        visibleIds.has(spec.preset.agent_id),
    );
  }, [specs, agents.data, agents.isComplete, agents.isFetching]);
}
