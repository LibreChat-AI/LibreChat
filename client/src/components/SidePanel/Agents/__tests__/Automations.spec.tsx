import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { automationsAgentFilterAtom, automationsTargetAtom } from '~/components/Automations/state';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Automations from '../Automations';

let mockSchedulesFail = false;
let mockCanCreateSchedules = true;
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
  useClockFormat: () => true,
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
}));

jest.mock('~/data-provider/Schedules/admission', () => ({
  trackScheduledRun: jest.fn(),
  releaseScheduledRun: jest.fn(),
}));

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  invalidateConversationLists: (...args: unknown[]) => mockInvalidate(...args),
}));

jest.mock('~/data-provider/Events', () => ({
  useEventConnections: (enabled: boolean) => {
    mockEventConnections(enabled);
    return {
      isSuccess: enabled,
      data: enabled
        ? [{ id: 'conn-1', provider: 'github', account: 'acme', status: 'active' }]
        : undefined,
    };
  },
  useEventSetupAccess: (enabled: boolean) => {
    mockEventSetupAccess(enabled);
    return { data: enabled && mockCanReadConnections ? { read: true, manage: false } : undefined };
  },
  useEventsRecorded: () => true,
  useEventSubscriptions: (agent?: string) => {
    mockEventSubscriptions(agent);
    return { isSuccess: !!agent, data: agent ? [{ id: 'sub-1' }] : undefined };
  },
}));

const queryClient = new QueryClient();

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
          <Automations
            agentId="agent-1"
            canSchedules={true}
            canEvents={true}
            canCreateEvents={true}
            {...nextProps}
          />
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

  it('navigates to /workspace/automations?agent= when Manage is clicked in workspace presentation', async () => {
    renderSection({}, { workspace: true });
    await userEvent.click(screen.getByTestId('agent-automations-manage'));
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

  it('asks for the agent to be saved first and offers no Manage or Add until saved', () => {
    renderSection({ agentId: undefined });
    expect(screen.getByText('com_ui_automations_save_first')).toBeInTheDocument();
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
    expect(store.get(eventConnectionsDialogAtom)).toMatchObject({
      nonce: expect.any(Number),
      provider: undefined,
    });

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
});
