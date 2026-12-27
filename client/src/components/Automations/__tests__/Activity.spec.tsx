import { RecoilRoot } from 'recoil';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { dataService, QueryKeys, Permissions, PermissionTypes } from 'librechat-data-provider';
import type {
  EventActivityPage,
  Subscription,
  TFixedSchedulePause,
  TSchedule,
  TScheduleRunHistory,
  TUser,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { AuthContext } from '~/hooks/AuthContext';
import FixedRunReview from '../fixed/Review';
import Activity from '../Activity';

/** The page's frame is real; only the chat it hosts for prompt previews is left out. */
jest.mock('~/components/Workspace/Host', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));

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
      com_ui_automations_result_failed: 'Failed',
      com_ui_automations_result_skipped: 'Skipped',
      com_ui_automations_open_chat: 'Open chat',
      com_ui_fixed_run_review: 'Review scheduled run',
      com_ui_fixed_run_loading: 'Loading the scheduled run',
      com_ui_fixed_run_unavailable: 'This review is no longer available',
      com_ui_automations_trigger_schedule: 'Schedule',
      com_ui_automations_schedule_deleted: 'Deleted schedule',
      com_ui_automations_activity_empty_title: 'No activity yet',
      com_ui_automations_activity_empty_description:
        'Runs from your schedules and event triggers will appear here.',
      com_ui_automations_activity_none_match: 'No activity matches these filters.',
      com_ui_automations_activity_error: "Couldn't load your automation runs",
      com_ui_events_activity_more: 'Show older',
      com_ui_events_activity_run_success: 'Ran',
      com_ui_events_type_github_issue_opened: 'An issue is opened on GitHub',
      com_ui_events_activity_by: `by ${values?.[0] ?? ''}`,
      com_ui_clear_search: 'Clear search',
      com_ui_no_results_found: 'No results found',
      com_ui_retry: 'Retry',
      com_ui_stop: 'Stop',
      com_ui_fixed_run_stop_done: 'Scheduled run stopped.',
      com_ui_fixed_run_stop_error: 'Could not confirm Stop',
      com_ui_fixed_run_check: 'Check this run',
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
    getFixedSchedulePause: jest.fn(),
    getFixedScheduleStop: jest.fn(),
    stopFixedSchedule: jest.fn(),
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
    token: 'test-access-token',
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
  rolePending?: boolean;
  roleFailed?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const jotaiStore = createStore();
  const unread = options?.rolePending === true || options?.roleFailed === true;
  const auth = { ...makeAuth(options), ...(unread && { roles: {} }) };
  if (options?.roleFailed) {
    const query = queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: [QueryKeys.roles, 'USER'] });
    query.setState({ status: 'error', error: new Error('down') });
  }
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
  return render(
    <Routes>
      <Route path="/automations" element={<Activity />} />
      <Route path="/workspace/automations" element={<p data-testid="automations-section" />} />
      <Route path="/c/chat-fixed" element={<FixedRunReview conversationId="chat-fixed" />} />
    </Routes>,
    { wrapper: Wrapper },
  );
}

