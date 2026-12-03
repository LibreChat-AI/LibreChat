import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Automations from '../Automations';

let mockSchedulesFail = false;
let mockCreateProps: Record<string, unknown> | undefined;
let mockEventsProps: Record<string, unknown> | undefined;
const mockSchedulesQuery = jest.fn();
/** The first schedule's latest run and when the list was read, as a poll changes them. */
let mockLastRun: Record<string, string> | undefined;
let mockUpdatedAt = 1;
const mockInvalidate = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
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
jest.mock('../Events/Events', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockEventsProps = props;
    return <div data-testid="events-subsection" />;
  },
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

beforeEach(() => {
  mockSchedulesFail = false;
  mockCreateProps = undefined;
  mockEventsProps = undefined;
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
    expect(screen.getByTestId('events-subsection')).toBeInTheDocument();
    expect(mockEventsProps).toMatchObject({ agentId: 'agent-1', canCreate: true, embedded: true });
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
    expect(screen.queryByTestId('events-subsection')).not.toBeInTheDocument();
  });

  it('asks for the agent to be saved first, and offers nothing to start until it is', () => {
    renderSection({ agentId: undefined });
    expect(screen.getByText('com_ui_automations_save_first')).toBeInTheDocument();
    expect(mockCreateProps).toBeUndefined();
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

  it('says when the schedules could not be read', () => {
    mockSchedulesFail = true;
    renderSection();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_automations_error');
  });
});
