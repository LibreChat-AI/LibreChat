import { useRef } from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { Button, ToastProvider } from '@librechat/client';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  dataService,
  EModelEndpoint,
  Permissions,
  PermissionTypes,
  QueryKeys,
  isOnceCadence,
} from 'librechat-data-provider';
import type { RunGrantView, TSchedule, TUser } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  leaveGuardAtom,
  useRegisterLeaveGuard,
  useSaveShortcut,
} from '~/components/Workspace/Page/guard';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import List from '~/components/SidePanel/Agents/Tools/List';
import SchedulePanelEditor from '../SchedulePanelEditor';
import Back from '~/components/Workspace/Page/Back';
import { useAgentEditor } from '../useAgentEditor';
import { AuthContext } from '~/hooks/AuthContext';
import AgentEditor from '../AgentEditor';
import CreateMenu from '../CreateMenu';

const mockNavigate = jest.fn();

jest.mock('~/components/SidePanel/Schedules/ScheduleMCPRecovery', () => ({
  __esModule: true,
  default: ({ onRunAgain }: { onRunAgain?: () => void }) => (
    <div role="status">{onRunAgain != null && <button aria-label="run again" />}</div>
  ),
}));
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('react-i18next', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children ?? null,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => ({ 'agent-1': { name: 'Daily Digest' } }),
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string, values?: Record<string, string | number>) => {
    const map: Record<string, string> = {
      com_ui_schedule_new: 'New schedule',
      com_ui_schedule_edit: 'Edit schedule',
      com_ui_schedule_back: 'Back to automations',
      com_ui_automations_open_full_page: 'Open in full page',
      com_ui_name: 'Name',
      com_ui_automations_trigger: 'Trigger',
      com_ui_agent: 'Agent',
      com_ui_prompt: 'Prompt',
      com_ui_automations_delivery: 'Results go to',
      com_ui_schedule_enabled: 'Enabled',
      com_ui_automations_recent_runs: 'Recent runs',
      com_ui_automations_view_all: 'View all',
      com_ui_automations_no_runs_yet: 'No runs yet',
      com_ui_automations_next_run_in: `Next run ${values?.[0] ?? ''}`,
      com_ui_schedule_paused: 'Paused',
      com_ui_schedule_run_now: 'Run now',
      com_ui_schedule_run_now_started: 'Run started.',
      com_ui_schedule_enable_blocked: 'Schedule could not be turned on.',
      com_ui_schedule_delete: 'Delete schedule',
      com_ui_schedule_consent_title: 'Tool access',
      com_ui_schedule_mcp_strict: 'If a tool is unavailable',
      com_ui_schedule_mcp_strict_note: 'What a run does without an MCP server.',
      com_ui_schedule_time: 'Time',
      com_ui_schedule_timezone: 'Timezone',
      com_ui_schedule_daily: 'Daily',
      com_ui_schedule_weekdays: 'Weekdays',
      com_ui_schedule_hourly: 'Hourly',
      com_ui_schedule_weekly: 'Weekly',
      com_ui_schedule_custom: 'Custom',
      com_ui_save: 'Save',
      com_ui_create: 'Create',
      com_ui_delete: 'Delete',
      com_ui_cancel: 'Cancel',
      com_ui_close: 'Close',
      com_ui_open: 'Open',
      com_ui_error: 'Something went wrong.',
      com_ui_events_activity_run_success: 'Ran',
      com_agents_editor_leave_title: 'Leave without saving?',
      com_agents_editor_leave_discard: 'Discard',
      com_agents_editor_leave_keep: 'Keep editing',
      com_agents_editor_leave_save: 'Save and leave',
      com_agents_editor_view_only: 'View only',
      com_ui_field_required: 'Required',
    };
    return map[key] ?? key;
  },
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getSchedules: jest.fn(),
    getScheduleRunHistory: jest.fn(),
    createSchedule: jest.fn(),
    updateSchedule: jest.fn(),
    deleteSchedule: jest.fn(),
    runScheduleNow: jest.fn(),
    listAgents: jest.fn(),
    listConversations: jest.fn(),
    getAgentById: jest.fn(),
    listProjects: jest.fn(),
    getStartupConfig: jest.fn(),
    getScheduleMCPConsent: jest.fn(),
    getScheduleMCPOffer: jest.fn(),
  },
}));

const service = jest.mocked(dataService);

