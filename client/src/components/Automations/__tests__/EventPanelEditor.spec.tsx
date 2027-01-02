import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ConnectionChoice,
  RunGrantView,
  Subscription,
  TConversation,
} from 'librechat-data-provider';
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
import { useAllEventSubscriptions } from '~/data-provider/Events';
import EventPanelEditor from '../EventPanelEditor';

const mockNavigate = jest.fn();
let mockCanWrite = true;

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
      com_ui_events_needs_grant: 'Runs without tools',
      com_ui_events_needs_regrant: 'Changed: allow tools again',
      com_ui_events_test: 'Test with a sample event',
      com_ui_events_test_run: 'Run test',
      com_ui_events_delete: 'Delete event subscription',
      com_ui_events_delete_confirm: `Delete "${values?.[0] ?? ''}"?`,
      com_ui_events_edit_note: 'Saving a change requires renewing tool access.',
      com_ui_events_activity_run_success: 'Ran',
      com_ui_events_run_none: 'No event has arrived yet.',
      com_ui_events_reply_sent: 'The answer was posted back.',
      com_ui_events_workspaces: 'Workspaces',
      com_ui_events_workspaces_save: 'Save workspaces',
      com_ui_code_workspace_choose: 'Choose workspaces',
      com_ui_automations_trigger: 'Trigger',
      com_ui_automations_delivery: 'Results go to',
      com_ui_automations_delivery_options: 'Conversation and reply',
      com_ui_schedule_enabled: 'Enabled',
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

jest.mock('~/components/Chat/Input/CodeWorkspaceMenu', () => () => null);
jest.mock('~/hooks/Agents/useCodeWorkspace', () => (draft: TConversation | null) => ({
  required: true,
  visible: true,
  mode: 'attached',
  selections: draft?.codeWorkspaces ?? [{ environmentId: 'byom', workspaceId: 'librechat' }],
  environments: [
    {
      environment: {
        id: 'byom',
        configSchema: { workspaces: { allowAdditionalWorkspaces: true } },
      },
      state: 'ready',
      workspaces: [{ id: 'librechat' }, { id: 'agents', name: 'ClickHouse/Agents' }],
    },
  ],
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
    createAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionOffer: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    deleteAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionWatches: jest.fn(),
    confirmAgentEventSubscriptionGrant: jest.fn(),
    revokeAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    testAgentEventSubscription: jest.fn(),
  },
}));

const service = jest.mocked(dataService);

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

function makeGrant(state: RunGrantView['state']): RunGrantView {
  return {
    state,
    revision: 'grant-4',
    expiresAtMs: Date.now() + 60_000,
    targets: [],
    allowed: {},
    changed: {},
    asking: {},
    tools: { offered: ['web_search'], allowed: [] },
    everything: true,
    approval: false,
    required: false,
    requireAfterMs: null,
    offer: { digest: 'offer-4', maxLifetimeHours: 168, everything: true },
  };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
}

function renderEditor(props: Partial<Parameters<typeof EventPanelEditor>[0]> = {}) {
  const queryClient = createQueryClient();
  const jotaiStore = createStore();
  const onBack = jest.fn();
  const onDeleted = jest.fn();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <JotaiProvider store={jotaiStore}>
          <MemoryRouter>{children}</MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>
    </RecoilRoot>
  );
  const result = render(
    <EventPanelEditor
      subscription={existingSub}
      connections={[githubConnection]}
      placeholders={true}
      ruleLimit={10}
      onBack={onBack}
      onDeleted={onDeleted}
      {...props}
    />,
    { wrapper: Wrapper },
  );
  return { ...result, onBack, onDeleted, jotaiStore, queryClient };
}

