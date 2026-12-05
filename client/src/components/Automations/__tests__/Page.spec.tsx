import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { EventActivity, Subscription, TSchedule } from 'librechat-data-provider';
import AutomationsBody, { scheduleActivity } from '../Page';

const mockSchedule = {
  id: 'sch_1',
  name: 'Morning digest',
  agent_id: 'agent-1',
  enabled: true,
  prompt: 'Summarize.',
  cadence: { kind: 'daily', hour: 9, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  runCount: 1,
  failureCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  user: 'user-1',
  lastRun: {
    status: 'success',
    firedAt: '2026-12-01T09:00:00.000Z',
    conversationId: 'convo_sched',
  },
} as unknown as TSchedule;

const mockSubscription = {
  id: 'sub_1',
  agentId: 'agent-2',
  connection: 'conn_1',
  enabled: false,
  events: ['github.pull_request_review.submitted'],
} as unknown as Subscription;

const mockEvent: EventActivity = {
  id: 'evl_1',
  type: 'github.pull_request_review.submitted',
  receivedAt: '2026-12-01T10:00:00.000Z',
  outcome: 'queued',
  agentId: 'agent-2',
};

let mockManage = false;
let mockRead = true;
let mockCanEvents = true;
let mockCanChange = true;
let mockSchedulesOn = true;
let mockUnavailable: 'clustered' | undefined;
const mockSetupAccess = jest.fn();
let mockConnectionsFail = false;
let mockSchedulesFail = false;
let mockSchedulesLoading = false;
let mockRecorded = true;
let mockScheduleUse = true;
let mockMaxPerUser: number | undefined;
let mockAccessFail = false;
const mockRunSync = jest.fn();
/** Edited after the first ran, so the schedules list (sorted by update) puts it first. */
const mockLaterSchedule = {
  ...mockSchedule,
  id: 'sch_2',
  name: 'Evening digest',
  lastRun: { status: 'success', firedAt: '2026-12-01T08:00:00.000Z' },
} as unknown as TSchedule;
const mockRefetchSchedules = jest.fn();
let mockHistoryFail = false;
let mockHistoryMore = false;
const mockFetchHistory = jest.fn();
const mockRefetchHistory = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useClockFormat: () => true,
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: ({
    permissionType,
    permission,
  }: {
    permissionType: string;
    permission: string;
  }) => {
    if (permissionType === 'SCHEDULES') return permission === 'USE' ? mockScheduleUse : true;
    if (permissionType !== 'AGENT_EVENTS') return true;
    return permission === 'CREATE' ? mockCanEvents && mockCanChange : mockCanEvents;
  },
}));
jest.mock('~/hooks/Agents/useAgentsMap', () => () => ({
  'agent-1': { name: 'Digest agent' },
  'agent-2': { name: 'Review agent' },
  'agent-3': { name: 'New agent' },
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { interface: { schedules: mockSchedulesOn }, automationsUnavailable: mockUnavailable },
  }),
  // As the real query: a disabled one reads nothing.
  useSchedulesQuery: ({ enabled }: { enabled?: boolean } = {}) => ({
    data:
      mockSchedulesFail || enabled === false
        ? undefined
        : {
            schedules: [mockLaterSchedule, mockSchedule],
            limits: { mcpConsent: false, maxPerUser: mockMaxPerUser },
          },
    dataUpdatedAt: 1,
    isLoading: mockSchedulesLoading,
    isError: mockSchedulesFail,
    isFetching: false,
    refetch: mockRefetchSchedules,
  }),
  // The full run history, read only while the activity list is shown.
  useScheduleRunHistory: (enabled: boolean) => ({
    data:
      enabled && !mockHistoryFail
        ? {
            pages: [
              {
                runs: [
                  {
                    id: 'run_1',
                    scheduleId: 'sch_1',
                    scheduledFor: '2026-12-01T09:00:00.000Z',
                    firedAt: '2026-12-01T09:00:00.000Z',
                    status: 'success',
                    conversationId: 'convo_sched',
                  },
                  {
                    id: 'run_2',
                    scheduleId: 'sch_2',
                    scheduledFor: '2026-12-01T08:00:00.000Z',
                    firedAt: '2026-12-01T08:00:00.000Z',
                    status: 'success',
                  },
                  {
                    id: 'run_0',
                    scheduleId: 'sch_gone',
                    scheduledFor: '2026-11-30T08:00:00.000Z',
                    firedAt: '2026-11-30T08:00:00.000Z',
                    status: 'error',
                  },
                ],
              },
            ],
          }
        : undefined,
    isLoading: false,
    isError: enabled && mockHistoryFail,
    isFetching: false,
    hasNextPage: mockHistoryMore,
    isFetchingNextPage: false,
    fetchNextPage: mockFetchHistory,
    refetch: mockRefetchHistory,
  }),
}));
jest.mock('~/data-provider/Events', () => ({
  useAllEventSubscriptions: () => ({
    data: {
      subscriptions: [mockSubscription],
      actors: ['write'],
      placeholders: true,
      recorded: mockRecorded,
    },
    isLoading: false,
    isError: false,
  }),
  useEventConnections: () => ({
    data: mockConnectionsFail
      ? undefined
      : [{ id: 'conn_1', provider: 'github', account: 'acme', status: 'active' }],
    isLoading: false,
    isError: mockConnectionsFail,
    refetch: jest.fn(),
  }),
  useEventSetupAccess: () => {
    mockSetupAccess();
    return {
      data: mockAccessFail ? undefined : { read: mockRead, manage: mockManage, use: mockCanEvents },
      isLoading: false,
      isError: mockAccessFail,
      isFetching: false,
      refetch: jest.fn(),
    };
  },
  useEventActivity: () => ({ isLoading: false, isError: false, data: { pages: [] } }),
  useEventActivityFeed: () => ({
    isLoading: false,
    isError: false,
    data: { pages: [{ activity: [mockEvent] }] },
  }),
}));
jest.mock('~/components/SidePanel/Schedules/useRunSync', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockRunSync(...args),
}));
jest.mock('~/components/SidePanel/Schedules/useScheduleProjects', () => ({
  useChatProjectNames: () => new Map(),
}));
jest.mock('~/components/SidePanel/Schedules/ScheduleCard', () => ({
  __esModule: true,
  default: ({
    schedule: row,
    pipeline,
    onEdit,
  }: {
    schedule: TSchedule;
    pipeline: boolean;
    onEdit?: (schedule: TSchedule) => void;
  }) => (
    <div data-testid="schedule-row" data-pipeline={pipeline}>
      {row.name}
      <button type="button" aria-label="edit-schedule" onClick={() => onEdit?.(row)} />
    </div>
  ),
}));
jest.mock('../Schedule', () => ({
  __esModule: true,
  NEW_SCHEDULE: 'new',
  default: ({ id, onLeave }: { id: string; onLeave: () => void }) => (
    <div data-testid="schedule-page" data-id={id}>
      <button type="button" aria-label="leave-schedule" onClick={onLeave} />
    </div>
  ),
}));
jest.mock('~/components/SidePanel/Schedules/ScheduleDialog', () => ({
  __esModule: true,
  default: ({ triggerRef }: { triggerRef?: { current: HTMLElement | null } }) => (
    <div data-testid="schedule-dialog" data-returns-to={triggerRef?.current?.dataset.testid} />
  ),
}));
jest.mock('~/components/SidePanel/Agents/Events/EventCard', () => ({
  __esModule: true,
  default: ({ subscription: row, canWrite }: { subscription: Subscription; canWrite: boolean }) => (
    <li data-testid="subscription-row" data-can-write={canWrite}>
      {row.id}
    </li>
  ),
}));
jest.mock('~/components/SidePanel/Agents/Events/EventDialog', () => ({
  __esModule: true,
  default: ({ decided, placeholders }: { decided?: string[]; placeholders?: boolean }) => (
    <div
      data-testid="event-dialog"
      data-decided={decided?.join(',')}
      data-placeholders={placeholders}
    />
  ),
}));
jest.mock('~/components/Events/Connections', () => () => <div data-testid="connections" />);
jest.mock('~/components/Events/Sources', () => () => <div />);
jest.mock('~/components/Events/Letters', () => () => <div />);

