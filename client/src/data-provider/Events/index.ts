import { useMemo } from 'react';
import { QueryKeys, MutationKeys, dataService } from 'librechat-data-provider';
import { useQuery, useMutation, useQueryClient, useInfiniteQuery } from '@tanstack/react-query';
import type {
  SubscriptionTestResult,
  EventActivityPage,
  EventSourceCreateRequest,
  ConnectionTokenRequest,
  ConnectionBindRequest,
  DeadLetterParams,
  InstallProvider,
  EventSources,
  AdminConnection,
  DeadLetterPage,
  ConnectionStatus,
  EventSetupAccess,
  AdminConnections,
  ConnectionUsage,
  SubscriptionCreateInput,
  SubscriptionUpdateInput,
  SubscriptionGrantStates,
  SubscriptionsResponse,
  SubscriptionActors,
  ConnectionChoice,
  ConfirmRunGrant,
  SubscriptionRun,
  ManualSubscriptionRun,
  Subscription,
  RunGrantView,
  ListedWatch,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';

/** The caller's event subscriptions on one agent. Idle until the agent is saved. */
export function useEventSubscriptions(agentId?: string) {
  return useQuery<SubscriptionsResponse, unknown, Subscription[]>(
    // Coerce undefined to '' so disabled per-agent queries never collide on JSON hash with
    // useAllEventSubscriptions' [key, null] entry (which would leave queryKey[1] === undefined).
    [QueryKeys.agentEventSubscriptions, agentId ?? ''],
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
 * Every event subscription the caller owns, across their agents, with what the deployment says
 * of them (the actor rules it can decide, whether it fills in placeholders).
 */
export function useAllEventSubscriptions(enabled = true, refetchOnWindowFocus = false) {
  return useQuery<SubscriptionsResponse>(
    [QueryKeys.agentEventSubscriptions, null],
    () => dataService.getAgentEventSubscriptions(),
    { enabled, retry: false, refetchOnWindowFocus },
  );
}

/**
 * What the latest events did across every subscription the caller owns, or, with `tenant`,
 * across the tenant's for whoever manages events, the latest first and page by page.
 */
export function useEventActivityFeed(scope: 'mine' | 'tenant', enabled = true) {
  return useInfiniteQuery<EventActivityPage>(
    [QueryKeys.agentEventActivity, scope],
    ({ pageParam }) =>
      scope === 'tenant'
        ? dataService.getAgentEventSetupActivity(pageParam as string | undefined)
        : dataService.getAgentEventActivity(pageParam as string | undefined),
    {
      enabled,
      retry: false,
      refetchOnWindowFocus: true,
      refetchOnMount: 'always',
      getNextPageParam: (last) => last.next,
    },
  );
}

/**
 * Whether this deployment can put a subscription's runs on record, read from the same answer
 * as the list. False only when the server says so: until then no event starts a run.
 */
export function useEventsRecorded(agentId?: string): boolean {
  const { data } = useQuery<SubscriptionsResponse, unknown, boolean>(
    [QueryKeys.agentEventSubscriptions, agentId ?? ''],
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
    [QueryKeys.agentEventSubscriptions, agentId ?? ''],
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
 * Whether this deployment fills in `{{field}}` placeholders in a subscription's instructions,
 * read from the same answer as the list. False until that answer is in, and from a server that
 * does not say: it keeps the braces as written.
 */
export function useEventPlaceholders(agentId?: string): boolean {
  const { data } = useQuery<SubscriptionsResponse, unknown, boolean>(
    [QueryKeys.agentEventSubscriptions, agentId ?? ''],
    () => dataService.getAgentEventSubscriptions(agentId),
    {
      enabled: Boolean(agentId),
      retry: false,
      refetchOnWindowFocus: false,
      select: (res) => res.placeholders === true,
    },
  );
  return data === true;
}

/**
 * The most conditions one subscription may hold on this deployment, read from the same answer
 * as the list. Undefined until that answer is in, and from a server that does not say.
 */
export function useEventRuleLimit(agentId?: string): number | undefined {
  const { data } = useQuery<SubscriptionsResponse, unknown, number | undefined>(
    [QueryKeys.agentEventSubscriptions, agentId ?? ''],
    () => dataService.getAgentEventSubscriptions(agentId),
    {
      enabled: Boolean(agentId),
      retry: false,
      refetchOnWindowFocus: false,
      select: (res) => res.rules,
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
 * What one subscription's events did, the latest first, page by page. Read again on mount and
 * on window focus, as the runs are: an event arrives and a run moves on on the server.
 */
export function useEventActivity(id: string, enabled = true) {
  return useInfiniteQuery<EventActivityPage>(
    [QueryKeys.agentEventSubscriptionActivity, id],
    ({ pageParam }) =>
      dataService.getAgentEventSubscriptionActivity(id, pageParam as string | undefined),
    {
      enabled,
      retry: false,
      refetchOnWindowFocus: true,
      refetchOnMount: 'always',
      getNextPageParam: (last) => last.next,
    },
  );
}

export function useEventRun(id: string) {
  return useMutation(
    [MutationKeys.runAgentEventSubscription, id],
    (expectedRevision: number) => dataService.runAgentEventSubscription(id, { expectedRevision }),
    {
      retry: false,
    },
  );
}

// A click gets at most twelve non-overlapping reads, not a polling loop on the editor or list.
const RECEIPT_READS = 12;
export function useEventReceipt(id: string, key?: string) {
  const client = useQueryClient();
  const query = useQuery<ManualSubscriptionRun>(
    [QueryKeys.agentEventSubscriptionReceipt, id, key],
    ({ signal }) =>
      dataService.getAgentEventSubscriptionReceipt(id, key ?? '', { signal, timeout: 5000 }),
    {
      enabled: key != null,
      retry: false,
      cacheTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchIntervalInBackground: true,
      refetchInterval: (data, query) =>
        (data == null || data.status === 'pending') &&
        query.state.dataUpdateCount + query.state.errorUpdateCount < RECEIPT_READS
          ? 1500
          : false,
      onSuccess: (receipt) => {
        if (receipt.status === 'pending') return;
        void client.invalidateQueries([QueryKeys.agentEventSubscriptionRuns, id]);
        void client.invalidateQueries([QueryKeys.agentEventSubscriptionActivity, id], {
          refetchType: 'none',
        });
        void client.invalidateQueries([QueryKeys.agentEventActivity], { refetchType: 'none' });
      },
    },
  );
  const terminal = query.data != null && query.data.status !== 'pending';
  const { dataUpdateCount = 0, errorUpdateCount = 0 } =
    client.getQueryState([QueryKeys.agentEventSubscriptionReceipt, id, key]) ?? {};
  const fetching = query.isFetching;
  return {
    receipt: query.data,
    checking:
      key != null && !terminal && (fetching || dataUpdateCount + errorUpdateCount < RECEIPT_READS),
  };
}

/** Runs a sample of one event type through a subscription's rules; nothing is started. */
export function useEventTest(id: string) {
  return useMutation<SubscriptionTestResult, unknown, string>(
    [MutationKeys.testAgentEventSubscription, id],
    (type) => dataService.testAgentEventSubscription(id, { type }),
  );
}

/**
 * Marks every subscription's runs as out of date, so the cards on screen read theirs again and
 * the rest read on their next mount. Called where the client learns a run moved on: a turn the
 * server started was found or drawn, or a turn settled. Costs no request while no card shows.
 */
export function staleEventRuns(queryClient: QueryClient): void {
  void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionRuns]);
  // An open activity list shows the same runs, so it reads them again too.
  void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionActivity]);
  void queryClient.invalidateQueries([QueryKeys.agentEventActivity]);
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
  const refresh = (targetAgentId?: string) => {
    const scoped = targetAgentId ?? agentId;
    if (scoped != null) {
      void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptions, scoped]);
    } else {
      // A caller without an agent scope (such as the panel list) refreshes every per-agent key too.
      void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptions]);
    }
    // The Automations panel and views read every agent's subscriptions together under the null key.
    void queryClient.invalidateQueries({
      queryKey: [QueryKeys.agentEventSubscriptions, null],
      exact: true,
    });
    // An edit can leave a grant behind, so every grant this agent's subscriptions hold is read again.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrant]);
    // A choice is checked against the offer it was made from: one turned down needs a new offer.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionOffer]);
    // And so is the list's read of every grant's state, which a new or deleted one changes too.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrants]);
    // Whether a watch is live or paused follows its subscription, so every conversation's list is read again.
    void queryClient.invalidateQueries([QueryKeys.agentEventWatches]);
    // An edit can end a run that was waiting, so the cards' last-run lines are read again.
    staleEventRuns(queryClient);
  };
  const create = useMutation(
    [MutationKeys.createAgentEventSubscription],
    (payload: SubscriptionCreateInput) => dataService.createAgentEventSubscription(payload),
    { onSettled: (_data, _error, payload) => refresh(payload.agentId) },
  );
  const update = useMutation(
    [MutationKeys.updateAgentEventSubscription],
    ({ id, payload }: { id: string; payload: SubscriptionUpdateInput; agentId?: string }) =>
      dataService.updateAgentEventSubscription(id, payload),
    { onSettled: (data, _error, variables) => refresh(data?.agentId ?? variables.agentId) },
  );
  const remove = useMutation(
    [MutationKeys.deleteAgentEventSubscription],
    (id: string) => dataService.deleteAgentEventSubscription(id),
    { onSettled: () => refresh() },
  );
  return { create, update, remove };
}

