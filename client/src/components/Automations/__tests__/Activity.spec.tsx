import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  EventActivityPage,
  Subscription,
  TSchedule,
  TScheduleRunHistory,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import Activity from '../Activity';

const mockFetchNextHistory = jest.fn();
const mockFetchNextFeed = jest.fn();
const mockRefetchHistory = jest.fn();
const mockRefetchFeed = jest.fn();
const mockRefetchSchedules = jest.fn();

let mockManage = true;
let mockCanSchedules = true;
let mockCanEvents = true;
let lastFeedEnabled: boolean | undefined;
let mockSchedulesState: {
  data?: { schedules: TSchedule[]; limits: { maxPerUser: number } };
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
  refetch: jest.Mock;
};
let mockHistoryState: {
  data?: { pages: TScheduleRunHistory[] };
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: jest.Mock;
  refetch: jest.Mock;
};
let mockFeedState: {
  data?: { pages: EventActivityPage[] };
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: jest.Mock;
  refetch: jest.Mock;
};
let lastFeedScope: string | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
    const map: Record<string, string> = {
      com_ui_events_activity: 'Activity',
      com_ui_automations_activity_scope: 'Activity scope',
      com_ui_automations_scope_mine: 'Mine',
      com_ui_automations_scope_everyone: 'Everyone',
      com_ui_automations_col_automation: 'Automation',
      com_ui_automations_col_result: 'Result',
      com_ui_automations_col_started: 'Started',
      com_ui_automations_col_chat: 'Chat',
      com_ui_automations_filter_automation: 'Filter by automation',
      com_ui_automations_all_automations: 'All automations',
      com_ui_automations_filter_result: 'Filter by result',
      com_ui_automations_all_results: 'All results',
      com_ui_automations_result_succeeded: 'Succeeded',
      com_ui_automations_result_failed: 'Failed',
      com_ui_automations_result_skipped: 'Skipped',
      com_ui_automations_open_chat: 'Open chat',
      com_ui_automations_trigger_schedule: 'Schedule',
      com_ui_automations_schedule_deleted: 'Deleted schedule',
      com_ui_automations_activity_empty_title: 'No activity yet',
      com_ui_automations_activity_empty_description:
        'Runs from your schedules and event triggers will appear here.',
      com_ui_automations_activity_none_match: 'No activity matches these filters.',
      com_ui_automations_error: 'This could not be loaded.',
      com_ui_events_activity_more: 'Show older',
      com_ui_events_activity_run_success: 'Ran',
      com_ui_events_activity_run_error: 'Run failed',
      com_ui_events_type_github_issue_opened: 'An issue is opened on GitHub',
      com_ui_events_activity_by: `by ${values?.[0] ?? ''}`,
      com_ui_clear_search: 'Clear search',
      com_ui_no_results_found: 'No results found',
      com_ui_retry: 'Retry',
    };
    return map[key] ?? key;
  },
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: ({ permissionType }: { permissionType: string }) =>
    permissionType === 'SCHEDULES' ? mockCanSchedules : mockCanEvents,
  useClockFormat: () => true,
  useMediaQuery: () => false,
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({
  __esModule: true,
  default: () => false,
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({
    'agent-1': { name: 'Daily Digest' },
    'agent-2': { name: 'PR Reviewer' },
  }),
}));

jest.mock('~/components/SidePanel/Schedules/useRunSync', () => ({
  __esModule: true,
  default: () => undefined,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { agentEventsEnabled: true, interface: { schedules: true } },
  }),
  useSchedulesQuery: () => mockSchedulesState,
  useScheduleRunHistory: () => mockHistoryState,
}));

jest.mock('~/data-provider/Events', () => ({
  useAllEventSubscriptions: () => ({
    data: {
      subscriptions: [
        {
          id: 'sub-1',
          user: 'user-1',
          connection: 'conn-1',
          agentId: 'agent-2',
          events: ['github.issues.opened'],
          target: 'new',
          prompt: 'Triage',
          actors: 'write',
          bots: false,
          watch: false,
          enabled: true,
          revision: 1,
        } satisfies Subscription,
      ],
    },
  }),
  useEventActivityFeed: (scope: string, enabled?: boolean) => {
    lastFeedScope = scope;
    lastFeedEnabled = enabled;
    return mockFeedState;
  },
  useEventSetupAccess: () => ({ data: { read: true, manage: mockManage } }),
}));

function renderActivity(initialEntry = '/automations') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const jotaiStore = createStore();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
      </JotaiProvider>
    </QueryClientProvider>
  );
  return render(<Activity />, { wrapper: Wrapper });
}

