import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ConnectionChoice, Subscription, TSchedule } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { MissingServer } from '~/components/SidePanel/Schedules/useMissingServers';
import { automationsAgentFilterAtom, automationsTargetAtom } from '../state';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Back from '~/components/Workspace/Page/Back';
import Automations from '~/routes/Automations';
import AutomationsPanel from '../Panel';

let mockClustered = false;
const mockSchedulesQuery = jest.fn();
const mockEventSubscriptions = jest.fn();
const mockNavigate = jest.fn();
const mockShowToast = jest.fn();
const mockAnnouncePolite = jest.fn();
const mockAnnounceAssertive = jest.fn();
const mockUpdateScheduleMutate = jest.fn();
const mockRunScheduleMutate = jest.fn();
const mockDeleteScheduleMutate = jest.fn();
const mockUpdateSubMutate = jest.fn();
const mockDeleteSubMutate = jest.fn();
const mockRefetchSchedules = jest.fn();
const mockRefetchSubs = jest.fn();
const mockRefetchConnections = jest.fn();

let mockSchedulesState: {
  data?: { schedules: TSchedule[]; limits: { maxPerUser?: number } };
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
  error?: unknown;
  refetch: jest.Mock;
};
let mockSubsState: {
  data?: { subscriptions: Subscription[]; recorded?: boolean };
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  error?: unknown;
  refetch: jest.Mock;
};
let mockConnectionsState: {
  data?: ConnectionChoice[];
  error?: unknown;
  errorUpdatedAt?: number;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: jest.Mock;
};
let mockGrantStates = new Map<string, { state: string; endsAt?: number }>();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({
    announcePolite: mockAnnouncePolite,
    announceAssertive: mockAnnounceAssertive,
  }),
}));

const mockMissing = new Map<string, MissingServer>();

jest.mock('../Activity', () => () => null);
jest.mock('../Event', () => jest.requireMock('../Schedule'));
jest.mock('../Schedule', () => ({ onLeave }: { onLeave: () => void }) => (
  <Back
    parent="Automations"
    name="Draft"
    backLabel="Back to automations"
    unsaved
    onLeave={onLeave}
    onSaveAndLeave={(leave) => leave()}
  />
));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);

