import { useAtomValue, useStore } from 'jotai';
import { DynamicQueryKeys, MutationKeys, QueryKeys, dataService } from 'librechat-data-provider';
import {
  useIsMutating,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  TConversation,
  CodeEnvironmentUserSettings,
  TCodeEnvironmentMoveRequest,
  TCodeEnvironmentMoveResponse,
  TCodeEnvironmentPairingResponse,
  TCodeEnvironmentStatusResponse,
  TCodeEnvironmentsResponse,
} from 'librechat-data-provider';
import type { QueryFilters, UseQueryOptions } from '@tanstack/react-query';
import type { SetterOrUpdater } from 'recoil';
import type { CodeEnvironmentReconciliationRequest } from '~/store/codeEnvironmentReconciliation';
import {
  CONVERSATION_LIST_KEYS,
  updateConvoInAllQueries,
  getCodeWorkspaceErrorReason,
  getResponseStatus,
} from '~/utils';
import { codeEnvironmentReconciliationsAtom } from '~/store/codeEnvironmentReconciliation';
import { hasSameCodeDecision } from '~/hooks/Agents/codeDecision';
import { mergeDraftApproval } from '~/utils/draftApproval';
import { retryTransientQuery } from './retry';
import { useAnyFetching } from './fetching';

export type CodeEnvironmentPairingResponse = TCodeEnvironmentPairingResponse;

export function useCodeEnvironmentsQuery(
  enabled = true,
  options?: Pick<UseQueryOptions<TCodeEnvironmentsResponse>, 'refetchInterval'>,
) {
  return useQuery<TCodeEnvironmentsResponse>(
    [QueryKeys.codeEnvironments],
    () => dataService.getCodeEnvironments(),
    { enabled, ...options },
  );
}

function codeEnvironmentStatusOptions(id: string, enabled: boolean) {
  return {
    queryKey: DynamicQueryKeys.codeEnvironmentStatus(id),
    queryFn: (): Promise<TCodeEnvironmentStatusResponse> =>
      dataService.getCodeEnvironmentStatus(id),
    enabled: enabled && id.length > 0,
    staleTime: 10_000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    retry: retryTransientQuery,
  };
}

/** A menu only observes the allowed alternatives while open. It shares a fresh status
 * with the composer and lets Query cancel the read when its last observer leaves. */
export function useWorkspaceAlternative(id: string, enabled: boolean) {
  return useQuery({
    ...codeEnvironmentStatusOptions(id, enabled),
    queryFn: ({ signal }) => dataService.getCodeEnvironmentStatus(id, signal),
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export function useCodeEnvironmentStatusQuery(id: string, enabled = true) {
  return useQuery(codeEnvironmentStatusOptions(id, enabled));
}

export function useCodeEnvironmentStatusQueries(
  ids: string[],
  enabled = true,
  options?: Pick<UseQueryOptions, 'notifyOnChangeProps'>,
) {
  return useQueries({
    queries: ids.map((id) => ({ ...codeEnvironmentStatusOptions(id, enabled), ...options })),
  });
}

/** Refresh discovery, not the conversation draft or expanded agent editor records. */
const isWorkspaceDiscovery: NonNullable<QueryFilters['predicate']> = ({ queryKey }) =>
  queryKey[0] === QueryKeys.endpoints ||
  queryKey[0] === QueryKeys.agents ||
  queryKey[0] === QueryKeys.codeEnvironments ||
  (queryKey[0] === QueryKeys.agent && queryKey.length === 2);

export function useCodeWorkspaceRefresh() {
  const queryClient = useQueryClient();
  const isRefreshing = useAnyFetching({ predicate: isWorkspaceDiscovery });
  return {
    isRefreshing,
    refresh: () => queryClient.invalidateQueries({ predicate: isWorkspaceDiscovery }),
    // Opening the menu may discover a new machine. Its status belongs to the menu's
    // observer, which can reuse a recent result and stops when the reader closes it.
    discover: () =>
      queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[2] !== 'status' && isWorkspaceDiscovery(query),
      }),
  };
}

export function usePairCodeEnvironmentMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    TCodeEnvironmentPairingResponse,
    Error,
    { name: string; controlPlaneId: string }
  >([MutationKeys.pairCodeEnvironment], dataService.pairCodeEnvironment, {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.codeEnvironments]);
      queryClient.invalidateQueries([QueryKeys.endpoints]);
    },
  });
}

export function useDeleteCodeEnvironmentMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    { environment: TCodeEnvironmentsResponse['environments'][number] },
    Error,
    string
  >([MutationKeys.deleteCodeEnvironment], dataService.deleteCodeEnvironment, {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.codeEnvironments]);
      queryClient.invalidateQueries([QueryKeys.endpoints]);
    },
  });
}

export function useUpdateCodeEnvironmentSettingsMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    { environment: TCodeEnvironmentsResponse['environments'][number] },
    Error,
    { id: string; settings: CodeEnvironmentUserSettings }
  >([MutationKeys.updateCodeEnvironmentSettings], dataService.updateCodeEnvironmentSettings, {
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.codeEnvironments]);
      queryClient.invalidateQueries([QueryKeys.endpoints]);
    },
  });
}

/** Pending and failed authoritative reads both leave the local decision unconfirmed. */
export function useConversationCodeEnvironmentRecovery(conversationId?: string | null) {
  const reconciliations = useAtomValue(codeEnvironmentReconciliationsAtom);
  return conversationId == null ? undefined : reconciliations.get(conversationId);
}