describe('Automations Activity page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockManage = true;
    mockCanSchedules = true;
    mockCanEvents = true;
    lastFeedScope = undefined;
    lastFeedEnabled = undefined;
    mockSchedulesState = {
      data: {
        schedules: [
          {
            id: 'sched-1',
            user: 'user-1',
            name: 'Morning briefing',
            prompt: 'Summarize',
            agent_id: 'agent-1',
            cadence: { frequency: 'daily', hour: 8, minute: 0 },
            timezone: 'UTC',
            target: 'new',
            enabled: true,
            runCount: 1,
            failureCount: 0,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
          },
        ],
        limits: { maxPerUser: 10 },
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      dataUpdatedAt: 1,
      refetch: mockRefetchSchedules,
    };
    mockHistoryState = {
      data: {
        pages: [
          {
            runs: [
              {
                id: 'run-1',
                scheduleId: 'sched-1',
                scheduledFor: '2026-12-05T08:00:00Z',
                firedAt: '2026-12-05T08:00:01Z',
                status: 'success',
                conversationId: 'convo-sched-1',
              },
            ],
            next: 'cursor-1',
          },
        ],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage: mockFetchNextHistory,
      refetch: mockRefetchHistory,
    };
    mockFeedState = {
      data: {
        pages: [
          {
            activity: [
              {
                id: 'evt-1',
                type: 'github.issues.opened',
                receivedAt: '2026-12-05T09:00:00Z',
                label: 'acme/app#7',
                actor: 'bob',
                outcome: 'queued',
                subscription: 'sub-1',
                agentId: 'agent-2',
                run: { status: 'error' },
              },
            ],
            next: 'evt-cursor-1',
          },
        ],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage: mockFetchNextFeed,
      refetch: mockRefetchFeed,
    };
  });

  it('renders schedule and event runs in VirtualizedDataTable with Open chat and dual paging', () => {
    renderActivity();

    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(within(table).getByText('Morning briefing')).toBeInTheDocument();
    expect(within(table).getByText('An issue is opened on GitHub')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'Open chat' })).toHaveAttribute(
      'href',
      '/c/convo-sched-1',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    expect(mockFetchNextHistory).toHaveBeenCalledTimes(1);
    expect(mockFetchNextFeed).toHaveBeenCalledTimes(1);
  });

  it('shows Mine/Everyone scope for managers and switches feed to tenant scope', () => {
    renderActivity('/automations?scope=everyone');
    expect(screen.getByRole('radio', { name: 'Everyone' })).toBeChecked();
    expect(lastFeedScope).toBe('tenant');

    mockManage = false;
    renderActivity('/automations?scope=everyone');
    expect(lastFeedScope).toBe('mine');
  });

  it('respects ?automation= filter and shows Empty and Error states', () => {
    const first = renderActivity('/automations?automation=schedule:sched-1');
    const table = screen.getByRole('table');
    expect(within(table).getByText('Morning briefing')).toBeInTheDocument();
    expect(within(table).queryByText('An issue is opened on GitHub')).not.toBeInTheDocument();
    first.unmount();

    mockHistoryState = {
      ...mockHistoryState,
      data: undefined,
      isError: true,
    };
    mockFeedState = {
      ...mockFeedState,
      data: undefined,
      isError: true,
    };
    renderActivity();
    expect(screen.getByRole('alert')).toHaveTextContent('This could not be loaded.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRefetchHistory).toHaveBeenCalled();
    expect(mockRefetchFeed).toHaveBeenCalled();
  });

  it('disables unsupported column sorting so headers do not advertise broken sort state', () => {
    renderActivity();
    const headers = screen.getAllByRole('columnheader');
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) {
      expect(header).not.toHaveAttribute('aria-sort');
    }
  });

  it('allows event-only managers without AGENT_EVENTS.USE to read tenant activity', () => {
    mockCanSchedules = false;
    mockCanEvents = false;
    mockManage = true;
    renderActivity('/automations?scope=everyone');

    expect(lastFeedScope).toBe('tenant');
    expect(lastFeedEnabled).toBe(true);
    const table = screen.getByRole('table');
    expect(within(table).getByText('An issue is opened on GitHub')).toBeInTheDocument();
  });

  it('preserves ?automation= filter for deleted automations instead of resetting to all', () => {
    mockHistoryState = {
      ...mockHistoryState,
      data: {
        pages: [
          {
            runs: [
              {
                id: 'run-deleted',
                scheduleId: 'sched-deleted',
                scheduledFor: '2026-12-05T07:00:00Z',
                firedAt: '2026-12-05T07:00:01Z',
                status: 'success',
              },
              {
                id: 'run-1',
                scheduleId: 'sched-1',
                scheduledFor: '2026-12-05T08:00:00Z',
                firedAt: '2026-12-05T08:00:01Z',
                status: 'success',
              },
            ],
          },
        ],
      },
    };
    renderActivity('/automations?automation=schedule:sched-deleted');

    const table = screen.getByRole('table');
    expect(within(table).getByText('Deleted schedule')).toBeInTheDocument();
    expect(within(table).queryByText('Morning briefing')).not.toBeInTheDocument();
  });

  it('surfaces inline error and retry when cached activity refetch or pagination fails', async () => {
    mockFetchNextHistory.mockResolvedValueOnce({ isError: true });
    mockFetchNextFeed.mockResolvedValueOnce({ isError: false });
    renderActivity();

    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This could not be loaded.');
    expect(within(screen.getByRole('table')).getByText('Morning briefing')).toBeInTheDocument();

    mockFetchNextHistory.mockResolvedValueOnce({ isError: false });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mockFetchNextHistory).toHaveBeenCalledTimes(2));
  });
});
