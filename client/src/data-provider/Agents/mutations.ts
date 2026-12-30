import axios from 'axios';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  dataService,
  MutationKeys,
  PermissionBits,
  QueryKeys,
  DynamicQueryKeys,
  hasSubagentReference,
  pruneSubagentReferences,
} from 'librechat-data-provider';
import type { QueryClient, UseMutationResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';
import { getAgentListQueryData, setAgentListQueryData } from './queries';
import { refreshFileLists } from '~/utils/files';

/**
 * AGENTS
 */
export const allAgentViewAndEditQueryKeys: t.AgentListParams[] = [
  { requiredPermission: PermissionBits.VIEW },
  { requiredPermission: PermissionBits.EDIT },
  { requiredPermission: PermissionBits.VIEW, mine: 1 },
  { requiredPermission: PermissionBits.EDIT, mine: 1 },
];

const edgeEndpointIncludesAgent = (endpoint: string | string[], agentId: string): boolean =>
  Array.isArray(endpoint) ? endpoint.includes(agentId) : endpoint === agentId;

const hasEdgeWithAgent = (data: unknown, agentId: string): boolean => {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const { edges } = data as Partial<t.Agent>;
  return (
    Array.isArray(edges) &&
    edges.some(
      (edge) =>
        edgeEndpointIncludesAgent(edge.from, agentId) ||
        edgeEndpointIncludesAgent(edge.to, agentId),
    )
  );
};

const pruneEdgeEndpoint = (
  endpoint: t.GraphEdge['from'],
  agentId: string,
): t.GraphEdge['from'] | null => {
  if (Array.isArray(endpoint)) {
    const retained = endpoint.filter((id) => id !== agentId);
    return retained.length > 0 ? retained : null;
  }
  return endpoint === agentId ? null : endpoint;
};

/** Mirrors the server's deletion cleanup so cached execution graphs stop referencing the
 * deleted agent immediately, before the authoritative refetch completes. */
const pruneAgentEdges = (agent: t.Agent, agentId: string): t.Agent => {
  if (!hasEdgeWithAgent(agent, agentId)) {
    return agent;
  }
  const edges = (agent.edges ?? []).flatMap((edge) => {
    const from = pruneEdgeEndpoint(edge.from, agentId);
    const to = pruneEdgeEndpoint(edge.to, agentId);
    return from == null || to == null ? [] : [{ ...edge, from, to }];
  });
  return { ...agent, edges };
};

// Write responses omit visibility. The picture endpoint returns history instead of its count.
export function agentAfterSave(
  saved: t.Agent & { versions?: unknown[] },
  previous?: t.Agent,
): t.Agent {
  const { versions, ...agent } = saved;
  return {
    ...agent,
    isPublic: saved.isPublic ?? previous?.isPublic,
    version: saved.version ?? versions?.length ?? previous?.version,
  };
}

function savedAgent(queryClient: QueryClient, saved: t.Agent) {
  const key = [QueryKeys.agent, saved.id];
  return agentAfterSave(
    saved,
    queryClient.getQueryData<t.Agent>([...key, 'expanded']) ??
      queryClient.getQueryData<t.Agent>(key),
  );
}

/**
 * Mutation responses omit list-only `isEditable`. When merging into a cached list
 * row, keep the ACL flag the list endpoint set rather than inferring it from
 * write success (`MANAGE_AGENTS` can PATCH agents the ACL marks non-editable).
 */
const mergeAgentListRow = (previous: t.Agent, next: t.Agent): t.Agent => {
  return { ...agentAfterSave(next, previous), isEditable: previous.isEditable ?? next.isEditable };
};

/**
 * Create a new agent
 */
export const useCreateAgentMutation = (
  options?: t.CreateAgentMutationOptions,
): UseMutationResult<t.Agent, Error, t.AgentCreateParams> => {
  const queryClient = useQueryClient();
  return useMutation((newAgentData: t.AgentCreateParams) => dataService.createAgent(newAgentData), {
    onMutate: (variables) => options?.onMutate?.(variables),
    onError: (error, variables, context) => options?.onError?.(error, variables, context),
    onSuccess: (newAgent, variables, context) => {
      ((keys: t.AgentListParams[]) => {
        keys.forEach((key) => {
          const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);
          if (!listRes) {
            return;
          }
          /** The create succeeded, so the caller can edit it. Mutation responses carry no
           *  `isEditable`; without this the cached row loses the field the list sets. */
          const currentAgents = [
            { ...newAgent, isEditable: true },
            ...JSON.parse(JSON.stringify(listRes.data)),
          ];

          setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
            ...listRes,
            data: currentAgents,
          });
        });
      })(allAgentViewAndEditQueryKeys);
      invalidateAgentMarketplaceQueries(queryClient);

      return options?.onSuccess?.(newAgent, variables, context);
    },
  });
};

