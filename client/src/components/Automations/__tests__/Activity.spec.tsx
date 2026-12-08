import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { dataService, Permissions, PermissionTypes } from 'librechat-data-provider';
import type {
  EventActivityPage,
  Subscription,
  TSchedule,
  TScheduleRunHistory,
  TUser,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { AuthContext } from '~/hooks/AuthContext';
import Activity from '../Activity';

jest.mock('react-i18next', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children ?? null,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string, values?: Record<string, string | number>) => {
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
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getStartupConfig: jest.fn(),
    getSchedules: jest.fn(),
    getScheduleRunHistory: jest.fn(),
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventActivity: jest.fn(),
    getAgentEventSetupActivity: jest.fn(),
    getAgentEventSetupAccess: jest.fn(),
    listAgents: jest.fn(),
  },
}));

const service = jest.mocked(dataService);

const sampleSchedule: TSchedule = {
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
};

const sampleSubscription: Subscription = {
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
};

const firstHistoryPage: TScheduleRunHistory = {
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
};

const secondHistoryPage: TScheduleRunHistory = {
  runs: [
    {
      id: 'run-2',
      scheduleId: 'sched-1',
      scheduledFor: '2026-12-04T08:00:00Z',
      firedAt: '2026-12-04T08:00:01Z',
      status: 'success',
      conversationId: 'convo-sched-2',
    },
  ],
};

const firstEventPage: EventActivityPage = {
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
};

const secondEventPage: EventActivityPage = {
  activity: [
    {
      id: 'evt-2',
      type: 'github.issues.opened',
      receivedAt: '2026-12-04T09:00:00Z',
      label: 'acme/app#6',
      actor: 'alice',
      outcome: 'queued',
      subscription: 'sub-1',
      agentId: 'agent-2',
      run: { status: 'success', conversationId: 'convo-evt-2' },
    },
  ],
};

const tenantEventPage: EventActivityPage = {
  activity: [
    {
      id: 'evt-tenant-1',
      type: 'github.issues.opened',
      receivedAt: '2026-12-05T10:00:00Z',
      label: 'acme/app#9',
      actor: 'carol',
      outcome: 'queued',
      subscription: 'sub-other',
      agentId: 'agent-2',
      run: { status: 'success', conversationId: 'convo-tenant-1' },
    },
  ],
};

function makeAuth(options?: { canSchedules?: boolean; canEvents?: boolean }) {
  const canSchedules = options?.canSchedules ?? true;
  const canEvents = options?.canEvents ?? true;
  return {
    isAuthenticated: true,
    user: { id: 'user-1', role: 'USER' } as TUser,
    roles: {
      USER: {
        name: 'USER',
        permissions: {
          [PermissionTypes.SCHEDULES]: {
            [Permissions.USE]: canSchedules,
            [Permissions.CREATE]: canSchedules,
          },
          [PermissionTypes.AGENT_EVENTS]: {
            [Permissions.USE]: canEvents,
          },
        },
      },
    },
  };
}

function renderActivity(options?: {
  initialEntry?: string;
  canSchedules?: boolean;
  canEvents?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const jotaiStore = createStore();
  const auth = makeAuth(options);
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <AuthContext.Provider value={auth as never}>
            <MemoryRouter initialEntries={[options?.initialEntry ?? '/automations']}>
              {children}
            </MemoryRouter>
          </AuthContext.Provider>
        </JotaiProvider>
      </QueryClientProvider>
    </RecoilRoot>
  );
  return render(<Activity />, { wrapper: Wrapper });
}