/** The grant one subscription holds: what its runs may use. */
export function useEventGrant(id: string, enabled = true) {
  return useQuery<RunGrantView>(
    [QueryKeys.agentEventSubscriptionGrant, id],
    () => dataService.getAgentEventSubscriptionGrant(id),
    { enabled: enabled && Boolean(id), retry: false, refetchOnWindowFocus: true },
  );
}

/** What a new subscription of this agent could be allowed. Idle until an agent is chosen. */
export function useEventOffer(agentId: string, enabled = true) {
  return useQuery<RunGrantView>(
    [QueryKeys.agentEventSubscriptionOffer, agentId],
    () => dataService.getAgentEventSubscriptionOffer(agentId),
    {
      enabled: enabled && agentId !== '',
      retry: false,
      // The list under the owner's hands changes only when a create was turned down for it.
      cacheTime: 0,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );
}

/** How a grant stands, and when it was given and ends while it is in force. */
export interface GrantStanding {
  state: RunGrantView['state'];
  endsAt?: number;
  givenAt?: number;
}

/**
 * The state of the grant every subscription the caller owns holds, by subscription id, read in
 * one request so a list can group the ones that need attention before it renders. Empty while
 * disabled, loading or failed; a subscription whose grant could not be read is absent.
 */
export function useEventGrantStates(enabled = true): Map<string, GrantStanding> {
  const query = useQuery<SubscriptionGrantStates>(
    [QueryKeys.agentEventSubscriptionGrants],
    () => dataService.getAgentEventSubscriptionGrants(),
    { enabled, retry: false, refetchOnWindowFocus: true },
  );
  const grants = query.data;
  return useMemo(() => {
    const standings = new Map<string, GrantStanding>();
    if (!enabled || grants == null) return standings;
    for (const [id, state] of Object.entries(grants.states))
      standings.set(id, {
        state,
        endsAt: grants.ends?.[id],
        givenAt: grants.given?.[id],
      });
    return standings;
  }, [enabled, grants]);
}

export function useEventGrantMutations(id: string) {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrant, id]);
    // The list's attention badges read every grant's state together.
    void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptionGrants]);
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

