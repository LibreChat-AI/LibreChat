import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ConnectionChoice, Subscription } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  afterFrom,
  changes,
  conditionsSummary,
  filtersFrom,
  groupFrom,
  offeredRules,
  seconds,
  windowFrom,
} from '../eventForm';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import EventPanelEditor from '../EventPanelEditor';

const mockNavigate = jest.fn();
const mockCreateMutate = jest.fn();
const mockUpdateMutate = jest.fn();
const mockDeleteMutate = jest.fn();
const mockCreateReset = jest.fn();
const mockUpdateReset = jest.fn();

let mockCanWrite = true;
let mockGrantState: string | undefined = 'active';
let mockRunsData: Array<Record<string, unknown>> = [];
let mockUpdateError: unknown = null;

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
    const map: Record<string, string> = {
      com_ui_events_add: 'Add event subscription',
      com_ui_events_edit: 'Edit event subscription',
      com_ui_events_connection: 'Connection',
      com_ui_events_connection_pick: 'Choose a connection',
      com_ui_events_connection_label: `${values?.[0] ?? ''} · ${values?.[1] ?? ''}`,
      com_ui_events_provider_github: 'GitHub',
      com_ui_events_provider_linear: 'Linear',
      com_ui_events_provider_webhook: 'Webhook',
      com_ui_events_listen: 'Start a run when',
      com_ui_events_type_review: 'A pull request review is submitted',
      com_ui_events_type_github_issue_opened: 'An issue is opened on GitHub',
      com_ui_events_type_checks: 'Pull request checks finish',
      com_ui_events_conditions: 'Conditions',
      com_ui_events_actors: 'Who can trigger',
      com_ui_events_actors_write: 'Write access',
      com_ui_events_actors_anyone: 'Anyone',
      com_ui_events_bots: 'Allow bots',
      com_ui_events_filters: 'Filters',
      com_ui_events_filter_repositories: 'Repositories',
      com_ui_events_filter_branches: 'Branches',
      com_ui_events_filter_labels: 'Labels',
      com_ui_events_prompt: 'Instructions',
      com_ui_events_prompt_note: 'What the agent is asked each time this runs.',
      com_ui_events_group: 'Conversation',
      com_ui_events_group_by: 'Group runs into one chat per',
      com_ui_events_group_event: 'Event',
      com_ui_events_group_item_github: 'Pull request or issue',
      com_ui_events_group_repository_github: 'Repository',
      com_ui_events_group_single: 'Whole subscription',
      com_ui_events_group_only: 'Only add to chats that already follow it',
      com_ui_events_window: 'Gather events for',
      com_ui_events_window_unit: 'seconds',
      com_ui_events_window_note: 'Wait before starting a run.',
      com_ui_events_window_group: 'Gather across the conversation',
      com_ui_events_reply: 'Post the answer back',
      com_ui_events_reply_note: 'Posts the run answer as a comment.',
      com_ui_events_reply_unavailable: 'Reply is not available for this connection.',
      com_ui_events_allow_watch: 'Allow watching',
      com_ui_events_grant_title: 'Tool access',
      com_ui_events_needs_regrant: 'Changed: allow tools again',
      com_ui_events_test: 'Test with a sample event',
      com_ui_events_delete: 'Delete event subscription',
      com_ui_events_delete_confirm: `Delete "${values?.[0] ?? ''}"?`,
      com_ui_events_edit_note: 'Saving a change requires renewing tool access.',
      com_ui_events_run_success: 'Last run finished',
      com_ui_events_run_none: 'No event has arrived yet.',
      com_ui_events_reply_sent: 'The answer was posted back.',
      com_ui_automations_trigger: 'Trigger',
      com_ui_automations_delivery: 'Results go to',
      com_ui_automations_delivery_options: 'Conversation and reply',
      com_ui_automations_active: 'Active',
      com_ui_automations_listening: 'Listening for events',
      com_ui_automations_connected: 'Connected',
      com_ui_automations_event_pick: 'Choose events',
      com_ui_automations_events_selected: `${values?.count ?? 0} events selected`,
      com_ui_automations_conditions_none: 'no conditions',
      com_ui_automations_conditions_rules_one: '1 rule',
      com_ui_automations_conditions_rules_other: `${values?.count ?? 0} rules`,
      com_ui_automations_conditions_filters_one: '1 filter',
      com_ui_automations_conditions_filters_other: `${values?.count ?? 0} filters`,
      com_ui_automations_open_full_page: 'Open in full page',
      com_ui_automations_recent_runs: 'Recent runs',
      com_ui_automations_view_all: 'View all',
      com_ui_automations_event_leave_desc: 'You have unsaved changes to this event trigger.',
      com_ui_schedule_back: 'Back to automations',
      com_ui_schedule_paused: 'Paused',
      com_ui_agent: 'Agent',
      com_ui_select_agent: 'Select an agent',
      com_agents_search_name: 'Search agents',
      com_agents_editor_leave_title: 'Leave without saving?',
      com_agents_editor_leave_discard: 'Discard',
      com_agents_editor_leave_keep: 'Keep editing',
      com_agents_editor_leave_save: 'Save and leave',
      com_agents_editor_view_only: 'View only',
      com_ui_create: 'Create',
      com_ui_save: 'Save',
      com_ui_delete: 'Delete',
      com_ui_cancel: 'Cancel',
      com_ui_close: 'Close',
    };
    return map[key] ?? key;
  },
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: () => mockCanWrite,
  useClockFormat: () => true,
}));

