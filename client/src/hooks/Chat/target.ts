import { useEffect, useMemo, useCallback, useRef } from 'react';
import { getDefaultStore } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { useGetEndpointModelsQuery } from 'librechat-data-provider/react-query';
import {
  QueryKeys,
  dataService,
  Permissions,
  PermissionBits,
  PermissionTypes,
  isAgentsEndpoint,
  isEphemeralAgentId,
  isRetiredEndpoint,
} from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { Dispatch, SetStateAction } from 'react';
import type { Preference } from '~/utils/buildDefaultConvo';
import {
  useGetStartupConfig,
  useGetEndpointsQuery,
  useGetAgentByIdQuery,
  useListAgentsQuery,
} from '~/data-provider';
import { updateConvoInAllQueries, conversationTarget, hasRetiredSavedSpec } from '~/utils/convos';
import { pickModel, rememberedModel } from '~/utils/buildDefaultConvo';
import { navigationGenerationAtom } from '~/store/navigation';
import { getResponseStatus } from '~/utils/errors';
import useHasAccess from '../Roles/useHasAccess';

const viewAgents = { requiredPermission: PermissionBits.VIEW };

export function targetIdentity(conversation: TConversation | null | undefined): string {
  return JSON.stringify([
    conversation?.conversationId,
    conversation?.endpoint,
    conversation?.spec,
    conversation?.model,
    conversation?.agent_id,
  ]);
}

/** Resolves the active target. Discovery may fill a missing choice, never replace one. */
export default function useTarget(
  conversation: (TConversation & Preference) | null,
  setConversation: Dispatch<SetStateAction<TConversation | null>>,
) {
  const queryClient = useQueryClient();
  const startup = useGetStartupConfig();
  const config = startup.data;
  const endpoints = useGetEndpointsQuery();
  const endpoint = conversation?.endpoint ?? '';
  const readOnly = isRetiredEndpoint(endpoint) || isRetiredEndpoint(conversation?.endpointType);
  const isAgent = !readOnly && isAgentsEndpoint(endpoint);
  const agentId = isAgent ? conversation?.agent_id : undefined;
  const isSavedAgent = !!agentId && !isEphemeralAgentId(agentId);
  const agent = useGetAgentByIdQuery(agentId, { enabled: isSavedAgent });
  const needsAgent = isAgent && !agentId;
  const canUseAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const needsModel = !!endpoint && !isSavedAgent && !readOnly && !conversation?.model;
  const agents = useListAgentsQuery(viewAgents, { enabled: needsAgent });
  const models = useGetEndpointModelsQuery(endpoint, {
    enabled: needsModel && !needsAgent && !!endpoints.data?.[endpoint],
  });
  const identity = targetIdentity(conversation);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const recovery = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => recovery.current?.abort(), [identity]);
  const defaultAgent = needsAgent ? agents.data?.data[0]?.id : undefined;
  const defaultModel = needsModel
    ? pickModel(models.data?.[endpoint], conversation?.[rememberedModel])
    : undefined;
  useEffect(() => {
    const patch: Partial<TConversation> = {};
    if (defaultAgent) patch.agent_id = defaultAgent;
    if (defaultModel) patch.model = defaultModel;
    if (Object.keys(patch).length === 0) return;
    setConversation((current) => {
      if (targetIdentity(current) !== identity || !current) return current;
      if (Object.entries(patch).every(([key, value]) => current[key] === value)) return current;
      const next: TConversation & Preference = { ...current, ...patch };
      delete next[rememberedModel];
      return next;
    });
  }, [identity, defaultAgent, defaultModel, setConversation]);

  let targetReady = !!conversation?.model && (!isAgent || !!agentId);
  if (isSavedAgent) targetReady = agent.data != null && !agent.isError;
  const empty =
    (needsModel && models.isSuccess && !defaultModel) ||
    (needsAgent && agents.isSuccess && !defaultAgent);
  const missingEndpoint = endpoints.isSuccess && !!endpoint && !endpoints.data?.[endpoint];
  const failed =
    readOnly ||
    empty ||
    startup.isError ||
    endpoints.isError ||
    missingEndpoint ||
    (isSavedAgent && agent.isError) ||
    (needsAgent && (agents.isError || !canUseAgents)) ||
    (needsModel && models.isError);
  const agentStatus = isSavedAgent && agent.isError ? getResponseStatus(agent.error) : undefined;
  /** The server refused the selected agent rather than failing to load it. Retry still applies:
   *  access can be granted while the chat stays open. */
  const denied = agentStatus === 403;
  /** The selected agent no longer exists, so the chat cannot reach it until another is picked. */
  const missing = agentStatus === 404;
  const ready = !readOnly && !!config && !!endpoints.data?.[endpoint] && targetReady;
  const retryRef = useRef(() => {});
  retryRef.current = () => {
    if (readOnly) return;
    const id = conversation?.conversationId;
    const recover = !!conversation && hasRetiredSavedSpec(conversation, endpoints.data);
    if (recover && id) {
      recovery.current?.abort();
      const attempt = new AbortController();
      recovery.current = attempt;
      const route = window.location.pathname + window.location.search;
      const store = getDefaultStore();
      const navigation = store.get(navigationGenerationAtom);
      const key = [QueryKeys.conversation, id];
      const cached = queryClient.getQueryData<TConversation>(key);
      void Promise.all([
        dataService.getConversationById(id, attempt.signal),
        endpoints.refetch({ cancelRefetch: false }),
      ])
        .then(([record, refreshed]) => {
          if (
            attempt.signal.aborted ||
            currentIdentity.current !== identity ||
            store.get(navigationGenerationAtom) !== navigation ||
            window.location.pathname + window.location.search !== route ||
            queryClient.getQueryData<TConversation>(key) !== cached ||
            record.targetResolutionFailed ||
            record.conversationId !== id ||
            record.spec !== conversation.spec ||
            !record.endpoint ||
            !refreshed.data?.[record.endpoint] ||
            !!refreshed.data[endpoint] ||
            !record.model
          )
            return;
          const target = conversationTarget(record);
          setConversation((current) =>
            current && targetIdentity(current) === identity ? { ...current, ...target } : current,
          );
          if (cached) queryClient.setQueryData(key, { ...cached, ...target });
          updateConvoInAllQueries(queryClient, id, (row) =>
            targetIdentity(row) === identity ? { ...row, ...target } : row,
          );
        })
        .catch(() => {});
    }
    if (startup.isError) void startup.refetch();
    if (!recover && (endpoints.isError || missingEndpoint)) void endpoints.refetch();
    if (isSavedAgent) void agent.refetch();
    if (needsAgent) {
      /** A refetch runs even while the query is disabled, so a role without access re-reads
       *  its permissions instead: access can be granted while the chat stays open. */
      if (canUseAgents) void agents.refetch();
      else void queryClient.invalidateQueries([QueryKeys.roles]);
    }
    if (needsModel) void models.refetch();
  };
  const retry = useCallback(() => retryRef.current(), []);
  return useMemo(
    () => ({
      ready,
      failed,
      denied,
      missing,
      pending: !ready && !failed,
      retry,
      agent: agent.data,
    }),
    [ready, failed, denied, missing, retry, agent.data],
  );
}
