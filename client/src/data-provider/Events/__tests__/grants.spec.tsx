import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useEventGrantStates,
  useEventGrantMutations,
  useEventSubscriptionMutations,
} from '../index';

const mockGetGrants = jest.fn();
const mockGetGrant = jest.fn();
const mockConfirm = jest.fn();
const mockUpdate = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAgentEventSubscriptionGrants: (...args: unknown[]) => mockGetGrants(...args),
      getAgentEventSubscriptionGrant: (...args: unknown[]) => mockGetGrant(...args),
      confirmAgentEventSubscriptionGrant: (...args: unknown[]) => mockConfirm(...args),
      updateAgentEventSubscription: (...args: unknown[]) => mockUpdate(...args),
    },
  };
});

function setup(enabled = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const states = renderHook(() => useEventGrantStates(enabled), { wrapper });
  return { queryClient, wrapper, states };
}

describe('useEventGrantStates', () => {
  beforeEach(() => {
    mockGetGrants.mockReset().mockResolvedValue({
      states: { sub_1: 'missing', sub_2: 'active', sub_3: 'changed' },
      ends: { sub_2: 1000 },
      given: { sub_2: 400 },
    });
    mockGetGrant.mockReset();
    mockConfirm.mockReset().mockResolvedValue({ state: 'active' });
    mockUpdate.mockReset().mockResolvedValue({ id: 'sub_2', agentId: 'agent-1' });
  });

  it('reads every subscription’s grant state in one request, never one per card', async () => {
    const { states } = setup();
    await waitFor(() => expect(states.result.current.size).toBe(3));
    expect(states.result.current.get('sub_1')?.state).toBe('missing');
    expect(states.result.current.get('sub_2')).toEqual({
      state: 'active',
      endsAt: 1000,
      givenAt: 400,
    });
    expect(states.result.current.get('sub_3')?.state).toBe('changed');
    expect(mockGetGrants).toHaveBeenCalledTimes(1);
    expect(mockGetGrant).not.toHaveBeenCalled();
  });

  it('reads nothing and shows no state while disabled', async () => {
    const { states } = setup(false);
    expect(states.result.current.size).toBe(0);
    expect(mockGetGrants).not.toHaveBeenCalled();
  });

  it('shows no state when the read fails', async () => {
    mockGetGrants.mockReset().mockRejectedValue(new Error('unavailable'));
    const { states, queryClient } = setup();
    await waitFor(() =>
      expect(queryClient.getQueryState([QueryKeys.agentEventSubscriptionGrants])?.status).toBe(
        'error',
      ),
    );
    expect(states.result.current.size).toBe(0);
  });

  it('reads every state again after one grant is confirmed, so its badge clears', async () => {
    const { states, wrapper } = setup();
    await waitFor(() => expect(states.result.current.get('sub_1')?.state).toBe('missing'));
    mockGetGrants.mockResolvedValue({
      states: { sub_1: 'active', sub_2: 'active', sub_3: 'changed' },
    });
    const { result } = renderHook(() => useEventGrantMutations('sub_1'), { wrapper });
    await act(async () => {
      await result.current.confirm.mutateAsync({
        offerDigest: 'digest',
        expectedRevision: null,
        lifetimeHours: 1,
        allow: {},
        everything: true,
      });
    });
    await waitFor(() => expect(states.result.current.get('sub_1')?.state).toBe('active'));
    expect(mockGetGrants).toHaveBeenCalledTimes(2);
    expect(mockGetGrant).not.toHaveBeenCalled();
  });

  it('reads every state again after a subscription is edited, which can leave its grant behind', async () => {
    const { states, wrapper } = setup();
    await waitFor(() => expect(states.result.current.get('sub_2')?.state).toBe('active'));
    mockGetGrants.mockResolvedValue({
      states: { sub_1: 'missing', sub_2: 'changed', sub_3: 'changed' },
    });
    const { result } = renderHook(() => useEventSubscriptionMutations('agent-1'), { wrapper });
    await act(async () => {
      await result.current.update.mutateAsync({ id: 'sub_2', payload: { prompt: 'Other.' } });
    });
    await waitFor(() => expect(states.result.current.get('sub_2')?.state).toBe('changed'));
    expect(mockGetGrants).toHaveBeenCalledTimes(2);
  });
});