jest.mock('~/hooks', () => ({
  usePageTitle: jest.fn(),
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
    const map: Record<string, string> = {
      com_ui_automations: 'Automations',
      com_ui_automations_new: 'New automation',
      com_ui_automations_search: 'Search automations',
      com_ui_automations_group_attention: 'Needs attention',
      com_ui_automations_group_schedules: 'Schedules',
      com_ui_automations_group_events: 'Event triggers',
      com_ui_automations_empty_title: 'No automations yet',
      com_ui_automations_empty_schedule_events: `Run an agent on a schedule, or on an event from ${values?.[0] ?? ''}.`,
      com_ui_automations_source_webhook: 'a webhook',
      com_ui_automations_load_error: "Couldn't load your automations",
      com_ui_automations_none_match: 'No automation matches these filters.',
      com_ui_automations_result_failed: 'Failed',
      com_ui_automations_skipped_server: `Skipped, ${values?.[0] ?? ''} was down`,
      com_ui_automations_server_back: `${values?.[0] ?? ''} is connected now`,
      com_ui_automations_waiting_server: `Waiting for ${values?.[0] ?? ''}`,
      com_ui_automations_access_ends_soon: 'Tool access ends soon',
      com_ui_automations_state_attention: 'Attention',
      com_ui_automations_state_on: 'On',
      com_ui_automations_state_off: 'Off',
      com_ui_automations_turn_on: 'Turn on',
      com_ui_automations_turn_off: 'Turn off',
      com_ui_automations_turned_on: `${values?.[0] ?? ''} turned on.`,
      com_ui_automations_turned_off: `${values?.[0] ?? ''} turned off.`,
      com_ui_automations_trigger_schedule: 'Schedule',
      com_ui_automations_connect_provider: `${values?.[0] ?? ''} · Connect`,
      com_ui_automations_filtered_agent: `Showing automations for ${values?.[0] ?? ''}`,
      com_ui_automations_clear_agent_filter: 'Show all automations',
      com_ui_events_activity: 'Activity',
      com_ui_events_connections: 'Connections',
      com_ui_events_provider_github: 'GitHub',
      com_ui_events_provider_linear: 'Linear',
      com_ui_events_provider_webhook: 'Webhook',
      com_ui_events_connection_label: `${values?.[0] ?? ''} · ${values?.[1] ?? ''}`,
      com_ui_events_type_github_issue_opened: 'An issue is opened on GitHub',
      com_ui_events_type_issue_created: 'An issue is created',
      com_ui_more_options: 'More options',
      com_ui_edit: 'Edit',
      com_ui_delete: 'Delete',
      com_ui_cancel: 'Cancel',
      com_ui_close: 'Close',
      com_ui_clear: 'Clear',
      com_ui_clear_search: 'Clear search',
      com_ui_no_results_found: 'No results found',
      com_ui_retry: 'Retry',
      com_ui_loading: 'Loading...',
      com_ui_schedule_run_now: 'Run now',
      com_ui_schedule_run_now_overlap: 'A run is already going.',
      com_ui_schedule_run_now_failed: 'The run did not start.',
      com_ui_schedule_delete: 'Delete schedule',
      com_ui_events_delete: 'Delete event subscription',
      com_ui_events_delete_confirm: `Delete ${values?.[0] ?? ''}?`,
      com_ui_events_grant_title: 'Tool access',
      com_ui_events_grant_changed: 'Grant needs renewal',
      com_ui_search_result_count: `${values?.count ?? 0} result`,
      com_ui_search_results_count: `${values?.count ?? 0} results`,
      com_ui_schedule_daily: 'Runs daily',
      com_ui_schedule_weekdays: 'Runs weekdays',
      com_ui_schedule_every_day_at: `Runs daily at ${values?.time ?? ''}`,
      com_ui_schedule_weekdays_at: `Runs weekdays at ${values?.time ?? ''}`,
      com_ui_schedule_enable_blocked: 'Schedule could not be turned on.',
      com_ui_error: 'Something went wrong.',
    };
    return map[key] ?? key;
  },
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: () => true,
  useClockFormat: () => true,
  useWeekStart: () => 0,
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({
    'agent-1': { name: 'Daily Digest' },
    'agent-2': { name: 'PR Reviewer' },
  }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    isSuccess: true,
    data: {
      agentEventsEnabled: true,
      automationsUnavailable: mockClustered ? 'clustered' : undefined,
      interface: { schedules: true },
    },
  }),
  useSchedulesQuery: () => {
    mockSchedulesQuery();
    return mockSchedulesState;
  },
  useUpdateScheduleMutation: () => ({ mutate: mockUpdateScheduleMutate, isLoading: false }),
  useDecideScheduleWaitMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useRunScheduleNowMutation: () => ({ mutate: mockRunScheduleMutate, isLoading: false }),
  useDeleteScheduleMutation: () => ({ mutate: mockDeleteScheduleMutate, isLoading: false }),
}));

jest.mock('~/data-provider/Events', () => ({
  useAllEventSubscriptions: () => {
    mockEventSubscriptions();
    return mockSubsState;
  },
  useEventConnections: () => mockConnectionsState,
  useEventSetupConnections: () => ({ data: { connections: [] } }),
  useEventSetupAccess: () => ({ data: { read: true, manage: true }, isError: false }),
  useEventGrant: () => ({ data: undefined }),
  useEventGrantStates: () => mockGrantStates,
  useEventSubscriptionMutations: () => ({
    create: { mutate: jest.fn(), isLoading: false },
    update: { mutate: mockUpdateSubMutate, isLoading: false },
    remove: { mutate: mockDeleteSubMutate, isLoading: false },
  }),
}));

jest.mock('~/components/SidePanel/Schedules/useMissingServers', () => ({
  __esModule: true,
  default: () => mockMissing,
}));

jest.mock('../Fix', () => ({
  __esModule: true,
  default: ({
    missing,
    onActed,
  }: {
    missing: MissingServer;
    onActed: (server: string) => void;
  }) => (
    <button type="button" onClick={() => onActed(missing.server)}>{`Fix ${missing.name}`}</button>
  ),
}));