/**
 * Hook for updating an agent
 */
export const useUpdateAgentMutation = (
  options?: t.UpdateAgentMutationOptions,
): UseMutationResult<t.Agent, Error, { agent_id: string; data: t.AgentUpdateParams }> => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ agent_id, data }: { agent_id: string; data: t.AgentUpdateParams }) => {
      return dataService.updateAgent({
        data,
        agent_id,
      });
    },
    {
      onMutate: (variables) => options?.onMutate?.(variables),
      onError: (error, variables, context) => {
        return options?.onError?.(error, variables, context);
      },
      onSuccess: (saved, variables, context) => {
        const updatedAgent = savedAgent(queryClient, saved);
        queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id, 'versions']);
        ((keys: t.AgentListParams[]) => {
          keys.forEach((key) => {
            const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);

            if (!listRes) {
              return;
            }

            setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
              ...listRes,
              data: listRes.data.map((agent) => {
                if (agent.id === variables.agent_id) {
                  return mergeAgentListRow(agent, updatedAgent);
                }
                return agent;
              }),
            });
          });
        })(allAgentViewAndEditQueryKeys);

        queryClient.setQueryData<t.Agent>([QueryKeys.agent, variables.agent_id], updatedAgent);
        queryClient.setQueryData<t.Agent>(
          [QueryKeys.agent, variables.agent_id, 'expanded'],
          updatedAgent,
        );
        /** They are listed with the tools that the agent has now. */
        queryClient.invalidateQueries([QueryKeys.agentSecrets, variables.agent_id]);
        invalidateAgentMarketplaceQueries(queryClient);

        return options?.onSuccess?.(updatedAgent, variables, context);
      },
    },
  );
};

/**
 * Hook for deleting an agent
 */