jest.mock('~/hooks/Roles', () => ({
  useProjectsAccess: () => ({ canUse: false, canCreate: false, loaded: true }),
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({
    'agent-1': { name: 'PR Reviewer' },
    'agent-2': { name: 'Issue Triage' },
  }),
}));

jest.mock('~/data-provider/Events', () => ({
  useEventRuleLimit: () => 10,
  useEventGrant: () => ({ data: mockGrantState ? { state: mockGrantState } : undefined }),
  useEventRuns: () => ({ data: mockRunsData, isLoading: false, isError: false, isFetching: false }),
  useEventSubscriptionMutations: () => ({
    create: {
      mutate: mockCreateMutate,
      isLoading: false,
      isError: false,
      error: null,
      reset: mockCreateReset,
    },
    update: {
      mutate: mockUpdateMutate,
      isLoading: false,
      isError: mockUpdateError != null,
      error: mockUpdateError,
      reset: mockUpdateReset,
    },
    remove: {
      mutate: mockDeleteMutate,
      isLoading: false,
    },
  }),
}));

jest.mock('~/components/SidePanel/Agents/Events/EventGrant', () => ({
  __esModule: true,
  default: ({ name }: { name: string }) => (
    <div role="dialog" aria-label={`Tool access: ${name}`} />
  ),
}));

jest.mock('~/components/SidePanel/Agents/Events/Test', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Test with a sample event" /> : null,
}));

const githubConnection: ConnectionChoice = {
  id: 'conn-gh',
  provider: 'github',
  account: 'acme-org',
  status: 'active',
  shape: SUBSCRIPTION_SHAPES.github,
};

const existingSub: Subscription = {
  id: 'sub-1',
  user: 'user-1',
  connection: 'conn-gh',
  agentId: 'agent-1',
  events: ['github.pull_request_review.submitted', 'github.issues.opened'],
  target: 'new',
  prompt: 'Review this pull request.',
  actors: 'write',
  bots: false,
  watch: false,
  enabled: true,
  group: { by: 'item' },
  revision: 4,
};

function renderEditor(props: Partial<Parameters<typeof EventPanelEditor>[0]> = {}) {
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
    <EventPanelEditor
      subscription={existingSub}
      connections={[githubConnection]}
      placeholders={true}
      onBack={onBack}
      onDeleted={onDeleted}
      {...props}
    />,
    { wrapper: Wrapper },
  );
  return { ...result, onBack, onDeleted, jotaiStore };
}

describe('eventForm pure helpers', () => {
  it('preserves stored filter values, window parsing, actor rules, grouping, reply, and diffing', () => {
    expect(seconds({ ms: 1500 })).toBe('1.5');
    expect(windowFrom('1.5')).toEqual({ ms: 1500 });
    expect(windowFrom('1.0005')).toBeUndefined();
    expect(windowFrom('9999999')).toBeUndefined();
    expect(filtersFrom({ branches: 'main, release ' }, ['branches'])).toEqual({
      branches: ['main', 'release'],
    });
    expect(offeredRules(['write'], 'any')).toEqual(['write', 'any']);
    expect(afterFrom(true, true, { after: [{ kind: 'reply' }] })).toEqual([{ kind: 'reply' }]);
    expect(afterFrom(undefined, true)).toBeUndefined();
    expect(groupFrom(['item', 'event'], undefined, false)).toEqual({ by: 'item' });
    expect(
      changes(existingSub, {
        events: [...existingSub.events],
        prompt: existingSub.prompt,
        actors: existingSub.actors,
        bots: existingSub.bots,
        watch: existingSub.watch,
        filters: null,
        window: null,
        when: null,
        group: { by: 'item' },
      }),
    ).toBeNull();
    const mockLocalize = (k: string, v?: Record<string, number>) => {
      if (k === 'com_ui_events_actors_write') {
        return 'Write access';
      }
      if (k === 'com_ui_automations_conditions_rules_other') {
        return `${v?.count} rules`;
      }
      return '1 filter';
    };
    expect(
      conditionsSummary({
        actors: 'write',
        ruleCount: 2,
        filterCount: 1,
        localize: mockLocalize as never,
      }),
    ).toBe('Write access, 2 rules, 1 filter');
  });
});

