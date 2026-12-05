import { useRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { TSchedule } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  leaveGuardAtom,
  useRegisterLeaveGuard,
  useSaveShortcut,
} from '~/components/Workspace/Page/guard';
import SchedulePanelEditor from '../SchedulePanelEditor';

const mockNavigate = jest.fn();
const mockShowToast = jest.fn();
const mockToggle = jest.fn();
const mockRunNow = jest.fn();
const mockDeleteMutate = jest.fn();
const mockCreateMutate = jest.fn();
const mockUpdateMutate = jest.fn();

let mockToggleError: string | null = null;
let mockCanWrite = true;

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
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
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
      com_ui_automations_active: 'Active',
      com_ui_automations_recent_runs: 'Recent runs',
      com_ui_automations_view_all: 'View all',
      com_ui_automations_no_runs_yet: 'No runs yet',
      com_ui_automations_next_run_in: `Next run ${values?.[0] ?? ''}`,
      com_ui_schedule_paused: 'Paused',
      com_ui_schedule_run_now: 'Run now',
      com_ui_schedule_delete: 'Delete schedule',
      com_ui_schedule_mcp_strict: 'Require ready MCP servers',
      com_ui_schedule_mcp_strict_note: 'Skip run if an MCP server is unavailable.',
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
  useHasAccess: () => mockCanWrite,
  useClockFormat: () => true,
  useWeekStart: () => 0,
  useProjectsAccess: () => ({ canUse: false }),
}));

jest.mock('~/data-provider', () => ({
  useListAgentsQuery: () => ({
    data: [{ id: 'agent-1', name: 'Daily Digest' }],
  }),
  useSchedulesQuery: () => ({
    data: {
      schedules: [],
      limits: { maxPerUser: 10, minIntervalMinutes: 5, requireProject: false, placeholders: false },
    },
  }),
  useScheduleRunHistory: () => ({
    data: {
      pages: [
        {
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
        },
      ],
    },
  }),
  useProjectQuery: () => ({ data: undefined }),
  useCreateScheduleMutation: () => ({
    mutate: mockCreateMutate,
    isLoading: false,
    isError: false,
    reset: jest.fn(),
  }),
  useUpdateScheduleMutation: () => ({
    mutate: mockUpdateMutate,
    isLoading: false,
    isError: false,
    reset: jest.fn(),
  }),
  useDeleteScheduleMutation: () => ({
    mutate: mockDeleteMutate,
    isLoading: false,
  }),
}));

jest.mock('~/data-provider/Schedules/consent', () => ({
  useScheduleMCPOfferRefresh: () => jest.fn(),
  useScheduleMCPConsentMutations: () => ({
    confirm: { mutate: jest.fn(), isLoading: false, isError: false, reset: jest.fn() },
  }),
}));

jest.mock('~/components/SidePanel/Schedules/useScheduleProjects', () => ({
  useChatProjectPicker: () => ({
    items: [],
    namesById: new Map(),
    hasNextPage: false,
    fetchNextPage: jest.fn(),
    isFetchingNextPage: false,
    isError: false,
    retry: jest.fn(),
  }),
}));

jest.mock('~/components/SidePanel/Schedules/actions', () => ({
  __esModule: true,
  default: () => ({
    outcomes: [],
    disabledLabel: null,
    toggle: mockToggle,
    toggling: false,
    toggleError: mockToggleError,
    clearToggleError: jest.fn(),
    runNow: mockRunNow,
    running: false,
  }),
}));

jest.mock('~/components/SidePanel/Schedules/view', () => ({
  __esModule: true,
  default: () => ({
    agentName: 'Daily Digest',
    cadenceText: 'Runs daily at 8:00 AM',
    nextRun: { relative: 'in 3 hours', full: 'Tomorrow at 8:00 AM' },
    rowState: { tone: 'running', label: null },
    agentsMap: { 'agent-1': { name: 'Daily Digest' } },
  }),
}));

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

function renderEditor(props: Partial<Parameters<typeof SchedulePanelEditor>[0]> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const jotaiStore = createStore();
  const onBack = jest.fn();
  const onDeleted = jest.fn();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <MemoryRouter>{children}</MemoryRouter>
      </JotaiProvider>
    </QueryClientProvider>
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
  return { ...result, onBack, onDeleted, jotaiStore };
}