export const useDeleteAgentMutation = (
  options?: t.DeleteAgentMutationOptions,
): UseMutationResult<void, Error, t.DeleteAgentBody> => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ agent_id }: t.DeleteAgentBody) => {
      return dataService.deleteAgent({ agent_id });
    },
    {
      onMutate: (variables) => options?.onMutate?.(variables),
      onError: (error, variables, context) => options?.onError?.(error, variables, context),
      onSuccess: (_data, variables) => {
        const removed = new Set([variables.agent_id]);
        const referencesAgent = (data: unknown): boolean => {
          if (!data || typeof data !== 'object') {
            return false;
          }
          const agent = data as Partial<t.Agent>;
          return (
            hasEdgeWithAgent(agent, variables.agent_id) ||
            agent.agent_ids?.includes(variables.agent_id) === true ||
            hasSubagentReference(agent.subagents, removed)
          );
        };
        const pruneReferences = (agent: t.Agent): t.Agent => {
          if (!referencesAgent(agent)) {
            return agent;
          }
          return {
            ...pruneAgentEdges(agent, variables.agent_id),
            ...(agent.agent_ids != null && {
              agent_ids: agent.agent_ids.filter((id) => !removed.has(id)),
            }),
            ...(agent.subagents != null && {
              subagents: pruneSubagentReferences(agent.subagents, removed),
            }),
          };
        };
        const data = ((keys: t.AgentListParams[]) => {
          let data: t.Agent[] = [];
          keys.forEach((key) => {
            const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);

            if (!listRes) {
              return;
            }

            const remainingAgents = listRes.data
              .filter((agent) => agent.id !== variables.agent_id)
              .map(pruneReferences);

            setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
              ...listRes,
              data: remainingAgents,
            });
            // Filtered lists are updated, but never drive post-delete selection.
            if (key.mine !== 1) {
              data = remainingAgents;
            }
          });
          return data;
        })(allAgentViewAndEditQueryKeys);

        queryClient.removeQueries([QueryKeys.agent, variables.agent_id]);
        queryClient.removeQueries([QueryKeys.agent, variables.agent_id, 'expanded']);
        /** The server moved this agent's unused uploads to Trash. */
        queryClient.removeQueries({ queryKey: DynamicQueryKeys.agentFiles(variables.agent_id) });
        refreshFileLists(queryClient);
        /** Mirror server cleanup while affected agent details refetch. */
        queryClient.invalidateQueries({
          queryKey: [QueryKeys.agent],
          predicate: (query) => referencesAgent(query.state.data),
          refetchType: 'all',
        });
        queryClient.setQueriesData<t.Agent>(
          {
            queryKey: [QueryKeys.agent],
            predicate: (query) => referencesAgent(query.state.data),
          },
          (agent) => (agent ? pruneReferences(agent) : agent),
        );
        invalidateAgentMarketplaceQueries(queryClient);

        return options?.onSuccess?.(_data, variables, data);
      },
    },
  );
};

/**
 * Hook for duplicating an agent
 */
export const useDuplicateAgentMutation = (
  options?: t.DuplicateAgentMutationOptions,
): UseMutationResult<t.DuplicateAgentResponse, Error, t.DuplicateAgentBody> => {
  const queryClient = useQueryClient();

  return useMutation<t.DuplicateAgentResponse, Error, t.DuplicateAgentBody>(
    (params: t.DuplicateAgentBody) => dataService.duplicateAgent(params),
    {
      onMutate: options?.onMutate,
      onError: options?.onError,
      onSuccess: (data, variables, context) => {
        const { agent, actions } = data;
        ((keys: t.AgentListParams[]) => {
          keys.forEach((key) => {
            const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);
            if (listRes) {
              /** Duplicating grants the caller ownership, so the new row is editable.
               *  The response omits list-only `isEditable`; see `mergeAgentListRow`. */
              const currentAgents = [{ ...agent, isEditable: true }, ...listRes.data];
              setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
                ...listRes,
                data: currentAgents,
              });
            }
          });
        })(allAgentViewAndEditQueryKeys);

        const existingActions = queryClient.getQueryData<t.Action[]>([QueryKeys.actions]) || [];

        queryClient.setQueryData<t.Action[]>([QueryKeys.actions], existingActions.concat(actions));
        invalidateAgentMarketplaceQueries(queryClient);

        return options?.onSuccess?.(data, variables, context);
      },
    },
  );
};

/**
 * Hook for uploading an agent avatar
 */
export const useUploadAgentAvatarMutation = (
  options?: t.UploadAgentAvatarOptions,
): UseMutationResult<
  t.Agent, // response data
  unknown, // error
  t.AgentAvatarVariables, // request
  unknown // context
> => {
  const queryClient = useQueryClient();
  return useMutation<t.Agent, unknown, t.AgentAvatarVariables>({
    mutationKey: [MutationKeys.agentAvatarUpload],
    mutationFn: (variables: t.AgentAvatarVariables) => dataService.uploadAgentAvatar(variables),
    onMutate: (variables) => options?.onMutate?.(variables),
    onError: (error, variables, context) => options?.onError?.(error, variables, context),
    onSuccess: (saved, variables, context) => {
      const updatedAgent = savedAgent(queryClient, saved);
      queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id, 'versions']);
      ((keys: t.AgentListParams[]) => {
        keys.forEach((key) => {
          const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);
          if (!listRes) {
            return;
          }

          setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
            ...listRes,
            data: listRes.data.map((agent) => {
              if (agent.id === variables.agent_id) {
                return mergeAgentListRow(agent, updatedAgent);
              }
              return agent;
            }),
          });
        });
      })(allAgentViewAndEditQueryKeys);

      queryClient.setQueryData<t.Agent>([QueryKeys.agent, variables.agent_id], updatedAgent);
      queryClient.setQueryData<t.Agent>(
        [QueryKeys.agent, variables.agent_id, 'expanded'],
        updatedAgent,
      );
      invalidateAgentMarketplaceQueries(queryClient);

      return options?.onSuccess?.(updatedAgent, variables, context);
    },
  });
};