const sampleSchedule: TSchedule = {
  id: 'sched-1',
  user: 'user-1',
  name: 'Morning briefing',
  prompt: 'Summarize overnight updates',
  agent_id: 'agent-1',
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'UTC',
  target: 'new',
  enabled: true,
  configRevision: 2,
  runCount: 5,
  failureCount: 0,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

function makeAuth(canWrite: boolean) {
  return {
    isAuthenticated: true,
    user: { id: 'user-1', role: 'USER' } as TUser,
    roles: {
      USER: {
        name: 'USER',
        permissions: {
          [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
          [PermissionTypes.SCHEDULES]: {
            [Permissions.USE]: true,
            [Permissions.CREATE]: canWrite,
          },
        },
      },
    },
  };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
}

function renderEditor(
  props: Partial<Parameters<typeof SchedulePanelEditor>[0]> = {},
  {
    canWrite = true,
    agentsEndpoint = false,
  }: { canWrite?: boolean; agentsEndpoint?: boolean } = {},
) {
  const queryClient = createQueryClient();
  if (agentsEndpoint) {
    queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.agents]: {} });
  }
  const jotaiStore = createStore();
  const onBack = jest.fn();
  const onDeleted = jest.fn();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <RecoilRoot>
      <AuthContext.Provider value={makeAuth(canWrite) as never}>
        <QueryClientProvider client={queryClient}>
          <JotaiProvider store={jotaiStore}>
            <ToastProvider>
              <MemoryRouter>{children}</MemoryRouter>
            </ToastProvider>
          </JotaiProvider>
        </QueryClientProvider>
      </AuthContext.Provider>
    </RecoilRoot>
  );
  const result = render(
    <SchedulePanelEditor
      schedule={sampleSchedule}
      consentEnabled={false}
      onBack={onBack}
      onDeleted={onDeleted}
      {...props}
    />,
    { wrapper: Wrapper },
  );
  return { ...result, onBack, onDeleted, jotaiStore, queryClient };
}

