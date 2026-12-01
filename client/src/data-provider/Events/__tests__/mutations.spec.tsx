import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { staleEventRuns, useEventGrantMutations, useEventSubscriptionMutations } from '../index';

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
    mockUpdate.mockReset().mockResolvedValue({ id: 'sub_1' });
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
});
