import { useCallback } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  QueryClient,
  InfiniteData,
  MutateOptions,
  UseQueryOptions,
  UseMutationResult,
  QueryObserverResult,
} from '@tanstack/react-query';
import type { z } from 'zod';
import type { MCPReinitializeResponse } from '../types/mcpServers';
import type { Agent, AgentListResponse } from '../types/agents';
import { Constants, initialModelsConfig } from '../config';
import * as permissions from '../accessPermissions';
import { ResourceType } from '../accessPermissions';
import * as dataService from '../data-service';
import { ContentTypes } from '../types/runs';
import * as m from '../types/mutations';
import * as q from '../types/queries';
import { QueryKeys } from '../keys';
import * as s from '../schemas';
import * as t from '../types';

export { hasPermissions } from '../accessPermissions';

export const useGetSharedMessages = (
  shareId: string,
  config?: UseQueryOptions<t.TSharedMessagesResponse>,
): QueryObserverResult<t.TSharedMessagesResponse> => {
  return useQuery<t.TSharedMessagesResponse>(
    [QueryKeys.sharedMessages, shareId],
    () => dataService.getSharedMessages(shareId),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
    },
  );
};

export const useGetSharedLinkQuery = (
  conversationId: string,
  config?: UseQueryOptions<t.TSharedLinkGetResponse>,
): QueryObserverResult<t.TSharedLinkGetResponse> => {
  const queryClient = useQueryClient();
  return useQuery<t.TSharedLinkGetResponse>(
    [QueryKeys.sharedLinks, conversationId],
    () => dataService.getSharedLink(conversationId),
    {
      enabled:
        !!conversationId &&
        conversationId !== Constants.NEW_CONVO &&
        conversationId !== Constants.PENDING_CONVO,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      onSuccess: (data) => {
        queryClient.setQueryData([QueryKeys.sharedLinks, conversationId], data);
      },
      ...config,
    },
  );
};

export const useGetConversationByIdQuery = (
  id: string,
  config?: UseQueryOptions<s.TConversation>,
): QueryObserverResult<s.TConversation> => {
  return useQuery<s.TConversation>(
    [QueryKeys.conversation, id],
    () => dataService.getConversationById(id),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
    },
  );
};

export const useUpdateMessageMutation = (
  id: string,
): UseMutationResult<t.TUpdatedMessage, unknown, t.TUpdateMessageRequest, unknown> => {
  const queryClient = useQueryClient();
  return useMutation((payload: t.TUpdateMessageRequest) => dataService.updateMessage(payload), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.messages, id]);
    },
  });
};

export const useUpdateMessageContentMutation = (
  conversationId: string,
): UseMutationResult<t.TUpdatedMessage, unknown, t.TUpdateMessageContent, unknown> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload: t.TUpdateMessageContent) => dataService.updateMessageContent(payload),
    {
      onSuccess: () => {
        queryClient.invalidateQueries([QueryKeys.messages, conversationId]);
      },
    },
  );
};

async function invalidateUserKey(queryClient: QueryClient, name?: string): Promise<void> {
  const keyScope = name == null ? [QueryKeys.name] : [QueryKeys.name, name];
  void queryClient.cancelQueries(keyScope);
  const keys = queryClient.invalidateQueries(keyScope);
  void queryClient.invalidateQueries([QueryKeys.models]);
  void queryClient.invalidateQueries([QueryKeys.tokenConfig]);
  await keys;
}

export const useUpdateUserKeysMutation = (): UseMutationResult<
  t.TUser,
  unknown,
  t.TUpdateUserKeyRequest,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload: t.TUpdateUserKeyRequest) => dataService.updateUserKey(payload), {
    onSuccess: (_data, variables) => invalidateUserKey(queryClient, variables.name),
  });
};

export const useClearConversationsMutation = (): UseMutationResult<
  t.TDeleteConversationResponse,
  unknown,
  t.TClearConversationsRequest
