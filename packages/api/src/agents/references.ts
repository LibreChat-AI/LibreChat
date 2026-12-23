import {
  ResourceType,
  PermissionBits,
  resolveSubagents,
  hasSubagentCapability,
} from 'librechat-data-provider';
import type {
  Agent,
  GraphEdge,
  TModelSpec,
  DeepPartial,
  AgentSubagentsConfig,
} from 'librechat-data-provider';
import type { GetResourcePermissionsMap } from './instructions/access';
import type { AgentReferenceCheck } from './creates';
import { validateHandoffReferences } from './specs';
import { collectEdgeAgentIds } from './edges';

export interface AgentReferencesDeps {
  /** The saved agents among these ids. */
  getAgents: (
    ids: string[],
  ) => Promise<Array<Pick<Agent, 'id' | 'sdk_runtime'> & { _id: { toString(): string } }>>;
  getResourcePermissionsMap: GetResourcePermissionsMap;
}

/** Whose view of the referenced agents counts. */
export interface AgentReferencesUser {
  id: string;
  role: string;
}

export interface AgentReferences {
  /** An id without a saved agent is `missing`, never `unauthorized`: it may be the new agent. */
  classify: (ids: Iterable<string>, user: AgentReferencesUser) => Promise<AgentReferenceCheck>;
  checkEdges: (params: {
    edges: GraphEdge[];
    user: AgentReferencesUser;
    specs?: DeepPartial<TModelSpec>[];
    allowedMissingIds?: Set<string>;
  }) => Promise<AgentReferenceCheck>;
  /** `null` when subagents are off for the deployment or the agent, or none is named. */
  checkSubagents: (params: {
    subagents: AgentSubagentsConfig | undefined;
    user: AgentReferencesUser;
    capabilities?: readonly string[];
    allowedMissingIds?: Set<string>;
  }) => Promise<AgentReferenceCheck | null>;
}

/** Every agent a spawn target names. The ends of a team's edges count too, listed or not. */
export function collectSubagentAgentIds(subagents: AgentSubagentsConfig | undefined): string[] {
  const ids = new Set(subagents?.agent_ids);
  for (const graph of subagents?.graphs ?? []) {
    for (const id of graph.agent_ids ?? []) ids.add(id);
    for (const id of collectEdgeAgentIds(graph.edges)) ids.add(id);
  }
  return [...ids];
}

/**
 * The agents among `remote` that a team of these subagents would need. On its own, one of them is
 * a subagent like any other. The members of a team share one graph, which runs only our models.
 */
export function selectRemoteTeamMembers(
  subagents: AgentSubagentsConfig | undefined,
  remote: readonly string[] = [],
): string[] {
  const members = new Set(collectSubagentAgentIds({ ...subagents, agent_ids: [] }));
  return remote.filter((id) => members.has(id));
}

/** Checks the agents that an agent names, for every route that saves one. */
export function createAgentReferences({
  getAgents,
  getResourcePermissionsMap,
}: AgentReferencesDeps): AgentReferences {
  const classify: AgentReferences['classify'] = async (agentIds, user) => {
    const ids = [...new Set(agentIds)];
    if (ids.length === 0) return { missing: [], unauthorized: [] };

    const agents = await getAgents(ids);
    const found = new Set(agents.map((agent) => agent.id));
    const missing = ids.filter((id) => !found.has(id));
    if (agents.length === 0) return { missing, unauthorized: [] };

    const permissions = await getResourcePermissionsMap({
      userId: user.id,
      role: user.role,
      resourceType: ResourceType.AGENT,
      resourceIds: agents.map((agent) => agent._id.toString()),
    });
    const canView = (id: string) => ((permissions.get(id) ?? 0) & PermissionBits.VIEW) !== 0;
    return {
      missing,
      unauthorized: agents
        .filter((agent) => !canView(agent._id.toString()))
        .map((agent) => agent.id),
      remote: agents.filter((agent) => agent.sdk_runtime != null).map((agent) => agent.id),
    };
  };

  return {
    classify,
    checkEdges: ({ edges, user, specs, allowedMissingIds = new Set() }) =>
      validateHandoffReferences({
        edges,
        specs,
        allowedMissingIds,
        classifySavedReferences: (ids) => classify(ids, user),
      }),
    checkSubagents: async ({
      user,
      capabilities = [],
      allowedMissingIds = new Set(),
      ...params
    }) => {
      if (!hasSubagentCapability(capabilities)) return null;
      const subagents = resolveSubagents(params.subagents, capabilities);
      const ids = collectSubagentAgentIds(subagents);
      if (subagents?.enabled !== true || ids.length === 0) return null;

      const { missing, unauthorized, remote } = await classify(ids, user);
      return {
        missing: missing.filter((id) => !allowedMissingIds.has(id)),
        unauthorized,
        remote: selectRemoteTeamMembers(subagents, remote),
      };
    },
  };
}