/** The pull requests and issues a conversation follows. Read again on focus, since a run may add one. */
export function useEventWatches(conversationId?: string, enabled = true) {
  return useQuery<ListedWatch[]>(
    [QueryKeys.agentEventWatches, conversationId],
    () => dataService.getAgentEventWatches(conversationId ?? '').then((res) => res.watches),
    { enabled: enabled && Boolean(conversationId), retry: false, refetchOnWindowFocus: true },
  );
}

/** What chats follow under one trigger, the latest first. */
export function useFollowedItems(subscription: string, enabled = true) {
  return useQuery<ListedWatch[]>(
    [QueryKeys.agentEventWatches, 'subscription', subscription],
    () => dataService.getAgentEventSubscriptionWatches(subscription).then((res) => res.watches),
    { enabled, retry: false, refetchOnWindowFocus: true },
  );
}

/** Lets the turns of one followed item use what its trigger allows. */
export function useAllowWatch() {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.allowAgentEventWatch],
    (id: string) => dataService.allowAgentEventWatch(id),
    { onSettled: () => queryClient.invalidateQueries([QueryKeys.agentEventWatches]) },
  );
}

export function useStopWatch(conversationId?: string) {
  const queryClient = useQueryClient();
  return useMutation(
    [MutationKeys.deleteAgentEventWatch],
    (id: string) => dataService.deleteAgentEventWatch(id),
    {
      onSettled: () => {
        void queryClient.invalidateQueries(
          conversationId == null
            ? [QueryKeys.agentEventWatches]
            : [QueryKeys.agentEventWatches, conversationId],
        );
      },
    },
  );
}