/** Block pending transitions and unresolved decision reads for this conversation only. */
export function useIsReplacingConversationCodeEnvironment(conversationId?: string | null): boolean {
  const recovery = useConversationCodeEnvironmentRecovery(conversationId);
  const pending =
    useIsMutating({
      predicate: (mutation) =>
        [
          MutationKeys.moveConversationCodeEnvironment,
          'reconcileConversationCodeEnvironment',
        ].includes(String(mutation.options.mutationKey?.[0])) &&
        conversationId != null &&
        (mutation.state.variables as TCodeEnvironmentMoveRequest | undefined)?.conversationId ===
          conversationId,
    }) > 0;
  return recovery != null || pending;
}

/** Keeps every cached copy of the conversation on the decision the server just persisted. */
export function useMoveConversationCodeEnvironmentMutation(
  setConversation?: SetterOrUpdater<TConversation | null>,
) {
  const queryClient = useQueryClient();
  const { mutateAsync: reconcile } =
    useReconcileConversationCodeEnvironmentMutation(setConversation);
  return useMutation<TCodeEnvironmentMoveResponse, Error, TCodeEnvironmentMoveRequest>(
    [MutationKeys.moveConversationCodeEnvironment],
    dataService.moveConversationCodeEnvironment,
    {
      onError: async (error, { conversationId, from }) => {
        const status = getResponseStatus(error);
        if (getCodeWorkspaceErrorReason(error) !== 'locked' && status != null && status < 500) {
          return;
        }
        // A conflict or lost response does not establish which decision the server holds.
        // Keep this in the mutation, not a component callback that navigation can discard.
        try {
          await reconcile({
            conversationId,
            attempted: {
              codeEnvironmentMode: from.length > 0 ? 'attached' : 'without_attached',
              codeWorkspaces: from.length > 0 ? from : undefined,
            },
          });
        } catch {
          // The conversation-scoped recovery state retains the failed read and offers retry.
        }
      },
      onSuccess: async ({ conversationId, codeEnvironmentMode, codeWorkspaces }) => {
        /** A read already in flight could land after this write and restore the replaced decision. */
        await Promise.all(
          [[QueryKeys.conversation, conversationId], [QueryKeys.pinnedConversations]]
            .concat(CONVERSATION_LIST_KEYS.map((listKey) => [listKey]))
            .map((queryKey) => queryClient.cancelQueries({ queryKey })),
        );
        const applyDecision = (conversation: TConversation): TConversation => ({
          ...conversation,
          codeEnvironmentMode,
          codeWorkspaces,
        });
        updateConvoInAllQueries(queryClient, conversationId, applyDecision);
        setConversation?.((current) =>
          current?.conversationId === conversationId ? applyDecision(current) : current,
        );
        queryClient.setQueryData<TConversation | undefined>(
          [QueryKeys.conversation, conversationId],
          (conversation) => (conversation == null ? conversation : applyDecision(conversation)),
        );
      },
    },
  );
}

/** A terminal error does not say whether the server persisted the attempted decision. Read it,
 * rather than rolling back a decision a failed turn may already have established. */
export function useReconcileConversationCodeEnvironmentMutation(
  setConversation?: SetterOrUpdater<TConversation | null>,
) {
  const queryClient = useQueryClient();
  const store = useStore();
  return useMutation({
    mutationKey: ['reconcileConversationCodeEnvironment'],
    onMutate: (request: CodeEnvironmentReconciliationRequest) => {
      const token = Symbol();
      store.set(codeEnvironmentReconciliationsAtom, (current) =>
        new Map(current).set(request.conversationId, { request, token, status: 'pending' }),
      );
      return { token };
    },
    mutationFn: async ({ conversationId }: CodeEnvironmentReconciliationRequest) => {
      const queryKey = [QueryKeys.conversation, conversationId];
      await queryClient.cancelQueries({ queryKey });
      return queryClient.fetchQuery(
        queryKey,
        async (request) => {
          const persisted = await dataService.getConversationById(conversationId);
          if (persisted?.conversationId !== conversationId) {
            throw new Error(
              'Conversation decision reconciliation returned a different conversation',
            );
          }
          // Let the recovery read finish across navigation, but ignore explicitly canceled reads.
          request.signal?.throwIfAborted();
          return mergeDraftApproval(queryClient, persisted);
        },
        { staleTime: 0 },
      );
    },
    onSuccess: (persisted, { conversationId, attempted }, context) => {
      if (
        store.get(codeEnvironmentReconciliationsAtom).get(conversationId)?.token !== context?.token
      ) {
        return;
      }
      const apply = (current: TConversation): TConversation =>
        current.conversationId === conversationId && hasSameCodeDecision(current, attempted)
          ? {
              ...current,
              codeEnvironmentMode: persisted.codeEnvironmentMode,
              codeWorkspaces: persisted.codeWorkspaces,
            }
          : current;
      updateConvoInAllQueries(queryClient, conversationId, apply);
      setConversation?.((current) => (current == null ? current : apply(current)));
      store.set(codeEnvironmentReconciliationsAtom, (current) => {
        const next = new Map(current);
        next.delete(conversationId);
        return next;
      });
    },
    onError: (_error, { conversationId }, context) => {
      store.set(codeEnvironmentReconciliationsAtom, (current) => {
        const recovery = current.get(conversationId);
        if (recovery == null || recovery.token !== context?.token) return current;
        return new Map(current).set(conversationId, { ...recovery, status: 'error' });
      });
    },
  });
}