describe('eventForm pure helpers', () => {
  it('leaves stored provider filters, grouping, replies and delays unchanged together', () => {
    for (const provider of ['github', 'linear', 'webhook'] as const) {
      const shape = SUBSCRIPTION_SHAPES[provider];
      for (const by of shape.groups ?? []) {
        for (const actors of shape.actors) {
          for (let mask = 0; mask < 2 ** shape.filters.length; mask++) {
            const dimensions = shape.filters.filter((_, index) => mask & (1 << index));
            const filters = Object.fromEntries(
              dimensions.map((key) => [key, key === 'labels' ? ['a,b', 'c'] : ['bike/shop']]),
            );
            const text = Object.fromEntries(
              dimensions.map((key) => [key, filters[key].join(', ')]),
            );
            for (const only of shape.watch ? [true, false, undefined] : [undefined]) {
              for (const ms of shape.window ? [undefined, 0, 1501] : [undefined]) {
                for (const reply of shape.reply ? [true, false] : [false]) {
                  const current: Subscription = {
                    ...existingSub,
                    actors,
                    group: { by, only },
                    filters: mask ? filters : undefined,
                    watch: only === true,
                    bots: shape.bots,
                    window: ms == null ? undefined : { ms },
                    after: reply ? [{ kind: 'reply' }] : undefined,
                  };
                  const patch = changes(current, {
                    ...current,
                    filters: filtersFrom(text, shape.filters, current.filters),
                    group: groupFrom(shape.groups, undefined, only === true, current),
                    after: afterFrom(shape.reply, reply, current),
                    window: windowFrom(seconds(current.window), current.window) ?? null,
                    when: null,
                  });
                  expect(patch).toBeNull();
                }
              }
            }
          }
        }
      }
    }
  });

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
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [existingSub],
      rules: 10,
      placeholders: true,
    });
    service.getAgentEventSubscriptionGrant.mockResolvedValue(makeGrant('active'));
    service.getAgentEventSubscriptionWatches.mockResolvedValue({ watches: [] });
    service.getAgentEventSubscriptionRuns.mockResolvedValue({
      runs: [
        {
          key: 'run-1',
          status: 'success',
          firedAt: '2026-12-05T10:00:00Z',
          conversationId: 'convo-evt-1',
          reply: { status: 'sent' },
        },
      ],
    });
    service.createAgentEventSubscription.mockResolvedValue({ ...existingSub, id: 'sub-new' });
    service.updateAgentEventSubscription.mockImplementation(async (_id, payload) => ({
      ...existingSub,
      ...(payload.prompt !== undefined && { prompt: payload.prompt }),
      ...(payload.enabled !== undefined && { enabled: payload.enabled }),
      revision: (payload.expectedRevision ?? existingSub.revision) + 1,
    }));
    service.deleteAgentEventSubscription.mockResolvedValue(undefined as never);
    service.testAgentEventSubscription.mockResolvedValue({
      matched: true,
      target: 'new',
      actorChecked: true,
      input: 'sample',
      sample: { type: 'github.pull_request_review.submitted', label: 'PR #1' },
    });
  });

  it('waits for an explicit choice before saving a replacement for a removed connection', async () => {
    const user = userEvent.setup();
    const subscription = { ...existingSub, connectionRemoved: true };
    const replacement = { ...githubConnection, kind: 'github_token' as const, id: 'conn-new' };
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [subscription] });
    const first = renderEditor({
      subscription,
      connections: [replacement],
    });
    expect(screen.queryByText('Listening for events')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_trigger_repo_all')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.click(screen.getByText('Choose a connection'));
    await user.click(await screen.findByText(/acme-org/));
    expect(screen.queryByText('com_ui_trigger_repo_all')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_trigger_repo_required')).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Repositories'), { target: { value: 'acme/web' } });
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        existingSub.id,
        expect.objectContaining({
          replacement: 'conn-new',
          filters: { repositories: ['acme/web'] },
          expectedRevision: existingSub.revision,
        }),
      ),
    );
    first.unmount();

    const followed: Subscription = {
      ...subscription,
      madeBy: 'agent',
      group: { by: 'item', only: true },
    };
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [followed] });
    renderEditor({ subscription: followed, connections: [replacement] });
    await user.click(screen.getByText('Choose a connection'));
    await user.click(await screen.findByText(/acme-org/));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  });

  it('edits multi-event subscription losslessly, toggles Active, opens real Tool access/Test, expands, and deletes via AlertDialog', async () => {
    service.getAgentEventSubscriptionGrant.mockResolvedValue(makeGrant('changed'));
    const { onBack } = renderEditor();

    expect(
      screen.getByRole('heading', {
        name: 'A pull request review is submitted, An issue is opened on GitHub',
      }),
    ).toBeInTheDocument();
    expect(screen.getByText('2 events selected')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(await screen.findByText('Changed: allow tools again')).toBeInTheDocument();

    // Recent runs + reply status + View all
    expect(await screen.findByTestId('event-last-run')).toHaveTextContent('Ran');
    expect(screen.getByRole('link', { name: 'com_ui_automations_open_chat' })).toHaveAttribute(
      'href',
      '/c/convo-evt-1',
    );
    expect(screen.getByTestId('event-last-reply')).toHaveTextContent('The answer was posted back.');
    expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
      'href',
      '/workspace/automations/activity?automation=event%3Asub-1',
    );

    // Non-optimistic Active switch sends revision-fenced patch through real mutation hook
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-1', {
        enabled: false,
        expectedRevision: 4,
      }),
    );

    // Real Tool access dialog
    fireEvent.click(screen.getAllByRole('button', { name: 'Tool access' })[0]);
    const grantDialog = await screen.findByRole('dialog');
    expect(within(grantDialog).getByText('Tool access')).toBeInTheDocument();
    fireEvent.keyDown(grantDialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Real Test dialog
    fireEvent.click(screen.getByRole('button', { name: 'Test with a sample event' }));
    expect(await screen.findByRole('dialog', { name: 'Test with a sample event' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    await waitFor(() =>
      expect(service.testAgentEventSubscription).toHaveBeenCalledWith('sub-1', {
        type: 'github.pull_request_review.submitted',
      }),
    );
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Expand hands off cleanly to full page (closing panel editor)
    fireEvent.click(screen.getByRole('button', { name: 'Open in full page' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/automations/activity?subscription=sub-1');

    // Delete via AlertDialog
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(service.deleteAgentEventSubscription).toHaveBeenCalledWith('sub-1'));
  });

  it('states that a follow the agent set up runs without tools, and warns about any other', async () => {
    const grant = makeGrant('missing');
    grant.tools.offered = ['web_search'];
    service.getAgentEventSubscriptionGrant.mockResolvedValue(grant);
    const own = renderEditor();
    expect(await screen.findByRole('alert')).toHaveTextContent('Runs without tools');
    own.unmount();
    renderEditor({ subscription: { ...existingSub, madeBy: 'agent' } });
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('Runs without tools');
    expect(within(note).getByRole('button', { name: 'Tool access' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  const openDelivery = () =>
    fireEvent.click(screen.getByRole('button', { name: /Conversation and reply/i }));
  const onlyBox = () =>
    screen.getByRole('checkbox', { name: 'Only add to chats that already follow it' });
  const webhook: ConnectionChoice = {
    id: 'conn-hook',
    provider: 'webhook',
    account: 'Billing alerts',
    status: 'active',
    shape: SUBSCRIPTION_SHAPES.webhook,
  };
  const hookSub: Subscription = {
    ...existingSub,
    connection: 'conn-hook',
    events: ['webhook.received'],
    group: { by: 'single' },
  };

  it('does not offer a follow-only trigger where no chat can follow', () => {
    renderEditor({ subscription: hookSub, connections: [webhook] });
    openDelivery();
    expect(onlyBox()).toBeDisabled();
    expect(onlyBox()).toHaveAccessibleDescription('com_ui_events_group_only_unavailable');
  });

  it('says why a saved follow-only webhook starts nothing, and lets it be taken off', async () => {
    renderEditor({
      subscription: { ...hookSub, group: { by: 'single', only: true } },
      connections: [webhook],
    });
    openDelivery();
    expect(onlyBox()).toBeChecked();
    expect(onlyBox()).toHaveAccessibleDescription('com_ui_events_group_only_stuck');
    await userEvent.click(onlyBox());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        'sub-1',
        expect.objectContaining({ group: { by: 'single' } }),
      ),
    );
  });

  it("offers no grouping choice on the agent's own follow-only entry", () => {
    renderEditor({
      subscription: { ...existingSub, madeBy: 'agent', group: { by: 'item', only: true } },
    });
    openDelivery();
    expect(screen.queryByTestId('event-group')).toBeNull();
    expect(screen.getByLabelText('Instructions')).toHaveAccessibleDescription(
      'com_ui_events_prompt_note_followed',
    );
  });

  it('disables Tool access and Delete while an Active toggle is in flight', async () => {
    let finish: (value: Subscription) => void = () => undefined;
    service.updateAgentEventSubscription.mockImplementationOnce(
      () =>
        new Promise<Subscription>((resolve) => {
          finish = resolve;
        }),
    );
    service.getAgentEventSubscriptionGrant.mockResolvedValue(makeGrant('changed'));
    renderEditor();

    expect(await screen.findByText('Changed: allow tools again')).toBeInTheDocument();
    const tools = () => screen.getAllByRole('button', { name: 'Tool access' });
    expect(tools()).toHaveLength(2);
    const remove = () => screen.getAllByRole('button', { name: 'Delete' });
    expect(tools().every((button) => !button.hasAttribute('disabled'))).toBe(true);
    expect(remove().every((button) => !button.hasAttribute('disabled'))).toBe(true);

    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    await waitFor(() => expect(service.updateAgentEventSubscription).toHaveBeenCalled());
    await waitFor(() =>
      expect(tools().every((button) => button.hasAttribute('disabled'))).toBe(true),
    );
    expect(remove().every((button) => button.hasAttribute('disabled'))).toBe(true);

    await act(async () => {
      finish({ ...existingSub, enabled: false, revision: 5 });
    });
    await waitFor(() =>
      expect(tools().every((button) => !button.hasAttribute('disabled'))).toBe(true),
    );
    expect(remove().every((button) => !button.hasAttribute('disabled'))).toBe(true);
  });

  it('uses the live revision for the Active switch after Tool access bumps revision', async () => {
    const user = userEvent.setup();
    let stored: Subscription = { ...existingSub, revision: 4 };
    service.getAgentEventSubscriptions.mockImplementation(async () => ({
      subscriptions: [stored],
      rules: 10,
      placeholders: true,
    }));
    service.updateAgentEventSubscription.mockImplementation(async (_id, payload) => {
      if (payload.expectedRevision !== stored.revision) {
        throw { response: { data: { error: 'subscription_conflict' } } };
      }
      stored = {
        ...stored,
        ...(payload.codeWorkspaces !== undefined && {
          codeWorkspaces: payload.codeWorkspaces ?? undefined,
        }),
        ...(payload.prompt !== undefined && { prompt: payload.prompt }),
        ...(payload.enabled !== undefined && { enabled: payload.enabled }),
        revision: stored.revision + 1,
      };
      return stored;
    });

    const queryClient = createQueryClient();
    const jotaiStore = createStore();
    function LiveHost() {
      const list = useAllEventSubscriptions(true);
      const live = list.data?.subscriptions.find((item) => item.id === 'sub-1');
      if (live == null) {
        return null;
      }
      return (
        <EventPanelEditor
          subscription={live}
          connections={[
            {
              ...githubConnection,
              shape: { ...SUBSCRIPTION_SHAPES.github, codeWorkspaces: true },
            },
          ]}
          placeholders={true}
          ruleLimit={10}
          onBack={jest.fn()}
          onDeleted={jest.fn()}
        />
      );
    }

    render(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <JotaiProvider store={jotaiStore}>
            <MemoryRouter>
              <LiveHost />
            </MemoryRouter>
          </JotaiProvider>
        </QueryClientProvider>
      </RecoilRoot>,
    );

    const activeSwitch = await screen.findByRole('switch', { name: 'Enabled' });
    expect(activeSwitch).toBeChecked();

    // Update codeWorkspaces inside the real Tool access (EventGrant) dialog -> bumps revision 4 -> 5.
    await user.click(screen.getAllByRole('button', { name: 'Tool access' })[0]);
    const wsRegion = await screen.findByRole('region', { name: 'Workspaces' });
    await user.click(within(wsRegion).getByRole('button', { name: 'Choose workspaces' }));
    await user.click(within(wsRegion).getByRole('checkbox', { name: 'ClickHouse/Agents' }));
    await user.click(within(wsRegion).getByRole('button', { name: 'Save workspaces' }));

    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        'sub-1',
        expect.objectContaining({ expectedRevision: 4 }),
      ),
    );
    await waitFor(() => expect(stored.revision).toBe(5));

    // Close Tool access, then pause via the Active switch -> must submit the live revision 5.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('switch', { name: 'Enabled' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-1', {
        enabled: false,
        expectedRevision: 5,
      }),
    );
    expect(stored.enabled).toBe(false);
    expect(stored.revision).toBe(6);

    // Editing Instructions and saving right after Tool access + Active toggle must also submit revision 6.
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Updated after tool access' },
    });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        'sub-1',
        expect.objectContaining({
          prompt: 'Updated after tool access',
          expectedRevision: 6,
        }),
      ),
    );
    expect(stored.prompt).toBe('Updated after tool access');
    expect(stored.revision).toBe(7);

    // Toggle Active back on (rev 7 -> 8), then simulate server auto-suspension at the same revision.
    await user.click(screen.getByRole('switch', { name: 'Enabled' }));
    await waitFor(() => expect(stored.revision).toBe(8));
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeChecked();

    stored = {
      ...stored,
      enabled: false,
      suspended: { reason: 'failures', failures: 3, at: '2026-12-05T12:00:00Z' },
    };
    await queryClient.invalidateQueries();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enabled' })).not.toBeChecked());
    expect(screen.getByText('com_ui_events_suspended_failures')).toBeInTheDocument();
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

    // Pick repository and event
    await user.type(screen.getByLabelText('Repositories'), 'acme/widgets');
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

    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({
          connection: 'conn-gh',
          agentId: 'agent-1',
          events: ['github.pull_request_review.submitted'],
          filters: { repositories: ['acme/widgets'] },
          prompt: 'Check every review.',
          window: { ms: 6000 },
          group: { by: 'item' },
          after: [{ kind: 'reply' }],
        }),
      ),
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

  it('renders read-only view with operable disclosures when viewer lacks write permission', () => {
    mockCanWrite = false;
    renderEditor();
    expect(screen.getAllByText('View only').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeDisabled();

    const conditionsBtn = screen.getByRole('button', { name: /Conditions/i });
    expect(conditionsBtn).toBeEnabled();
    fireEvent.click(conditionsBtn);
    expect(conditionsBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('checkbox', { name: 'Allow bots' })).toBeDisabled();

    const deliveryBtn = screen.getByRole('button', { name: /Conversation and reply/i });
    expect(deliveryBtn).toBeEnabled();
    fireEvent.click(deliveryBtn);
    expect(deliveryBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('checkbox', { name: 'Post the answer back' })).toBeDisabled();
  });

  it('fences saves on the revision the editor opened with even when live polling raises revision', async () => {
    const { rerender, onBack, onDeleted } = renderEditor({
      subscription: { ...existingSub, revision: 2 },
    });

    // Background polling delivers a newer revision edited in another tab.
    rerender(
      <EventPanelEditor
        subscription={{ ...existingSub, revision: 5 }}
        connections={[githubConnection]}
        placeholders={true}
        ruleLimit={10}
        onBack={onBack}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Concurrent draft' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        'sub-1',
        expect.objectContaining({
          prompt: 'Concurrent draft',
          expectedRevision: 2,
        }),
      ),
    );
  });

  it('waits until an inert sidebar drawer becomes interactive before focusing the editor heading', async () => {
    const queryClient = createQueryClient();
    const jotaiStore = createStore();
    const drawer = document.createElement('div');
    drawer.setAttribute('inert', '');
    document.body.appendChild(drawer);
    try {
      render(
        <RecoilRoot>
          <QueryClientProvider client={queryClient}>
            <JotaiProvider store={jotaiStore}>
              <MemoryRouter>
                <EventPanelEditor
                  subscription={existingSub}
                  connections={[githubConnection]}
                  placeholders={true}
                  ruleLimit={10}
                  onBack={jest.fn()}
                  onDeleted={jest.fn()}
                />
              </MemoryRouter>
            </JotaiProvider>
          </QueryClientProvider>
        </RecoilRoot>,
        { container: drawer },
      );

      const heading = screen.getByRole('heading', {
        name: 'A pull request review is submitted, An issue is opened on GitHub',
      });
      expect(heading).not.toHaveFocus();

      act(() => {
        drawer.removeAttribute('inert');
      });

      await waitFor(() => expect(heading).toHaveFocus());
    } finally {
      drawer.remove();
    }
  });

  it('resets the draft on Discard and adopts a newly created trigger on Save and leave', async () => {
    const first = renderEditor({ subscription: existingSub });
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Discarded event draft' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    const firstNavigate = jest.fn();
    act(() => {
      first.jotaiStore.get(leaveGuardAtom)?.(firstNavigate);
    });
    const discardDialog = await screen.findByRole('dialog');
    fireEvent.click(within(discardDialog).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(firstNavigate).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Instructions')).toHaveValue('Review this pull request.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(first.jotaiStore.get(leaveGuardAtom)).toBeNull();
    first.unmount();

    const created: Subscription = {
      ...existingSub,
      id: 'sub-created',
      events: ['github.pull_request_review.submitted'],
      prompt: 'Check every pull request',
      revision: 1,
    };
    let stored: Subscription = created;
    service.createAgentEventSubscription.mockImplementationOnce(async () => {
      service.getAgentEventSubscriptions.mockImplementation(
        async () =>
          ({
            subscriptions: [stored],
            connections: [githubConnection],
            placeholders: true,
          }) as never,
      );
      return created;
    });

    const second = renderEditor({
      subscription: undefined,
      initialProvider: 'github',
      agentId: 'agent-1',
    });
    expect(second.jotaiStore.get(leaveGuardAtom)).toBeNull();
    fireEvent.change(screen.getByLabelText('Repositories'), { target: { value: 'acme/widgets' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Start a run when' }));
    fireEvent.click(screen.getByRole('option', { name: 'A pull request review is submitted' }));
    fireEvent.change(screen.getByLabelText('Instructions'), {
      target: { value: 'Check every pull request' },
    });

    const secondNavigate = jest.fn();
    act(() => {
      second.jotaiStore.get(leaveGuardAtom)?.(secondNavigate);
    });
    const saveDialog = await screen.findByRole('dialog');
    fireEvent.click(within(saveDialog).getByRole('button', { name: 'Save and leave' }));

    await waitFor(() => {
      expect(service.createAgentEventSubscription).toHaveBeenCalledTimes(1);
      expect(secondNavigate).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(second.jotaiStore.get(leaveGuardAtom)).toBeNull();

    // Adopted trigger stays connected to live query updates for Active toggles and auto-suspension.
    service.updateAgentEventSubscription.mockImplementation(async (_id, payload) => {
      stored = {
        ...stored,
        ...(payload.enabled !== undefined && { enabled: payload.enabled }),
        revision: stored.revision + 1,
      };
      return stored;
    });

    const activeSwitch = screen.getByRole('switch', { name: 'Enabled' });
    expect(activeSwitch).toBeChecked();
    fireEvent.click(activeSwitch);
    await waitFor(() => {
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-created', {
        enabled: false,
        expectedRevision: 1,
      });
      expect(activeSwitch).not.toBeChecked();
    });

    fireEvent.click(activeSwitch);
    await waitFor(() => {
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-created', {
        enabled: true,
        expectedRevision: 2,
      });
      expect(activeSwitch).toBeChecked();
    });

    // An adopted trigger that later disappears from a successful refetch is treated as removed.
    service.getAgentEventSubscriptions.mockImplementation(
      async () =>
        ({ subscriptions: [], connections: [githubConnection], placeholders: true }) as never,
    );
    await act(async () => {
      await second.queryClient.invalidateQueries();
    });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enabled' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    second.unmount();

    // Selecting a connection or agent on a new subscription marks the draft dirty.
    const secondConnection: ConnectionChoice = {
      ...githubConnection,
      id: 'conn-gh-2',
      account: 'beta-org',
    };
    const third = renderEditor({
      subscription: undefined,
      connections: [githubConnection, secondConnection],
    });
    expect(third.jotaiStore.get(leaveGuardAtom)).toBeNull();
    fireEvent.click(screen.getByRole('combobox', { name: 'Connection' }));
    fireEvent.click(screen.getByRole('option', { name: 'GitHub · acme-org' }));
    expect(third.jotaiStore.get(leaveGuardAtom)).not.toBeNull();
  });
});