function renderPage(path = '/automations') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AutomationsBody />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mockManage = false;
  mockRead = true;
  mockCanEvents = true;
  mockCanChange = true;
  mockSchedulesOn = true;
  mockUnavailable = undefined;
  mockSetupAccess.mockClear();
  mockConnectionsFail = false;
  mockSchedulesFail = false;
  mockSchedulesLoading = false;
  mockRefetchSchedules.mockClear();
  mockRecorded = true;
  mockScheduleUse = true;
  mockMaxPerUser = undefined;
  mockAccessFail = false;
  mockRunSync.mockClear();
  mockHistoryFail = false;
  mockHistoryMore = false;
  mockFetchHistory.mockClear();
  mockRefetchHistory.mockClear();
});

describe('Automations', () => {
  it('shows an unavailable notice without mounting editors or querying events in clustered mode', () => {
    mockUnavailable = 'clustered';
    renderPage('/automations?tab=connections&schedule=sch_1');

    expect(screen.getByRole('heading', { name: 'com_ui_automations' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_automations_unavailable_clustered')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(mockSetupAccess).not.toHaveBeenCalled();
    expect(mockRunSync).not.toHaveBeenCalled();
  });
  it('lists schedules and event subscriptions together, under their agents, as pipelines', () => {
    renderPage();
    const digest = screen.getByRole('region', { name: 'Digest agent' });
    expect(within(digest).getAllByTestId('schedule-row')[0]).toHaveAttribute(
      'data-pipeline',
      'true',
    );
    const review = screen.getByRole('region', { name: 'Review agent' });
    expect(within(review).getByTestId('subscription-row')).toHaveTextContent('sub_1');
  });

  it('narrows the list to one trigger', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('automations-filter-trigger'));
    await userEvent.click(
      await screen.findByRole('option', { name: 'com_ui_automations_trigger_schedule' }),
    );
    expect(screen.getAllByTestId('schedule-row')).toHaveLength(2);
    expect(screen.queryByTestId('subscription-row')).not.toBeInTheDocument();
  });

  it('opens on the trigger the address names, as the old Schedules links do', () => {
    renderPage('/automations?trigger=schedule');
    expect(screen.getAllByTestId('schedule-row')).toHaveLength(2);
    expect(screen.queryByTestId('subscription-row')).not.toBeInTheDocument();
  });

  it('lists everything when the address names a trigger none of the automations has', () => {
    renderPage('/automations?trigger=linear');
    expect(screen.getAllByTestId('schedule-row')).toHaveLength(2);
    expect(screen.getByTestId('subscription-row')).toBeInTheDocument();
  });

  it('narrows the list by name and announces how many match', async () => {
    renderPage();
    const filter = screen.getByRole('textbox', { name: 'com_ui_automations_filter_name' });
    await userEvent.type(filter, 'morning');
    expect(screen.getAllByTestId('schedule-row')).toHaveLength(1);
    expect(screen.getByTestId('schedule-row')).toHaveTextContent('Morning digest');
    expect(screen.queryByTestId('subscription-row')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_search_result_count:1')).toBeInTheDocument();

    await userEvent.clear(filter);
    await userEvent.type(filter, 'type_review');
    expect(screen.queryByTestId('schedule-row')).not.toBeInTheDocument();
    expect(screen.getByTestId('subscription-row')).toHaveTextContent('sub_1');

    await userEvent.clear(filter);
    await userEvent.type(filter, 'nothing like it');
    expect(screen.getByText('com_ui_automations_none_match')).toBeInTheDocument();
    expect(screen.getByText('com_ui_search_results_count:0')).toBeInTheDocument();
  });

  it('keeps New automation and the filters on screen while the list loads', () => {
    mockSchedulesLoading = true;
    renderPage();
    expect(screen.getByTestId('automations-new')).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: 'com_ui_automations_filter_name' }),
    ).toBeInTheDocument();
    const list = screen.getByRole('tabpanel', { name: 'com_ui_automations' });
    expect(within(list).getByRole('status')).toHaveTextContent('com_ui_loading');
    expect(screen.queryByTestId('schedule-row')).not.toBeInTheDocument();
  });

  it("says how many of the owner's schedules are used", () => {
    mockMaxPerUser = 5;
    renderPage();
    expect(screen.getByText('com_ui_schedules_used:2,5')).toBeInTheDocument();
  });

  it('says nothing about schedule use where the deployment sets no limit', () => {
    renderPage();
    expect(screen.queryByText(/com_ui_schedules_used/)).not.toBeInTheDocument();
  });

  it('lists a schedule run among the events, the latest first, each naming its agent', async () => {
    renderPage('/automations?tab=activity');
    const entries = await screen.findAllByTestId('event-activity-entry');
    expect(entries).toHaveLength(4);
    expect(entries[0]).toHaveTextContent('com_ui_events_activity_for:Review agent');
    expect(entries[1]).toHaveTextContent('com_ui_automations_schedule_ran');
    expect(entries[1]).toHaveTextContent('com_ui_events_activity_for:Digest agent');
  });

  it('lists every schedule run from the history, also of a schedule since deleted', async () => {
    mockCanEvents = false;
    renderPage('/automations?tab=activity');
    const entries = await screen.findAllByTestId('event-activity-entry');
    expect(entries).toHaveLength(3);
    expect(entries[2]).toHaveTextContent('com_ui_automations_schedule_deleted');
  });

  it('pages back through the run history with the events', async () => {
    mockHistoryMore = true;
    renderPage('/automations?tab=activity');
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_activity_more' }),
    );
    expect(mockFetchHistory).toHaveBeenCalledTimes(1);
  });

  it('says the run history could not be read, with a way to try again', async () => {
    mockHistoryFail = true;
    renderPage('/automations?tab=activity');
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchHistory).toHaveBeenCalledTimes(1);
    expect(mockRefetchSchedules).not.toHaveBeenCalled();
  });

  it('offers the activity of every owner only to whoever manages events', () => {
    renderPage();
    expect(
      screen.queryByRole('tab', { name: 'com_ui_automations_all_activity' }),
    ).not.toBeInTheDocument();
    mockManage = true;
    renderPage();
    expect(
      screen.getByRole('tab', { name: 'com_ui_automations_all_activity' }),
    ).toBeInTheDocument();
  });

  it('shows the connections to whoever holds an events grant, with or without using events', () => {
    mockCanEvents = false;
    renderPage();
    expect(screen.getByRole('tab', { name: 'com_ui_events_connections' })).toBeInTheDocument();
  });

  it('hides the connections from a caller with neither events nor a grant', () => {
    mockCanEvents = false;
    mockRead = false;
    renderPage();
    expect(
      screen.queryByRole('tab', { name: 'com_ui_events_connections' }),
    ).not.toBeInTheDocument();
  });

  it('draws subscriptions read only for a caller who may use events but not change them', () => {
    mockCanChange = false;
    renderPage();
    expect(screen.getByTestId('subscription-row')).toHaveAttribute('data-can-write', 'false');
  });

  it('starts a schedule from New automation as a page of its own', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_automations_trigger_schedule' }),
    );
    expect(await screen.findByTestId('schedule-page')).toHaveAttribute('data-id', 'new');
    expect(screen.queryByTestId('schedule-dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'leave-schedule' }));
    expect(await screen.findByTestId('automations-new')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-page')).not.toBeInTheDocument();
  });

  it('opens a schedule from its row on its page and returns to the list', async () => {
    renderPage();
    const row = screen
      .getAllByTestId('schedule-row')
      .find((item) => item.textContent?.includes(mockSchedule.name));
    await userEvent.click(
      within(row as HTMLElement).getByRole('button', { name: 'edit-schedule' }),
    );
    expect(await screen.findByTestId('schedule-page')).toHaveAttribute('data-id', mockSchedule.id);
    await userEvent.click(screen.getByRole('button', { name: 'leave-schedule' }));
    expect((await screen.findAllByTestId('schedule-row')).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('schedule-page')).not.toBeInTheDocument();
  });

  it('opens the schedule page from the address', async () => {
    renderPage('/automations?schedule=sch_1');
    expect(await screen.findByTestId('schedule-page')).toHaveAttribute('data-id', 'sch_1');
  });

  it('offers no schedule where the deployment does not run schedules', async () => {
    mockSchedulesOn = false;
    renderPage();
    expect(screen.queryByTestId('schedule-row')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('automations-new'));
    expect(
      await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('menuitem', { name: 'com_ui_automations_trigger_schedule' }),
    ).not.toBeInTheDocument();
  });

  it('lists schedule runs by when they ran, also for a caller without events', async () => {
    mockCanEvents = false;
    renderPage('/automations?tab=activity');
    const entries = await screen.findAllByTestId('event-activity-entry');
    expect(entries[0]).toHaveTextContent('Morning digest');
    expect(entries[1]).toHaveTextContent('Evening digest');
  });

  it('puts the chat of a run that fires while it is open in the sidebar', () => {
    renderPage();
    expect(mockRunSync).toHaveBeenCalledWith([mockLaterSchedule, mockSchedule], 1);
  });

  it('shows a failed access read on Connections with its retry, for a caller without events', async () => {
    mockCanEvents = false;
    mockRead = false;
    mockAccessFail = true;
    renderPage();
    await userEvent.click(screen.getByRole('tab', { name: 'com_ui_events_connections' }));
    expect(await screen.findByText('com_ui_automations_error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
  });

  it('does not offer a schedule to a caller who cannot use schedules', async () => {
    mockScheduleUse = false;
    renderPage();
    await userEvent.click(screen.getByTestId('automations-new'));
    await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' });
    expect(
      screen.queryByRole('menuitem', { name: 'com_ui_automations_trigger_schedule' }),
    ).not.toBeInTheDocument();
  });

  it("holds back a new schedule at the owner's limit, and says why", async () => {
    mockMaxPerUser = 2;
    renderPage();
    await userEvent.click(screen.getByTestId('automations-new'));
    const item = await screen.findByRole('menuitem', { name: 'com_ui_automations_schedule_limit' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
  });

  it('says when the deployment cannot start event runs', () => {
    mockRecorded = false;
    renderPage();
    expect(screen.getByText('com_ui_events_not_recorded')).toBeInTheDocument();
  });

  it('says Activity could not be loaded when the schedules could not, and reads them again', async () => {
    mockSchedulesFail = true;
    renderPage('/automations?tab=activity');
    expect(screen.queryByTestId('event-activity-entry')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchSchedules).toHaveBeenCalled();
  });

  it('says the page could not be loaded when the connections could not, with a retry', () => {
    mockConnectionsFail = true;
    renderPage();
    expect(screen.getByText('com_ui_automations_error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
  });

  it('starts an event subscription from New automation once an agent is chosen', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('automations-new'));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
    );
    const picker = await screen.findByRole('dialog', { name: 'com_ui_automations_pick_agent' });
    expect(screen.queryByTestId('event-dialog')).not.toBeInTheDocument();

    /** Any agent the caller can reach, including one with no automation yet. */
    await userEvent.click(within(picker).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'New agent' }));
    await userEvent.click(within(picker).getByRole('button', { name: 'com_ui_continue' }));

    /** The dialog is held to the actor rules the deployment decides, and fills fields. */
    const dialog = await screen.findByTestId('event-dialog');
    expect(dialog).toHaveAttribute('data-decided', 'write');
    expect(dialog).toHaveAttribute('data-placeholders', 'true');
  });
});

describe('scheduleActivity', () => {
  const run = {
    id: 'run_9',
    scheduleId: 'sch_1',
    scheduledFor: '2026-12-01T09:00:00.000Z',
    status: 'success',
  } as const;

  it('reads a run that never fired as nothing', () => {
    expect(scheduleActivity(run, mockSchedule, 'gone')).toBeNull();
  });

  it('names a run by its schedule and agent, or as deleted when the schedule is gone', () => {
    const fired = { ...run, firedAt: run.scheduledFor };
    expect(scheduleActivity(fired, mockSchedule, 'gone')).toMatchObject({
      id: 'schedule:run_9',
      label: 'Morning digest',
      agentId: 'agent-1',
    });
    const orphan = scheduleActivity(fired, undefined, 'gone');
    expect(orphan?.label).toBe('gone');
    expect(orphan).not.toHaveProperty('agentId');
  });
});
