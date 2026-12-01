import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import type {
  SubscriptionCreateInput,
  SubscriptionUpdateInput,
  SubscriptionsResponse,
  SubscriptionActors,
  ConnectionChoice,
  ConfirmRunGrant,
  SubscriptionRun,
  Subscription,
  RunGrantView,
  ListedWatch,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';

/** The caller's event subscriptions on one agent. Idle until the agent is saved. */
export function useEventSubscriptions(agentId?: string) {
  return useQuery<SubscriptionsResponse, unknown, Subscription[]>(
    [QueryKeys.agentEventSubscriptions, agentId],
    () => dataService.getAgentEventSubscriptions(agentId),
    {
      enabled: Boolean(agentId),
      retry: false,
      refetchOnWindowFocus: false,
      select: (res) => res.subscriptions,
    },
  );
}

/**
 * Whether this deployment can put a subscription's runs on record, read from the same answer
 * as the list. False only when the server says so: until then no event starts a run.
 */
export function useEventsRecorded(agentId?: string): boolean {
  const { data } = useQuery<SubscriptionsResponse, unknown, boolean>(
    [QueryKeys.agentEventSubscriptions, agentId],
    () => dataService.getAgentEventSubscriptions(agentId),
    {
      enabled: Boolean(agentId),
      retry: false,
      refetchOnWindowFocus: false,
      select: (res) => res.recorded !== false,
    },
  );
  return data !== false;
}

/**
 * The rules for who may start a run that this deployment can hold an event to, read from the
 * same answer as the list. Undefined until that answer is in, and from a server that does not
 * say: every rule is then taken as decided, as it was before the server said.
 */
export function useEventActors(agentId?: string): readonly SubscriptionActors[] | undefined {
  const { data } = useQuery<SubscriptionsResponse, unknown, SubscriptionActors[] | undefined>(
    [QueryKeys.agentEventSubscriptions, agentId],
    () => dataService.getAgentEventSubscriptions(agentId),
    {
      enabled: Boolean(agentId),
      retry: false,
      refetchOnWindowFocus: false,
      select: (res) => res.actors,
    },
  );
  return data;
}

/**
 * The latest runs of one subscription, the latest first. Read again whenever a card mounts and
 * on window focus: a run starts and ends on the server, so a cached answer may be a run behind.
 */
export function useEventRuns(id: string, limit = 1) {
  return useQuery<SubscriptionRun[]>(
    [QueryKeys.agentEventSubscriptionRuns, id, limit],
    () => dataService.getAgentEventSubscriptionRuns(id, limit).then((res) => res.runs),
    { retry: false, refetchOnWindowFocus: true, refetchOnMount: 'always' },
  );
}

/**
 * Marks every subscription's runs as out of date, so the cards on screen read theirs again and
 * the rest read on their next mount. Called where the client learns a run moved on: a turn the
 * server started was found or drawn, or a turn settled. Costs no request while no card shows.
 */
export function staleEventRuns(queryClient: QueryClient): void {
  void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionRuns]);
}

/** The connections of the caller's tenant a subscription can listen to. */
export function useEventConnections(enabled = true) {
  return useQuery<ConnectionChoice[]>(
    [QueryKeys.agentEventConnections],
    () => dataService.getAgentEventConnections().then((res) => res.connections),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );
}

export function useEventSubscriptionMutations(agentId?: string) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptions, agentId]);
    // An edit can leave a grant behind, so every grant this agent's subscriptions hold is read again.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrant]);
    // Whether a watch is live or paused follows its subscription, so every conversation's list is read again.
    void queryClient.invalidateQueries([QueryKeys.agentEventWatches]);
    // An edit can end a run that was waiting, so the cards' last-run lines are read again.
    staleEventRuns(queryClient);
  };
  const create = useMutation(
    [MutationKeys.createAgentEventSubscription],
    (payload: SubscriptionCreateInput) => dataService.createAgentEventSubscription(payload),
    { onSettled: refresh },
  );
  const update = useMutation(
    [MutationKeys.updateAgentEventSubscription],
    ({ id, payload }: { id: string; payload: SubscriptionUpdateInput }) =>
      dataService.updateAgentEventSubscription(id, payload),
    { onSettled: refresh },
  );
  const remove = useMutation(
    [MutationKeys.deleteAgentEventSubscription],
    (id: string) => dataService.deleteAgentEventSubscription(id),
    { onSettled: refresh },
  );
  return { create, update, remove };
}

/** The grant one subscription holds: what its runs may use. */
export function useEventGrant(id: string) {
  return useQuery<RunGrantView>(
    [QueryKeys.agentEventSubscriptionGrant, id],
    () => dataService.getAgentEventSubscriptionGrant(id),
    { retry: false, refetchOnWindowFocus: true },
  );
}

export function useEventGrantMutations(id: string) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrant, id]);
    // Tool access given or taken back decides how a waiting or later run ends.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionRuns, id]);
  };
  const confirm = useMutation(
    [MutationKeys.confirmAgentEventSubscriptionGrant, id],
    (payload: ConfirmRunGrant) => dataService.confirmAgentEventSubscriptionGrant(id, payload),
    { onSettled: refresh },
  );
  const revoke = useMutation(
    [MutationKeys.revokeAgentEventSubscriptionGrant, id],
    (revision: string) => dataService.revokeAgentEventSubscriptionGrant(id, revision),
    { onSettled: refresh },
  );
  return { confirm, revoke };
}

/** The pull requests a conversation follows. Read again on focus, since a run may add one. */
export function useEventWatches(conversationId?: string, enabled = true) {
  return useQuery<ListedWatch[]>(
    [QueryKeys.agentEventWatches, conversationId],
    () => dataService.getAgentEventWatches(conversationId ?? '').then((res) => res.watches),
    { enabled: enabled && Boolean(conversationId), retry: false, refetchOnWindowFocus: true },
  );
}

export function useStopWatch(conversationId?: string) {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.deleteAgentEventWatch],
    (id: string) => dataService.deleteAgentEventWatch(id),
    {
      onSettled: () => {
        void queryClient.invalidateQueries([QueryKeys.agentEventWatches, conversationId]);
      },
    },
  );
}