/**
 * Hook for updating Agent Actions
 */
export const useUpdateAgentAction = (
  options?: t.UpdateAgentActionOptions,
): UseMutationResult<
  t.UpdateAgentActionResponse, // response data
  unknown, // error
  t.UpdateAgentActionVariables, // request
  unknown // context
> => {
  const queryClient = useQueryClient();
  return useMutation([MutationKeys.updateAgentAction], {
    mutationFn: (variables: t.UpdateAgentActionVariables) =>
      dataService.updateAgentAction(variables),

    onMutate: (variables) => options?.onMutate?.(variables),
    onError: (error, variables, context) => options?.onError?.(error, variables, context),
    onSuccess: (updateAgentActionResponse, variables, context) => {
      invalidateAgentMarketplaceQueries(queryClient);
      queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id, 'versions']);
      const updatedAgent = savedAgent(queryClient, updateAgentActionResponse[0]);
      ((keys: t.AgentListParams[]) => {
        keys.forEach((key) => {
          const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);

          if (!listRes) {
            return;
          }
          setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
            ...listRes,
            data: listRes.data.map((agent) => {
              if (agent.id === variables.agent_id) {
                return mergeAgentListRow(agent, updatedAgent);
              }
              return agent;
            }),
          });
        });
      })(allAgentViewAndEditQueryKeys);

      queryClient.setQueryData<t.Action[]>([QueryKeys.actions], (prev) => {
        if (!prev) {
          return [updateAgentActionResponse[1]];
        }

        if (variables.action_id) {
          return prev.map((action) => {
            if (action.action_id === variables.action_id) {
              return updateAgentActionResponse[1];
            }
            return action;
          });
        }

        return [...prev, updateAgentActionResponse[1]];
      });

      queryClient.setQueryData<t.Agent>([QueryKeys.agent, variables.agent_id], updatedAgent);
      queryClient.setQueryData<t.Agent>(
        [QueryKeys.agent, variables.agent_id, 'expanded'],
        updatedAgent,
      );
      return options?.onSuccess?.(updateAgentActionResponse, variables, context);
    },
  });
};

/**
 * Hook for deleting an Agent Action
 */

export const useDeleteAgentAction = (
  options?: t.DeleteAgentActionOptions,
): UseMutationResult<void, Error, t.DeleteAgentActionVariables, unknown> => {
  const queryClient = useQueryClient();
  return useMutation([MutationKeys.deleteAgentAction], {
    mutationFn: (variables: t.DeleteAgentActionVariables) => {
      return dataService.deleteAgentAction({
        ...variables,
      });
    },

    onMutate: (variables) => options?.onMutate?.(variables),
    onError: (error, variables, context) => {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        /** Somebody else already removed it, so what this browser shows is out of date. */
        queryClient.invalidateQueries([QueryKeys.actions]);
        queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id]);
      }
      return options?.onError?.(error, variables, context);
    },
    onSuccess: (_data, variables, context) => {
      invalidateAgentMarketplaceQueries(queryClient);
      queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id, 'versions']);
      let domain: string | undefined = '';
      queryClient.setQueryData<t.Action[]>([QueryKeys.actions], (prev) => {
        return prev?.filter((action) => {
          domain = action.metadata.domain;
          return action.action_id !== variables.action_id;
        });
      });
      ((keys: t.AgentListParams[]) => {
        keys.forEach((key) => {
          setAgentListQueryData(queryClient, [QueryKeys.agents, key], (prev) => {
            if (!prev) {
              return prev;
            }

            return {
              ...prev,
              data: prev.data.map((agent) => {
                if (agent.id === variables.agent_id) {
                  return {
                    ...agent,
                    tools: agent.tools?.filter((tool) => !tool.includes(domain ?? '')),
                  };
                }
                return agent;
              }),
            };
          });
        });
      })(allAgentViewAndEditQueryKeys);
      const updaterFn = (prev) => {
        if (!prev) {
          return prev;
        }

        return {
          ...prev,
          tools: prev.tools?.filter((tool) => !tool.includes(domain ?? '')),
        };
      };
      queryClient.setQueryData<t.Agent>([QueryKeys.agent, variables.agent_id], updaterFn);
      queryClient.setQueryData<t.Agent>(
        [QueryKeys.agent, variables.agent_id, 'expanded'],
        updaterFn,
      );
      return options?.onSuccess?.(_data, variables, context);
    },
  });
};