describe('SchedulePanelEditor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.listAgents.mockResolvedValue({
      data: [{ id: 'agent-1', name: 'Daily Digest' }],
    } as never);
    service.listProjects.mockResolvedValue({ projects: [] } as never);
    service.getStartupConfig.mockResolvedValue({} as never);
    service.getSchedules.mockResolvedValue({
      schedules: [sampleSchedule],
      limits: { maxPerUser: 10, minIntervalMinutes: 5, requireProject: false, placeholders: false },
    } as never);
    service.getScheduleRunHistory.mockResolvedValue({
      runs: [
        {
          id: 'run-1',
          scheduleId: 'sched-1',
          scheduledFor: '2026-12-05T08:00:00Z',
          firedAt: '2026-12-05T08:00:02Z',
          status: 'success',
          conversationId: 'convo-1',
        },
      ],
    } as never);
    service.updateSchedule.mockImplementation(async (_id, payload) => ({
      ...sampleSchedule,
      ...(payload.name !== undefined && { name: payload.name }),
      ...(payload.enabled !== undefined && { enabled: payload.enabled }),
      configRevision: (sampleSchedule.configRevision ?? 0) + 1,
    }));
    service.runScheduleNow.mockResolvedValue({ started: true } as never);
    service.deleteSchedule.mockResolvedValue(undefined as never);
  });

  it('keeps focus on a surviving row or Add when the agent list refreshes after deletion', async () => {
    function Page({ names }: { names: string[] }) {
      const editor = useAgentEditor('agent-1', {
        canSchedules: true,
        canCreateSchedules: true,
        canEvents: false,
        canCreateEvents: false,
      });
      return (
        <WorkspaceContext.Provider value={true}>
          <section ref={editor.section}>
            <CreateMenu
              triggerRef={editor.add}
              compact
              addLabel="Add automation"
              canSchedule
              atScheduleLimit={names.length > 0}
              canEvents={false}
              canSetup={false}
              connections={[]}
              onPick={() => {}}
              onConnect={() => {}}
            />
            <List
              items={names}
              minRows={1}
              getKey={(name) => name}
              renderItem={(name) => (
                <Button
                  onClick={(event) =>
                    editor.open(
                      { kind: 'schedule', schedule: { ...sampleSchedule, name } },
                      event.currentTarget,
                    )
                  }
                >
                  {name}
                </Button>
              )}
            />
          </section>
          {editor.selection && (
            <AgentEditor selection={editor.selection} columns={null} onClose={editor.close} />
          )}
        </WorkspaceContext.Provider>
      );
    }
    const { rerender } = renderEditor();
    let names = ['Morning', 'Noon', 'Evening'];
    rerender(<Page names={names} />);
    for (const [name, next] of [
      ['Morning', 'Noon'],
      ['Evening', 'Noon'],
      ['Noon', 'Add automation'],
    ]) {
      fireEvent.click(screen.getByText(name));
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('alertdialog');
      names = names.filter((item) => item !== name);
      // The last row disappears before focus returns. The other refreshes arrive later.
      if (name === 'Evening') rerender(<Page names={names} />);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(screen.getByRole('button', { name: next })).toHaveFocus());
      rerender(<Page names={names} />);
      await waitFor(() => expect(screen.getByRole('button', { name: next })).toHaveFocus());
    }
  });

  it('creates a schedule on the agent page without submitting the agent draft', async () => {
    service.createSchedule.mockResolvedValueOnce(sampleSchedule);
    const { rerender } = renderEditor();
    let savedAgent = false;
    rerender(
      <WorkspaceContext.Provider value={true}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            savedAgent = true;
          }}
        />
        <AgentEditor
          selection={{
            target: { kind: 'schedule' },
            agentId: 'agent-1',
            key: 1,
            trigger: null,
          }}
          columns={null}
          onClose={() => {}}
        />
      </WorkspaceContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Briefing' } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), { target: { value: 'Review tasks' } });
    const create = screen.getByRole('button', { name: 'Create' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() =>
      expect(service.createSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ agent_id: 'agent-1', name: 'Briefing' }),
      ),
    );
    expect(savedAgent).toBe(false);
  });

  it('keeps the automation draft when the next question on the way back is cancelled', async () => {
    const { rerender } = renderEditor();
    const leave = jest.fn();
    rerender(
      <WorkspaceContext.Provider value={true}>
        <Back
          parent="Agents"
          name="Helper"
          backLabel="Back to agents"
          unsaved
          onLeave={leave}
          onSaveAndLeave={leave}
        />
        <SchedulePanelEditor
          schedule={sampleSchedule}
          consentEnabled={false}
          onBack={leave}
          onDeleted={leave}
        />
      </WorkspaceContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to agents' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(leave).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Keep this draft');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('takes the Save shortcut without submitting when the automation is read-only', () => {
    const { rerender } = renderEditor({}, { canWrite: false });
    rerender(
      <WorkspaceContext.Provider value={true}>
        <SchedulePanelEditor
          schedule={sampleSchedule}
          consentEnabled={false}
          onBack={() => {}}
          onDeleted={() => {}}
        />
      </WorkspaceContext.Provider>,
    );
    screen.getByRole('button', { name: 'Back to automations' }).focus();
    expect(fireEvent.keyDown(window, { key: 's', ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(window, { key: 's', metaKey: true })).toBe(false);
    expect(service.updateSchedule).not.toHaveBeenCalled();
  });

  it('lets the owner opt into an eligible existing chat only on create', async () => {
    const targetConversationId = '32c4f299-95af-45be-83ed-564370b6c036';
    service.getSchedules.mockResolvedValue({
      schedules: [],
      limits: { maxPerUser: 10, minIntervalMinutes: 5, requireProject: false, fixed: true },
    });
    service.listConversations.mockResolvedValue({
      conversations: [
        { conversationId: targetConversationId, title: 'Weekly planning', agent_id: 'agent-1' },
        {
          conversationId: 'expiring',
          title: 'Expiring',
          agent_id: 'agent-1',
          retentionDeadline: '2030-01-01',
        },
        { conversationId: 'other', title: 'Other agent', agent_id: 'agent-2' },
      ] as Awaited<ReturnType<typeof service.listConversations>>['conversations'],
      nextCursor: null,
    });
    service.createSchedule.mockResolvedValueOnce({
      ...sampleSchedule,
      target: 'fixed',
      targetConversationId,
    });
    renderEditor({ schedule: undefined, agentId: 'agent-1' });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Briefing' } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), { target: { value: 'Summarize' } });
    fireEvent.click(await screen.findByRole('combobox', { name: 'com_ui_schedule_destination' }));
    const option = await screen.findByRole('option', { name: 'Weekly planning' });
    expect(screen.queryByRole('option', { name: 'Expiring' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Other agent' })).not.toBeInTheDocument();
    fireEvent.click(option);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(service.createSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ target: 'fixed', targetConversationId }),
      ),
    );
    expect(screen.queryByLabelText('com_ui_schedule_destination')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_schedule_target_locked')).toBeInTheDocument();
  });

  describe('what a repeating schedule is bound by', () => {
    const limits = { maxPerUser: 10, minIntervalMinutes: 5, requireProject: false };
    const serve = (known: { ends?: boolean; starts?: boolean }) =>
      service.getSchedules.mockResolvedValue({ schedules: [], limits: { ...limits, ...known } });
    const endBy = async (option: 'never' | 'date' | 'count') => {
      fireEvent.click(await screen.findByRole('combobox', { name: /^com_ui_schedule_ends_when/ }));
      fireEvent.click(
        await screen.findByRole('option', { name: `com_ui_schedule_ends_${option}` }),
      );
    };
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const saved = async (): Promise<object> => {
      await waitFor(() => expect(service.updateSchedule).toHaveBeenCalledTimes(1));
      return service.updateSchedule.mock.calls[0][1];
    };

    it('is a last day, refused while it is empty or leaves no run', async () => {
      serve({ ends: true });
      renderEditor();
      await endBy('date');
      const end = await screen.findByLabelText('com_ui_schedule_ends');
      expect(end).toHaveAccessibleDescription('com_ui_schedule_date_required');
      fireEvent.change(end, { target: { value: '2020-01-01' } });
      expect(await screen.findByText('com_ui_schedule_no_run_left')).toHaveAttribute(
        'role',
        'alert',
      );
      expect(end).toBeInvalid();
      expect(end).toHaveAccessibleDescription('com_ui_schedule_no_run_left');
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

      fireEvent.change(end, { target: { value: '2099-07-01' } });
      await waitFor(() => expect(end).toBeValid());
      save();
      expect(await saved()).toMatchObject({ endsAt: '2099-07-01T23:59:00.000Z' });
    });

    it('is a first day and a number of runs, sent without the end that was not chosen', async () => {
      serve({ ends: true, starts: true });
      renderEditor();
      const start = await screen.findByLabelText('com_ui_schedule_starts');
      fireEvent.change(start, { target: { value: '2099-01-15' } });
      await endBy('count');
      const runs = await screen.findByRole('spinbutton', { name: 'com_ui_schedule_max_runs' });
      expect(runs).toHaveValue('10');
      fireEvent.change(runs, { target: { value: '' } });
      expect(await screen.findByText('com_ui_schedule_runs_required')).toBeInTheDocument();
      expect(runs).toHaveAccessibleDescription('com_ui_schedule_runs_required');
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

      fireEvent.change(runs, { target: { value: '4' } });
      save();
      const payload = await saved();
      expect(payload).toMatchObject({ startsAt: '2099-01-15T00:00:00.000Z', maxRuns: 4 });
      expect(payload).not.toHaveProperty('endsAt');
      expect(payload).not.toHaveProperty('cadence');
    });

    it('refuses a first day after the last one', async () => {
      serve({ ends: true, starts: true });
      renderEditor({ schedule: { ...sampleSchedule, endsAt: '2099-07-01T23:59:00.000Z' } });
      const start = await screen.findByLabelText('com_ui_schedule_starts');
      fireEvent.change(start, { target: { value: '2099-07-02' } });
      expect(await screen.findByText('com_ui_schedule_start_after_end')).toBeInTheDocument();
      expect(start).toBeInvalid();
      expect(screen.getByLabelText('com_ui_schedule_ends')).toBeValid();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    });

    it('runs again once a finished schedule is given a higher number', async () => {
      serve({ ends: true, starts: true });
      renderEditor({
        schedule: {
          ...sampleSchedule,
          enabled: false,
          finishedAt: '2026-12-20T08:00:00.000Z',
          maxRuns: 5,
          runsUsed: 5,
        },
      });
      const runs = await screen.findByRole('spinbutton', { name: 'com_ui_schedule_max_runs' });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      fireEvent.change(runs, { target: { value: '4' } });
      expect(await screen.findByText('com_ui_schedule_runs_used_up')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

      fireEvent.change(runs, { target: { value: '8' } });
      save();
      expect(await saved()).toMatchObject({ maxRuns: 8, enabled: true });
    });

    it('keeps out of a rename, also when the number was changed elsewhere meanwhile', async () => {
      serve({ ends: true, starts: true });
      const bound = { ...sampleSchedule, startsAt: '2099-01-15T00:00:00.000Z', maxRuns: 5 };
      const { rerender, onBack, onDeleted } = renderEditor({ schedule: bound });
      expect(await screen.findByLabelText('com_ui_schedule_starts')).toHaveValue('2099-01-15');
      rerender(
        <SchedulePanelEditor
          schedule={{ ...bound, maxRuns: 8 }}
          consentEnabled={false}
          onBack={onBack}
          onDeleted={onDeleted}
        />,
      );
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Renamed' } });
      save();
      const payload = await saved();
      expect(payload).toMatchObject({ name: 'Renamed' });
      for (const field of ['startsAt', 'endsAt', 'maxRuns', 'enabled']) {
        expect(payload).not.toHaveProperty(field);
      }
    });

    it('is cleared as a whole by an end that never comes', async () => {
      serve({ ends: true, starts: true });
      const endsAt = '2099-07-01T23:59:00.000Z';
      renderEditor({ schedule: { ...sampleSchedule, endsAt, maxRuns: 5, runsUsed: 1 } });
      expect(await screen.findByLabelText('com_ui_schedule_ends')).toHaveValue('2099-07-01');
      expect(screen.getByRole('spinbutton', { name: 'com_ui_schedule_max_runs' })).toHaveValue('5');
      await endBy('never');
      save();
      expect(await saved()).toMatchObject({ endsAt: null, maxRuns: null });
    });

    it('is not offered where the server would drop it', async () => {
      renderEditor();
      expect(await screen.findByTestId('schedule-summary')).toBeInTheDocument();
      expect(screen.queryByLabelText('com_ui_schedule_starts')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('combobox', { name: /^com_ui_schedule_ends_when/ }),
      ).not.toBeInTheDocument();
    });

    it('offers only a last day where the server knows no more', async () => {
      serve({ ends: true });
      renderEditor();
      fireEvent.click(await screen.findByRole('combobox', { name: /^com_ui_schedule_ends_when/ }));
      const options = await screen.findAllByRole('option');
      expect(options.map((option) => option.textContent)).toEqual([
        'com_ui_schedule_ends_never',
        'com_ui_schedule_ends_date',
      ]);
      expect(screen.queryByLabelText('com_ui_schedule_starts')).not.toBeInTheDocument();
    });
  });

  it('creates a schedule that runs once, and refuses a time that has passed', async () => {
    service.getSchedules.mockResolvedValue({
      schedules: [],
      limits: { maxPerUser: 10, minIntervalMinutes: 5, requireProject: false, once: true },
    });
    service.createSchedule.mockResolvedValueOnce(sampleSchedule);
    const { container } = renderEditor({ schedule: undefined, agentId: 'agent-1' });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Release check' } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), { target: { value: 'Is it out?' } });
    fireEvent.click(await screen.findByRole('radio', { name: 'com_ui_schedule_once' }));

    const date = screen.getByLabelText('com_ui_date');
    fireEvent.change(date, { target: { value: '2020-01-01' } });
    expect(await screen.findByText('com_ui_schedule_time_passed')).toHaveAttribute('role', 'alert');
    expect(date).toBeInvalid();
    expect(date).toHaveAccessibleDescription('com_ui_schedule_time_passed');

    fireEvent.change(date, { target: { value: '2099-07-01' } });
    expect(await screen.findByText(/^com_ui_schedule_too_far/)).toHaveAttribute('role', 'alert');

    const day = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    fireEvent.change(date, { target: { value: day } });
    await waitFor(() => expect(date).toBeValid());
    expect(container.querySelector('#schedule-cadence-message')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(service.createSchedule).toHaveBeenCalled());
    const { cadence } = service.createSchedule.mock.calls[0][0];
    const at = isOnceCadence(cadence) ? Date.parse(cadence.at) : NaN;
    expect(Math.abs(at - Date.parse(`${day}T12:00:00Z`))).toBeLessThan(86_400_000);
  });

  it('auto-focuses name, expands, runs real toggle/runNow/save-revision/delete mutations, and shows Recent runs', async () => {
    let stored: TSchedule = { ...sampleSchedule, configRevision: 2 };
    service.getSchedules.mockImplementation(
      async () =>
        ({
          schedules: [stored],
          limits: {
            maxPerUser: 10,
            minIntervalMinutes: 5,
            requireProject: false,
            placeholders: false,
          },
        }) as never,
    );
    service.updateSchedule.mockImplementation(async (_id, payload) => {
      stored = {
        ...stored,
        ...(payload.name !== undefined && { name: payload.name }),
        ...(payload.enabled !== undefined && { enabled: payload.enabled }),
        configRevision: (stored.configRevision ?? 0) + 1,
      };
      return stored;
    });

    renderEditor({ schedule: stored });

    const nameInput = screen.getByLabelText(/Name/i);
    expect(nameInput).toHaveFocus();
    expect(nameInput).toHaveValue('Morning briefing');

    expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/automations/activity?schedule=sched-1');

    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(mockNavigate).toHaveBeenCalledWith(
      '/workspace/automations/activity?automation=schedule:sched-1',
    );

    // Real Active switch mutation through useScheduleActions -> useUpdateScheduleMutation
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    await waitFor(() =>
      expect(service.updateSchedule).toHaveBeenCalledWith('sched-1', { enabled: false }),
    );

    // Subsequent edit & Save adopts the revision returned by the Active toggle (revision 3)
    fireEvent.change(nameInput, { target: { value: 'Evening briefing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(service.updateSchedule).toHaveBeenCalledWith(
        'sched-1',
        expect.objectContaining({
          name: 'Evening briefing',
          expectedConfigRevision: 3,
        }),
      ),
    );

    // Real Run now mutation through useScheduleActions -> useRunScheduleNowMutation
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(service.runScheduleNow).toHaveBeenCalledWith('sched-1'));

    // Real Delete mutation via AlertDialog
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(service.deleteSchedule).toHaveBeenCalledWith('sched-1'));
  });

  it('prompts before discarding unsaved edits on Back and displays real inline toggle errors', async () => {
    service.updateSchedule.mockRejectedValueOnce({ response: { status: 400 } });
    const { onBack } = renderEditor({ schedule: { ...sampleSchedule, enabled: false } });

    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Schedule could not be turned on.');

    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Updated briefing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to automations' }));
    expect(screen.getByRole('dialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders read-only controls via real useHasAccess when CREATE permission is absent', () => {
    renderEditor({}, { canWrite: false });
    expect(screen.getAllByText('View only').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeDisabled();
  });

  it.each([true, false])('offers to run again only to who may, canWrite: %s', (canWrite) => {
    const missed = { server: 'clickstack', status: 'mcp_unavailable', skipped: true } as const;
    const lastRun = { status: 'success', firedAt: '2026-12-25T14:03:25Z', mcp: [missed] } as const;
    renderEditor(
      { schedule: { ...sampleSchedule, lastRun: { ...lastRun, mcp: [missed] } } },
      { canWrite },
    );
    expect(screen.queryAllByRole('button', { name: 'run again' })).toHaveLength(canWrite ? 1 : 0);
  });

  it('registers with leaveGuardAtom when dirty so external panel switches ask before discarding', () => {
    const { jotaiStore, unmount } = renderEditor();
    expect(jotaiStore.get(leaveGuardAtom)).toBeNull();

    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Dirty briefing' } });
    const guard = jotaiStore.get(leaveGuardAtom);
    expect(guard).not.toBeNull();

    const switchPanel = jest.fn();
    act(() => {
      guard?.(switchPanel);
    });
    expect(screen.getByRole('dialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    expect(switchPanel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(switchPanel).toHaveBeenCalledTimes(1);

    unmount();
    expect(jotaiStore.get(leaveGuardAtom)).toBeNull();
  });

  it('scopes Ctrl/Cmd+S to the focused editor and composes stacked leave guards without clobbering', () => {
    const saved: FormDataEntryValue[] = [];
    function save(event: React.FormEvent<HTMLFormElement>) {
      event.preventDefault();
      saved.push(...new FormData(event.currentTarget).getAll('name'));
    }
    const route: string[] = [];
    const askPage = (go: () => void) => {
      route.push('page');
      go();
    };
    const askPanel = (go: () => void) => {
      route.push('panel');
      go();
    };

    function DualEditors({
      showPanel,
      covered = false,
    }: {
      showPanel: boolean;
      covered?: boolean;
    }) {
      const section = useRef<HTMLElement>(null);
      const pageFormRef = useRef<HTMLFormElement>(null);
      const panelFormRef = useRef<HTMLFormElement>(null);
      useSaveShortcut(panelFormRef, showPanel, false, true, section);
      useSaveShortcut(pageFormRef, !covered, false);
      useRegisterLeaveGuard(true, askPage);
      useRegisterLeaveGuard(showPanel, askPanel);
      return (
        <>
          <form ref={pageFormRef} onSubmit={save}>
            <input aria-label="Page field" name="name" defaultValue="Agent draft" />
          </form>
          {showPanel && (
            <section ref={section}>
              <h2 tabIndex={-1}>{'Schedule'}</h2>
              <form ref={panelFormRef} onSubmit={save}>
                <input aria-label="Panel field" name="name" defaultValue="Schedule draft" />
              </form>
            </section>
          )}
        </>
      );
    }

    const jotaiStore = createStore();
    const { rerender } = render(
      <JotaiProvider store={jotaiStore}>
        <DualEditors showPanel={true} />
      </JotaiProvider>,
    );

    screen.getByLabelText('Panel field').focus();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(saved).toEqual(['Schedule draft']);

    screen.getByLabelText('Page field').focus();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(saved).toEqual(['Schedule draft', 'Agent draft']);

    screen.getByLabelText('Page field').blur();
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(saved).toEqual(['Schedule draft', 'Agent draft', 'Agent draft']);
    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    const inside = dialog.appendChild(document.createElement('input'));
    inside.focus();
    expect(fireEvent.keyDown(inside, { key: 's', ctrlKey: true })).toBe(false);
    expect(saved).toEqual(['Schedule draft', 'Agent draft', 'Agent draft']);
    dialog.remove();
    screen.getByText('Schedule').focus();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(saved.pop()).toBe('Schedule draft');
    screen.getByText('Schedule').blur();
    rerender(
      <JotaiProvider store={jotaiStore}>
        <DualEditors showPanel covered />
      </JotaiProvider>,
    );
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(saved.pop()).toBe('Schedule draft');

    jotaiStore.get(leaveGuardAtom)?.(() => route.push('left'));
    expect(route).toEqual(['panel', 'page', 'left']);

    rerender(
      <JotaiProvider store={jotaiStore}>
        <DualEditors showPanel={false} />
      </JotaiProvider>,
    );
    route.length = 0;
    jotaiStore.get(leaveGuardAtom)?.(() => route.push('left'));
    expect(route).toEqual(['page', 'left']);
  });

  it('asks a dirty sibling editor before navigating via Expand, View all, or recent run links', async () => {
    const siblingGuard = jest.fn((go: () => void) => {
      pendingGo = go;
    });
    let pendingGo: (() => void) | null = null;

    function SiblingDirtyEditor() {
      useRegisterLeaveGuard(true, siblingGuard);
      return null;
    }

    const queryClient = createQueryClient();
    const jotaiStore = createStore();
    const onBack = jest.fn();
    render(
      <RecoilRoot>
        <AuthContext.Provider value={makeAuth(true) as never}>
          <QueryClientProvider client={queryClient}>
            <JotaiProvider store={jotaiStore}>
              <ToastProvider>
                <MemoryRouter>
                  <SiblingDirtyEditor />
                  <SchedulePanelEditor
                    schedule={sampleSchedule}
                    consentEnabled={false}
                    onBack={onBack}
                    onDeleted={jest.fn()}
                  />
                </MemoryRouter>
              </ToastProvider>
            </JotaiProvider>
          </QueryClientProvider>
        </AuthContext.Provider>
      </RecoilRoot>,
    );

    expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(siblingGuard).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      pendingGo?.();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/automations/activity?schedule=sched-1');

    mockNavigate.mockClear();
    pendingGo = null;
    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(siblingGuard).toHaveBeenCalledTimes(2);
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      pendingGo?.();
    });
    expect(mockNavigate).toHaveBeenCalledWith(
      '/workspace/automations/activity?automation=schedule:sched-1',
    );

    mockNavigate.mockClear();
    pendingGo = null;
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(siblingGuard).toHaveBeenCalledTimes(3);
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      pendingGo?.();
    });
    expect(mockNavigate).toHaveBeenCalledWith('/c/convo-1');
  });

  it('clears the panel draft and leave guard when Discard confirms route navigation', async () => {
    const { jotaiStore } = renderEditor({ schedule: sampleSchedule });

    const nameInput = screen.getByLabelText(/^Name/);
    fireEvent.change(nameInput, { target: { value: 'Discarded draft title' } });
    expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
    expect(jotaiStore.get(leaveGuardAtom)).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    const leaveDialog = await screen.findByRole('dialog');
    fireEvent.click(within(leaveDialog).getByRole('button', { name: 'Discard' }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(
        '/workspace/automations/activity?automation=schedule:sched-1',
      );
    });
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Morning briefing');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(jotaiStore.get(leaveGuardAtom)).toBeNull();
  });

  it('adopts a newly created schedule before resuming guarded navigation on Save and leave', async () => {
    const createdSchedule: TSchedule = {
      ...sampleSchedule,
      id: 'sched-created',
      name: 'Release digest',
      prompt: 'Summarize release changes',
    };
    const scheduleLimits = {
      maxPerUser: 10,
      minIntervalMinutes: 15,
      requireProject: false,
      mcpConsent: false,
      placeholders: false,
    };
    service.createSchedule.mockImplementationOnce(async () => {
      service.getSchedules.mockResolvedValue({
        schedules: [createdSchedule],
        limits: scheduleLimits,
      });
      return createdSchedule;
    });

    const { jotaiStore } = renderEditor({ schedule: undefined, agentId: 'agent-1' });
    expect(screen.queryByLabelText('com_ui_schedule_destination')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Release digest' } });
    fireEvent.change(screen.getByLabelText(/^Prompt/), {
      target: { value: 'Summarize release changes' },
    });

    const navigateAway = jest.fn();
    const guard = jotaiStore.get(leaveGuardAtom);
    expect(guard).not.toBeNull();
    act(() => {
      guard?.(navigateAway);
    });

    const leaveDialog = await screen.findByRole('dialog');
    fireEvent.click(within(leaveDialog).getByRole('button', { name: 'Save and leave' }));

    await waitFor(() => {
      expect(service.createSchedule).toHaveBeenCalledTimes(1);
      expect(service.createSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ target: 'new' }),
      );
      expect(service.createSchedule.mock.calls[0][0]).not.toHaveProperty('targetConversationId');
      expect(navigateAway).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(jotaiStore.get(leaveGuardAtom)).toBeNull();

    const pausedSchedule: TSchedule = { ...createdSchedule, enabled: false };
    service.updateSchedule.mockResolvedValueOnce(pausedSchedule);
    service.getSchedules.mockResolvedValue({
      schedules: [pausedSchedule],
      limits: scheduleLimits,
    });

    const activeSwitch = screen.getByRole('switch', { name: 'Enabled' });
    expect(activeSwitch).toBeChecked();
    fireEvent.click(activeSwitch);

    await waitFor(() => {
      expect(service.updateSchedule).toHaveBeenCalledWith('sched-created', { enabled: false });
      expect(activeSwitch).not.toBeChecked();
    });

    service.updateSchedule.mockResolvedValueOnce(createdSchedule);
    service.getSchedules.mockResolvedValue({
      schedules: [createdSchedule],
      limits: scheduleLimits,
    });

    fireEvent.click(activeSwitch);

    await waitFor(() => {
      expect(service.updateSchedule).toHaveBeenCalledWith('sched-created', { enabled: true });
      expect(activeSwitch).toBeChecked();
    });
  });

  it('disables concurrent revision-mutating controls while a save or toggle is in flight', async () => {
    let resolveSave!: (value: TSchedule) => void;
    let resolveToggle!: (value: TSchedule) => void;
    service.updateSchedule
      .mockImplementationOnce(
        () =>
          new Promise<TSchedule>((resolve) => {
            resolveSave = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<TSchedule>((resolve) => {
            resolveToggle = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ...sampleSchedule,
        name: 'Third briefing',
        enabled: false,
        configRevision: 5,
      });

    renderEditor({ schedule: sampleSchedule, consentEnabled: true });

    const nameInput = screen.getByLabelText(/^Name/);
    fireEvent.change(nameInput, { target: { value: 'Second briefing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(service.updateSchedule).toHaveBeenCalledTimes(1));

    const activeSwitch = screen.getByRole('switch', { name: 'Enabled' });
    const deleteButton = screen.getByRole('button', { name: 'Delete' });
    const runNowButton = screen.getByRole('button', { name: 'Run now' });
    const consentButton = screen.getByRole('button', { name: 'Tool access' });

    expect(activeSwitch).toBeDisabled();
    expect(deleteButton).toBeDisabled();
    expect(runNowButton).toBeDisabled();
    expect(consentButton).toBeDisabled();

    fireEvent.click(activeSwitch);
    expect(service.updateSchedule).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave({
        ...sampleSchedule,
        name: 'Second briefing',
        configRevision: 3,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Enabled' })).not.toBeDisabled();
    });
    expect(screen.getByRole('button', { name: 'Delete' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run now' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Tool access' })).not.toBeDisabled();

    // Symmetric race: toggling Active while editing must block Save until the toggle's revision lands
    const remountedName = screen.getByLabelText(/^Name/);
    fireEvent.change(remountedName, { target: { value: 'Third briefing' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));

    await waitFor(() => expect(service.updateSchedule).toHaveBeenCalledTimes(2));

    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Tool access' })).toBeDisabled();

    remountedName.focus();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(service.updateSchedule).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveToggle({
        ...sampleSchedule,
        name: 'Second briefing',
        enabled: false,
        configRevision: 4,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(service.updateSchedule).toHaveBeenLastCalledWith(
        'sched-1',
        expect.objectContaining({
          name: 'Third briefing',
          expectedConfigRevision: 4,
        }),
      ),
    );
  });

  describe('workspace roots under tool consent', () => {
    const storedRoots = [{ environmentId: 'worker', workspaceId: 'notes' }];
    const withRoots: TSchedule = { ...sampleSchedule, codeWorkspaces: storedRoots };
    const consentLimits = {
      maxPerUser: 10,
      minIntervalMinutes: 5,
      requireProject: false,
      placeholders: false,
      mcpConsent: true,
      codeWorkspaces: true,
    };

    const grantView = (overrides: Partial<RunGrantView> = {}): RunGrantView => ({
      state: 'active',
      revision: 'grant-1',
      expiresAtMs: Date.now() + 60_000,
      targets: [],
      allowed: {},
      changed: {},
      asking: {},
      tools: { offered: [], allowed: [] },
      everything: true,
      approval: false,
      required: false,
      requireAfterMs: null,
      offer: { digest: 'offer-stored', maxLifetimeHours: 168, everything: true },
      codeWorkspaces: storedRoots,
      ...overrides,
    });

    beforeEach(() => {
      service.getSchedules.mockResolvedValue({
        schedules: [withRoots],
        limits: consentLimits,
      } as never);
      service.getScheduleMCPConsent.mockResolvedValue(grantView());
      service.getScheduleMCPOffer.mockResolvedValue(
        grantView({
          state: 'missing',
          revision: null,
          everything: false,
          codeWorkspaces: null,
          offer: {
            digest: 'offer-proposed',
            workspaceDigest: 'roots-proposed',
            maxLifetimeHours: 168,
            everything: true,
          },
        }),
      );
    });

    const confirmBox = () =>
      screen.queryByRole('checkbox', { name: 'com_ui_schedule_workspaces_confirm' });

    it('asks to confirm cleared roots, then saves them with the tool choice for them', async () => {
      renderEditor({ schedule: withRoots, consentEnabled: true });
      expect(await screen.findByText('notes')).toBeInTheDocument();
      expect(confirmBox()).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_clear' }));

      await waitFor(() =>
        expect(service.getScheduleMCPOffer).toHaveBeenCalledWith('agent-1', {
          scheduleId: 'sched-1',
          codeWorkspaces: null,
        }),
      );
      const confirm = await screen.findByRole('checkbox', {
        name: 'com_ui_schedule_workspaces_confirm',
      });
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

      fireEvent.click(confirm);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(service.updateSchedule).toHaveBeenCalledWith('sched-1', {
          codeWorkspaces: null,
          authorization: expect.objectContaining({
            offerDigest: 'offer-proposed',
            workspaceDigest: 'roots-proposed',
            everything: true,
          }),
          expectedConfigRevision: 2,
        }),
      );
    });

    it('asks to confirm the roots when the agent changes, and saves the new agent with them', async () => {
      const user = userEvent.setup();
      service.listAgents.mockResolvedValue({
        data: [
          { id: 'agent-1', name: 'Daily Digest' },
          { id: 'agent-2', name: 'Release Notes' },
        ],
      } as never);
      renderEditor({ schedule: withRoots, consentEnabled: true }, { agentsEndpoint: true });
      expect(await screen.findByText('notes')).toBeInTheDocument();
      expect(confirmBox()).not.toBeInTheDocument();

      const agentPicker = screen.getByRole('combobox', { name: 'Agent' });
      await waitFor(() => expect(agentPicker).toHaveTextContent('Daily Digest'));
      await user.click(agentPicker);
      await user.keyboard('Release');
      await user.click(await screen.findByRole('option', { name: 'Release Notes' }));

      await waitFor(() =>
        expect(service.getScheduleMCPOffer).toHaveBeenCalledWith('agent-2', {
          scheduleId: undefined,
          codeWorkspaces: null,
        }),
      );
      const confirm = await screen.findByRole('checkbox', {
        name: 'com_ui_schedule_workspaces_confirm',
      });
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

      await user.click(confirm);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(service.updateSchedule).toHaveBeenCalledWith('sched-1', {
          agent_id: 'agent-2',
          codeWorkspaces: null,
          authorization: expect.objectContaining({
            offerDigest: 'offer-proposed',
            workspaceDigest: 'roots-proposed',
          }),
          expectedConfigRevision: 2,
        }),
      );
    });

    it('saves an edit that keeps the roots without asking to confirm them', async () => {
      renderEditor({ schedule: withRoots, consentEnabled: true });
      expect(await screen.findByText('notes')).toBeInTheDocument();
      await waitFor(() => expect(service.getScheduleMCPConsent).toHaveBeenCalledWith('sched-1'));

      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Evening briefing' } });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
      expect(confirmBox()).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await waitFor(() => expect(service.updateSchedule).toHaveBeenCalledTimes(1));
      const [, payload] = service.updateSchedule.mock.calls[0];
      expect(payload).toEqual(
        expect.objectContaining({ name: 'Evening briefing', expectedConfigRevision: 2 }),
      );
      expect(payload).not.toHaveProperty('codeWorkspaces');
      expect(service.getScheduleMCPOffer).not.toHaveBeenCalled();
    });
  });
});