describe('EventPanelEditor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCanWrite = true;
    mockGrantState = 'active';
    mockRunsData = [
      {
        key: 'run-1',
        status: 'success',
        firedAt: '2026-12-05T10:00:00Z',
        conversationId: 'convo-evt-1',
        reply: { status: 'sent' },
      },
    ];
    mockUpdateError = null;
  });

  it('edits multi-event subscription losslessly, toggles Active, opens Tool access/Test, expands, and deletes via AlertDialog', async () => {
    mockGrantState = 'changed';
    const { onBack } = renderEditor();

    expect(
      screen.getByRole('heading', {
        name: 'A pull request review is submitted, An issue is opened on GitHub',
      }),
    ).toBeInTheDocument();
    expect(screen.getByText('2 events selected')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('Changed: allow tools again')).toBeInTheDocument();

    // Recent runs + reply status + View all
    expect(screen.getByTestId('event-last-run')).toHaveTextContent('Last run finished');
    expect(screen.getByTestId('event-last-reply')).toHaveTextContent('The answer was posted back.');
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/automations?automation=event%3Asub-1',
    );

    // Non-optimistic Active switch sends revision-fenced patch
    fireEvent.click(screen.getByRole('switch', { name: 'Active' }));
    expect(mockUpdateMutate).toHaveBeenCalledWith(
      { id: 'sub-1', agentId: 'agent-1', payload: { enabled: false, expectedRevision: 4 } },
      expect.any(Object),
    );

    // Tool access & Test dialogs
    fireEvent.click(screen.getAllByRole('button', { name: 'Tool access' })[0]);
    expect(
      await screen.findByRole('dialog', {
        name: 'Tool access: A pull request review is submitted, An issue is opened on GitHub',
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Test with a sample event' }));
    expect(
      await screen.findByRole('dialog', { name: 'Test with a sample event' }),
    ).toBeInTheDocument();

    // Expand hands off cleanly to full page (closing panel editor)
    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/automations?subscription=sub-1');

    // Delete via AlertDialog
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(mockDeleteMutate).toHaveBeenCalledWith('sub-1', expect.any(Object));
  });

  it('creates a new subscription with preset provider and agent, including delivery options', async () => {
    const user = userEvent.setup();
    renderEditor({
      subscription: undefined,
      initialProvider: 'github',
      agentId: 'agent-1',
    });

    const createBtn = screen.getByRole('button', { name: 'Create' });
    expect(createBtn).toBeDisabled();

    // Pick event from MultiSelect
    await user.click(screen.getByRole('combobox', { name: 'Start a run when' }));
    await user.click(
      await screen.findByRole('option', { name: 'A pull request review is submitted' }),
    );
    await user.keyboard('{Escape}');

    await user.type(screen.getByLabelText('Instructions'), 'Check every review.');

    // Expand delivery options and enable reply-back + 6s gather window
    await user.click(screen.getByRole('button', { name: /Conversation and reply/i }));
    await user.type(screen.getByLabelText('Gather events for'), '6');
    await user.click(screen.getByRole('checkbox', { name: 'Post the answer back' }));

    expect(createBtn).toBeEnabled();
    await user.click(createBtn);

    expect(mockCreateMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: 'conn-gh',
        agentId: 'agent-1',
        events: ['github.pull_request_review.submitted'],
        prompt: 'Check every review.',
        window: { ms: 6000 },
        group: { by: 'item' },
        after: [{ kind: 'reply' }],
      }),
      expect.any(Object),
    );
  });

  it('registers with leaveGuardAtom when dirty and prompts before discarding edits', () => {
    const { jotaiStore, onBack } = renderEditor();
    expect(jotaiStore.get(leaveGuardAtom)).toBeNull();

    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Updated prompt.' },
    });
    const guard = jotaiStore.get(leaveGuardAtom);
    expect(guard).not.toBeNull();

    const switchPanel = jest.fn();
    act(() => {
      guard?.(switchPanel);
    });
    expect(screen.getByRole('dialog', { name: 'Leave without saving?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(switchPanel).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();
  });

  it('renders read-only view when viewer lacks write permission', () => {
    mockCanWrite = false;
    renderEditor();
    expect(screen.getAllByText('View only').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Active' })).toBeDisabled();
  });

  it('fences saves on the revision the editor opened with even when live polling raises revision', () => {
    const { rerender, onBack, onDeleted } = renderEditor({
      subscription: { ...existingSub, revision: 2 },
    });

    // Background polling delivers a newer revision edited in another tab.
    rerender(
      <EventPanelEditor
        subscription={{ ...existingSub, revision: 5 }}
        connections={[githubConnection]}
        placeholders={true}
        onBack={onBack}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Concurrent draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockUpdateMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sub-1',
        payload: expect.objectContaining({
          prompt: 'Concurrent draft',
          expectedRevision: 2,
        }),
      }),
      expect.any(Object),
    );
  });
});