/**
 * Hook for reverting an agent to a previous version
 */
export const useRevertAgentVersionMutation = (
  options?: t.RevertAgentVersionOptions,
): UseMutationResult<t.Agent, Error, { agent_id: string; version_index: number }> => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ agent_id, version_index }: { agent_id: string; version_index: number }) => {
      return dataService.revertAgentVersion({
        agent_id,
        version_index,
      });
    },
    {
      onMutate: async (variables) => {
        await Promise.all([
          queryClient.cancelQueries([QueryKeys.agent, variables.agent_id]),
          queryClient.cancelQueries([QueryKeys.agent, variables.agent_id, 'expanded']),
          queryClient.cancelQueries([QueryKeys.agent, variables.agent_id, 'versions']),
          queryClient.cancelQueries([QueryKeys.actions]),
        ]);
        return options?.onMutate?.(variables);
      },
      onError: (error, variables, context) => options?.onError?.(error, variables, context),
      onSuccess: (saved, variables, context) => {
        invalidateAgentMarketplaceQueries(queryClient);
        const revertedAgent = savedAgent(queryClient, saved);
        queryClient.setQueryData<t.Agent>([QueryKeys.agent, variables.agent_id], revertedAgent);
        queryClient.setQueryData<t.Agent>(
          [QueryKeys.agent, variables.agent_id, 'expanded'],
          revertedAgent,
        );
        queryClient.invalidateQueries([QueryKeys.agent, variables.agent_id, 'versions']);
        queryClient.invalidateQueries([QueryKeys.actions]);

        ((keys: t.AgentListParams[]) => {
          keys.forEach((key) => {
            const listRes = getAgentListQueryData(queryClient, [QueryKeys.agents, key]);

            if (listRes) {
              setAgentListQueryData(queryClient, [QueryKeys.agents, key], {
                ...listRes,
                data: listRes.data.map((agent) => {
                  if (agent.id === variables.agent_id) {
                    return mergeAgentListRow(agent, revertedAgent);
                  }
                  return agent;
                }),
              });
            }
          });
        })(allAgentViewAndEditQueryKeys);

        return options?.onSuccess?.(revertedAgent, variables, context);
      },
    },
  );
};

export const invalidateAgentMarketplaceQueries = (queryClient: QueryClient) => {
  queryClient.invalidateQueries([QueryKeys.marketplaceAgents]);
  queryClient.invalidateQueries([QueryKeys.agentCategories]);
  /* Paged lists, such as the workspace's, are keyed by their own page size and search, so
     the exact keys the mutations patch never reach them; within their stale time they
     would keep showing an edited or deleted agent. */
  queryClient.invalidateQueries({
    predicate: (query) => {
      const [key, params] = query.queryKey;
      return (
        key === QueryKeys.agents &&
        params != null &&
        typeof params === 'object' &&
        ('limit' in params || 'summary' in params)
      );
    },
  });
};
