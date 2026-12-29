import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { automationsAgentFilterAtom, automationsTargetAtom } from '~/components/Automations/state';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Automations from '../Automations';

let mockSchedulesFail = false;
let mockConnectionsFail = false;
let mockGrants = new Map<string, { state: string }>();
let mockCanCreateSchedules = true;
let mockConnections: { id: string; provider: string; account: string; status: string }[];
let mockSubscriptions: Record<string, unknown>[];
const mockNavigate = jest.fn();
const mockRetry = jest.fn();
const mockEventSubscriptions = jest.fn();
const mockEventConnections = jest.fn();
const mockEventSetupAccess = jest.fn();
let mockCanReadConnections = false;
const mockSchedulesQuery = jest.fn();
let mockLastRun: Record<string, string> | undefined;
let mockUpdatedAt = 1;
const mockInvalidate = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => mockCanCreateSchedules,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined, isSuccess: true }),
  useSchedulesQuery: (options: { enabled?: boolean }) => {
    mockSchedulesQuery(options);
    return {
      data:
        options.enabled === false || mockSchedulesFail
          ? undefined
          : {
              schedules: [
                {
                  id: 'sch_1',
                  name: 'Morning digest',
                  agent_id: 'agent-1',
                  cadence: { frequency: 'daily', hour: 8, minute: 0 },
                  timezone: 'UTC',
                  ...(mockLastRun != null && { lastRun: mockLastRun }),
                },
                { id: 'sch_2', name: 'Other agent', agent_id: 'agent-2' },
              ],
              limits: { mcpConsent: false, maxPerUser: 10 },
            },
      dataUpdatedAt: mockUpdatedAt,
      isError: mockSchedulesFail,
      refetch: mockRetry,
    };
  },
  useUpdateScheduleMutation: () => ({ isLoading: false }),
  useRunScheduleNowMutation: () => ({ isLoading: false }),
  useDeleteScheduleMutation: () => ({ isLoading: false }),
}));

jest.mock('~/data-provider/Schedules/admission', () => ({
  trackScheduledRun: jest.fn(),
  releaseScheduledRun: jest.fn(),
}));

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  invalidateConversationLists: (...args: unknown[]) => mockInvalidate(...args),
}));

jest.mock('~/components/SidePanel/Schedules/useMissingServers', () => ({
  __esModule: true,
  default: () => new Map(),
}));

jest.mock('~/data-provider/Events', () => ({
  useEventActors: () => undefined,
  useEventGrantStates: () => mockGrants,
  useEventConnections: (enabled: boolean) => {
    mockEventConnections(enabled);
    return {
      isSuccess: enabled && !mockConnectionsFail,
      isError: enabled && mockConnectionsFail,
      data: enabled && !mockConnectionsFail ? mockConnections : undefined,
      refetch: jest.fn(),
    };
  },
  useEventSetupAccess: (enabled: boolean) => {
    mockEventSetupAccess(enabled);
    return {
      isSuccess: enabled,
      data: enabled && mockCanReadConnections ? { read: true, manage: false } : undefined,
    };
  },
  useEventsRecorded: () => true,
  useEventSubscriptions: (agent?: string) => {
    mockEventSubscriptions(agent);
    return {
      isSuccess: !!agent,
      data: agent ? mockSubscriptions : undefined,
      refetch: jest.fn(),
    };
  },
  useEventSubscriptionMutations: () => ({
    update: { isLoading: false },
    remove: { isLoading: false },
  }),
}));

const queryClient = new QueryClient();

beforeEach(() => {
  mockSchedulesFail = false;
  mockConnectionsFail = false;
  mockGrants = new Map();
  mockConnections = [{ id: 'conn-1', provider: 'github', account: 'acme', status: 'active' }];
  mockSubscriptions = [
    { id: 'sub-1', agentId: 'agent-1', connection: 'conn-1', events: [], enabled: true },
  ];
});

function renderSection(
  props: Partial<Parameters<typeof Automations>[0]> = {},
  { workspace = false }: { workspace?: boolean } = {},
) {
  const store = createStore();
  if (workspace) {
    store.set(sidebarPresentationAtom, 'workspace');
  }
  const tree = (nextProps = props) => (
    <JotaiProvider store={store}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <WorkspaceContext.Provider value={workspace}>
            <Automations
              agentId="agent-1"
              canSchedules={true}
              canEvents={true}
              canCreateEvents={true}
              {...nextProps}
            />
          </WorkspaceContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    </JotaiProvider>
  );
  const rendered = render(tree());
  return {
    ...rendered,
    store,
    rerenderWith: (nextProps = props) => rendered.rerender(tree(nextProps)),
  };
}

it('shows a clustered notice instead of creation and setup controls', () => {
  renderSection({ unavailable: true });

  expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
  expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
  expect(screen.queryByTestId('agent-automations-manage')).not.toBeInTheDocument();
  expect(screen.queryByTestId('agent-automations-summary')).not.toBeInTheDocument();
  expect(mockSchedulesQuery).toHaveBeenCalledWith({ enabled: false });
  expect(mockEventSubscriptions).toHaveBeenCalledWith(undefined);
  expect(mockEventSetupAccess).toHaveBeenCalledWith(false);
});

beforeEach(() => {
  localStorage.clear();
  mockSchedulesFail = false;
  mockCanCreateSchedules = true;
  mockCanReadConnections = false;
  mockNavigate.mockClear();
  mockRetry.mockClear();
  mockEventSubscriptions.mockClear();
  mockEventConnections.mockClear();
  mockEventSetupAccess.mockClear();
  mockSchedulesQuery.mockClear();
  mockLastRun = undefined;
  mockUpdatedAt = 1;
  mockInvalidate.mockClear();
});