> => {
  const queryClient = useQueryClient();
  return useMutation((payload) => dataService.clearAllConversations(payload), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.allConversations]);
      queryClient.invalidateQueries([QueryKeys.pinnedConversations]);
      queryClient.invalidateQueries([QueryKeys.conversationTags]);
    },
  });
};

type KeyRevocation = { name: string; input: unknown };
type RevokeOptions = MutateOptions<unknown, unknown, unknown>;

function revokeOptions(
  options?: RevokeOptions,
): MutateOptions<unknown, unknown, KeyRevocation> | undefined {
  if (!options) return undefined;
  const { onSuccess, onError, onSettled } = options;
  return {
    onSuccess:
      onSuccess && ((data, variables, context) => onSuccess(data, variables.input, context)),
    onError: onError && ((error, variables, context) => onError(error, variables.input, context)),
    onSettled:
      onSettled &&
      ((data, error, variables, context) => onSettled(data, error, variables.input, context)),
  };
}

export const useRevokeUserKeyMutation = (name: string): UseMutationResult<unknown> => {
  const queryClient = useQueryClient();
  const mutation = useMutation<unknown, unknown, KeyRevocation>(
    (variables) => dataService.revokeUserKey(variables.name),
    {
      onSuccess: (_data, variables) => invalidateUserKey(queryClient, variables.name),
    },
  );
  const { mutate: revoke, mutateAsync: revokeAsync } = mutation;
  // Options can change before React Query starts the request; variables cannot.
  const mutate = useCallback(
    (input: unknown, options?: RevokeOptions) => revoke({ name, input }, revokeOptions(options)),
    [name, revoke],
  );
  const mutateAsync = useCallback(
    (input: unknown, options?: RevokeOptions) =>
      revokeAsync({ name, input }, revokeOptions(options)),
    [name, revokeAsync],
  );
  return { ...mutation, variables: mutation.variables?.input, mutate, mutateAsync };
};

export const useRevokeAllUserKeysMutation = (): UseMutationResult<unknown> => {
  const queryClient = useQueryClient();
  return useMutation(() => dataService.revokeAllUserKeys(), {
    onSuccess: () => {
      const invalidated = invalidateUserKey(queryClient);
      queryClient.invalidateQueries([QueryKeys.mcpTools]);
      queryClient.invalidateQueries([QueryKeys.actions]);
      queryClient.invalidateQueries([QueryKeys.tools]);
      return invalidated;
    },
  });
};

export const useGetModelsQuery = (
  config?: UseQueryOptions<t.TModelsConfig>,
): QueryObserverResult<t.TModelsConfig> => {
  return useQuery<t.TModelsConfig>([QueryKeys.models], () => dataService.getModels(), {
    initialData: initialModelsConfig,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    staleTime: Infinity,
    ...config,
  });
};

export const useGetEndpointModelsQuery = (
  endpoint: string,
  config?: UseQueryOptions<t.TModelsConfig>,
): QueryObserverResult<t.TModelsConfig> => {
  return useQuery<t.TModelsConfig>(
    [QueryKeys.models, endpoint],
    () => dataService.getModels(endpoint),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: Infinity,
      ...config,
      enabled: endpoint.length > 0 && config?.enabled !== false,
    },
  );
};

export const useCreatePresetMutation = (): UseMutationResult<
  s.TPreset,
  unknown,
  s.TPreset,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload: s.TPreset) => dataService.createPreset(payload), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.presets]);
    },
  });
};

export const useDeletePresetMutation = (): UseMutationResult<
  m.PresetDeleteResponse,
  unknown,
  s.TPreset | undefined,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((payload: s.TPreset | undefined) => dataService.deletePreset(payload), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.presets]);
    },
  });
};