jest.mock('~/components/SidePanel/Agents/Events/EventGrant', () => ({
  __esModule: true,
  default: ({
    name,
    onOpenChange,
    triggerRef,
  }: {
    name: string;
    onOpenChange: (open: boolean) => void;
    triggerRef: { current: HTMLElement | null };
  }) => (
    <div role="dialog" aria-label={`Tool access: ${name}`}>
      <button
        type="button"
        aria-label="Close access"
        /* As the dialog does it: focus goes back once the caller has closed it. */
        onClick={() => {
          setTimeout(() => triggerRef.current?.focus(), 0);
          onOpenChange(false);
        }}
      />
    </div>
  ),
}));

jest.mock('~/components/SidePanel/Schedules/useRunSync', () => ({
  __esModule: true,
  default: () => undefined,
}));

jest.mock('../EventPanelEditor', () => ({
  __esModule: true,
  default: ({
    subscription,
    initialProvider,
  }: {
    subscription?: Subscription;
    initialProvider?: string;
  }) => (
    <div data-testid="event-panel-editor-stub">
      {subscription ? subscription.id : `new:${initialProvider ?? ''}`}
    </div>
  ),
}));

jest.mock('../SchedulePanelEditor', () => ({
  __esModule: true,
  default: ({ schedule }: { schedule?: TSchedule }) => (
    <div data-testid="schedule-panel-editor-stub">{schedule ? schedule.name : 'new'}</div>
  ),
}));

