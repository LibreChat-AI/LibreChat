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
import type { LoadFailure } from '~/hooks/useLoadFailure';
import {
  useGetStartupConfig,
  useGetEndpointsQuery,
  useGetAgentByIdQuery,
  useListAgentsQuery,
} from '~/data-provider';
import { updateConvoInAllQueries, conversationTarget, hasRetiredSavedSpec } from '~/utils/convos';
import { pickModel, rememberedModel } from '~/utils/buildDefaultConvo';
import { navigationGenerationAtom } from '~/store/navigation';
import useLoadFailure from '~/hooks/useLoadFailure';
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
  /** The server refused the selected agent rather than failing to load it. */
  const denied = agentStatus === 403;
  /** The selected agent no longer exists, so the chat cannot reach it until another is picked. */
  const missing = agentStatus === 404;
  const ready = !readOnly && !!config && !!endpoints.data?.[endpoint] && targetReady;
  const targetError =
    (isSavedAgent && agent.isError ? agent.error : undefined) ??
    (startup.isError ? startup.error : undefined) ??
    (endpoints.isError ? endpoints.error : undefined) ??
    (needsAgent && agents.isError ? agents.error : undefined) ??
    (needsModel && models.isError ? models.error : undefined) ??
    (readOnly ? { status: 404 } : null);
  const retryRef = useRef<() => Promise<unknown>>(async () => undefined);
  retryRef.current = async () => {
    if (readOnly) return undefined;
    const tasks: Array<Promise<unknown>> = [];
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
      tasks.push(
        Promise.all([
          dataService.getConversationById(id, attempt.signal),
          endpoints.refetch({ cancelRefetch: false }),
        ]).then(([record, refreshed]) => {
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
            return { isError: true, error: targetError };
          const target = conversationTarget(record);
          setConversation((current) =>
            current && targetIdentity(current) === identity ? { ...current, ...target } : current,
          );
          if (cached) queryClient.setQueryData(key, { ...cached, ...target });
          updateConvoInAllQueries(queryClient, id, (row) =>
            targetIdentity(row) === identity ? { ...row, ...target } : row,
          );
          return refreshed;
        }),
      );
    }
    const opts = { cancelRefetch: false };
    if (startup.isError) tasks.push(startup.refetch(opts));
    if (!recover && (endpoints.isError || missingEndpoint)) tasks.push(endpoints.refetch(opts));
    if (isSavedAgent) tasks.push(agent.refetch(opts));
    if (needsAgent) {
      /** A refetch runs even while the query is disabled, so a role without access re-reads
       *  its permissions instead: access can be granted while the chat stays open. */
      if (canUseAgents) tasks.push(agents.refetch());
      else tasks.push(queryClient.invalidateQueries([QueryKeys.roles]));
    }
    if (needsModel) tasks.push(models.refetch(opts));
    return Promise.allSettled(tasks);
  };
  const isFetchingAny =
    startup.isFetching ||
    endpoints.isFetching ||
    (isSavedAgent && agent.isFetching) ||
    (needsAgent && agents.isFetching) ||
    (needsModel && models.isFetching);
  const failure: LoadFailure | null = useLoadFailure(
    {
      data: ready ? true : undefined,
      isError: failed,
      error: targetError,
      isFetching: isFetchingAny,
      refetch: () => retryRef.current(),
    },
    identity,
  );
  const retry = useCallback(() => {
    void retryRef.current();
  }, []);
  return useMemo(
    () => ({
      ready,
      failed: failed || failure != null,
      denied,
      missing,
      pending: !ready && !failed && failure == null,
      retry,
      failure,
      agent: agent.data,
    }),
    [ready, failed, failure, denied, missing, retry, agent.data],
  );
}