export const useRegisterUserMutation = (
  options?: m.RegistrationOptions,
): UseMutationResult<t.TError, unknown, t.TRegisterUser, unknown> => {
  const queryClient = useQueryClient();
  return useMutation<t.TRegisterUserResponse, t.TError, t.TRegisterUser>(
    (payload: t.TRegisterUser) => dataService.register(payload),
    {
      ...options,
      onSuccess: (...args) => {
        queryClient.invalidateQueries([QueryKeys.user]);
        if (options?.onSuccess) {
          options.onSuccess(...args);
        }
      },
    },
  );
};

export const useUserKeyQuery = (
  name: string,
  config?: UseQueryOptions<t.TCheckUserKeyResponse>,
): QueryObserverResult<t.TCheckUserKeyResponse> => {
  return useQuery<t.TCheckUserKeyResponse>(
    [QueryKeys.name, name],
    () => {
      if (!name) {
        return Promise.resolve({ expiresAt: '' });
      }
      return dataService.userKeyQuery(name);
    },
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      retry: false,
      ...config,
    },
  );
};

export const useRequestPasswordResetMutation = (): UseMutationResult<
  t.TRequestPasswordResetResponse,
  unknown,
  t.TRequestPasswordReset,
  unknown
> => {
  return useMutation((payload: t.TRequestPasswordReset) =>
    dataService.requestPasswordReset(payload),
  );
};

export const useResetPasswordMutation = (): UseMutationResult<
  unknown,
  unknown,
  t.TResetPassword,
  unknown
> => {
  return useMutation((payload: t.TResetPassword) => dataService.resetPassword(payload));
};

export const useUpdateUserPluginsMutation = (
  _options?: m.UpdatePluginAuthOptions,
): UseMutationResult<t.TUser, unknown, t.TUpdateUserPlugins, unknown> => {
  const queryClient = useQueryClient();
  const { onSuccess, ...options } = _options ?? {};
  return useMutation((payload: t.TUpdateUserPlugins) => dataService.updateUserPlugins(payload), {
    ...options,
    onSuccess: (...args) => {
      queryClient.invalidateQueries([QueryKeys.user]);
      onSuccess?.(...args);
      if (args[1]?.action === 'uninstall' && args[1]?.pluginKey?.startsWith(Constants.mcp_prefix)) {
        const serverName = args[1]?.pluginKey?.substring(Constants.mcp_prefix.length);
        queryClient.invalidateQueries([QueryKeys.mcpAuthValues, serverName]);
      }
    },
  });
};

export const useReinitializeMCPServerMutation = (): UseMutationResult<
  MCPReinitializeResponse,
  unknown,
  string,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((serverName: string) => dataService.reinitializeMCPServer(serverName), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.mcpTools]);
    },
  });
};

export const useCancelMCPOAuthMutation = (): UseMutationResult<
  m.CancelMCPOAuthResponse,
  unknown,
  string,
  unknown
> => {
  const queryClient = useQueryClient();
  return useMutation((serverName: string) => dataService.cancelMCPOAuth(serverName), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
    },
  });
};

export const useGetCustomConfigSpeechQuery = (
  config?: UseQueryOptions<t.TCustomConfigSpeechResponse>,
): QueryObserverResult<t.TCustomConfigSpeechResponse> => {
  return useQuery<t.TCustomConfigSpeechResponse>(
    [QueryKeys.customConfigSpeech],
    () => dataService.getCustomConfigSpeech(),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
    },
  );
};

export const useUpdateFeedbackMutation = (
  conversationId: string,
  messageId: string,
): UseMutationResult<t.TUpdateFeedbackResponse, Error, t.TUpdateFeedbackRequest> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload: t.TUpdateFeedbackRequest) =>
      dataService.updateFeedback(conversationId, messageId, payload),
    {
      onSuccess: ({ conversationId, messageId, feedback }) => {
        queryClient.setQueryData<z.input<typeof s.tMessageSchema>[]>(
          [QueryKeys.messages, conversationId],
          (messages) => {
            if (!messages) {
              return undefined;
            }
            const index = messages.findIndex((message) => message.messageId === messageId);
            if (index < 0) {
              return undefined;
            }
            const updated = messages.slice();
            updated[index] = { ...messages[index], feedback: feedback ?? undefined };
            return updated;
          },
        );
      },
    },
  );
};

