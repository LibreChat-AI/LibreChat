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
  TAgentsEndpoint,
  AgentSubagentsConfig,
} from 'librechat-data-provider';
import type { GetResourcePermissionsMap } from './instructions/access';
import type { AgentReferenceCheck } from './creates';
import { validateHandoffReferences } from './specs';
import { getRuntimeKind } from './a2a/context';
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

/** Tells the kinds of runtime apart, and whether subagents are on. */
type AgentsEndpoint = Partial<Pick<NonNullable<TAgentsEndpoint>, 'sdkRuntimes' | 'capabilities'>>;

export interface AgentReferences {
  /**
   * An id without a saved agent is `missing`, never `unauthorized`: it may be the new agent.
   * `runtime` holds every agent on a runtime of its own, and `a2a` those of them on a remote one.
   */
  classify: (
    ids: Iterable<string>,
    user: AgentReferencesUser,
    endpoint?: AgentsEndpoint,
  ) => Promise<Omit<AgentReferenceCheck, 'team'> & { a2a?: string[] }>;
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
    endpoint?: AgentsEndpoint;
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

/** Checks the agents that an agent names, for every route that saves one. */
export function createAgentReferences({
  getAgents,
  getResourcePermissionsMap,
}: AgentReferencesDeps): AgentReferences {
  const classify: AgentReferences['classify'] = async (agentIds, user, endpoint) => {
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
    const kinds = agents.map((agent) => ({ id: agent.id, kind: getRuntimeKind(agent, endpoint) }));
    return {
      missing,
      unauthorized: agents
        .filter((agent) => !canView(agent._id.toString()))
        .map((agent) => agent.id),
      runtime: kinds.filter(({ kind }) => kind != null).map(({ id }) => id),
      a2a: kinds.filter(({ kind }) => kind === 'a2a').map(({ id }) => id),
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
    checkSubagents: async ({ user, endpoint, allowedMissingIds = new Set(), ...params }) => {
      const capabilities = endpoint?.capabilities ?? [];
      if (!hasSubagentCapability(capabilities)) return null;
      const subagents = resolveSubagents(params.subagents, capabilities);
      const ids = collectSubagentAgentIds(subagents);
      if (subagents?.enabled !== true || ids.length === 0) return null;

      const { missing, unauthorized, runtime = [], a2a = [] } = await classify(ids, user, endpoint);
      /** A team shares one graph. Alone, a remote agent takes the place of a subagent's model. */
      const alone = new Set(subagents.agent_ids);
      const members = new Set(collectSubagentAgentIds({ graphs: subagents.graphs }));
      return {
        missing: missing.filter((id) => !allowedMissingIds.has(id)),
        unauthorized,
        runtime: runtime.filter((id) => alone.has(id) && !a2a.includes(id)),
        team: runtime.filter((id) => members.has(id)),
      };
    },
  };
}
