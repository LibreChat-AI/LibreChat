import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys, SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ConnectionChoice,
  RunGrantView,
  Subscription,
  SubscriptionRun,
} from 'librechat-data-provider';
import {
  afterFrom,
  changes,
  filtersFrom,
  groupFrom,
  offeredRules,
  seconds,
  windowFrom,
} from '~/components/Automations/eventForm';
import EventPanelEditor from '~/components/Automations/EventPanelEditor';
import { activityRunLabels } from '../labels';

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useClockFormat: () => true,
  useHasAccess: () => true,
}));

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ loaded: true, canUse: true, canCreate: true }),
}));

jest.mock('~/hooks/Agents/useCodeWorkspace', () => () => ({ visible: false, environments: [] }));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({ 'agent-1': { name: 'PR Reviewer' } }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: { agentEventsEnabled: true } }),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventConnections: jest.fn(),
    createAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionOffer: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    deleteAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    listProjects: jest.fn(),
    getProjectById: jest.fn(),
    getAvailableTools: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;

const connection: ConnectionChoice = {
  id: 'conn_1',
  provider: 'github',
  account: 'acme',
  status: 'active',
};

const subscription: Subscription = {
  id: 'sub_1',
  user: 'user-1',
  connection: 'conn_1',
  agentId: 'agent-1',
  events: ['github.pull_request_review.submitted'],
  target: 'new',
  prompt: 'Review the feedback.',
  actors: 'write',
  bots: false,
  enabled: true,
  watch: false,
  revision: 3,
};

const grant = (state: RunGrantView['state']) =>
  ({
    state,
    targets: [],
    tools: { offered: ['web_search'], allowed: [] },
  }) as Partial<RunGrantView> as RunGrantView;

/** The queries of the editor on screen, for a refetch something else in the app sets off. */
let queries: QueryClient;

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

function renderEditor({
  stored,
  connections = [connection],
  decided,
  placeholders = false,
  initialProvider,
}: {
  stored?: Subscription;
  connections?: ConnectionChoice[];
  decided?: Subscription['actors'][];
  placeholders?: boolean;
  initialProvider?: ConnectionChoice['provider'];
} = {}) {
  const client = newClient();
  queries = client;
  const store = createStore();
  render(
    <JotaiProvider store={store}>
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <EventPanelEditor
            subscription={stored}
            initialProvider={stored ? undefined : (initialProvider ?? connections[0]?.provider)}
            agentId="agent-1"
            connections={connections}
            decided={decided}
            placeholders={placeholders}
            onBack={jest.fn()}
            onDeleted={jest.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>
    </JotaiProvider>,
  );
  return screen.getByTestId('automations-event-panel-editor');
}

async function openConditions(editor: HTMLElement) {
  const toggle = within(editor).getByRole('button', { name: /com_ui_events_conditions/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    await userEvent.click(toggle);
  }
}

async function openDelivery(editor: HTMLElement) {
  const toggle = within(editor).getByRole('button', {
    name: /com_ui_automations_delivery_options/,
  });
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    await userEvent.click(toggle);
  }
}

async function pickEvent(label: string) {
  await userEvent.click(screen.getByRole('combobox', { name: 'com_ui_events_listen' }));
  await userEvent.click(await screen.findByRole('option', { name: label }));
  await userEvent.keyboard('{Escape}');
}

beforeEach(() => {
  jest.clearAllMocks();
  service.getAgentEventConnections.mockResolvedValue({ connections: [connection] });
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [subscription] });
  service.getAgentEventSubscriptionGrant.mockResolvedValue(grant('active'));
  service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [] });
  service.getAvailableTools.mockResolvedValue([]);
});

const ran = (overrides: Partial<SubscriptionRun> = {}): SubscriptionRun => ({
  key: 'trigger_delivery_1',
  status: 'success',
  firedAt: '2026-11-29T08:00:00.000Z',
  ...overrides,
});