/** Shows an accepted tool call as fine at once, and takes that back when it cannot be saved. */
export const useAcceptRatingMutation = (
  conversationId: string,
  messageId: string,
): UseMutationResult<void, Error, t.TAcceptRatingRequest> => {
  const queryClient = useQueryClient();
  const accept = ({ toolCallId, stepId }: t.TAcceptRatingRequest, accepted: boolean): void => {
    queryClient.setQueryData<s.TMessage[]>([QueryKeys.messages, conversationId], (messages) =>
      messages?.map((message) => {
        if (message.messageId !== messageId || !message.content) {
          return message;
        }
        const content = message.content.map((part) => {
          if (part?.type !== ContentTypes.TOOL_CALL) {
            return part;
          }
          const call = part.tool_call;
          const step = 'stepId' in call ? call.stepId : undefined;
          const same = call.id === toolCallId && step === stepId;
          return same && call.rating
            ? { ...part, tool_call: { ...call, rating: { ...call.rating, accepted } } }
            : part;
        });
        return { ...message, content };
      }),
    );
  };
  return useMutation(
    (payload: t.TAcceptRatingRequest) =>
      dataService.acceptRating(conversationId, messageId, payload),
    {
      onMutate: (payload) => accept(payload, true),
      onError: (_error, payload) => accept(payload, false),
    },
  );
};

export const useSearchPrincipalsQuery = (
  params: q.PrincipalSearchParams,
  config?: UseQueryOptions<q.PrincipalSearchResponse>,
): QueryObserverResult<q.PrincipalSearchResponse> => {
  return useQuery<q.PrincipalSearchResponse>(
    [QueryKeys.principalSearch, params],
    () => dataService.searchPrincipals(params),
    {
      enabled: !!params.q && params.q.length >= 2,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 30000,
      ...config,
    },
  );
};

export const useGetAccessRolesQuery = (
  resourceType: ResourceType,
  config?: UseQueryOptions<q.AccessRolesResponse>,
): QueryObserverResult<q.AccessRolesResponse> => {
  return useQuery<q.AccessRolesResponse>(
    [QueryKeys.accessRoles, resourceType],
    () => dataService.getAccessRoles(resourceType),
    {
      enabled: !!resourceType,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 5 * 60 * 1000, // Cache for 5 minutes
      ...config,
    },
  );
};

export const useGetResourcePermissionsQuery = (
  resourceType: ResourceType,
  resourceId: string,
  config?: UseQueryOptions<permissions.TGetResourcePermissionsResponse>,
): QueryObserverResult<permissions.TGetResourcePermissionsResponse> => {
  return useQuery<permissions.TGetResourcePermissionsResponse>(
    [QueryKeys.resourcePermissions, resourceType, resourceId],
    () => dataService.getResourcePermissions(resourceType, resourceId),
    {
      enabled: !!resourceType && !!resourceId,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 2 * 60 * 1000, // Cache for 2 minutes
      ...config,
    },
  );
};

// Sharing uses the database id. Patch visibility in place without refetching an open draft.
function setAgentVisibility(client: QueryClient, id: string, isPublic: boolean) {
  const update = (agent?: Agent) =>
    agent?._id === id && agent.isPublic !== isPublic ? { ...agent, isPublic } : undefined;
  client.setQueriesData<Agent>([QueryKeys.agent], update);
  const page = (list: AgentListResponse) => {
    const index = list.data.findIndex((agent) => agent._id === id);
    const agent = update(list.data[index]);
    if (!agent) return list;
    const data = [...list.data];
    data[index] = agent;
    return { ...list, data };
  };
  for (const key of [QueryKeys.agents, QueryKeys.marketplaceAgents]) {
    client.setQueriesData<AgentListResponse | InfiniteData<AgentListResponse>>([key], (list) => {
      if (!list) return;
      if (!('pages' in list)) {
        const next = page(list);
        return next === list ? undefined : next;
      }
      const pages = list.pages.map(page);
      if (pages.some((p, i) => p !== list.pages[i])) return { ...list, pages };
    });
  }
}