const sampleSchedules: TSchedule[] = [
  {
    id: 'sched-ok',
    user: 'user-1',
    name: 'Morning briefing',
    prompt: 'Summarize news',
    agent_id: 'agent-1',
    cadence: { frequency: 'weekdays', hour: 8, minute: 0 },
    timezone: 'UTC',
    target: 'new',
    enabled: true,
    configRevision: 1,
    runCount: 3,
    failureCount: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'sched-failed',
    user: 'user-1',
    name: 'Weekly release notes',
    prompt: 'Write notes',
    agent_id: 'agent-1',
    cadence: { frequency: 'daily', hour: 9, minute: 0 },
    timezone: 'UTC',
    target: 'new',
    enabled: true,
    configRevision: 1,
    runCount: 2,
    failureCount: 1,
    lastRun: { status: 'error', firedAt: '2026-12-01T09:00:00Z' },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const sampleSubs: Subscription[] = [
  {
    id: 'sub-gh',
    user: 'user-1',
    connection: 'conn-gh',
    agentId: 'agent-2',
    events: ['github.issues.opened'],
    target: 'new',
    prompt: 'Triage issue',
    actors: 'write',
    bots: false,
    watch: false,
    enabled: true,
    revision: 2,
  },
];

const sampleConnections: ConnectionChoice[] = [
  { id: 'conn-gh', provider: 'github', account: 'acme-org', status: 'active' },
];

function renderPanel({
  workspace = false,
  agentFilter = null,
  leaveGuard = null,
  target = null,
}: {
  workspace?: boolean;
  agentFilter?: string | null;
  leaveGuard?: ((go: () => void) => void) | null;
  target?: { kind: 'event' | 'schedule'; id: string; provider?: 'github' } | null;
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const jotaiStore = createStore();
  jotaiStore.set(automationsAgentFilterAtom, agentFilter);
  jotaiStore.set(automationsTargetAtom, target);
  jotaiStore.set(leaveGuardAtom, () => leaveGuard);
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <MemoryRouter>
          <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>
        </MemoryRouter>
      </JotaiProvider>
    </QueryClientProvider>
  );
  return { ...render(<AutomationsPanel />, { wrapper: Wrapper }), jotaiStore };
}

describe('AutomationsPanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockClustered = false;
    mockSchedulesState = {
      data: { schedules: sampleSchedules, limits: { maxPerUser: 10 } },
      isLoading: false,
      isError: false,
      isFetching: false,
      dataUpdatedAt: 1,
      refetch: mockRefetchSchedules,
    };
    mockSubsState = {
      data: { subscriptions: sampleSubs, recorded: true },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetchSubs,
    };
    mockConnectionsState = {
      data: sampleConnections,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetchConnections,
    };
    mockGrantStates = new Map();
  });

  it('shows only the clustered notice without mounting automation queries', () => {
    mockClustered = true;
    renderPanel({ target: { kind: 'schedule', id: 'new' } });
    expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New automation' })).not.toBeInTheDocument();
    expect(mockSchedulesQuery).not.toHaveBeenCalled();
    expect(mockEventSubscriptions).not.toHaveBeenCalled();
  });

  it('renders grouped Needs attention, Schedules, and Event triggers sections with no inline switches', () => {
    renderPanel();

    const attention = screen.getByRole('region', { name: 'Needs attention' });
    const schedules = screen.getByRole('region', { name: 'Schedules' });
    const events = screen.getByRole('region', { name: 'Event triggers' });

    expect(within(attention).getByText('Weekly release notes')).toBeInTheDocument();
    expect(within(attention).getByText('Failed')).toBeInTheDocument();
    expect(within(schedules).getByText('Morning briefing')).toBeInTheDocument();
    expect(within(events).getByText('An issue is opened on GitHub')).toBeInTheDocument();
    // Owner answer #4: no inline switch per row.
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('filters rows with search, announces result count, and recovers from a search with no results', () => {
    renderPanel();

    const filter = screen.getByRole('textbox', { name: 'Search automations' });
    fireEvent.change(filter, { target: { value: 'Morning' } });
    expect(screen.getByText('Morning briefing')).toBeInTheDocument();
    expect(screen.queryByText('Weekly release notes')).not.toBeInTheDocument();
    expect(mockAnnouncePolite).toHaveBeenCalledWith({ message: '1 result' });

    fireEvent.change(filter, { target: { value: 'does-not-exist' } });
    expect(screen.getByText('No automation matches these filters.')).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: '' } });
    expect(screen.getByText('Morning briefing')).toBeInTheDocument();
  });

  it('shows Create menu with connected providers and opens Settings for unconnected providers and Connections footer', () => {
    const { jotaiStore } = renderPanel();

    fireEvent.click(screen.getByTestId('automations-create-menu'));
    expect(screen.getByRole('menuitem', { name: 'Schedule' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Linear · Connect' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Linear · Connect' }));
    expect(jotaiStore.get(settingsOpenAtom)).toBe(true);
    expect(jotaiStore.get(eventConnectionsDialogAtom)).toMatchObject({
      nonce: expect.any(Number),
      provider: 'linear',
    });

    act(() => {
      jotaiStore.set(settingsOpenAtom, false);
      jotaiStore.set(eventConnectionsDialogAtom, null);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
    expect(jotaiStore.get(settingsOpenAtom)).toBe(true);
    expect(jotaiStore.get(eventConnectionsDialogAtom)).toBeNull();
  });

  it('opens AlertDialog when deleting from row More menu and executes non-optimistic toggle', async () => {
    mockUpdateScheduleMutate.mockImplementation((_args, opts) => {
      opts?.onError?.({ response: { status: 400 } });
    });

    renderPanel();

    const more = screen.getByRole('button', { name: 'More options: Morning briefing' });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off' }));
    expect(mockUpdateScheduleMutate).toHaveBeenCalledWith(
      { id: 'sched-ok', payload: { enabled: false } },
      expect.any(Object),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong.');

    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Delete schedule')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(mockDeleteScheduleMutate).toHaveBeenCalledWith('sched-ok', expect.any(Object));
  });

  it.each([true, false])('says that a schedule is finished, workspace: %s', (workspace) => {
    const [schedule] = mockSchedulesState.data!.schedules;
    const over = { enabled: false, finishedAt: '2026-12-01T08:00:00Z', maxRuns: 5, runsUsed: 5 };
    mockSchedulesState = {
      ...mockSchedulesState,
      data: { schedules: [{ ...schedule, ...over }], limits: { maxPerUser: 1 } },
    };
    renderPanel({ workspace });
    expect(screen.getByText('com_ui_schedule_finished')).toBeInTheDocument();
    expect(screen.queryByText('Off')).not.toBeInTheDocument();
  });

  it('offers no way to turn a finished schedule on, and still lets it be deleted', () => {
    const [schedule] = sampleSchedules;
    const finished = { ...schedule, enabled: false, finishedAt: '2026-12-01T08:00:00Z' };
    mockSchedulesState = {
      ...mockSchedulesState,
      data: { schedules: [finished], limits: { maxPerUser: 1 } },
    };
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: `More options: ${schedule.name}` }));
    expect(screen.queryByRole('menuitem', { name: /^Turn o/ })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
  });

  it('renders loading, error with retry, and empty states cleanly', async () => {
    mockSchedulesState.isLoading = true;
    const { rerender } = renderPanel();
    expect(await screen.findByText('Loading...')).toBeInTheDocument();

    mockSchedulesState = {
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      dataUpdatedAt: 1,
      refetch: mockRefetchSchedules,
    };
    mockSubsState = {
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: mockRefetchSubs,
    };
    rerender(<AutomationsPanel />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your automations");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRefetchSchedules).toHaveBeenCalled();
    expect(mockRefetchSubs).toHaveBeenCalled();

    mockSchedulesState = {
      data: { schedules: [], limits: { maxPerUser: 10 } },
      isLoading: false,
      isError: false,
      isFetching: false,
      dataUpdatedAt: 1,
      refetch: mockRefetchSchedules,
    };
    mockSubsState = {
      data: { subscriptions: [], recorded: true },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetchSubs,
    };
    rerender(<AutomationsPanel />);
    expect(screen.getByText('No automations yet')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Run an agent on a schedule, or on an event from GitHub, Linear, or a webhook.',
      ),
    ).toBeInTheDocument();
  });

  it('offers the step for a missed server in its row, without opening the schedule', () => {
    const [schedule] = mockSchedulesState.data?.schedules ?? [];
    mockMissing.set(schedule.id, {
      server: 'clickstack',
      name: 'ClickStack',
      status: 'mcp_reauth_required',
      step: { kind: 'connect', label: 'com_ui_mcp_sign_in' },
    });
    try {
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Fix ClickStack' }));
      expect(screen.getByText('Needs attention')).toBeInTheDocument();
      expect(screen.queryByTestId('schedule-panel-editor-stub')).not.toBeInTheDocument();
    } finally {
      mockMissing.clear();
    }
  });

  it('says why Run now started nothing, and never repeats the server text', async () => {
    let data: object = { error: 'Run skipped (overlap)', skipped: 'overlap' };
    mockRunScheduleMutate.mockImplementation((_id, { onError }) =>
      onError(Object.assign(new Error('refused'), { response: { status: 409, data } })),
    );
    renderPanel();
    const runNow = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'More options: Morning briefing' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Run now' }));
    };

    await runNow();
    expect(screen.getByRole('alert')).toHaveTextContent('A run is already going.');

    data = { error: 'ENOENT /srv/uploads/private.pdf' };
    await runNow();
    expect(screen.getByRole('alert')).toHaveTextContent('The run did not start.');
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument();
  });

  it('restores the filtered list with both Back to automations and browser Back', async () => {
    const router = createMemoryRouter(
      [
        { path: '/workspace/automations', element: <AutomationsPanel /> },
        { path: '/workspace/automations/activity', element: <Automations /> },
      ],
      { initialEntries: ['/workspace/automations?agent=agent-1'] },
    );
    await mockNavigate.withImplementation(router.navigate, async () => {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <JotaiProvider>
            <WorkspaceContext.Provider value={true}>
              <RouterProvider router={router} />
            </WorkspaceContext.Provider>
          </JotaiProvider>
        </QueryClientProvider>,
      );
      const filter = () => screen.getByRole('textbox', { name: 'Search automations' });
      fireEvent.change(filter(), { target: { value: 'Morning' } });
      for (const action of ['browser', 'discard', 'save']) {
        if (action === 'browser') {
          fireEvent.click(screen.getByRole('button', { name: /^Morning briefing/i }));
        } else {
          fireEvent.click(screen.getByTestId('automations-create-menu'));
          const name = action === 'discard' ? 'Schedule' : 'GitHub';
          fireEvent.click(await screen.findByRole('menuitem', { name }));
        }
        const back = await screen.findByRole('button', { name: 'Back to automations' });
        if (action === 'browser') {
          await act(async () => router.navigate(-1));
        } else {
          fireEvent.click(back);
        }
        const confirm =
          action === 'save' ? 'com_agents_editor_leave_save' : 'com_agents_editor_leave_discard';
        fireEvent.click(await screen.findByRole('button', { name: confirm }));
        expect(await screen.findByText('Showing automations for Daily Digest')).toBeInTheDocument();
        expect(filter()).toHaveValue('Morning');
      }

      const activity = '/workspace/automations/activity?scope=mine';
      await act(async () => router.navigate(activity + '&subscription=sub-gh'));
      fireEvent.click(await screen.findByRole('button', { name: 'Back to automations' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
      );
      expect(router.state.location.pathname + router.state.location.search).toBe(activity);
    });
  });

  it('renders TileGrid in workspace mode and supports agent filter chip', async () => {
    renderPanel({ workspace: true, agentFilter: 'agent-2' });

    expect(screen.getByText('Showing automations for PR Reviewer')).toBeInTheDocument();
    expect(screen.getByText('An issue is opened on GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Morning briefing')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show all automations' }));
    await waitFor(() => {
      expect(screen.getByText('Morning briefing')).toBeInTheDocument();
    });
  });

  it('offers Turn on for a suspended subscription and sends enabled: true with expectedRevision', () => {
    mockSubsState = {
      data: {
        subscriptions: [
          {
            ...sampleSubs[0],
            enabled: false,
            suspended: { reason: 'failures', at: '2026-12-01T10:00:00Z', failures: 3 },
          },
        ],
        recorded: true,
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: mockRefetchSubs,
    };

    renderPanel();
    const attention = screen.getByRole('region', { name: 'Needs attention' });
    expect(within(attention).getByText('An issue is opened on GitHub')).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'More options: An issue is opened on GitHub' }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Turn on' }));
    expect(mockUpdateSubMutate).toHaveBeenCalledWith(
      {
        id: 'sub-gh',
        agentId: 'agent-2',
        payload: { enabled: true, expectedRevision: 2 },
      },
      expect.any(Object),
    );
  });

  it('groups changed event grants into Needs attention and exposes Tool access in panel and workspace', async () => {
    mockGrantStates = new Map([['sub-gh', { state: 'changed' }]]);
    const panel = renderPanel();

    const attention = screen.getByRole('region', { name: 'Needs attention' });
    expect(within(attention).getByText('An issue is opened on GitHub')).toBeInTheDocument();
    expect(within(attention).getByText('Attention')).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'More options: An issue is opened on GitHub' }),
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tool access' }));
    expect(
      await screen.findByRole('dialog', { name: 'Tool access: An issue is opened on GitHub' }),
    ).toBeInTheDocument();
    panel.unmount();

    renderPanel({ workspace: true });
    expect(screen.getByText('Attention')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Tool access: An issue is opened on GitHub' }),
    );
    expect(
      await screen.findByRole('dialog', { name: 'Tool access: An issue is opened on GitHub' }),
    ).toBeInTheDocument();
  });

  describe('the notice of a card in the workspace', () => {
    const [schedule] = sampleSchedules;
    const missing = { server: 'tracker', name: 'Release tracker' };
    const show = (more: Partial<TSchedule>, found: Partial<MissingServer> = {}) => {
      mockMissing.set(schedule.id, { ...missing, ...found });
      mockSchedulesState.data = { schedules: [{ ...schedule, ...more }], limits: {} };
      renderPanel({ workspace: true });
    };
    const lastRun = { status: 'skipped_mcp', firedAt: '2026-12-01T08:00:00Z' } as const;
    const mcpWait = { servers: ['tracker'], until: '2026-12-01T09:00:00Z' };

    afterEach(() => mockMissing.clear());

    it.each([
      ['a skipped run', { lastRun }, 'Skipped, Release tracker was down', 'text-text-warning'],
      ['a waiting run', { mcpWait }, 'Waiting for Release tracker', 'text-text-secondary'],
    ])('stands under the name for %s', (_case, more, notice, color) => {
      show(more);
      const card = screen.getByRole('button', { name: new RegExp(`^${schedule.name} ${notice}`) });
      expect(within(card).getByText(notice)).toHaveClass(color);
      expect(within(card).getByText(schedule.name)).toBeInTheDocument();
      expect(within(card).getByText(/^com_ui_schedule_runs_weekdays/)).toBeInTheDocument();
    });

    it('is no warning once the server is back', () => {
      show({ lastRun: { ...lastRun, status: 'success' } }, { back: true });
      expect(screen.getByText('Release tracker is connected now')).toHaveClass(
        'text-text-secondary',
      );
    });

    it('stands under the name of an event trigger whose tool access ends soon', () => {
      mockGrantStates = new Map([['sub-gh', { state: 'active', endsAt: Date.now() + 36e5 }]]);
      renderPanel({ workspace: true });
      const card = screen.getByRole('button', {
        name: /^An issue is opened on GitHub Tool access/,
      });
      expect(within(card).getByText('Tool access ends soon')).toHaveClass('text-text-warning');
    });

    it('leaves a short result beside the name', () => {
      renderPanel({ workspace: true });
      const card = screen.getByRole('button', {
        name: /^Weekly release notes com_ui_schedule_runs_daily/,
      });
      expect(within(card).getByText('Failed')).toBeInTheDocument();
    });
  });

  describe('the menu of a card in the workspace', () => {
    const event = 'An issue is opened on GitHub';
    const openMenu = (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: `More options: ${name}` }));
      return screen.getAllByRole('menuitem').map((entry) => entry.textContent);
    };

    it.each([
      ['a schedule', 'Morning briefing', ['Edit', 'Turn off', 'Run now', 'Delete']],
      ['an event trigger', event, ['Edit', 'Turn off', 'Tool access', 'Delete']],
    ])('offers the same for %s as the row in the side panel', (_kind, name, expected) => {
      const panel = renderPanel();
      expect(openMenu(name)).toEqual(expected);
      panel.unmount();

      renderPanel({ workspace: true });
      expect(openMenu(name)).toEqual(expected);
    });

    it('runs, turns off and deletes without opening the card', async () => {
      renderPanel({ workspace: true });
      const closed = () =>
        waitFor(() => expect(screen.queryByRole('menuitem')).not.toBeInTheDocument());

      openMenu('Morning briefing');
      fireEvent.click(screen.getByRole('menuitem', { name: 'Run now' }));
      expect(mockRunScheduleMutate).toHaveBeenCalledWith('sched-ok', expect.any(Object));
      await closed();

      openMenu(event);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off' }));
      expect(mockUpdateSubMutate).toHaveBeenCalledWith(
        { id: 'sub-gh', agentId: 'agent-2', payload: { enabled: false, expectedRevision: 2 } },
        expect.any(Object),
      );
      await closed();

      openMenu(event);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(mockDeleteSubMutate).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
      expect(mockDeleteSubMutate).toHaveBeenCalledWith('sub-gh', expect.any(Object));

      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it.each([
      ['the card', () => fireEvent.click(screen.getByRole('button', { name: /^An issue/ }))],
      [
        'Edit in its menu',
        () => {
          openMenu(event);
          fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
        },
      ],
    ])('opens an event trigger from %s', (_from, open) => {
      renderPanel({ workspace: true });
      open();
      expect(mockNavigate).toHaveBeenCalledWith(
        '/workspace/automations/activity?subscription=sub-gh',
        expect.anything(),
      );
    });

    it('shows Tool access beside the menu only while the trigger needs attention', () => {
      const calm = renderPanel({ workspace: true });
      expect(screen.queryByRole('button', { name: /^Tool access/ })).not.toBeInTheDocument();
      calm.unmount();

      mockGrantStates = new Map([['sub-gh', { state: 'changed' }]]);
      renderPanel({ workspace: true });
      expect(screen.getByRole('button', { name: `Tool access: ${event}` })).toBeInTheDocument();
    });

    it('moves focus to the card before a deleted one, which keeps its place', async () => {
      mockDeleteSubMutate.mockImplementation((_id, opts) => opts?.onSuccess?.());
      renderPanel({ workspace: true });

      openMenu(event);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() =>
        expect(screen.getByRole('button', { name: /^Weekly release notes/ })).toHaveFocus(),
      );
    });

    it('returns focus to the menu button once Tool access is no longer beside it', async () => {
      mockGrantStates = new Map([['sub-gh', { state: 'changed' }]]);
      const view = renderPanel({ workspace: true });
      fireEvent.click(screen.getByRole('button', { name: `Tool access: ${event}` }));
      expect(await screen.findByRole('dialog', { name: `Tool access: ${event}` })).toBeVisible();

      mockGrantStates = new Map();
      view.rerender(<AutomationsPanel />);
      expect(screen.queryByRole('button', { name: /^Tool access/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close access' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: `More options: ${event}` })).toHaveFocus(),
      );
    });
  });

  it('opens schedules inside the side panel and routes workspace schedule navigation through leaveGuardAtom', () => {
    const first = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^Morning briefing/i }));
    expect(screen.getByTestId('schedule-panel-editor-stub')).toHaveTextContent('Morning briefing');
    expect(mockNavigate).not.toHaveBeenCalled();
    first.unmount();

    const guard = jest.fn();
    renderPanel({ workspace: true, leaveGuard: guard });
    fireEvent.click(screen.getByRole('button', { name: /^Morning briefing/i }));
    expect(guard).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();

    guard.mock.calls[0][0]();
    expect(mockNavigate).toHaveBeenCalledWith(
      '/workspace/automations/activity?schedule=sched-ok',
      expect.anything(),
    );
  });

  it('does not ask a refused list again by itself beside one that may answer later', () => {
    jest.useFakeTimers();
    const failed = (status: number) => ({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      error: { isAxiosError: true, response: { status } },
    });
    mockSchedulesState = { ...failed(500), dataUpdatedAt: 1, refetch: mockRefetchSchedules };
    mockSubsState = { ...failed(403), refetch: mockRefetchSubs };
    renderPanel();
    for (let second = 0; second < 60; second++) {
      act(() => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(mockRefetchSubs).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('asks by itself only for what has nothing to show, leaving a refused refresh alone', () => {
    jest.useFakeTimers();
    const refused = { isAxiosError: true, response: { status: 403 } };
    mockSchedulesState = {
      data: { schedules: [], limits: { maxPerUser: 10 } },
      isLoading: false,
      isError: true,
      isFetching: false,
      error: refused,
      dataUpdatedAt: 1,
      refetch: mockRefetchSchedules,
    };
    mockSubsState = {
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      error: { isAxiosError: true, response: { status: 500 } },
      refetch: mockRefetchSubs,
    };
    renderPanel();
    for (let second = 0; second < 60; second++) {
      act(() => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(mockRefetchSubs).toHaveBeenCalled();
    expect(mockRefetchSchedules).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('keeps the failed state of an event editor while it is asked for again', () => {
    mockConnectionsState = {
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      error: new Error('Network Error'),
      errorUpdatedAt: 1,
      refetch: mockRefetchConnections,
    };
    const view = renderPanel({ target: { kind: 'event', id: 'sub-gh' } });
    const card = screen.getByRole('alert');
    mockConnectionsState = {
      ...mockConnectionsState,
      isLoading: true,
      isError: false,
      isFetching: true,
      error: null,
    };
    view.rerender(<AutomationsPanel />);
    expect(card).toBeInTheDocument();
  });

  it('opens event subscriptions and provider creation inside the side panel without modal dialogs', () => {
    const first = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^An issue is opened on GitHub/i }));
    expect(screen.getByTestId('event-panel-editor-stub')).toHaveTextContent('sub-gh');
    first.unmount();

    const second = renderPanel();
    fireEvent.click(screen.getByTestId('automations-create-menu'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'GitHub' }));
    expect(screen.getByTestId('event-panel-editor-stub')).toHaveTextContent('new:github');
    second.unmount();

    renderPanel({ target: { kind: 'event', id: 'sub-gh' } });
    expect(screen.getByTestId('event-panel-editor-stub')).toHaveTextContent('sub-gh');
  });
});