describe('Automations Activity page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.getStartupConfig.mockResolvedValue({
      agentEventsEnabled: true,
      interface: { schedules: true },
    } as never);
    service.getSchedules.mockResolvedValue({
      schedules: [sampleSchedule],
      limits: { maxPerUser: 10 },
    } as never);
    service.getScheduleRunHistory.mockImplementation(async (params) =>
      params?.before === 'cursor-1' ? secondHistoryPage : firstHistoryPage,
    );
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [sampleSubscription],
    } as never);
    service.getAgentEventActivity.mockImplementation(async (before) =>
      before === 'evt-cursor-1' ? secondEventPage : firstEventPage,
    );
    service.getAgentEventSetupActivity.mockResolvedValue(tenantEventPage);
    service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: true });
    service.listAgents.mockResolvedValue({
      data: [
        { id: 'agent-1', name: 'Daily Digest' },
        { id: 'agent-2', name: 'PR Reviewer' },
      ],
      has_more: false,
    } as never);
  });

  it('renders schedule and event runs in VirtualizedDataTable with Open chat and dual cursor paging', async () => {
    renderActivity();

    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument();
    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Morning briefing')).toBeInTheDocument();
    expect(await within(table).findByText('An issue is opened on GitHub')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'Open chat' })).toHaveAttribute(
      'href',
      '/c/convo-sched-1',
    );
    expect(service.getScheduleRunHistory).toHaveBeenCalledWith({});
    expect(service.getAgentEventActivity).toHaveBeenCalledWith(undefined);
    expect(service.getAgentEventSetupActivity).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    await waitFor(() => {
      expect(service.getScheduleRunHistory).toHaveBeenCalledWith({ before: 'cursor-1' });
      expect(service.getAgentEventActivity).toHaveBeenCalledWith('evt-cursor-1');
    });
    expect(await within(table).findByText(/acme\/app#6/)).toBeInTheDocument();
  });

  it('shows Mine/Everyone scope for managers, isolates tenant queries, and ignores Everyone for non-managers', async () => {
    const manager = renderActivity({ initialEntry: '/automations?scope=everyone' });

    const everyoneRadio = await screen.findByRole('radio', { name: 'Everyone' });
    expect(everyoneRadio).toBeChecked();
    await waitFor(() => expect(service.getAgentEventSetupActivity).toHaveBeenCalledWith(undefined));
    expect(service.getSchedules).not.toHaveBeenCalled();
    expect(service.getScheduleRunHistory).not.toHaveBeenCalled();
    expect(service.getAgentEventSubscriptions).not.toHaveBeenCalled();
    expect(service.getAgentEventActivity).not.toHaveBeenCalled();
    expect(await within(screen.getByRole('table')).findByText(/acme\/app#9/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Mine' }));
    expect(
      await within(screen.getByRole('table')).findByText('Morning briefing'),
    ).toBeInTheDocument();
    expect(service.getScheduleRunHistory).toHaveBeenCalledWith({});
    expect(service.getAgentEventActivity).toHaveBeenCalledWith(undefined);
    manager.unmount();

    jest.clearAllMocks();
    service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: false });
    renderActivity({ initialEntry: '/automations?scope=everyone' });

    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Morning briefing')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Everyone' })).not.toBeInTheDocument();
    expect(service.getAgentEventActivity).toHaveBeenCalledWith(undefined);
    expect(service.getAgentEventSetupActivity).not.toHaveBeenCalled();
  });

  it('respects ?automation= filter and shows Error state with real Retry refetches', async () => {
    const first = renderActivity({ initialEntry: '/automations?automation=schedule:sched-1' });
    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Morning briefing')).toBeInTheDocument();
    expect(within(table).queryByText('An issue is opened on GitHub')).not.toBeInTheDocument();
    first.unmount();

    jest.clearAllMocks();
    service.getScheduleRunHistory.mockRejectedValueOnce(new Error('history failed'));
    service.getAgentEventActivity.mockRejectedValueOnce(new Error('events failed'));
    renderActivity();

    expect(await screen.findByRole('alert')).toHaveTextContent('This could not be loaded.');
    expect(service.getScheduleRunHistory).toHaveBeenCalledTimes(1);
    expect(service.getAgentEventActivity).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(service.getScheduleRunHistory).toHaveBeenCalledTimes(2);
      expect(service.getAgentEventActivity).toHaveBeenCalledTimes(2);
    });
    expect(
      await within(screen.getByRole('table')).findByText('Morning briefing'),
    ).toBeInTheDocument();
  });

  it('disables unsupported column sorting so headers do not advertise broken sort state', async () => {
    renderActivity();
    await within(await screen.findByRole('table')).findByText('Morning briefing');
    const headers = screen.getAllByRole('columnheader');
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) {
      expect(header).not.toHaveAttribute('aria-sort');
    }
  });

  it('forces Everyone scope for manager-only users even when ?scope=mine is requested', async () => {
    renderActivity({
      initialEntry: '/automations?scope=mine',
      canSchedules: false,
      canEvents: false,
    });

    const table = await screen.findByRole('table');
    expect(await within(table).findByText(/acme\/app#9/)).toBeInTheDocument();
    expect(service.getAgentEventSetupActivity).toHaveBeenCalledWith(undefined);
    expect(service.getSchedules).not.toHaveBeenCalled();
    expect(service.getScheduleRunHistory).not.toHaveBeenCalled();
    expect(service.getAgentEventActivity).not.toHaveBeenCalled();
  });

  it('surfaces inline error and refetches subscriptions when subscription lookup fails', async () => {
    service.getAgentEventSubscriptions
      .mockRejectedValueOnce(new Error('subscriptions failed'))
      .mockResolvedValueOnce({ subscriptions: [sampleSubscription] } as never);
    renderActivity();

    expect(await screen.findByRole('alert')).toHaveTextContent('This could not be loaded.');
    expect(within(screen.getByRole('table')).getByText('Morning briefing')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(service.getAgentEventSubscriptions).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('preserves ?automation= filter for deleted automations instead of resetting to all', async () => {
    service.getScheduleRunHistory.mockResolvedValue({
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
    });
    renderActivity({ initialEntry: '/automations?automation=schedule:sched-deleted' });

    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Deleted schedule')).toBeInTheDocument();
    expect(within(table).queryByText('Morning briefing')).not.toBeInTheDocument();
  });

  it('surfaces inline error and retries cursor pagination when loading older runs fails', async () => {
    service.getScheduleRunHistory
      .mockResolvedValueOnce(firstHistoryPage)
      .mockRejectedValueOnce(new Error('page 2 failed'))
      .mockResolvedValueOnce(secondHistoryPage);
    renderActivity();

    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Morning briefing')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This could not be loaded.');
    expect(within(table).getByText('Morning briefing')).toBeInTheDocument();
    expect(service.getScheduleRunHistory).toHaveBeenCalledWith({ before: 'cursor-1' });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(service.getScheduleRunHistory).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