export const useUpdateResourcePermissionsMutation = (): UseMutationResult<
  permissions.TUpdateResourcePermissionsResponse,
  Error,
  {
    resourceType: ResourceType;
    resourceId: string;
    data: permissions.TUpdateResourcePermissionsRequest;
  }
> => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ resourceType, resourceId, data }) =>
      dataService.updateResourcePermissions(resourceType, resourceId, data),
    onSuccess: ({ results }, variables) => {
      if (variables.resourceType === ResourceType.AGENT && results.public != null) {
        setAgentVisibility(queryClient, variables.resourceId, results.public);
      }
      queryClient.invalidateQueries({
        queryKey: [QueryKeys.accessRoles, variables.resourceType],
      });

      queryClient.invalidateQueries({
        queryKey: [QueryKeys.resourcePermissions, variables.resourceType, variables.resourceId],
      });

      queryClient.invalidateQueries({
        queryKey: [QueryKeys.effectivePermissions, variables.resourceType, variables.resourceId],
      });

      queryClient.invalidateQueries({
        queryKey: [QueryKeys.effectivePermissions, 'all', variables.resourceType],
      });
    },
  });
};

export const useGetEffectivePermissionsQuery = (
  resourceType: ResourceType,
  resourceId: string,
  config?: UseQueryOptions<permissions.TEffectivePermissionsResponse>,
): QueryObserverResult<permissions.TEffectivePermissionsResponse> => {
  return useQuery<permissions.TEffectivePermissionsResponse>({
    queryKey: [QueryKeys.effectivePermissions, resourceType, resourceId],
    queryFn: () => dataService.getEffectivePermissions(resourceType, resourceId),
    enabled: !!resourceType && !!resourceId,
    refetchOnWindowFocus: false,
    staleTime: 30000,
    ...config,
  });
};

export const useGetAllEffectivePermissionsQuery = (
  resourceType: ResourceType,
  config?: UseQueryOptions<permissions.TAllEffectivePermissionsResponse>,
): QueryObserverResult<permissions.TAllEffectivePermissionsResponse> => {
  return useQuery<permissions.TAllEffectivePermissionsResponse>({
    queryKey: [QueryKeys.effectivePermissions, 'all', resourceType],
    queryFn: () => dataService.getAllEffectivePermissions(resourceType),
    enabled: !!resourceType,
    refetchOnWindowFocus: false,
    staleTime: 30000,
    ...config,
  });
};

export const useGetAgentApiKeysQuery = (
  config?: UseQueryOptions<t.TAgentApiKeyListResponse>,
): QueryObserverResult<t.TAgentApiKeyListResponse> => {
  return useQuery<t.TAgentApiKeyListResponse>(
    [QueryKeys.agentApiKeys],
    () => dataService.getAgentApiKeys(),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
    },
  );
};

export const useCreateAgentApiKeyMutation = (): UseMutationResult<
  t.TAgentApiKeyCreateResponse,
  unknown,
  t.TAgentApiKeyCreateRequest
> => {
  const queryClient = useQueryClient();
  return useMutation(
    (payload: t.TAgentApiKeyCreateRequest) => dataService.createAgentApiKey(payload),
    {
      onSuccess: () => {
        queryClient.invalidateQueries([QueryKeys.agentApiKeys]);
      },
    },
  );
};

export const useDeleteAgentApiKeyMutation = (): UseMutationResult<void, unknown, string> => {
  const queryClient = useQueryClient();
  return useMutation((id: string) => dataService.deleteAgentApiKey(id), {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.agentApiKeys]);
    },
  });
};