describe('the agent builder Automations section', () => {
  it('shows automation counts and a Manage button that opens the Automations panel filtered to this agent', async () => {
    const { store } = renderSection();
    expect(screen.getByTestId('agent-automations-summary')).toHaveTextContent(
      'com_ui_automations_agent_count_other:2 (com_ui_automations_agent_schedules_one:1, com_ui_automations_agent_events_one:1)',
    );
    expect(mockEventSubscriptions).toHaveBeenCalledWith('agent-1');

    await userEvent.click(screen.getByTestId('agent-automations-manage'));
    expect(store.get(automationsAgentFilterAtom)).toBe('agent-1');
    expect(store.get(activePanelAtom)).toBe('automations');
  });

  it('opens the full list filtered to this agent from Manage on the page', async () => {
    renderSection({}, { workspace: true });
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_automations_manage' }));
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/automations?agent=agent-1');
  });

  it('opens the unified Automations editor with agent preset when choosing a trigger from Add', async () => {
    const { store } = renderSection();
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'com_ui_events_provider_github' }));

    expect(store.get(automationsAgentFilterAtom)).toBe('agent-1');
    expect(store.get(automationsTargetAtom)).toEqual({
      kind: 'event',
      id: 'new',
      provider: 'github',
      agentId: 'agent-1',
    });
    expect(store.get(activePanelAtom)).toBe('automations');
  });

  it('reads no schedules and shows no events where the viewer cannot use them', () => {
    renderSection({ canSchedules: false, canEvents: false });
    expect(mockSchedulesQuery).toHaveBeenCalledWith({ enabled: false });
    expect(screen.queryByTestId('agent-automations-summary')).not.toBeInTheDocument();
    expect(mockEventSubscriptions).toHaveBeenCalledWith(undefined);
    expect(mockEventConnections).toHaveBeenCalledWith(false);
    expect(mockEventSetupAccess).toHaveBeenCalledWith(false);
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
  });

  it('offers no Manage or Add controls until the agent is saved', () => {
    renderSection({ agentId: undefined });
    expect(screen.queryByText('com_ui_automations_save_first')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-automations-manage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
  });

  it('keeps one connection settings control when switching from a saved agent to a new agent and opens Settings', async () => {
    mockCanReadConnections = true;
    const { rerenderWith, store } = renderSection();
    const controls = () =>
      screen.getAllByRole('button', { name: 'com_ui_events_connections_manage' });
    expect(controls()).toHaveLength(1);

    await userEvent.click(controls()[0]);
    expect(store.get(settingsOpenAtom)).toBe(true);
    expect(store.get(eventConnectionsDialogAtom)).toBeNull();

    rerenderWith({ agentId: undefined });
    expect(controls()).toHaveLength(1);
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
  });

  it('puts the chat of a run that settles while the builder stays open in the sidebar', () => {
    const { rerenderWith } = renderSection();
    expect(mockInvalidate).not.toHaveBeenCalled();
    mockLastRun = {
      conversationId: 'convo_9',
      status: 'success',
      firedAt: '2026-12-01T09:00:00.000Z',
    };
    mockUpdatedAt = 2;
    rerenderWith();
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
  });

  it('offers to retry schedules while keeping event count visible', async () => {
    mockSchedulesFail = true;
    renderSection();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_automations_schedule_error');
    expect(screen.getByTestId('agent-automations-summary')).toHaveTextContent(
      'com_ui_automations_agent_events_one:1',
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  it('lists the automations on the agent page and opens the one that is picked', async () => {
    renderSection({}, { workspace: true });
    expect(screen.queryByTestId('agent-automations-summary')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('automation-row')).toHaveLength(2);
    expect(screen.queryByText('Other agent')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Morning digest/ }));
    expect(mockNavigate).toHaveBeenLastCalledWith(expect.stringContaining('schedule=sch_1'));
  });

  it('keeps the automations it has on the agent page when the schedules fail to load', async () => {
    mockSchedulesFail = true;
    const { rerenderWith } = renderSection({}, { workspace: true });
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_automations_load_error');
    expect(screen.getAllByTestId('automation-row')).toHaveLength(1);
    expect(screen.queryByText('com_ui_automations_empty_title')).not.toBeInTheDocument();

    mockRetry.mockImplementationOnce(() => {
      mockSchedulesFail = false;
      rerenderWith();
    });
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('automation-row')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_automations_add' }));
    expect(screen.getByRole('menuitem', { name: /trigger_schedule/ })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: /event_provider:.*github/ })).toBeEnabled();
  });

  it('does not call a connection removed on the agent page when they fail to load', async () => {
    mockConnectionsFail = true;
    renderSection({}, { workspace: true });
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_automations_load_error');
    expect(screen.queryByText(/com_ui_events_connection_gone/)).not.toBeInTheDocument();
  });

  it('says on the agent page that an event trigger has lost its tool access', async () => {
    mockGrants = new Map([['sub-1', { state: 'expired' }]]);
    renderSection({}, { workspace: true });
    expect(screen.getAllByTestId('automation-row')[0]).toHaveTextContent(
      'com_ui_events_grant_expired',
    );
  });

  it('says that no event account is connected only where a trigger is added', async () => {
    mockConnections = [];
    mockSubscriptions = [];
    renderSection({ canSchedules: false }, { workspace: true });
    expect(screen.getByText('com_ui_automations_empty_title')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_events_no_account')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('automations-new'));
    expect(
      screen.getByRole('menuitem', { name: /com_ui_events_group_event.*com_ui_events_no_account/ }),
    ).toHaveAttribute('aria-disabled', 'true');
  });
});