describe('Automations Activity page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.getFixedScheduleStop.mockRejectedValue({ response: { status: 404 } });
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

  it('sends a person with no right to automations to the section, not to an empty list', async () => {
    service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
    renderActivity({ canSchedules: false, canEvents: false });
    expect(await screen.findByTestId('automations-section')).toBeInTheDocument();
  });

  it('turns nobody away while their rights are still loading', async () => {
    service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
    renderActivity({ rolePending: true });
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalled());
    expect(screen.queryByTestId('automations-section')).toBeNull();
    expect(screen.queryByText('No activity yet')).toBeNull();
  });

  it('says a failed role read, not that there is no activity', async () => {
    service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
    renderActivity({ roleFailed: true });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No activity yet')).toBeNull();
    expect(screen.queryByTestId('automations-section')).toBeNull();
  });

  it('links the selected fixed occurrence and reissues on a fresh chat load', async () => {
    service.getStartupConfig.mockResolvedValue({
      appTitle: 'LibreChat',
      interface: { schedules: { fixed: true } },
    } as never);
    service.getSchedules.mockResolvedValue({
      schedules: [{ ...sampleSchedule, target: 'fixed', targetConversationId: 'chat-fixed' }],
      limits: { maxPerUser: 10, minIntervalMinutes: 1, requireProject: false },
    });
    const previous = {
      id: 'run-older',
      scheduleId: sampleSchedule.id,
      conversationId: 'chat-fixed',
      scheduledFor: '2026-12-05T08:00:00.000Z',
      status: 'requires_action' as const,
    };
    const run = { ...previous, id: 'run-selected', scheduledFor: '2026-12-06T08:00:00.000Z' };
    service.getScheduleRunHistory.mockResolvedValue({ runs: [run, previous] });
    let issue: (pause: TFixedSchedulePause) => void = () => undefined;
    service.getFixedSchedulePause.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          issue = resolve;
        }),
    );
    const page = renderActivity();
    const links = await screen.findAllByRole('link', { name: 'Review scheduled run' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/c/chat-fixed?scheduleRun=run-selected',
      '/c/chat-fixed?scheduleRun=run-older',
    ]);
    expect(service.getFixedSchedulePause).not.toHaveBeenCalled();
    fireEvent.click(links[0]);
    expect(await screen.findByText('Loading the scheduled run')).toBeInTheDocument();
    expect(service.getFixedSchedulePause).toHaveBeenCalledWith(run.id, expect.any(AbortSignal));
    issue({
      conversationId: run.conversationId,
      scheduledFor: run.scheduledFor,
      agentId: sampleSchedule.agent_id,
      actionId: 'action',
      generationCreatedAt: 1,
      expiresAt: Date.now() + 60_000,
      approvalRef: 'opaque-approval',
      streamRef: 'opaque-stream',
      payload: {
        type: 'tool_approval',
        action_requests: [
          { name: 'Echo', arguments: { text: 'Selected occurrence' }, tool_call_id: 'call' },
        ],
        review_configs: [
          { action_name: 'Echo', tool_call_id: 'call', allowed_decisions: ['approve'] },
        ],
      },
    });
    expect(await screen.findByText(/Selected occurrence/)).toBeInTheDocument();
    expect(screen.getByTestId('tool-approval')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('opaque-stream');

    page.unmount();
    service.getFixedSchedulePause.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 404 },
    });
    renderActivity({ initialEntry: '/c/chat-fixed?scheduleRun=run-selected' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This review is no longer available',
    );
    expect(service.getFixedSchedulePause).toHaveBeenCalledTimes(2);
    expect(service.getFixedSchedulePause).toHaveBeenLastCalledWith(run.id, expect.any(AbortSignal));
    expect(screen.queryByTestId('tool-approval')).not.toBeInTheDocument();
  });

  it('stops the selected running occurrence and never falls back after a failed Stop', async () => {
    service.getStartupConfig.mockResolvedValue({
      interface: { schedules: { fixed: true } },
    } as never);
    service.getSchedules.mockResolvedValue({
      schedules: [{ ...sampleSchedule, target: 'fixed', targetConversationId: 'chat-fixed' }],
      limits: { maxPerUser: 10, minIntervalMinutes: 1, requireProject: false },
    });
    service.getScheduleRunHistory.mockResolvedValue({
      runs: [
        {
          id: 'run-active',
          scheduleId: sampleSchedule.id,
          conversationId: 'chat-fixed',
          scheduledFor: '2026-12-06T08:00:00.000Z',
          status: 'started',
        },
      ],
    });
    service.getFixedSchedulePause.mockRejectedValue({ response: { status: 404 } });
    const target = { conversationId: 'chat-fixed', paused: false, expiresAt: Date.now() + 60_000 };
    service.getFixedScheduleStop
      .mockResolvedValueOnce({ ...target, stopRef: 'first-stop-ref' })
      .mockResolvedValueOnce({ ...target, stopRef: 'fresh-stop-ref' });
    service.stopFixedSchedule
      .mockRejectedValueOnce({ response: { status: 404 } })
      .mockResolvedValueOnce(undefined);
    renderActivity();
    fireEvent.click(await screen.findByRole('link', { name: 'Review scheduled run' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm Stop');
    expect(service.stopFixedSchedule).toHaveBeenCalledTimes(1);
    expect(service.stopFixedSchedule).toHaveBeenLastCalledWith(
      'run-active',
      'chat-fixed',
      'first-stop-ref',
    );
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check this run' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('Scheduled run stopped.')).toBeInTheDocument();
    expect(service.stopFixedSchedule).toHaveBeenCalledTimes(2);
    expect(service.stopFixedSchedule).toHaveBeenLastCalledWith(
      'run-active',
      'chat-fixed',
      'fresh-stop-ref',
    );
    expect(document.body.innerHTML).not.toContain('fresh-stop-ref');
  });

  it('never issues a fixed pause on a chat deep link with the flag off', async () => {
    renderActivity({ initialEntry: '/c/chat-fixed?scheduleRun=run-selected' });
    await waitFor(() => expect(service.getStartupConfig).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(service.getFixedSchedulePause).not.toHaveBeenCalled();
    expect(service.getFixedScheduleStop).not.toHaveBeenCalled();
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

    const everyoneTab = await screen.findByRole('tab', { name: 'Everyone' });
    expect(everyoneTab).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(service.getAgentEventSetupActivity).toHaveBeenCalledWith(undefined));
    expect(service.getSchedules).not.toHaveBeenCalled();
    expect(service.getScheduleRunHistory).not.toHaveBeenCalled();
    expect(service.getAgentEventSubscriptions).not.toHaveBeenCalled();
    expect(service.getAgentEventActivity).not.toHaveBeenCalled();
    expect(await within(screen.getByRole('table')).findByText(/acme\/app#9/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Mine' }));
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
    expect(screen.queryByRole('tab', { name: 'Everyone' })).not.toBeInTheDocument();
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

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load your automation runs",
    );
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

  it.each(['desktop', 'phone'])('gives no start time to what still waits on %s', async (size) => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: size === 'phone' && query.includes('max-width'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    const at = '2020-01-01T08:00:00Z';
    service.getSchedules.mockResolvedValue({
      schedules: [{ ...sampleSchedule, nextRunAt: at, waiting: true }],
      limits: { maxPerUser: 10 },
    } as never);
    const [event] = firstEventPage.activity;
    service.getAgentEventActivity.mockResolvedValue({
      activity: [
        { ...event, receivedAt: at },
        { ...event, id: 'evt-waits', receivedAt: at, run: undefined },
      ],
    });
    try {
      renderActivity();
      const table = await screen.findByRole('table');
      await waitFor(() => expect(within(table).getAllByText(/result_waiting/)).toHaveLength(2));
      for (const waiting of within(table).getAllByText(/result_waiting/)) {
        expect(waiting.closest('tr')).not.toHaveTextContent(/ago/);
      }
      // The schedule's earlier run and the event that started one.
      expect(within(table).getAllByText(/ago/)).toHaveLength(2);
    } finally {
      window.matchMedia = original;
    }
  });

  it('offers the filters in one menu on a phone and keeps the choices on desktop', async () => {
    const original = window.matchMedia;
    let phone = true;
    const listeners = new Set<() => void>();
    window.matchMedia = ((query: string) => ({
      get matches() {
        return phone && query.includes('max-width');
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    })) as unknown as typeof window.matchMedia;
    try {
      renderActivity();
      fireEvent.click(await screen.findByRole('button', { name: 'com_marketplace_filters' }));
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Morning briefing' }));
      expect(screen.getByRole('menuitemradio', { name: 'Morning briefing' })).toBeChecked();
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Skipped' }));
      expect(screen.getByRole('button', { name: 'com_ui_filters_active' })).toBeInTheDocument();

      act(() => {
        phone = false;
        listeners.forEach((listener) => listener());
      });
      expect(await screen.findByTestId('activity-filter-automation')).toHaveTextContent(
        'Morning briefing',
      );
      expect(screen.getByTestId('activity-filter-result')).toHaveTextContent('Skipped');
    } finally {
      window.matchMedia = original;
    }
  });

  it('offers no filter by automation on a phone while every run is shown', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      renderActivity({ initialEntry: '/automations?scope=everyone' });
      await screen.findByRole('tab', { name: 'Everyone' });
      fireEvent.click(screen.getByRole('button', { name: 'com_marketplace_filters' }));
      expect(await screen.findByRole('menuitemradio', { name: 'All results' })).toBeChecked();
      expect(screen.queryByRole('menuitemradio', { name: 'Morning briefing' })).toBeNull();
    } finally {
      window.matchMedia = original;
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

  it('does not ask a refused feed again by itself beside runs that may answer later', async () => {
    jest.useFakeTimers();
    service.getScheduleRunHistory.mockRejectedValue({
      isAxiosError: true,
      response: { status: 500 },
    });
    service.getAgentEventActivity.mockRejectedValue({
      isAxiosError: true,
      response: { status: 403 },
    });
    renderActivity();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    for (let second = 0; second < 60; second++) {
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(service.getAgentEventActivity).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });

  it('keeps asking by itself after a refusal left behind in the other scope', async () => {
    jest.useFakeTimers();
    service.getAgentEventSubscriptions.mockRejectedValue({
      isAxiosError: true,
      response: { status: 403 },
    });
    service.getAgentEventSetupActivity.mockRejectedValue({
      isAxiosError: true,
      response: { status: 500 },
    });
    renderActivity();
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('tab', { name: 'Everyone' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    for (let second = 0; second < 60; second++) {
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(service.getAgentEventSetupActivity.mock.calls.length).toBeGreaterThan(1);
    jest.useRealTimers();
  });

  it('surfaces inline error and refetches subscriptions when subscription lookup fails', async () => {
    service.getAgentEventSubscriptions
      .mockRejectedValueOnce(new Error('subscriptions failed'))
      .mockResolvedValueOnce({ subscriptions: [sampleSubscription] } as never);
    renderActivity();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load your automation runs",
    );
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
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load your automation runs",
    );
    expect(within(table).getByText('Morning briefing')).toBeInTheDocument();
    expect(service.getScheduleRunHistory).toHaveBeenCalledWith({ before: 'cursor-1' });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(service.getScheduleRunHistory).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
