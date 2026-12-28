import { createElement } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useRunScheduleNowMutation,
  useCreateScheduleMutation,
  useDeleteScheduleMutation,
  useUpdateScheduleMutation,
} from '../mutations';
import { useActiveJobs, useScheduledChat } from '../../SSE/queries';

const mockDeleteSchedule = jest.fn();
const mockGetActiveJobs = jest.fn();
const mockChange = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      deleteSchedule: (...args: unknown[]) => mockDeleteSchedule(...args),
      createSchedule: (...args: unknown[]) => mockChange(...args),
      updateSchedule: (...args: unknown[]) => mockChange(...args),
      runScheduleNow: (...args: unknown[]) => mockChange(...args),
      getActiveJobs: (...args: unknown[]) => mockGetActiveJobs(...args),
    },
  };
});

jest.mock('../../Endpoints', () => ({ useGetStartupConfig: () => ({ data: undefined }) }));

jest.mock('../admission', () => ({ trackScheduledRun: jest.fn() }));

const createWrapper = (queryClient: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  };

describe('useDeleteScheduleMutation', () => {
  it('invalidates the schedules list when deletion returns an error after mutating state', async () => {
    const queryClient = new QueryClient({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const invalidateQueries = jest.spyOn(queryClient, 'invalidateQueries');
    mockDeleteSchedule.mockRejectedValueOnce(new Error('Could not confirm active run stopped'));
    const { result } = renderHook(() => useDeleteScheduleMutation(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync('schedule-1').catch(() => undefined);
    });

    expect(invalidateQueries).toHaveBeenCalledWith([QueryKeys.schedules]);
    queryClient.clear();
  });
});

describe('the plan of the open chat', () => {
  const earlier = { nextRunAt: '2099-01-01T00:00:00.000Z' };
  const later = { nextRunAt: '2099-01-02T00:00:00.000Z' };
  let queryClient: QueryClient;

  /** A page on `chat-1` that knows its plan, and a list with one schedule for `listed`. */
  const page = async (listed: string) => {
    window.history.replaceState(null, '', '/c/chat-1');
    queryClient = new QueryClient({
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.schedules], {
      schedules: [{ id: 'schedule-1', targetConversationId: listed }],
    });
    mockGetActiveJobs.mockReset().mockResolvedValue({ activeJobIds: [], scheduled: earlier });
    const { result } = renderHook(
      () => {
        useActiveJobs();
        return {
          plan: useScheduledChat('chat-1'),
          create: useCreateScheduleMutation(),
          update: useUpdateScheduleMutation(),
          remove: useDeleteScheduleMutation(),
          run: useRunScheduleNowMutation(),
        };
      },
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(result.current.plan).toEqual(earlier));
    mockGetActiveJobs.mockClear().mockResolvedValue({ activeJobIds: [], scheduled: later });
    return result;
  };
  type Page = Awaited<ReturnType<typeof page>>['current'];

  const body = {
    name: 'Daily',
    prompt: 'Go on',
    agent_id: 'agent-1',
    timezone: 'UTC',
    cadence: { frequency: 'daily' as const, hour: 8, minute: 0 },
    target: 'fixed' as const,
    targetConversationId: 'chat-1',
    clientRequestId: '3f0c2a52-6a56-4b7e-9d0a-0d5b8d5f7c11',
    enabled: true,
  };
  const changes: Array<[string, (current: Page) => Promise<unknown>]> = [
    ['created', ({ create }) => create.mutateAsync(body)],
    ['changed', ({ update }) => update.mutateAsync({ id: 'schedule-1', payload: {} })],
    ['deleted', ({ remove }) => remove.mutateAsync('schedule-1')],
    ['run now', ({ run }) => run.mutateAsync('schedule-1')],
  ];
  /** The answer names the chat as each endpoint does. */
  const answer = (chat?: string) => {
    const value = { id: 'schedule-1', targetConversationId: chat, conversationId: chat };
    mockChange.mockResolvedValue(value);
    mockDeleteSchedule.mockResolvedValue({ id: 'schedule-1' });
  };

  afterEach(() => {
    queryClient.clear();
    window.history.replaceState(null, '', '/');
  });

  it.each(changes)('is asked for once when its schedule is %s', async (_name, change) => {
    const result = await page('chat-1');
    answer('chat-1');
    await act(() => change(result.current));
    await waitFor(() => expect(result.current.plan).toEqual(later));
    expect(mockGetActiveJobs.mock.calls).toEqual([[{ scheduled: 'chat-1' }]]);
  });

  it('is asked for when its schedule starts new chats from now on', async () => {
    const result = await page('chat-1');
    answer();
    await act(() => result.current.update.mutateAsync({ id: 'schedule-1', payload: {} }));
    await waitFor(() => expect(result.current.plan).toEqual(later));
  });

  it.each(changes)('stays when a schedule of another chat is %s', async (_name, change) => {
    const result = await page('chat-2');
    answer('chat-2');
    await act(() => change(result.current));
    expect(mockGetActiveJobs).not.toHaveBeenCalled();
    expect(result.current.plan).toEqual(earlier);
  });
});
