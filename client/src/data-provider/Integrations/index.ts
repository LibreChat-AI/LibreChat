import { atom, getDefaultStore, useAtomValue } from 'jotai';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { QueryKeys, dataService, MutationKeys } from 'librechat-data-provider';
import type {
  TIntegrationConnectStart,
  IntegrationFeature,
  TIntegrationList,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import {
  pullRequestSignInSession,
  watchOAuthSettlements,
  onSignInSessionEnd,
  trackSignIn,
} from '../PullRequest/signIn';
import { refetchPullRequests } from '../PullRequest/connection';
import { refreshConnections } from '../Events';

/** The caller's own provider accounts and the providers this deployment signs in with. */
export function useIntegrationsQuery(enabled = true) {
  const queryClient = useQueryClient();
  const key = [QueryKeys.integrations];
  return useQuery<TIntegrationList>(
    key,
    async () => {
      const session = pullRequestSignInSession();
      const previous = queryClient.getQueryData<TIntegrationList>(key);
      const data = await dataService.getIntegrations();
      if (
        session === pullRequestSignInSession() &&
        previous?.accounts.some(
          (one) =>
            one.disconnecting &&
            !data.accounts.some((next) => next.id === one.id && next.disconnecting),
        )
      ) {
        refreshConnections(queryClient);
        refetchPullRequests(queryClient);
        void queryClient.invalidateQueries([QueryKeys.pullRequestConnection]);
      }
      return data;
    },
    {
      enabled,
      retry: false,
      refetchOnMount: 'always',
      refetchInterval: (data) => (data?.accounts.some((one) => one.disconnecting) ? 2000 : false),
    },
  );
}

/**
 * Expected GitHub account login for a bound reconnect mismatch, keyed by flow id.
 * The server's mismatch cookie expires after two minutes, so the result is kept once read
 * without retries or background refetches that would clear the name from the screen.
 */
export function useIntegrationMismatchQuery(flowId: string | undefined, enabled: boolean) {
  return useQuery<string | null>(
    [QueryKeys.integrationMismatch, flowId],
    async () => {
      if (!flowId) return null;
      const res = await dataService.getIntegrationMismatch(flowId);
      return res?.expected?.trim() || null;
    },
    {
      enabled: enabled && Boolean(flowId),
      retry: false,
      retryOnMount: false,
      staleTime: Infinity,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );
}

export type ConnectRequest = {
  features: readonly IntegrationFeature[];
  account?: string;
  privateRepos?: boolean;
};

export function useConnectIntegrationMutation() {
  return useMutation<TIntegrationConnectStart, unknown, ConnectRequest>(
    [MutationKeys.connectIntegration],
    (request) => dataService.connectIntegration('github', request),
  );
}

// Invalidation alone can reuse a first load started before sign-in or disconnect.
function cancelAccountReads(queryClient: QueryClient) {
  return Promise.all([
    queryClient.cancelQueries([QueryKeys.integrations], { exact: true }),
    queryClient.cancelQueries([QueryKeys.pullRequestConnection]),
    queryClient.cancelQueries([QueryKeys.agentEventSetupConnections]),
    queryClient.cancelQueries([QueryKeys.agentEventSubscriptions]),
    queryClient.cancelQueries([QueryKeys.agentEventConnections]),
  ]);
}

/**
 * Everything an account change can make stale: the accounts, the pull request sign-in a linked
 * account shares its grant with, the pull requests looked up with it, and event connections.
 */
function refreshAccounts(queryClient: QueryClient) {
  void queryClient.invalidateQueries([QueryKeys.integrations]);
  void queryClient.invalidateQueries([QueryKeys.pullRequestConnection]);
  refetchPullRequests(queryClient);
  refreshConnections(queryClient);
}

function useAccountMutation<T>(key: MutationKeys, mutate: (id: string) => Promise<T>) {
  const queryClient = useQueryClient();
  return useMutation<T, unknown, string, number>({
    mutationKey: [key],
    mutationFn: mutate,
    onMutate: pullRequestSignInSession,
    onSettled: async (_data, _error, _id, session) => {
      if (session !== pullRequestSignInSession()) return;
      await cancelAccountReads(queryClient);
      if (session === pullRequestSignInSession()) refreshAccounts(queryClient);
    },
  });
}

export function useDisconnectIntegrationMutation() {
  return useAccountMutation(MutationKeys.disconnectIntegration, dataService.disconnectIntegration);
}

export function useDefaultIntegrationMutation() {
  return useAccountMutation(MutationKeys.setIntegrationDefault, (id) =>
    dataService.setIntegrationDefault(id, 'pulls'),
  );
}

export function useClearIntegrationNoticeMutation() {
  const queryClient = useQueryClient();
  return useMutation<
    { cleanupFailed?: boolean; cleanupNotice?: string } | void,
    unknown,
    string | undefined,
    number
  >({
    mutationKey: [MutationKeys.clearIntegrationNotice],
    mutationFn: (id) => dataService.clearIntegrationNotice(id),
    onMutate: async () => {
      const session = pullRequestSignInSession();
      await queryClient.cancelQueries([QueryKeys.integrations], { exact: true });
      return session;
    },
    onSuccess: (result, id, session) => {
      if (session !== pullRequestSignInSession()) return;
      queryClient.setQueryData<TIntegrationList>([QueryKeys.integrations], (current) => {
        if (!current) return current;
        if (result?.cleanupFailed && result.cleanupNotice) {
          return { ...current, cleanupFailed: true, cleanupNotice: result.cleanupNotice };
        }
        if (!current.cleanupFailed || (id && current.cleanupNotice && current.cleanupNotice !== id))
          return current;
        const { cleanupFailed: _cleared, cleanupNotice: _notice, ...rest } = current;
        return rest;
      });
    },
    onError: () => {
      /* Keep the warning visible when dismissal fails; the caller notifies the user. */
    },
    onSettled: (_data, _error, _vars, session) => {
      if (session !== pullRequestSignInSession()) return;
      void queryClient.invalidateQueries([QueryKeys.integrations]);
    },
  });
}

// A sign-in can publish its account before its event connection has been created.
const setups = atom<string[]>([]);
export function usePendingSetup(flow?: string) {
  const pending = useAtomValue(setups, { store: getDefaultStore() });
  return flow != null && pending.includes(flow);
}

/** Each popup outlives Settings, but never the user session that opened it. */
export function watchIntegrationSignIn(
  queryClient: QueryClient,
  {
    flowId,
    expiresInSeconds,
    startedIn,
    events,
  }: TIntegrationConnectStart & {
    startedIn: number;
    events: boolean;
  },
): () => void {
  const current = () => startedIn === pullRequestSignInSession();
  if (!current()) return () => undefined;
  const store = getDefaultStore();
  if (events) store.set(setups, (flows) => [...flows, flowId]);
  let stopped = false;
  let checking = 0;
  function complete() {
    if (events && stopped && !checking) {
      store.set(setups, (flows) => flows.filter((id) => id !== flowId));
    }
  }
  let revision = 0;
  async function refresh(link: boolean) {
    const read = ++revision;
    await cancelAccountReads(queryClient);
    if (!current() || read !== revision) return;
    refreshAccounts(queryClient);
    if (!link || !events) return;
    // A second popup may also settle while the shared list is loading. Keep its refresh
    // independent of this flow until we know which account just granted access.
    const list = await queryClient.fetchQuery<TIntegrationList>(
      [QueryKeys.integrations, flowId],
      () => dataService.getIntegrations(),
      { retry: false, cacheTime: 0 },
    );
    if (!current() || read !== revision) return;
    const account = list.accounts.find((one) => one.flowId === flowId && one.provider === 'github');
    if (account?.disconnecting || !account?.features.events || account.status !== 'active') return;
    stop();
    await dataService.createAgentEventTokenConnection({ integration: account.id });
    // A failed setup leaves Enable events on the row for retry, without another sign-in.
    if (current()) await refreshConnections(queryClient);
  }
  function check(link: boolean) {
    checking++;
    void refresh(link)
      .catch(() => undefined)
      .finally(() => {
        checking--;
        complete();
      });
  }
  const onFocus = () => check(true);
  const stopSettlements = watchOAuthSettlements((settlement) => {
    if (settlement.flowId !== flowId) return;
    check(settlement.outcome === 'succeeded');
    stop();
  });
  const expiry = setTimeout(() => stop(), expiresInSeconds * 1000);
  const closed = trackSignIn('account');
  const unsubscribe = onSignInSessionEnd(stop);
  function stop() {
    clearTimeout(expiry);
    closed();
    stopped = true;
    complete();
    window.removeEventListener('focus', onFocus);
    stopSettlements();
    unsubscribe();
  }
  window.addEventListener('focus', onFocus);
  return stop;
}