describe('SchedulePanelEditor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockToggleError = null;
    mockCanWrite = true;
  });

  it('auto-focuses the name field, expands to full page, shows Recent runs with View all, and deletes via AlertDialog', async () => {
    renderEditor();

    const nameInput = screen.getByLabelText(/Name/i);
    expect(nameInput).toHaveFocus();
    expect(nameInput).toHaveValue('Morning briefing');

    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(mockNavigate).toHaveBeenCalledWith('/automations?schedule=sched-1');

    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(mockNavigate).toHaveBeenCalledWith('/automations?automation=schedule:sched-1');

    fireEvent.click(screen.getByRole('switch', { name: 'Active' }));
    expect(mockToggle).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(mockDeleteMutate).toHaveBeenCalledWith('sched-1', expect.any(Object));
  });

  it('prompts before discarding unsaved edits on Back and displays inline toggle errors', () => {
    mockToggleError = 'Schedule could not be turned on.';
    const { onBack } = renderEditor();

    expect(screen.getByRole('alert')).toHaveTextContent('Schedule could not be turned on.');

    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Updated briefing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to automations' }));
    expect(screen.getByRole('dialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onBack).toHaveBeenCalledTimes(1);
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
    const pageSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    const panelSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
    const pageAsked = jest.fn((go: () => void) => go());
    const panelAsked = jest.fn((go: () => void) => go());

    function DualEditors({ showPanel }: { showPanel: boolean }) {
      const pageFormRef = useRef<HTMLFormElement>(null);
      const panelFormRef = useRef<HTMLFormElement>(null);
      useSaveShortcut(pageFormRef, true, false);
      useSaveShortcut(panelFormRef, showPanel, false);
      useRegisterLeaveGuard(true, pageAsked);
      useRegisterLeaveGuard(showPanel, panelAsked);
      return (
        <>
          <form ref={pageFormRef} onSubmit={pageSubmit}>
            <input aria-label="Page field" />
          </form>
          {showPanel && (
            <form ref={panelFormRef} onSubmit={panelSubmit}>
              <input aria-label="Panel field" />
            </form>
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
    expect(panelSubmit).toHaveBeenCalledTimes(1);
    expect(pageSubmit).not.toHaveBeenCalled();

    screen.getByLabelText('Page field').focus();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(pageSubmit).toHaveBeenCalledTimes(1);
    expect(panelSubmit).toHaveBeenCalledTimes(1);

    const finalMove = jest.fn();
    jotaiStore.get(leaveGuardAtom)?.(finalMove);
    expect(panelAsked).toHaveBeenCalledTimes(1);
    expect(pageAsked).toHaveBeenCalledTimes(1);
    expect(finalMove).toHaveBeenCalledTimes(1);

    rerender(
      <JotaiProvider store={jotaiStore}>
        <DualEditors showPanel={false} />
      </JotaiProvider>,
    );
    expect(jotaiStore.get(leaveGuardAtom)).toBe(pageAsked);
  });

  it('asks a dirty sibling editor before navigating via Expand, View all, or recent run links', () => {
    const siblingGuard = jest.fn((go: () => void) => {
      pendingGo = go;
    });
    let pendingGo: (() => void) | null = null;

    function SiblingDirtyEditor() {
      useRegisterLeaveGuard(true, siblingGuard);
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const jotaiStore = createStore();
    const onBack = jest.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <MemoryRouter>
            <SiblingDirtyEditor />
            <SchedulePanelEditor
              schedule={sampleSchedule}
              consentEnabled={false}
              onBack={onBack}
              onDeleted={jest.fn()}
            />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(siblingGuard).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      pendingGo?.();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/automations?schedule=sched-1');

    mockNavigate.mockClear();
    pendingGo = null;
    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(siblingGuard).toHaveBeenCalledTimes(2);
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      pendingGo?.();
    });
    expect(mockNavigate).toHaveBeenCalledWith('/automations?automation=schedule:sched-1');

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
});
