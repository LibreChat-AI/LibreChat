import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Automations from '../Automations';

let mockSchedulesFail = false;
let mockCreateProps: Record<string, unknown> | undefined;
const mockRetry = jest.fn();
const mockEventSubscriptions = jest.fn();
const mockEventConnections = jest.fn();
const mockEventSetupAccess = jest.fn();
let mockCanReadConnections = false;
const mockSchedulesQuery = jest.fn();
/** The first schedule's latest run and when the list was read, as a poll changes them. */
let mockLastRun: Record<string, string> | undefined;
let mockUpdatedAt = 1;
const mockInvalidate = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useClockFormat: () => true,
}));
jest.mock('~/data-provider', () => ({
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
              limits: { mcpConsent: false },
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
jest.mock('~/components/SidePanel/Schedules/useScheduleProjects', () => ({
  useChatProjectNames: () => new Map(),
}));
jest.mock('~/components/SidePanel/Schedules/ScheduleCard', () => ({
  __esModule: true,
  default: ({ schedule, pipeline }: { schedule: { name: string }; pipeline?: boolean }) => (
    <div data-testid="schedule-row" data-pipeline={String(pipeline)}>
      {schedule.name}
    </div>
  ),
}));
jest.mock('~/components/Automations/Create', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockCreateProps = props;
    return <div data-testid="automations-create" />;
  },
}));
jest.mock('~/data-provider/Events', () => ({
  useEventActors: () => undefined,
  useEventConnections: (enabled: boolean) => {
    mockEventConnections(enabled);
    return {
      isSuccess: enabled,
      data: enabled ? [{ id: 'conn-1', provider: 'github' }] : undefined,
    };
  },
  useEventPlaceholders: () => false,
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
jest.mock('../Events/EventCard', () => ({
  __esModule: true,
  default: ({ canWrite }: { canWrite: boolean }) => (
    <li data-testid="event-row" data-write={String(canWrite)} />
  ),
}));

const queryClient = new QueryClient();

function section(props: Partial<Parameters<typeof Automations>[0]> = {}) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Automations
          agentId="agent-1"
          canSchedules={true}
          canEvents={true}
          canCreateEvents={true}
          {...props}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderSection(props: Partial<Parameters<typeof Automations>[0]> = {}) {
  return render(section(props));
}

it('shows a clustered notice instead of creation and setup controls', () => {
  renderSection({ unavailable: true });

  expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
  expect(screen.queryByTestId('automations-create')).not.toBeInTheDocument();
  expect(screen.queryByTestId('event-row')).not.toBeInTheDocument();
  expect(mockSchedulesQuery).toHaveBeenCalledWith({ enabled: false });
  expect(mockEventSubscriptions).toHaveBeenCalledWith(undefined);
  expect(mockEventSetupAccess).toHaveBeenCalledWith(false);
});

beforeEach(() => {
  mockSchedulesFail = false;
  mockCanReadConnections = false;
  mockCreateProps = undefined;
  mockRetry.mockClear();
  mockEventSubscriptions.mockClear();
  mockEventConnections.mockClear();
  mockEventSetupAccess.mockClear();
  mockSchedulesQuery.mockClear();
  mockLastRun = undefined;
  mockUpdatedAt = 1;
  mockInvalidate.mockClear();
});

describe('the agent builder’s Automations section', () => {
  it('lists this agent’s schedules as pipelines, beside its event subscriptions', () => {
    renderSection();
    const rows = screen.getAllByTestId('schedule-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Morning digest');
    expect(rows[0]).toHaveAttribute('data-pipeline', 'true');
    const region = screen.getByRole('region', { name: 'com_ui_automations' });
    expect(within(region).getAllByRole('heading')).toHaveLength(1);
    expect(within(region).getAllByRole('list')).toHaveLength(1);
    const list = within(region).getByRole('list');
    expect(list).toContainElement(rows[0]);
    expect(list).toContainElement(screen.getByTestId('event-row'));
    expect(mockEventSubscriptions).toHaveBeenCalledWith('agent-1');
  });

  it('starts a new automation on this agent, from the one button the section has', () => {
    renderSection();
    expect(mockCreateProps).toMatchObject({ agent: 'agent-1', compact: true });
    expect(screen.getByRole('link', { name: 'com_ui_automations_open' })).toHaveAttribute(
      'href',
      '/automations',
    );
  });

  it('reads no schedules and shows no events where the viewer cannot use them', () => {
    renderSection({ canSchedules: false, canEvents: false });
    expect(mockSchedulesQuery).toHaveBeenCalledWith({ enabled: false });
    expect(screen.queryByTestId('schedule-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('event-row')).not.toBeInTheDocument();
    expect(mockEventSubscriptions).toHaveBeenCalledWith(undefined);
    expect(mockEventConnections).toHaveBeenCalledWith(false);
    expect(mockEventSetupAccess).toHaveBeenCalledWith(false);
    expect(mockCreateProps).toMatchObject({ allowSchedule: false, eventSource: null });
  });

  it('keeps a subscription readable without offering event creation or edits', () => {
    renderSection({ canCreateEvents: false });
    expect(screen.getByTestId('event-row')).toHaveAttribute('data-write', 'false');
    expect(mockCreateProps).toMatchObject({ allowSchedule: true, eventSource: null });
  });

  it('asks for the agent to be saved first, and offers nothing to start until it is', () => {
    renderSection({ agentId: undefined });
    expect(screen.getByText('com_ui_automations_save_first')).toBeInTheDocument();
    expect(mockCreateProps).toBeUndefined();
  });

  it('keeps one connection settings control when switching from a saved agent to a new agent', () => {
    mockCanReadConnections = true;
    const { rerender } = renderSection();
    const controls = () =>
      screen.getAllByRole('button', { name: 'com_ui_events_connections_manage' });
    expect(controls()).toHaveLength(1);

    rerender(section({ agentId: undefined }));
    expect(controls()).toHaveLength(1);
    expect(screen.queryByTestId('automations-create')).not.toBeInTheDocument();
  });

  it('puts the chat of a run that settles while the builder stays open in the sidebar', () => {
    const { rerender } = renderSection();
    // Nothing had run yet, so the first observation re-reads nothing.
    expect(mockInvalidate).not.toHaveBeenCalled();
    mockLastRun = {
      conversationId: 'convo_9',
      status: 'success',
      firedAt: '2026-12-01T09:00:00.000Z',
    };
    mockUpdatedAt = 2;
    rerender(section());
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
  });

  it('offers to retry schedules without hiding event subscriptions', async () => {
    mockSchedulesFail = true;
    renderSection();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_automations_schedule_error');
    expect(screen.getByTestId('event-row')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });
});