/**
 * The caller's event grants. They only decide what is shown: every setup request is checked
 * again where it is served. Kept for the session, as a grant changes rarely.
 */
export function useEventSetupAccess(enabled = true) {
  return useQuery<EventSetupAccess>(
    [QueryKeys.agentEventSetupAccess],
    () => dataService.getAgentEventSetupAccess(),
    {
      enabled,
      retry: false,
      retryOnMount: false,
      refetchOnWindowFocus: false,
      staleTime: 5 * 60 * 1000,
    },
  );
}

/** The tenant's connections as whoever sets events up sees them. Needs `read:events`. */
/** A removed connection stays in the answer until its webhooks are gone; no list shows it. */
const kept = (list: AdminConnections): AdminConnections => ({
  ...list,
  connections: list.connections.filter((one) => !one.removing),
});

export function useEventSetupConnections(enabled = true) {
  return useQuery<AdminConnections>(
    [QueryKeys.agentEventSetupConnections],
    () => dataService.getAgentEventSetupConnections(),
    { enabled, retry: false, refetchOnWindowFocus: true, select: kept },
  );
}

/** What a connection's removal would stop, read when the question is asked. */
export function useEventConnectionUsage(id: string, enabled = true) {
  return useQuery<ConnectionUsage>(
    [QueryKeys.agentEventConnectionUsage, id],
    () => dataService.getAgentEventConnectionUsage(id),
    { enabled, retry: false, refetchOnWindowFocus: false, staleTime: 0 },
  );
}

/** Everything a change to a connection can make stale. */
export function refreshConnections(queryClient: QueryClient) {
  const setup = queryClient.invalidateQueries([QueryKeys.agentEventSetupConnections]);
  void queryClient.invalidateQueries([QueryKeys.agentEventSources]);
  // The picker in the Events panel, and what each subscription and watch can still do.
  void queryClient.invalidateQueries([QueryKeys.agentEventConnections]);
  void queryClient.invalidateQueries([QueryKeys.agentEventSubscriptions]);
  void queryClient.invalidateQueries([QueryKeys.agentEventWatches]);
  void queryClient.invalidateQueries([QueryKeys.agentEventConnectionUsage]);
  return setup;
}

/**
 * Binds the installation a provider's callback named. The callback carries a code that can be
 * redeemed once, so the post is held as a query: one request per callback however often its
 * view mounts, the answer kept for a view that mounts again, and sent again only when asked.
 * `id` names the callback without holding anything from it.
 */
