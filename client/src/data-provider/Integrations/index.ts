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
  return useQuery<TIntegrationList>([QueryKeys.integrations], () => dataService.getIntegrations(), {
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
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
    if (!account?.features.events || account.status !== 'active') return;
    stop();
    await dataService.createAgentEventTokenConnection({ integration: account.id });
    // A failed setup leaves Enable events on the row for retry, without another sign-in.
    if (current()) refreshConnections(queryClient);
  }
  const onFocus = () => void refresh(true).catch(() => undefined);
  const stopSettlements = watchOAuthSettlements((settlement) => {
    if (settlement.flowId !== flowId) return;
    stop();
    void refresh(settlement.outcome === 'succeeded').catch(() => undefined);
  });
  const expiry = setTimeout(() => stop(), expiresInSeconds * 1000);
  const closed = trackSignIn('account');
  const unsubscribe = onSignInSessionEnd(stop);
  function stop() {
    clearTimeout(expiry);
    closed();
    window.removeEventListener('focus', onFocus);
    stopSettlements();
    unsubscribe();
  }
  window.addEventListener('focus', onFocus);
  return stop;
}