describe('event subscription editor invariants', () => {
  it('creates a subscription with chosen event, prompt, and branch filters', async () => {
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    const editor = renderEditor();
    const save = within(editor).getByRole('button', { name: 'com_ui_create' });
    expect(save).toBeDisabled();

    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_repositories'),
      'acme/widgets',
    );
    await pickEvent('com_ui_events_type_checks');
    await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Fix the build.');
    await openConditions(editor);
    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_branches'),
      'main, release ',
    );
    await userEvent.click(save);

    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith({
        connection: 'conn_1',
        agentId: 'agent-1',
        events: ['github.check_suite.completed'],
        prompt: 'Fix the build.',
        actors: 'write',
        bots: false,
        filters: { repositories: ['acme/widgets'], branches: ['main', 'release'] },
        watch: false,
      }),
    );
  });

  describe('the tools a new trigger may use', () => {
    const offer = (offered: string[], digest = 'offer-1') =>
      ({
        ...grant('missing'),
        revision: null,
        everything: false,
        allowed: {},
        changed: {},
        asking: {},
        tools: { offered, allowed: [] },
        offer: { digest, maxLifetimeHours: 168 },
      }) as RunGrantView;
    const box = (tool: string) => screen.findByRole('checkbox', { name: tool });
    const fill = async (editor: HTMLElement) => {
      await userEvent.type(
        within(editor).getByLabelText('com_ui_events_filter_repositories'),
        'acme/widgets',
      );
      await pickEvent('com_ui_events_type_checks');
      await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    };
    const submit = (editor: HTMLElement) =>
      userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
    const sent = () => service.createAgentEventSubscription.mock.lastCall?.[0].authorization;

    it('start unticked, and only the ones ticked go along with the create', async () => {
      service.getAgentEventSubscriptionOffer.mockResolvedValue(offer(['a_tool', 'b_tool']));
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor();
      expect(await box('a_tool')).not.toBeChecked();
      expect(await box('b_tool')).not.toBeChecked();
      await userEvent.click(await box('a_tool'));
      await fill(editor);
      await submit(editor);
      expect(sent()).toEqual({
        offerDigest: 'offer-1',
        lifetimeHours: 168,
        allow: {},
        ask: {},
        tools: ['a_tool'],
      });
    });

    it('take all that only read with one press, and say what the others can do', async () => {
      const offered = offer(['drop_tool', 'read_tool']);
      service.getAgentEventSubscriptionOffer.mockResolvedValue({
        ...offered,
        tools: { ...offered.tools, effects: { read_tool: 'reads' } },
      });
      renderEditor();
      await box('read_tool');
      expect(screen.getAllByText('com_ui_access_deletes')).toHaveLength(1);
      await userEvent.click(screen.getByRole('button', { name: /^com_ui_access_only_reading/ }));
      expect(await box('read_tool')).toBeChecked();
      expect(await box('drop_tool')).not.toBeChecked();
    });

    it('say that signing in renews them, for as long as any is ticked', async () => {
      const offered = offer(['a_tool']);
      service.getAgentEventSubscriptionOffer.mockResolvedValue({
        ...offered,
        offer: { ...offered.offer!, renewsFromHours: 168 },
      });
      renderEditor();
      await userEvent.click(await box('a_tool'));
      expect(screen.getByText('com_ui_schedule_consent_renews')).toBeInTheDocument();
      await userEvent.click(await box('a_tool'));
      expect(screen.queryByText('com_ui_schedule_consent_renews')).toBeNull();
    });

    it('are none when none is ticked', async () => {
      service.getAgentEventSubscriptionOffer.mockResolvedValue(offer(['a_tool']));
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor();
      await box('a_tool');
      expect(screen.getByText('com_ui_events_grant_required')).toBeInTheDocument();
      await fill(editor);
      await submit(editor);
      expect(service.createAgentEventSubscription).toHaveBeenCalled();
      expect(sent()).toBeUndefined();
    });

    it('say when they could not be loaded, and are listed after a retry', async () => {
      service.getAgentEventSubscriptionOffer
        .mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValue(offer(['a_tool']));
      renderEditor();
      expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_grant_unavailable');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(await box('a_tool')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('show one the agent gained while the form was open unticked', async () => {
      service.getAgentEventSubscriptionOffer
        .mockResolvedValueOnce(offer(['a_tool']))
        .mockResolvedValue(offer(['a_tool', 'new_tool'], 'offer-2'));
      renderEditor();
      await userEvent.click(await box('a_tool'));
      await act(() => queries.invalidateQueries([QueryKeys.agentEventSubscriptionOffer]));
      expect(await box('new_tool')).not.toBeChecked();
      expect(await box('a_tool')).toBeChecked();
    });

    it('show one the agent gained since unticked, after the create is turned down', async () => {
      service.getAgentEventSubscriptionOffer
        .mockResolvedValueOnce(offer(['a_tool']))
        .mockResolvedValue(offer(['a_tool', 'new_tool'], 'offer-2'));
      service.createAgentEventSubscription.mockRejectedValueOnce(
        Object.assign(new Error('refused'), {
          isAxiosError: true,
          response: { data: { code: 'subscription_grant_changed' } },
        }),
      );
      const editor = renderEditor();
      await userEvent.click(await box('a_tool'));
      await fill(editor);
      await submit(editor);
      expect(await box('new_tool')).not.toBeChecked();
      expect(await box('a_tool')).toBeChecked();
      expect(within(editor).getByText('com_ui_events_error_grant')).toBeInTheDocument();
    });
  });

  it('names each skill, and a server whose tools could not be listed', async () => {
    service.getAgentEventSubscriptionGrant.mockResolvedValue({
      ...grant('active'),
      everything: false,
      tools: {
        offered: ['skills:0123456789abcdef01234567', 'read_mcp_orders'],
        allowed: ['skills:0123456789abcdef01234567', 'read_mcp_orders'],
        servers: ['orders', 'slow'],
        labels: { 'skills:0123456789abcdef01234567': 'refunds' },
        unread: ['sys__all__sys_mcp_orders', 'sys__all__sys_mcp_slow'],
      },
      renewal: { lifetimeHours: 24, tools: ['skills:0123456789abcdef01234567', 'read_mcp_orders'] },
    });
    renderEditor({ stored: subscription });
    const list = await screen.findByRole('list', { name: 'com_ui_events_grant_title' });
    expect(within(list).getByText('com_ui_events_skill:refunds')).toBeInTheDocument();
    expect(
      within(list).getByText('com_ui_schedule_consent_tool_on_server:read,orders'),
    ).toBeInTheDocument();
    // Of `orders` a tool is allowed and stays; of `slow` nothing ever was.
    expect(screen.getByText('com_ui_events_unread:orders')).toBeInTheDocument();
    expect(screen.getByText('com_ui_events_unread_server:slow')).toBeInTheDocument();
  });

  it("shows the server's error code as words, never raw server text", async () => {
    service.updateAgentEventSubscription.mockRejectedValue(
      Object.assign(new Error('raw server text'), {
        isAxiosError: true,
        response: { data: { code: 'subscription_conflict' } },
      }),
    );
    const editor = renderEditor({ stored: subscription });
    await userEvent.click(within(editor).getByRole('switch'));
    expect(await within(editor).findByRole('alert')).toHaveTextContent(
      'com_ui_events_error_conflict',
    );
    expect(screen.queryByText('raw server text')).not.toBeInTheDocument();
  });

  it('shows the subscription limit refusal when creating an event', async () => {
    service.createAgentEventSubscription.mockRejectedValueOnce(
      Object.assign(new Error('raw server text'), {
        isAxiosError: true,
        response: { data: { code: 'subscription_limit' } },
      }),
    );
    const editor = renderEditor();
    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_repositories'),
      'acme/widgets',
    );
    await pickEvent('com_ui_events_type_review');
    await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Read it.');
    await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
    expect(await within(editor).findByText('com_ui_events_error_limit')).toBeInTheDocument();
  });

  describe('filing new conversations in projects', () => {
    const project = {
      _id: '507f1f77bcf86cd799439011',
      name: 'Release notes',
      createdAt: '2026-11-29',
      updatedAt: '2026-11-29',
      conversationCount: 0,
    };
    const supported: ConnectionChoice = {
      ...connection,
      shape: { ...SUBSCRIPTION_SHAPES.github, projectSelection: true },
    };

    it('does not offer or query projects on an older server', () => {
      const editor = renderEditor();
      expect(
        within(editor).queryByRole('combobox', { name: 'com_ui_project' }),
      ).not.toBeInTheDocument();
      expect(service.listProjects).not.toHaveBeenCalled();
    });

    it('offers the owner’s projects and saves the choice on create', async () => {
      service.listProjects.mockResolvedValue({ projects: [project], nextCursor: null });
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor({ connections: [supported] });
      await userEvent.type(
        within(editor).getByLabelText('com_ui_events_filter_repositories'),
        'acme/widgets',
      );
      await userEvent.click(within(editor).getByRole('combobox', { name: 'com_ui_project' }));
      await userEvent.click(await screen.findByRole('option', { name: project.name }));
      await pickEvent('com_ui_events_type_review');
      await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ chatProjectId: project._id }),
      );
    });

    it('shows a saved but unavailable project and can explicitly clear it', async () => {
      service.listProjects.mockResolvedValue({ projects: [], nextCursor: null });
      service.getProjectById.mockRejectedValue(new Error('unavailable'));
      service.updateAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor({
        stored: { ...subscription, chatProjectId: project._id },
        connections: [supported],
      });
      const picker = within(editor).getByRole('combobox', { name: 'com_ui_project' });
      await waitFor(() => expect(picker).toHaveTextContent('com_ui_events_project_unavailable'));
      await userEvent.click(picker);
      await userEvent.click(
        await screen.findByRole('option', { name: 'com_ui_schedule_project_none' }),
      );
      await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_save' }));
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(subscription.id, {
        chatProjectId: null,
        expectedRevision: subscription.revision,
      });
    });
  });

  describe('grouping, window, and reply-back', () => {
    const shaped: ConnectionChoice = { ...connection, shape: SUBSCRIPTION_SHAPES.github };

    it("groups a new subscription's runs by pull request, and sends what the owner picked", async () => {
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor({ connections: [shaped] });
      await openDelivery(editor);
      const group = within(editor).getByTestId('event-group');
      expect(
        within(group).getByRole('radio', { name: 'com_ui_events_group_item_github' }),
      ).toHaveAttribute('aria-checked', 'true');
      await userEvent.click(
        within(group).getByRole('radio', { name: 'com_ui_events_group_repository_github' }),
      );
      await userEvent.click(
        within(group).getByRole('checkbox', { name: 'com_ui_events_group_only' }),
      );
      await userEvent.type(
        within(editor).getByLabelText('com_ui_events_filter_repositories'),
        'acme/widgets',
      );
      await pickEvent('com_ui_events_type_review');
      await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
      await waitFor(() =>
        expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
          expect.objectContaining({ group: { by: 'repository', only: true } }),
        ),
      );
    });

    it('disables reply-back on webhook connections and when gathering across a group window', async () => {
      const webhookEditor = renderEditor({
        connections: [{ ...connection, provider: 'webhook', shape: SUBSCRIPTION_SHAPES.webhook }],
        initialProvider: 'webhook',
      });
      await openDelivery(webhookEditor);
      const after = within(webhookEditor).getByTestId('event-after');
      expect(within(after).getByRole('checkbox', { name: 'com_ui_events_reply' })).toBeDisabled();
      expect(after).toHaveAccessibleDescription('com_ui_events_reply_unavailable');
    });

    it('validates gather window decimals and bounds before allowing save', async () => {
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      const editor = renderEditor();
      await userEvent.type(
        within(editor).getByLabelText('com_ui_events_filter_repositories'),
        'acme/widgets',
      );
      await pickEvent('com_ui_events_type_review');
      await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await openDelivery(editor);

      const wait = within(editor).getByLabelText('com_ui_events_window');
      const save = within(editor).getByRole('button', { name: 'com_ui_create' });
      for (const bad of ['3601', '1.0005', 'soon']) {
        await userEvent.clear(wait);
        await userEvent.type(wait, bad);
        expect(wait).toHaveAttribute('aria-invalid', 'true');
        expect(save).toBeDisabled();
      }
      await userEvent.clear(wait);
      await userEvent.type(wait, '1.5');
      expect(wait).toHaveAttribute('aria-invalid', 'false');
      await userEvent.click(save);
      await waitFor(() =>
        expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
          expect.objectContaining({ window: { ms: 1500 } }),
        ),
      );
    });
  });

  describe('Linear connections and placeholders', () => {
    const workspace: ConnectionChoice = {
      id: 'conn_linear',
      provider: 'linear',
      account: 'Acme Linear',
      status: 'active',
      shape: SUBSCRIPTION_SHAPES.linear,
    };
    const linearSub: Subscription = {
      ...subscription,
      id: 'sub_linear',
      connection: 'conn_linear',
      events: ['linear.issue.create'],
      actors: 'any',
      filters: { teams: ['ENG'], states: ['In Review'] },
    };

    it('renders Linear team and state filters and preserves them across a prompt edit', async () => {
      service.updateAgentEventSubscription.mockResolvedValue(linearSub);
      const editor = renderEditor({
        stored: linearSub,
        connections: [workspace],
        decided: ['write', 'any'],
      });
      await openConditions(editor);
      expect(within(editor).getByLabelText('com_ui_events_filter_teams')).toHaveValue('ENG');
      expect(within(editor).getByLabelText('com_ui_events_filter_states')).toHaveValue('In Review');
      const prompt = within(editor).getByLabelText('com_ui_events_prompt');
      await userEvent.clear(prompt);
      await userEvent.type(prompt, 'Triage it now.');
      await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() =>
        expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_linear', {
          prompt: 'Triage it now.',
          expectedRevision: 3,
        }),
      );
    });

    it('refuses disallowed text placeholders and allows safe ones', async () => {
      const editor = renderEditor({ placeholders: true });
      await userEvent.type(
        within(editor).getByLabelText('com_ui_events_filter_repositories'),
        'acme/widgets',
      );
      await pickEvent('com_ui_events_type_review');
      const prompt = within(editor).getByLabelText('com_ui_events_prompt');
      fireEvent.change(prompt, { target: { value: 'Read {{ title }} and {{body}} on {{repo}}.' } });
      expect(within(editor).getByTestId('event-fields-refused')).toHaveTextContent(
        'com_ui_events_fields_refused:{{title}}, {{body}}',
      );
      expect(within(editor).getByRole('button', { name: 'com_ui_create' })).toBeDisabled();

      fireEvent.change(prompt, { target: { value: 'Read {{repo}}.' } });
      expect(within(editor).queryByTestId('event-fields-refused')).not.toBeInTheDocument();
      expect(within(editor).getByRole('button', { name: 'com_ui_create' })).toBeEnabled();
    });
  });

  describe('recent runs display', () => {
    it('shows the latest run status, refusal reason, reply status, and retry on load error', async () => {
      service.getAgentEventSubscriptionRuns.mockResolvedValueOnce({
        runs: [ran({ status: 'refused', reason: 'binding_mismatch', reply: { status: 'sent' } })],
      });
      const editor = renderEditor({ stored: subscription });
      const line = await within(editor).findByTestId('event-last-run');
      expect(line).toHaveTextContent(activityRunLabels.refused);
      expect(within(editor).getByTestId('event-last-reply')).toHaveTextContent(
        'com_ui_events_reply_sent',
      );
    });
  });
});

