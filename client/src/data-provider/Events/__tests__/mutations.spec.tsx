import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  staleEventRuns,
  useAllEventSubscriptions,
  useEventGrantMutations,
  useEventSubscriptionMutations,
  useEventSubscriptions,
} from '../index';

const mockGetSubscriptions = jest.fn();
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
const mockDelete = jest.fn();
const mockConfirm = jest.fn();
const mockRevoke = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAgentEventSubscriptions: (...args: unknown[]) => mockGetSubscriptions(...args),
      createAgentEventSubscription: (...args: unknown[]) => mockCreate(...args),
      updateAgentEventSubscription: (...args: unknown[]) => mockUpdate(...args),
      deleteAgentEventSubscription: (...args: unknown[]) => mockDelete(...args),
      confirmAgentEventSubscriptionGrant: (...args: unknown[]) => mockConfirm(...args),
      revokeAgentEventSubscriptionGrant: (...args: unknown[]) => mockRevoke(...args),
    },
  };
});

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A watched conversation's list, cached the way the Watching row leaves it.
  queryClient.setQueryData([QueryKeys.agentEventWatches, 'convo-1'], []);
  // Two cards' last-run lines, cached the way each card leaves its own.
  queryClient.setQueryData([QueryKeys.agentEventSubscriptionRuns, 'sub_1', 1], []);
  queryClient.setQueryData([QueryKeys.agentEventSubscriptionRuns, 'sub_2', 1], []);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useEventSubscriptionMutations('agent-1'), { wrapper });
  const watchesStale = () =>
    queryClient.getQueryState([QueryKeys.agentEventWatches, 'convo-1'])?.isInvalidated === true;
  const runsStale = (id: string) =>
    queryClient.getQueryState([QueryKeys.agentEventSubscriptionRuns, id, 1])?.isInvalidated ===
    true;
  return { result, watchesStale, runsStale, queryClient, wrapper };
}

describe('useEventSubscriptionMutations', () => {
  beforeEach(() => {
    mockCreate.mockReset().mockResolvedValue({ id: 'sub_new', agentId: 'agent-1' });
    mockUpdate.mockReset().mockResolvedValue({ id: 'sub_1', agentId: 'agent-1' });
    mockDelete.mockReset().mockResolvedValue(undefined);
    mockConfirm.mockReset().mockResolvedValue({ state: 'active' });
    mockRevoke.mockReset().mockResolvedValue({ state: 'revoked' });
  });

  it("reads the cards' last runs again after a subscription changes", async () => {
    const { result, runsStale } = setup();
    expect(runsStale('sub_1')).toBe(false);
    await act(async () => {
      await result.current.update.mutateAsync({ id: 'sub_1', payload: { enabled: false } });
    });
    expect(runsStale('sub_1')).toBe(true);
    expect(runsStale('sub_2')).toBe(true);
  });

  it("reads one subscription's last run again after its tool access is given or taken back", async () => {
    const { runsStale, wrapper } = setup();
    const { result } = renderHook(() => useEventGrantMutations('sub_1'), { wrapper });
    await act(async () => {
      await result.current.revoke.mutateAsync('rev-1');
    });
    expect(runsStale('sub_1')).toBe(true);
    // Another subscription's runs did not move.
    expect(runsStale('sub_2')).toBe(false);
  });

  it('marks every cached last run out of date, and fetches nothing while no card shows', async () => {
    const { runsStale, watchesStale, queryClient } = setup();
    const fetching = jest.spyOn(queryClient, 'fetchQuery');
    staleEventRuns(queryClient);
    expect(runsStale('sub_1')).toBe(true);
    expect(runsStale('sub_2')).toBe(true);
    expect(watchesStale()).toBe(false);
    expect(queryClient.isFetching()).toBe(0);
    expect(fetching).not.toHaveBeenCalled();
  });

  it('reads the watched conversations again after a subscription changes', async () => {
    const { result, watchesStale } = setup();
    expect(watchesStale()).toBe(false);
    await act(async () => {
      await result.current.update.mutateAsync({ id: 'sub_1', payload: { watch: false } });
    });
    expect(watchesStale()).toBe(true);
  });

  it('reads the watched conversations again after a subscription is removed', async () => {
    const { result, watchesStale } = setup();
    await act(async () => {
      await result.current.remove.mutateAsync('sub_1');
    });
    expect(watchesStale()).toBe(true);
  });

  it('invalidates both the null panel key and per-agent key on create, update, and remove', async () => {
    const { result, queryClient } = setup();
    const seed = () => {
      queryClient.setQueryData([QueryKeys.agentEventSubscriptions, null], { subscriptions: [] });
      queryClient.setQueryData([QueryKeys.agentEventSubscriptions, 'agent-1'], {
        subscriptions: [],
      });
    };
    const bothStale = () => ({
      all:
        queryClient.getQueryState([QueryKeys.agentEventSubscriptions, null])?.isInvalidated ===
        true,
      agent:
        queryClient.getQueryState([QueryKeys.agentEventSubscriptions, 'agent-1'])?.isInvalidated ===
        true,
    });

    seed();
    await act(async () => {
      await result.current.create.mutateAsync({
        connection: 'conn-1',
        agentId: 'agent-1',
        events: ['github.issues.opened'],
        prompt: 'Triage.',
      });
    });
    expect(bothStale()).toEqual({ all: true, agent: true });

    seed();
    await act(async () => {
      await result.current.update.mutateAsync({ id: 'sub_1', payload: { enabled: false } });
    });
    expect(bothStale()).toEqual({ all: true, agent: true });

    seed();
    await act(async () => {
      await result.current.remove.mutateAsync('sub_1');
    });
    expect(bothStale()).toEqual({ all: true, agent: true });
  });

  it('invalidates both panel and per-agent caches when called without an agent scope', async () => {
    const { queryClient, wrapper } = setup();
    queryClient.setQueryData([QueryKeys.agentEventSubscriptions, null], { subscriptions: [] });
    queryClient.setQueryData([QueryKeys.agentEventSubscriptions, 'agent-2'], {
      subscriptions: [],
    });
    const { result } = renderHook(() => useEventSubscriptionMutations(), { wrapper });
    await act(async () => {
      await result.current.remove.mutateAsync('sub_9');
    });
    expect(
      queryClient.getQueryState([QueryKeys.agentEventSubscriptions, null])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState([QueryKeys.agentEventSubscriptions, 'agent-2'])?.isInvalidated,
    ).toBe(true);
  });

  it('refetches an active useAllEventSubscriptions observer even after a disabled useEventSubscriptions(undefined) mounted first', async () => {
    mockGetSubscriptions.mockReset().mockResolvedValue({ subscriptions: [] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    // Simulate opening Agent Builder on an unsaved agent before opening Automations.
    const { unmount } = renderHook(() => useEventSubscriptions(undefined), { wrapper });
    unmount();

    const { result } = renderHook(
      () => ({
        all: useAllEventSubscriptions(true),
        mut: useEventSubscriptionMutations('agent-1'),
      }),
      { wrapper },
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockGetSubscriptions).toHaveBeenCalledTimes(1);
    mockGetSubscriptions.mockResolvedValue({
      subscriptions: [{ id: 'sub_new', agentId: 'agent-1' }],
    });
    await act(async () => {
      result.current.mut.create.mutate(
        {
          connection: 'conn-1',
          agentId: 'agent-1',
          events: ['github.issues.opened'],
          prompt: 'Triage.',
        },
        { onSuccess: () => undefined },
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockGetSubscriptions).toHaveBeenCalledTimes(2);
  });
});