export function useEventBind(payload: ConnectionBindRequest | undefined, id: number) {
  const queryClient = useQueryClient();
  return useQuery<AdminConnection>(
    [QueryKeys.agentEventConnectionBind, id, payload?.provider, payload?.installation],
    async () => {
      if (payload == null) {
        throw new Error('no callback to bind');
      }
      try {
        return await dataService.bindAgentEventConnection(payload);
      } finally {
        refreshConnections(queryClient);
      }
    },
    {
      enabled: payload != null,
      retry: false,
      retryOnMount: false,
      staleTime: Infinity,
      cacheTime: Infinity,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  );
}

export function useEventSetupMutations() {
  const queryClient = useQueryClient();
  const refresh = () => void refreshConnections(queryClient);
  const install = useMutation([MutationKeys.startAgentEventInstall], (provider: InstallProvider) =>
    dataService.startAgentEventInstall({ provider }),
  );
  const mark = useMutation(
    [MutationKeys.markAgentEventConnection],
    ({ id, status }: { id: string; status: ConnectionStatus }) =>
      dataService.markAgentEventConnection(id, { status }),
    { onSettled: refresh },
  );
  const remove = useMutation(
    [MutationKeys.removeAgentEventConnection],
    (id: string) => dataService.removeAgentEventConnection(id),
    { onSettled: refresh },
  );
  return { install, mark, remove };
}

/**
 * Adding a GitHub token connection sends the token. The mutation keeps nothing once it settles
 * (`cacheTime: 0`), and the form resets it, so the token is held no longer than it is typed.
 */
export function useEventTokenMutations() {
  const queryClient = useQueryClient();
  const refresh = () => void refreshConnections(queryClient);
  const create = useMutation(
    [MutationKeys.createAgentEventToken],
    (payload: ConnectionTokenRequest) => dataService.createAgentEventTokenConnection(payload),
    { onSettled: refresh, cacheTime: 0 },
  );
  const remove = useMutation(
    [MutationKeys.removeAgentEventToken],
    (id: string) => dataService.removeAgentEventTokenConnection(id),
    { onSettled: refresh },
  );
  /** Drops every settled add, and the token it sent, from the page and the mutation cache. */
  const forget = () => {
    create.reset();
    const cache = queryClient.getMutationCache();
    for (const held of cache.findAll({
      mutationKey: [MutationKeys.createAgentEventToken],
      exact: true,
    })) {
      if (held.state.status !== 'loading') cache.remove(held);
    }
  };
  return { create, remove, forget };
}

/** The tenant's webhook sources. None of them carries a secret. Needs `read:events`. */
export function useEventSources(enabled = true) {
  return useQuery<EventSources>(
    [QueryKeys.agentEventSources],
    () => dataService.getAgentEventSources(),
    {
      enabled,
      retry: false,
      refetchOnWindowFocus: true,
    },
  );
}

/** The mutations whose answers hold a source's secret. */
const SECRET_KEYS = [MutationKeys.createAgentEventSource, MutationKeys.rotateAgentEventSource];

/**
 * Adding a source and rotating its secret answer with the secret, the one time it is shown.
 * `forget` drops both answers from the page and from the mutation cache at once: a reset
 * alone only lets go of the component's hold, and the cache would keep the answer while the
 * component lives. Nothing outlives the component that showed it either (`cacheTime: 0`).
 */
export function useEventSourceMutations() {
  const queryClient = useQueryClient();
  const refresh = () => void refreshConnections(queryClient);
  const once = { onSettled: refresh, cacheTime: 0 };
  const create = useMutation(
    [MutationKeys.createAgentEventSource],
    (payload: EventSourceCreateRequest) => dataService.createAgentEventSource(payload),
    once,
  );
  const rotate = useMutation(
    [MutationKeys.rotateAgentEventSource],
    (id: string) => dataService.rotateAgentEventSource(id),
    once,
  );
  const retire = useMutation(
    [MutationKeys.retireAgentEventSource],
    (id: string) => dataService.retireAgentEventSource(id),
    { onSettled: refresh },
  );
  const remove = useMutation(
    [MutationKeys.removeAgentEventSource],
    (id: string) => dataService.removeAgentEventSource(id),
    { onSettled: refresh },
  );
  const forget = () => {
    create.reset();
    rotate.reset();
    const cache = queryClient.getMutationCache();
    for (const key of SECRET_KEYS) {
      for (const held of cache.findAll({ mutationKey: [key], exact: true })) {
        if (held.state.status !== 'loading') cache.remove(held);
      }
    }
  };
  return { create, rotate, retire, remove, forget };
}

/** The tenant's dead letters, a page at a time. Needs `read:events`. */
export function useEventDeadLetters(params: DeadLetterParams, enabled = true) {
  return useQuery<DeadLetterPage>(
    [QueryKeys.agentEventDeadLetters, params.limit, params.offset],
    () => dataService.getAgentEventDeadLetters(params),
    {
      enabled,
      retry: false,
      /** A list showing the error must not drop it while the panel under it mounts. */
      retryOnMount: false,
      refetchOnWindowFocus: true,
      keepPreviousData: true,
    },
  );
}

export function useEventDeadLetterMutations() {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries([QueryKeys.agentEventDeadLetters]);
  };
  const requeue = useMutation(
    [MutationKeys.requeueAgentEventDeadLetter],
    (id: string) => dataService.requeueAgentEventDeadLetter(id),
    { onSettled: refresh },
  );
  const dismiss = useMutation(
    [MutationKeys.dismissAgentEventDeadLetter],
    (id: string) => dataService.dismissAgentEventDeadLetter(id),
    { onSettled: refresh },
  );
  return { requeue, dismiss };
}