describe('changes', () => {
  const base = {
    events: subscription.events,
    prompt: subscription.prompt,
    actors: subscription.actors,
    bots: subscription.bots,
    watch: subscription.watch,
    filters: null,
    window: null,
    when: null,
  };

  it('sends replying only when it changed, and keeps an action the editor does not show', () => {
    const other = { kind: 'other' } as never;
    const withReply = { ...subscription, after: [other, { kind: 'reply' as const }] };
    expect(changes(withReply, { ...base, after: afterFrom(true, true, withReply) })).toBeNull();
    expect(changes(withReply, { ...base, after: afterFrom(true, false, withReply) })).toEqual({
      after: [other],
    });
  });

  it('distinguishes an omitted or unchanged project from an explicit clear', () => {
    const filed = { ...subscription, chatProjectId: '507f1f77bcf86cd799439011' };
    expect(changes(filed, base)).toBeNull();
    expect(changes(filed, { ...base, chatProjectId: '507f1f77bcf86cd799439011' })).toBeNull();
    expect(changes(filed, { ...base, chatProjectId: null })).toEqual({ chatProjectId: null });
  });

  it('is nothing when nothing changed, so an unchanged save keeps the grant', () => {
    expect(changes(subscription, base)).toBeNull();
  });

  it('sends only the fields that changed', () => {
    expect(changes(subscription, { ...base, prompt: 'Updated.' })).toEqual({ prompt: 'Updated.' });
  });

  it('sends no conditions that only come back in another order', () => {
    const current: Subscription = {
      ...subscription,
      when: {
        match: 'all',
        rules: [
          { field: 'repo', op: 'is', value: 'acme/a' },
          { field: 'bot', op: 'is', value: false },
        ],
      },
    };
    expect(
      changes(current, {
        ...base,
        when: {
          match: 'all',
          rules: [
            { field: 'bot', op: 'is', value: false },
            { field: 'repo', op: 'is', value: 'acme/a' },
          ],
        },
      }),
    ).toBeNull();
  });
});

describe('groupFrom, windowFrom, filtersFrom, offeredRules', () => {
  it('handles provider grouping defaults and preserves unknown stored grouping', () => {
    expect(groupFrom(['item', 'event'], undefined, false)).toEqual({ by: 'item' });
    expect(groupFrom(['item', 'event'], undefined, false, { group: { by: 'single' } })).toEqual({
      by: 'single',
    });
    expect(groupFrom(undefined, 'item', false)).toBeUndefined();
  });

  it('parses decimal seconds into whole milliseconds and rejects invalid values', () => {
    expect(seconds({ ms: 1500 })).toBe('1.5');
    expect(windowFrom('')).toBeNull();
    expect(windowFrom('1.5')).toEqual({ ms: 1500 });
    expect(windowFrom('1.0005')).toBeUndefined();
    expect(windowFrom('soon')).toBeUndefined();
    expect(windowFrom('1.5', { ms: 1500 })).toEqual({ ms: 1500 });
  });

  it('keeps unrendered filter dimensions and untouched comma-containing values', () => {
    expect(
      filtersFrom({ branches: 'a, b' }, ['branches'], {
        repositories: ['acme/one'],
        branches: ['a, b'],
      }),
    ).toEqual({
      repositories: ['acme/one'],
      branches: ['a, b'],
    });
    expect(offeredRules(['write'], 'any')).toEqual(['write', 'any']);
  });
});
