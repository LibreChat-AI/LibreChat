import React from 'react';
import { getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService, SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { QueryClient, focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import type {
  ConnectionChoice,
  SubscriptionRun,
  Subscription,
  RunGrantView,
} from 'librechat-data-provider';
import {
  seconds,
  changes,
  afterFrom,
  groupFrom,
  windowFrom,
  filtersFrom,
  offeredRules,
} from '../EventDialog';
import Automations from '../../Automations';
import { eventsFocusAtom } from '../focus';
import { runLabels } from '../labels';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useClockFormat: () => true,
  useHasAccess: () => true,
}));
jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ loaded: true, canUse: true, canCreate: true }),
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: {} }),
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventConnections: jest.fn(),
    createAgentEventSubscription: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    deleteAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    getAgentEventSetupAccess: jest.fn(),
    getAgentEventSetupConnections: jest.fn(),
    getAgentEventDeadLetters: jest.fn(),
    listProjects: jest.fn(),
    getProjectById: jest.fn(),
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

const grant = (state: RunGrantView['state']) => ({ state }) as RunGrantView;

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

async function addEvent(provider = 'github') {
  await userEvent.click(await screen.findByTestId('automations-new'));
  await userEvent.click(
    await screen.findByRole('menuitem', { name: `com_ui_events_provider_${provider}` }),
  );
}

function renderEvents(
  agentId = 'agent-1',
  canCreate = true,
  onAgentSave = jest.fn(),
  client = newClient(),
) {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        {/* The builder's own form is around the section, as in the agent panel. */}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onAgentSave();
          }}
        >
          <Automations
            agentId={agentId || undefined}
            canEvents
            canCreateEvents={canCreate}
            canSchedules={false}
          />
        </form>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  service.getAgentEventConnections.mockResolvedValue({ connections: [connection] });
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [subscription] });
  service.getAgentEventSubscriptionGrant.mockResolvedValue(grant('active'));
  service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [] });
  service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
  service.getAgentEventDeadLetters.mockResolvedValue({
    letters: [],
    total: 0,
    limit: 10,
    offset: 0,
  });
  service.getAgentEventSetupConnections.mockResolvedValue({
    connections: [],
    ingress: 'https://chat.example.com/api/agents/events/in/github',
    configured: true,
  });
});

const ran = (overrides: Partial<SubscriptionRun> = {}): SubscriptionRun => ({
  key: 'trigger_delivery_1',
  status: 'success',
  firedAt: '2026-11-29T08:00:00.000Z',
  ...overrides,
});

describe('Events opened from a turn an event started', () => {
  const store = getDefaultStore();
  const scroll = jest.fn();
  beforeAll(() => {
    Element.prototype.scrollIntoView = scroll;
  });
  afterEach(() => store.set(eventsFocusAtom, null));

  it('brings the subscription into view and focus once listed, and clears the request', async () => {
    store.set(eventsFocusAtom, { agentId: 'agent-1', subscription: 'sub_1' });
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(screen.getByRole('region', { name: 'com_ui_automations' })).toContainElement(card);
    await waitFor(() => expect(card).toHaveFocus());
    expect(scroll).toHaveBeenCalled();
    expect(scroll.mock.contexts.at(-1)).toBe(card);
    expect(store.get(eventsFocusAtom)).toBeNull();
  });

  it('brings the section into view when the subscription is no longer listed', async () => {
    store.set(eventsFocusAtom, { agentId: 'agent-1', subscription: 'sub_gone' });
    renderEvents();
    const section = await screen.findByRole('region', { name: 'com_ui_automations' });
    await waitFor(() => expect(section).toHaveFocus());
    expect(store.get(eventsFocusAtom)).toBeNull();
  });

  it('waits for a drawer that is still opening to take input before spending the request', async () => {
    store.set(eventsFocusAtom, { agentId: 'agent-1', subscription: 'sub_1' });
    const drawer = document.createElement('div');
    drawer.setAttribute('inert', '');
    document.body.appendChild(drawer);
    render(
      <MemoryRouter>
        <QueryClientProvider client={newClient()}>
          <Automations agentId="agent-1" canEvents canCreateEvents canSchedules={false} />
        </QueryClientProvider>
      </MemoryRouter>,
      { container: drawer },
    );
    const card = await screen.findByTestId('event-card');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(card).not.toHaveFocus();
    expect(store.get(eventsFocusAtom)).toEqual({ agentId: 'agent-1', subscription: 'sub_1' });
    drawer.removeAttribute('inert');
    await waitFor(() => expect(card).toHaveFocus());
    expect(store.get(eventsFocusAtom)).toBeNull();
    drawer.remove();
  });

  it("leaves a request for another agent's subscription alone", async () => {
    store.set(eventsFocusAtom, { agentId: 'agent-2', subscription: 'sub_9' });
    renderEvents();
    await screen.findByTestId('event-card');
    expect(store.get(eventsFocusAtom)).toEqual({ agentId: 'agent-2', subscription: 'sub_9' });
  });
});

describe('the subscription as its pipeline', () => {
  it('draws one chip per step, in the order an event goes through them', async () => {
    renderEvents();
    const row = await screen.findByTestId('event-pipeline');
    const steps = [...row.querySelectorAll('[data-step]')].map((chip) =>
      chip.getAttribute('data-step'),
    );
    expect(steps).toEqual(['source', 'conditions', 'input', 'conversation', 'tools']);
    expect(row.querySelector('[data-step="source"]')).toHaveTextContent(
      'com_ui_events_connection_label:com_ui_events_provider_github,acme · com_ui_events_step_events:1',
    );
    expect(row.querySelector('[data-step="input"]')).toHaveTextContent(
      'com_ui_events_step_input_plain',
    );
  });

  it('counts the fields the instructions place, and warns on a step that needs the owner', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, prompt: 'Look at {{repo}}#{{number}} by {{repo}}.' }],
    });
    service.getAgentEventSubscriptionGrant.mockResolvedValue(grant('missing'));
    renderEvents();
    const row = await screen.findByTestId('event-pipeline');
    expect(row.querySelector('[data-step="input"]')).toHaveTextContent(
      'com_ui_events_step_fields:2',
    );
    await waitFor(() =>
      expect(row.querySelector('[data-step="tools"]')).toHaveAttribute('data-warning', 'true'),
    );
    expect(row.querySelector('[data-step="tools"]')).toHaveTextContent('com_ui_events_needs_grant');
  });

  it("opens the dialog on a step's section when its chip is chosen", async () => {
    renderEvents();
    const row = await screen.findByTestId('event-pipeline');
    await userEvent.click(row.querySelector('[data-step="conditions"]') as HTMLElement);
    const title = await screen.findByRole('heading', { name: 'com_ui_events_step_conditions' });
    await waitFor(() => expect(title).toHaveFocus());
    expect(screen.getByRole('navigation', { name: 'com_ui_events_steps' })).toBeInTheDocument();
  });

  it('hands focus back to the chip a dialog was opened from', async () => {
    renderEvents();
    const row = await screen.findByTestId('event-pipeline');
    const chip = row.querySelector('[data-step="conditions"]') as HTMLElement;
    await userEvent.click(chip);
    await screen.findByRole('heading', { name: 'com_ui_events_step_conditions' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(chip).toHaveFocus());
  });

  it('draws the chips read only for a viewer who cannot change the subscription', async () => {
    renderEvents('agent-1', false);
    const row = await screen.findByTestId('event-pipeline');
    expect(row.querySelector('button[data-step]')).toBeNull();
    expect(row.querySelectorAll('[data-step]')).toHaveLength(5);
  });
});

describe('Events', () => {
  it('asks for the agent to be saved first, and reads nothing until it is', () => {
    renderEvents('');
    expect(screen.getByText('com_ui_automations_save_first')).toBeInTheDocument();
    expect(service.getAgentEventSubscriptions).not.toHaveBeenCalled();
    expect(service.getAgentEventConnections).not.toHaveBeenCalled();
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
  });

  it('shows that it is loading', () => {
    service.getAgentEventSubscriptions.mockReturnValue(new Promise(() => undefined));
    renderEvents();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_loading');
  });

  it('tells an owner with no connection what an operator has to do, with no add button', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [] });
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    renderEvents();
    expect(await screen.findByText('com_ui_events_no_connection')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_events_empty')).not.toBeInTheDocument();
  });

  it('offers nothing to set up to someone with no events grant', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [] });
    renderEvents();
    expect(await screen.findByText('com_ui_events_no_connection')).toBeInTheDocument();
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'com_ui_events_connections_manage' })).toBeNull();
    expect(service.getAgentEventSetupConnections).not.toHaveBeenCalled();
  });

  it('shows no way into the connections beside a subscription to someone with no events grant', async () => {
    renderEvents();
    expect(await screen.findByTestId('event-card')).toBeInTheDocument();
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'com_ui_events_connections_manage' })).toBeNull();
  });

  it('offers someone who may manage events a way to connect when nothing is connected', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [] });
    service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: true });
    const onAgentSave = jest.fn();
    renderEvents('agent-1', true, onAgentSave);

    expect(await screen.findByText('com_ui_events_no_connection_manage')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_events_no_connection')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_connections_manage' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('com_ui_events_connections')).toBeInTheDocument();
    expect(
      await within(dialog).findByRole('button', { name: 'com_ui_events_connect_github' }),
    ).toBeEnabled();
    // Opening the dialog is not a save of the agent around the panel.
    expect(onAgentSave).not.toHaveBeenCalled();
  });

  it('lets someone who may only read events open the connections, beside their subscriptions', async () => {
    service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: false });
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections: [
        {
          id: 'conn_1',
          provider: 'github',
          installation: '4400',
          account: { id: 'acct', name: 'acme' },
          status: 'active',
          createdBy: 'user-9',
        },
      ],
      ingress: 'https://chat.example.com/api/agents/events/in/github',
      configured: true,
    });
    renderEvents();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connections_manage' }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('event-connection')).toHaveTextContent('acme');
    expect(
      within(dialog).queryByRole('button', { name: 'com_ui_events_connect_github' }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    ).toBeNull();
  });

  it('says when the agent has no subscription yet', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    renderEvents();
    expect(await screen.findByText('com_ui_events_empty')).toBeInTheDocument();
    expect(screen.getByTestId('automations-new')).toBeEnabled();
  });

  it('shows a failed read with a retry that reads again', async () => {
    service.getAgentEventSubscriptions.mockRejectedValueOnce(new Error('down'));
    renderEvents();
    expect(await screen.findByText('com_ui_events_list_error')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByTestId('event-card')).toBeInTheDocument();
    expect(service.getAgentEventSubscriptions).toHaveBeenCalledTimes(2);
  });

  it('lists a subscription by its events and connection', async () => {
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(within(card).getByText('com_ui_events_type_review')).toBeInTheDocument();
    // The connection is named with its provider, so a GitHub account and a webhook source of
    // the same name are told apart.
    expect(
      within(card).getByText('com_ui_events_connection_label:com_ui_events_provider_github,acme'),
    ).toBeInTheDocument();
    expect(within(card).queryByText('com_ui_events_needs_regrant')).not.toBeInTheDocument();
  });

  it.each([
    ['missing', 'com_ui_events_needs_grant'],
    ['changed', 'com_ui_events_needs_regrant'],
    ['expired', 'com_ui_events_grant_expired'],
  ] as const)('marks a %s grant on the card', async (state, label) => {
    service.getAgentEventSubscriptionGrant.mockResolvedValue(grant(state));
    renderEvents();
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it('says why the server turned a subscription off, and nothing for one it did not', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [
        {
          ...subscription,
          enabled: false,
          suspended: { reason: 'failures', at: '2026-11-24T10:00:00.000Z', failures: 5 },
        },
      ],
    });
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(within(card).getByText('com_ui_events_suspended_failures:5')).toBeInTheDocument();
  });

  it('turns a subscription off from its switch, fenced on the revision it shows', async () => {
    service.updateAgentEventSubscription.mockResolvedValue({ ...subscription, enabled: false });
    renderEvents();
    const toggle = await screen.findByRole('switch', {
      name: 'com_ui_events_enabled: com_ui_events_type_review',
    });
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        enabled: false,
        expectedRevision: 3,
      }),
    );
  });

  it("shows the server's code as words, never its text", async () => {
    service.updateAgentEventSubscription.mockRejectedValue(
      Object.assign(new Error('raw server text'), {
        isAxiosError: true,
        response: { data: { code: 'subscription_conflict' } },
      }),
    );
    renderEvents();
    await userEvent.click(await screen.findByRole('switch'));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_error_conflict');
    expect(screen.queryByText('raw server text')).not.toBeInTheDocument();
  });

  it('offers no write to a role that may only use subscriptions', async () => {
    renderEvents('agent-1', false);
    const card = await screen.findByTestId('event-card');
    expect(screen.queryByTestId('automations-new')).not.toBeInTheDocument();
    expect(within(card).getByRole('switch')).toBeDisabled();
    await userEvent.click(within(card).getByRole('button', { name: /com_ui_events_options/ }));
    expect(await screen.findByRole('menuitem', { name: 'com_ui_delete' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'com_ui_edit' })).not.toBeInTheDocument();
  });

  it('creates a subscription from the dialog with what the owner chose', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    const onAgentSave = jest.fn();
    renderEvents('agent-1', true, onAgentSave);
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'com_ui_save' });
    expect(save).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_checks' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Fix the build.');
    await userEvent.type(
      within(dialog).getByLabelText('com_ui_events_filter_branches'),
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
        filters: { branches: ['main', 'release'] },
        watch: false,
      }),
    );
    expect(
      service.getAgentEventSubscriptions.mock.calls.every(([agent]) => agent === 'agent-1'),
    ).toBe(true);
    // Saving the subscription is not saving the agent around it.
    expect(onAgentSave).not.toHaveBeenCalled();
    // This server says nothing about grouping, so nothing about it is shown or sent.
    expect(within(dialog).queryByTestId('event-group')).not.toBeInTheDocument();
  });

  it('keeps a failed creation draft open when the subscription list also fails to refresh', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    service.createAgentEventSubscription
      .mockImplementationOnce(async () => {
        service.getAgentEventSubscriptions.mockRejectedValue(
          new Error('Subscription list unavailable'),
        );
        throw new Error('Save unavailable');
      })
      .mockResolvedValueOnce(subscription);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog', { name: 'com_ui_events_add' });
    const prompt = within(dialog).getByLabelText('com_ui_events_prompt');
    const branches = within(dialog).getByLabelText('com_ui_events_filter_branches');
    const save = within(dialog).getByRole('button', { name: 'com_ui_save' });
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_checks' }),
    );
    await userEvent.type(prompt, 'Fix the build.');
    await userEvent.type(branches, 'dev');
    await userEvent.click(save);

    await screen.findByText('com_ui_events_list_error');
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('com_ui_events_error');
    expect(prompt).toHaveValue('Fix the build.');
    expect(branches).toHaveValue('dev');
    await userEvent.click(save);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(service.createAgentEventSubscription).toHaveBeenCalledTimes(2);
    expect(service.createAgentEventSubscription.mock.calls[1]).toEqual(
      service.createAgentEventSubscription.mock.calls[0],
    );
    expect(screen.getByTestId('automations-new')).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows the subscription limit refusal when creating an event', async () => {
    service.createAgentEventSubscription.mockRejectedValueOnce(
      Object.assign(new Error('raw server text'), {
        isAxiosError: true,
        response: { data: { code: 'subscription_limit' } },
      }),
    );
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Read it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    expect(await within(dialog).findByText('com_ui_events_error_limit')).toBeInTheDocument();
  });

  describe('filing new conversations in projects', () => {
    const project = {
      _id: '507f1f77bcf86cd799439011',
      name: 'Release notes',
      createdAt: '2026-11-29',
      updatedAt: '2026-11-29',
      conversationCount: 0,
    };
    const supported = {
      ...connection,
      shape: { ...SUBSCRIPTION_SHAPES.github, projectSelection: true },
    };

    it('does not offer or query projects on an older server', async () => {
      renderEvents();
      await addEvent();
      const dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).queryByRole('combobox', { name: 'com_ui_project' }),
      ).not.toBeInTheDocument();
      expect(service.listProjects).not.toHaveBeenCalled();
    });

    it('offers the owner’s projects and saves the choice on create', async () => {
      service.getAgentEventConnections.mockResolvedValue({ connections: [supported] });
      service.listProjects.mockResolvedValue({ projects: [project], nextCursor: null });
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      renderEvents();
      await addEvent();
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByRole('combobox', { name: 'com_ui_project' }));
      await userEvent.click(await screen.findByRole('option', { name: project.name }));
      await userEvent.click(
        within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
      );
      await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ chatProjectId: project._id }),
      );
    });

    it('shows a saved but unavailable project and can explicitly clear it', async () => {
      service.getAgentEventConnections.mockResolvedValue({ connections: [supported] });
      service.getAgentEventSubscriptions.mockResolvedValue({
        subscriptions: [{ ...subscription, chatProjectId: project._id }],
      });
      service.listProjects.mockResolvedValue({ projects: [], nextCursor: null });
      service.getProjectById.mockRejectedValue(new Error('unavailable'));
      service.updateAgentEventSubscription.mockResolvedValue(subscription);
      renderEvents();
      await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
      const dialog = await screen.findByRole('dialog');
      const picker = within(dialog).getByRole('combobox', { name: 'com_ui_project' });
      await waitFor(() => expect(picker).toHaveTextContent('com_ui_events_project_unavailable'));
      await userEvent.click(picker);
      await userEvent.click(
        await screen.findByRole('option', { name: 'com_ui_schedule_project_none' }),
      );
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(subscription.id, {
        chatProjectId: null,
        expectedRevision: subscription.revision,
      });
    });
  });

  it('can clear an existing project with selection turned off', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, chatProjectId: '507f1f77bcf86cd799439011' }],
    });
    service.getProjectById.mockRejectedValue(new Error('unavailable'));
    service.updateAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'com_ui_project' }));
    await userEvent.click(
      await screen.findByRole('option', { name: 'com_ui_schedule_project_none' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    expect(service.listProjects).not.toHaveBeenCalled();
    expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(subscription.id, {
      chatProjectId: null,
      expectedRevision: subscription.revision,
    });
  });

  describe('grouping runs into conversations', () => {
    const shaped: ConnectionChoice = { ...connection, shape: SUBSCRIPTION_SHAPES.github };

    async function opened(subscriptions: Subscription[] = []) {
      service.getAgentEventConnections.mockResolvedValue({ connections: [shaped] });
      service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions });
      service.createAgentEventSubscription.mockResolvedValue(subscription);
      service.updateAgentEventSubscription.mockResolvedValue(subscription);
      renderEvents();
      if (subscriptions.length > 0) {
        await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
        await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
      } else {
        await addEvent();
      }
      const dialog = await screen.findByRole('dialog');
      return { dialog, group: within(dialog).getByTestId('event-group') };
    }

    it("groups a new subscription's runs by pull request, and sends what the owner picked", async () => {
      const { dialog, group } = await opened();
      expect(
        within(group).getByRole('radio', { name: 'com_ui_events_group_item_github' }),
      ).toHaveAttribute('aria-checked', 'true');
      expect(group).toHaveAccessibleDescription('com_ui_events_group_item_note');
      await userEvent.click(
        within(group).getByRole('radio', { name: 'com_ui_events_group_repository_github' }),
      );
      expect(group).toHaveAccessibleDescription('com_ui_events_group_repository_note');
      await userEvent.click(
        within(group).getByRole('checkbox', { name: 'com_ui_events_group_only' }),
      );
      await userEvent.click(
        within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
      );
      await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() =>
        expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
          expect.objectContaining({ group: { by: 'repository', only: true } }),
        ),
      );
    });

    it("offers to post the answer back, and sends the owner's choice", async () => {
      const { dialog } = await opened();
      const after = within(dialog).getByTestId('event-after');
      expect(after).toHaveAccessibleDescription('com_ui_events_reply_note');
      const box = within(after).getByRole('checkbox', { name: 'com_ui_events_reply' });
      expect(box).not.toBeChecked();
      await userEvent.click(box);
      await userEvent.click(
        within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
      );
      await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Read it.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() =>
        expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
          expect.objectContaining({ after: [{ kind: 'reply' }] }),
        ),
      );
    });

    it('says where a connection has nowhere to reply to, and offers nothing', async () => {
      service.getAgentEventConnections.mockResolvedValue({
        connections: [{ ...connection, provider: 'webhook', shape: SUBSCRIPTION_SHAPES.webhook }],
      });
      service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
      renderEvents();
      await addEvent('webhook');
      const after = within(await screen.findByRole('dialog')).getByTestId('event-after');
      expect(within(after).getByRole('checkbox', { name: 'com_ui_events_reply' })).toBeDisabled();
      expect(after).toHaveAccessibleDescription('com_ui_events_reply_unavailable');
    });

    it('shows a subscription stored before grouping as one chat per event, and leaves it so', async () => {
      const { dialog, group } = await opened([subscription]);
      expect(
        within(group).getByRole('radio', { name: 'com_ui_events_group_event' }),
      ).toHaveAttribute('aria-checked', 'true');
      await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), ' Then reply.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() =>
        expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
          prompt: 'Review the feedback. Then reply.',
          expectedRevision: 3,
        }),
      );
    });

    it('sends a grouping the owner changed', async () => {
      const { dialog, group } = await opened([{ ...subscription, group: { by: 'item' } }]);
      await userEvent.click(
        within(group).getByRole('radio', { name: 'com_ui_events_group_single' }),
      );
      await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() =>
        expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
          group: { by: 'single' },
          expectedRevision: 3,
        }),
      );
    });

    it('says on the card where runs go, and that it starts none of its own', async () => {
      service.getAgentEventConnections.mockResolvedValue({ connections: [shaped] });
      service.getAgentEventSubscriptions.mockResolvedValue({
        subscriptions: [
          { ...subscription, group: { by: 'item', only: true } },
          { ...subscription, id: 'sub_2' },
        ],
      });
      renderEvents();
      const [grouped, plain] = await screen.findAllByTestId('event-pipeline');
      expect(grouped.querySelector('[data-step="conversation"]')).toHaveTextContent(
        'com_ui_events_step_conversation: com_ui_events_step_followed',
      );
      expect(plain.querySelector('[data-step="conversation"]')).toHaveTextContent(
        'com_ui_events_step_conversation: com_ui_events_group_summary_event',
      );
    });
  });

  it('creates a subscription that gathers events for the seconds the owner typed', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'com_ui_save' });
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Read it.');
    const wait = within(dialog).getByLabelText('com_ui_events_window');
    expect(wait).toHaveValue('');
    expect(wait).toHaveAccessibleDescription('com_ui_events_window_unit com_ui_events_window_note');
    // Longer than a subscription may wait: nothing is sent until it is corrected.
    await userEvent.type(wait, '3601');
    expect(wait).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    // Half a millisecond more than whole milliseconds, and text that is no number at all.
    for (const text of ['1.0005', 'soon']) {
      await userEvent.clear(wait);
      await userEvent.type(wait, text);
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

  it('disables reply-back and saves an explicit group window only for broader grouping', async () => {
    service.getAgentEventConnections.mockResolvedValue({
      connections: [{ ...connection, shape: SUBSCRIPTION_SHAPES.github }],
    });
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    const dialog = within(await screen.findByRole('dialog'));
    await userEvent.click(dialog.getByRole('checkbox', { name: 'com_ui_events_type_review' }));
    await userEvent.type(dialog.getByLabelText('com_ui_events_prompt'), 'Sync.');
    await userEvent.type(dialog.getByLabelText('com_ui_events_window'), '300');
    expect(dialog.queryByRole('checkbox', { name: 'com_ui_events_window_group' })).toBeNull();
    await userEvent.click(dialog.getByRole('radio', { name: 'com_ui_events_group_single' }));
    const reply = dialog.getByRole('checkbox', { name: 'com_ui_events_reply' });
    await userEvent.click(reply);
    await userEvent.click(dialog.getByRole('checkbox', { name: 'com_ui_events_window_group' }));
    expect(reply).not.toBeChecked();
    expect(reply).toBeDisabled();
    expect(dialog.getByText('com_ui_events_reply_group_window')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({
          group: { by: 'single' },
          window: { ms: 300000, scope: 'group' },
        }),
      ),
    );
    expect(service.createAgentEventSubscription.mock.calls[0][0]).not.toHaveProperty('after');
  });

  /** Opens the edit dialog of a subscription that stores `window`. */
  async function editing(window: Subscription['window']) {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, window }],
    });
    service.updateAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    const dialog = await screen.findByRole('dialog');
    return {
      dialog,
      wait: within(dialog).getByLabelText('com_ui_events_window'),
      prompt: within(dialog).getByLabelText('com_ui_events_prompt'),
      save: within(dialog).getByRole('button', { name: 'com_ui_save' }),
    };
  }

  it('saves another field of a subscription whose window is not whole seconds, and leaves the window alone', async () => {
    // Written through the API, which stores any whole number of milliseconds.
    const { wait, prompt, save } = await editing({ ms: 1500 });
    expect(wait).toHaveValue('1.5');
    expect(wait).toHaveAttribute('aria-invalid', 'false');
    await userEvent.type(prompt, ' Then reply.');
    expect(save).toBeEnabled();
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        prompt: 'Review the feedback. Then reply.',
        expectedRevision: 3,
      }),
    );
  });

  it('sends nothing when only an untouched window stands between the owner and a save', async () => {
    const { dialog, save } = await editing({ ms: 1500 });
    await userEvent.click(save);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    // No edit at all, so the tool access the owner allowed is not ended.
    expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();
  });

  it('keeps a stored window the field would refuse, as long as the field is left as it was', async () => {
    // Longer than a subscription may now wait: typed afresh it is refused, untouched it stays.
    const { wait, prompt, save } = await editing({ ms: 3_600_500 });
    expect(wait).toHaveValue('3600.5');
    expect(wait).toHaveAttribute('aria-invalid', 'false');
    await userEvent.type(prompt, ' Then reply.');
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        prompt: 'Review the feedback. Then reply.',
        expectedRevision: 3,
      }),
    );
  });

  it('saves a window typed with decimals as whole milliseconds, and only the window', async () => {
    const { wait, save } = await editing({ ms: 1500 });
    await userEvent.clear(wait);
    await userEvent.type(wait, '0.25');
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        window: { ms: 250 },
        expectedRevision: 3,
      }),
    );
  });

  it('shows the stored wait in seconds and clears it when the field is emptied', async () => {
    const { wait, save } = await editing({ ms: 45_000 });
    expect(wait).toHaveValue('45');
    await userEvent.clear(wait);
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        window: null,
        expectedRevision: 3,
      }),
    );
  });
});

describe('who can start a run', () => {
  const rule = (dialog: HTMLElement, name: string) => within(dialog).queryByRole('radio', { name });
  const DECIDED: Subscription['actors'][] = ['write', 'any'];

  async function adding(answer: { actors?: Subscription['actors'][] }) {
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [], ...answer });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    return screen.findByRole('dialog');
  }

  async function editing(stored: Subscription['actors'], actors: Subscription['actors'][]) {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, actors: stored }],
      actors,
    });
    service.updateAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    return screen.findByRole('dialog');
  }

  it('offers a new subscription only the rules the server says it can check', async () => {
    const dialog = await adding({ actors: DECIDED });
    expect(rule(dialog, 'com_ui_events_actors_write')).toBeChecked();
    expect(rule(dialog, 'com_ui_events_actors_any')).toBeInTheDocument();
    expect(rule(dialog, 'com_ui_events_actors_linked')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('event-actors-note')).not.toBeInTheDocument();
  });

  it('offers every rule where the server does not say which it can check', async () => {
    const dialog = await adding({});
    for (const name of ['linked', 'write', 'any']) {
      expect(rule(dialog, `com_ui_events_actors_${name}`)).toBeInTheDocument();
    }
    expect(within(dialog).queryByTestId('event-actors-note')).not.toBeInTheDocument();
  });

  it('starts a new subscription on the first rule the server can check when that is not write access', async () => {
    const dialog = await adding({ actors: ['any'] });
    expect(rule(dialog, 'com_ui_events_actors_any')).toBeChecked();
    expect(rule(dialog, 'com_ui_events_actors_write')).not.toBeInTheDocument();
  });

  it('keeps a stored rule the server cannot check, selected and said to start nothing', async () => {
    const dialog = await editing('linked', DECIDED);
    expect(rule(dialog, 'com_ui_events_actors_linked')).toBeChecked();
    expect(within(dialog).getByTestId('event-actors-note')).toHaveTextContent(
      'com_ui_events_actors_undecided:com_ui_events_actors_linked',
    );

    // Another field is saved without the rule being rewritten behind the owner's back.
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), ' Then reply.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        prompt: 'Review the feedback. Then reply.',
        expectedRevision: 3,
      }),
    );
  });

  it('drops the note once the owner moves to a rule the server can check, and saves that rule', async () => {
    const dialog = await editing('linked', DECIDED);
    await userEvent.click(
      within(dialog).getByRole('radio', { name: 'com_ui_events_actors_write' }),
    );
    expect(within(dialog).queryByTestId('event-actors-note')).not.toBeInTheDocument();
    // The stored rule is still there to go back to while the dialog is open.
    expect(rule(dialog, 'com_ui_events_actors_linked')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        actors: 'write',
        expectedRevision: 3,
      }),
    );
  });

  it('says on the card that a subscription under such a rule starts no run', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, actors: 'linked' }],
      actors: DECIDED,
    });
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(await within(card).findByTestId('event-actors-undecided')).toHaveTextContent(
      'com_ui_events_actors_undecided:com_ui_events_actors_linked',
    );
  });

  it.each([
    ['a rule the server can check', 'write', { actors: DECIDED }],
    ['a server that does not say what it can check', 'linked', {}],
  ] as const)('says nothing of the kind on the card for %s', async (_case, stored, answer) => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, actors: stored }],
      ...answer,
    });
    renderEvents();
    const card = await screen.findByTestId('event-card');
    await within(card).findByText('com_ui_events_run_none');
    expect(within(card).queryByTestId('event-actors-undecided')).not.toBeInTheDocument();
  });

  it('lists the rules to offer in their usual order, the stored one among them', () => {
    expect(offeredRules(undefined)).toEqual(['linked', 'write', 'any']);
    expect(offeredRules(['any', 'write'])).toEqual(['write', 'any']);
    expect(offeredRules(['write', 'any'], 'linked')).toEqual(['linked', 'write', 'any']);
    expect(offeredRules([], 'any')).toEqual(['any']);
  });
});

describe('the last run on a subscription card', () => {
  it('says that it is loading, and asks for the latest run alone', () => {
    service.getAgentEventSubscriptionRuns.mockReturnValue(new Promise(() => undefined));
    renderEvents();
    return screen.findByTestId('event-card').then((card) => {
      expect(within(card).getByRole('status')).toHaveTextContent('com_ui_events_run_loading');
      expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledWith('sub_1', 1);
    });
  });

  it('says when no event has arrived yet', async () => {
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(await within(card).findByText('com_ui_events_run_none')).toBeInTheDocument();
    expect(within(card).queryByTestId('event-last-run')).not.toBeInTheDocument();
  });

  it('announces that the last run could not be loaded, keeps the card, and reads again on retry', async () => {
    service.getAgentEventSubscriptionRuns.mockRejectedValueOnce(new Error('down'));
    const onAgentSave = jest.fn();
    renderEvents('agent-1', true, onAgentSave);
    const card = await screen.findByTestId('event-card');
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_events_run_load_error');
    expect(within(card).getByText('com_ui_events_type_review')).toBeInTheDocument();

    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran()] });
    await userEvent.click(within(alert).getByRole('button', { name: 'com_ui_retry' }));
    expect(await within(card).findByTestId('event-last-run')).toHaveTextContent(
      'com_ui_events_run_success',
    );
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
    expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(2);
    // The retry is a plain button: it never submits the agent form the panel sits in.
    expect(onAgentSave).not.toHaveBeenCalled();
  });

  it("says whether a run's answer was posted back, and why not, under the card's summary", async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [{ ...subscription, after: [{ kind: 'reply' }] }],
    });
    service.getAgentEventSubscriptionRuns.mockResolvedValue({
      runs: [{ ...ran(), reply: { status: 'failed', code: 'reply_forbidden' } }],
    });
    renderEvents();
    const card = await screen.findByTestId('event-card');
    expect(card.querySelector('[data-step="after"]')).toHaveTextContent(
      'com_ui_events_reply_summary',
    );
    expect(await within(card).findByTestId('event-last-reply')).toHaveTextContent(
      'com_ui_events_reply_failed_forbidden',
    );
  });

  it('shows when the last run fired in the short form, with the full time in its title', async () => {
    const firedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran({ firedAt })] });
    renderEvents();
    const time = (await screen.findByTestId('event-last-run')).querySelector('time');
    expect(time).toHaveAttribute('datetime', firedAt);
    expect(time).toHaveTextContent('5 minutes ago');
    // The full date and time, to the minute: never the seconds the long form carried.
    expect(time?.getAttribute('title')).toMatch(/\d{4}.*\d{1,2}:\d{2}/);
    expect(`${time?.textContent} ${time?.getAttribute('title')}`).not.toMatch(/:\d{2}:\d{2}/);
  });

  it('keeps the time whole and lets the status give way, whatever their lengths', async () => {
    // The longest pairing the card can show: the longest status with a long relative time.
    const firedAt = new Date(Date.now() - 59 * 60_000).toISOString();
    service.getAgentEventSubscriptionRuns.mockResolvedValue({
      runs: [ran({ status: 'requires_action', firedAt, reason: 'approval_expired' })],
    });
    renderEvents();
    const line = await screen.findByTestId('event-last-run');
    const time = line.querySelector('time') as HTMLElement;
    const status = within(line).getByText('com_ui_events_run_waiting');
    expect(time).toHaveTextContent('59 minutes ago');
    // The time is one unbreakable, unshrinkable box at the end of the row.
    expect(time).toHaveClass('whitespace-nowrap', 'shrink-0');
    expect(time.parentElement).toHaveClass('flex');
    expect(time.parentElement).toBe(status.parentElement);
    expect(time.previousElementSibling).toBe(status);
    // The status takes what is left and truncates, with all of it still in its title.
    expect(status).toHaveClass('min-w-0', 'flex-1', 'truncate');
    expect(status).toHaveAttribute('title', 'com_ui_events_run_waiting');
    // Nothing loose sits between them for a line to break on.
    expect(time.parentElement?.childNodes).toHaveLength(2);
    // The reason is on a line of its own, outside that row.
    const reason = within(line).getByText('com_ui_events_reason_approval_expired');
    expect(reason.parentElement).toBe(line);
    expect(time.parentElement).not.toContainElement(reason);
  });

  it.each([
    ['success', 'com_ui_events_run_success'],
    ['started', 'com_ui_events_run_started'],
    ['requires_action', 'com_ui_events_run_waiting'],
    ['skipped_cap', 'com_ui_events_run_skipped_cap'],
  ] as const)('shows a run that is %s, with when it fired', async (status, label) => {
    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran({ status })] });
    renderEvents();
    const line = await screen.findByTestId('event-last-run');
    expect(within(line).getByText(label)).toBeInTheDocument();
    expect(line.querySelector('time')).toHaveAttribute('datetime', '2026-11-29T08:00:00.000Z');
  });

  it.each([
    ['refused', 'binding_mismatch', 'com_ui_events_run_refused', 'com_ui_events_reason_changed'],
    ['refused', 'provider_missing', 'com_ui_events_run_refused', 'com_ui_events_reason_connection'],
    ['refused', 'rbac_denied', 'com_ui_events_run_refused', 'com_ui_events_reason_access'],
    [
      'interrupted',
      'approval_expired',
      'com_ui_events_run_interrupted',
      'com_ui_events_reason_approval_expired',
    ],
  ] as const)('says why a %s run ended: %s', async (status, reason, label, why) => {
    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran({ status, reason })] });
    renderEvents();
    const line = await screen.findByTestId('event-last-run');
    expect(within(line).getByText(label)).toBeInTheDocument();
    expect(within(line).getByText(why)).toBeInTheDocument();
  });

  it.each(['started', 'requires_action', 'success', 'error', 'interrupted'] as const)(
    'leads a run that is %s to its conversation',
    async (status) => {
      service.getAgentEventSubscriptionRuns.mockResolvedValue({
        runs: [ran({ status, conversationId: 'convo 7/a' })],
      });
      renderEvents();
      const line = await screen.findByTestId('event-last-run');
      const link = within(line).getByRole('link', {
        name: `${runLabels[status]}: com_ui_events_run_open`,
      });
      // The id is one path segment, whatever it holds.
      expect(link).toHaveAttribute('href', '/c/convo%207%2Fa');
      // The link is the status itself, so the row keeps its shape: it gives way to the time.
      expect(link).toHaveTextContent(runLabels[status]);
      expect(link).toHaveClass('min-w-0', 'flex-1', 'truncate');
      expect(link).toHaveAttribute('title', runLabels[status]);
      expect(link.nextElementSibling).toBe(line.querySelector('time'));
    },
  );

  it.each(['refused', 'skipped_cap', 'skipped_overlap', 'skipped_balance'] as const)(
    'leads nowhere for a delivery that was %s, even where its row names a conversation',
    async (status) => {
      service.getAgentEventSubscriptionRuns.mockResolvedValue({
        runs: [ran({ status, conversationId: 'convo-7' })],
      });
      renderEvents();
      const line = await screen.findByTestId('event-last-run');
      expect(within(line).getByText(runLabels[status])).toBeInTheDocument();
      expect(within(line).queryByRole('link')).not.toBeInTheDocument();
    },
  );

  it('leads nowhere for a run whose conversation the server did not name', async () => {
    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran({ status: 'error' })] });
    renderEvents();
    const line = await screen.findByTestId('event-last-run');
    expect(within(line).getByText('com_ui_events_run_error')).toBeInTheDocument();
    expect(within(line).queryByRole('link')).not.toBeInTheDocument();
  });

  it('reads the last run again when the panel is opened again, though a fresh answer is cached', async () => {
    // A cache that would call the first answer fresh for a minute: the card reads again anyway.
    const client = newClient();
    client.setDefaultOptions({ queries: { retry: false, staleTime: 60_000 } });
    const first = renderEvents('agent-1', true, jest.fn(), client);
    await screen.findByText('com_ui_events_run_none');
    expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(1);
    first.unmount();

    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [ran()] });
    renderEvents('agent-1', true, jest.fn(), client);
    expect(await screen.findByTestId('event-last-run')).toHaveTextContent(
      'com_ui_events_run_success',
    );
    expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(2);
  });

  it('reads the last run again when the window is looked at again', async () => {
    renderEvents();
    await screen.findByText('com_ui_events_run_none');
    service.getAgentEventSubscriptionRuns.mockResolvedValue({
      runs: [ran({ status: 'requires_action', conversationId: 'convo-7' })],
    });
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(await screen.findByRole('link', { name: /com_ui_events_run_open/ })).toHaveAttribute(
      'href',
      '/c/convo-7',
    );
    expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(2);
    focusManager.setFocused(undefined);
  });

  it('shows the status alone for a code it has no words for, never the code', async () => {
    service.getAgentEventSubscriptionRuns.mockResolvedValue({
      runs: [ran({ status: 'error', reason: 'run_failed' })],
    });
    renderEvents();
    const line = await screen.findByTestId('event-last-run');
    expect(within(line).getByText('com_ui_events_run_error')).toBeInTheDocument();
    expect(line).not.toHaveTextContent('run_failed');
  });

  it('says once, for the deployment, that events cannot start runs yet', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [subscription, { ...subscription, id: 'sub_2' }],
      recorded: false,
    });
    renderEvents();
    await screen.findAllByTestId('event-card');
    expect(screen.getAllByText('com_ui_events_not_recorded')).toHaveLength(1);
  });

  it('says nothing of the record where the server says runs are recorded, or says nothing', async () => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [subscription],
      recorded: true,
    });
    renderEvents();
    await screen.findByTestId('event-card');
    expect(screen.queryByText('com_ui_events_not_recorded')).not.toBeInTheDocument();
  });
});

describe('changes', () => {
  const fields = {
    events: subscription.events,
    prompt: subscription.prompt,
    actors: subscription.actors,
    bots: subscription.bots,
    watch: subscription.watch,
    filters: null,
    window: null,
    when: null,
  };

  it('sends replying only when it changed, and keeps an action the dialog does not show', () => {
    expect(afterFrom(undefined, true)).toBeUndefined();
    expect(afterFrom(true, false)).toBeNull();
    expect(afterFrom(true, true)).toEqual([{ kind: 'reply' }]);
    const replying = { ...subscription, after: [{ kind: 'reply' as const }] };
    expect(changes(replying, { ...fields, after: [{ kind: 'reply' }] })).toBeNull();
    expect(changes(replying, { ...fields, after: null })).toEqual({ after: null });
    expect(changes(subscription, { ...fields, after: null })).toBeNull();
    expect(changes(subscription, { ...fields, after: [{ kind: 'reply' }] })).toEqual({
      after: [{ kind: 'reply' }],
    });
    // A server that offers no reply leaves what is stored.
    expect(changes(replying, fields)).toBeNull();
  });

  it('distinguishes an omitted or unchanged project from an explicit clear', () => {
    const scoped = { ...subscription, chatProjectId: 'project-1' };
    expect(changes(scoped, fields)).toBeNull();
    expect(changes(scoped, { ...fields, chatProjectId: scoped.chatProjectId })).toBeNull();
    expect(changes(scoped, { ...fields, chatProjectId: null })).toEqual({ chatProjectId: null });
  });

  it('is nothing when nothing changed, so an unchanged save keeps the grant', () => {
    expect(changes(subscription, fields)).toBeNull();
    expect(
      changes({ ...subscription, events: ['b', 'a'] }, { ...fields, events: ['a', 'b'] }),
    ).toBeNull();
  });

  it('is only the fields that changed', () => {
    expect(changes(subscription, { ...fields, prompt: 'Other.' })).toEqual({ prompt: 'Other.' });
    expect(
      changes({ ...subscription, filters: { labels: ['bug'] } }, { ...fields, filters: null }),
    ).toEqual({ filters: null });
    // Letting the agent watch is an activation edit: it travels alone.
    expect(changes(subscription, { ...fields, watch: true })).toEqual({ watch: true });
  });

  it('sends a window that was set, changed or cleared, and nothing for one left alone', () => {
    const waiting = { ...subscription, window: { ms: 30_000 } };
    expect(changes(subscription, { ...fields, window: { ms: 30_000 } })).toEqual({
      window: { ms: 30_000 },
    });
    expect(changes(waiting, { ...fields, window: { ms: 0 } })).toEqual({ window: { ms: 0 } });
    expect(changes(waiting, { ...fields, window: null })).toEqual({ window: null });
    expect(changes(waiting, { ...fields, window: { ms: 30_000 } })).toBeNull();
  });

  it('sends conditions that were set, changed or cleared, and nothing for ones left alone', () => {
    const when = {
      match: 'all' as const,
      rules: [{ field: 'labels' as const, op: 'contains' as const, value: 'bug' }],
    };
    const conditioned = { ...subscription, when };
    expect(changes(subscription, { ...fields, when })).toEqual({ when });
    expect(changes(conditioned, { ...fields, when: null })).toEqual({ when: null });
    expect(changes(conditioned, { ...fields, when: { ...when } })).toBeNull();
    expect(changes(conditioned, { ...fields, when: { ...when, match: 'any' } })).toEqual({
      when: { ...when, match: 'any' },
    });
  });

  it('sends no conditions that only come back in another order, so a save that changed nothing keeps the grant', () => {
    const stored = {
      ...subscription,
      when: {
        match: 'all' as const,
        rules: [
          { op: 'is', field: 'payload.future', value: 'x' },
          { value: 'bug', op: 'contains', field: 'labels' },
        ],
      } as unknown as Subscription['when'],
    };
    const drafted = {
      match: 'all' as const,
      rules: [
        { field: 'labels' as const, op: 'contains' as const, value: 'bug' },
        { field: 'payload.future', op: 'is', value: 'x' },
      ],
    } as unknown as NonNullable<Subscription['when']>;
    expect(changes(stored, { ...fields, when: drafted })).toBeNull();
  });

  it('sends a grouping only when it differs from how the subscription runs now', () => {
    // Stored before grouping, it runs one conversation per event: the same choice sends nothing.
    expect(changes(subscription, { ...fields, group: { by: 'event' } })).toBeNull();
    expect(changes(subscription, { ...fields, group: { by: 'item' } })).toEqual({
      group: { by: 'item' },
    });
    const grouped = { ...subscription, group: { by: 'item' as const } };
    expect(changes(grouped, { ...fields, group: { by: 'item', only: true } })).toEqual({
      group: { by: 'item', only: true },
    });
    // A server that offers no grouping gets none.
    expect(changes(grouped, { ...fields, group: undefined })).toBeNull();
  });
});

describe('groupFrom', () => {
  const offered = SUBSCRIPTION_SHAPES.github.groups;

  it("starts a new subscription on the provider's first grouping, and a stored one on its own", () => {
    expect(groupFrom(offered, undefined, false)).toEqual({ by: 'item' });
    expect(groupFrom(offered, undefined, false, subscription)).toEqual({ by: 'event' });
    expect(groupFrom(offered, undefined, true, { group: { by: 'repository' } })).toEqual({
      by: 'repository',
      only: true,
    });
  });

  it('keeps a stored grouping it cannot name, and moves a new choice the connection lacks', () => {
    const unknown = { group: { by: 'custom' } } as unknown as Pick<Subscription, 'group'>;
    expect(groupFrom(offered, undefined, false, unknown)).toEqual({ by: 'custom' });
    expect(groupFrom(SUBSCRIPTION_SHAPES.webhook.groups, 'repository', false)).toEqual({
      by: 'event',
    });
  });

  it('is nothing where the server offers no grouping', () => {
    expect(groupFrom(undefined, 'item', true)).toBeUndefined();
    expect(groupFrom([], undefined, false)).toBeUndefined();
  });
});

describe('windowFrom', () => {
  it('reads seconds as milliseconds, and an empty field as no window of its own', () => {
    expect(windowFrom('')).toBeNull();
    expect(windowFrom('  ')).toBeNull();
    expect(windowFrom('0')).toEqual({ ms: 0 });
    expect(windowFrom(' 30 ')).toEqual({ ms: 30_000 });
    expect(windowFrom('3600')).toEqual({ ms: 3_600_000 });
  });

  it('reads any seconds that come to whole milliseconds', () => {
    expect(windowFrom('1.5')).toEqual({ ms: 1500 });
    expect(windowFrom('0.001')).toEqual({ ms: 1 });
    expect(windowFrom('.5')).toEqual({ ms: 500 });
    expect(windowFrom('2.050')).toEqual({ ms: 2050 });
    expect(windowFrom('1.5000')).toEqual({ ms: 1500 });
    expect(windowFrom('3599.999')).toEqual({ ms: 3_599_999 });
    // Exact, where multiplying the number by a thousand would not be.
    expect(windowFrom('1.005')).toEqual({ ms: 1005 });
    expect(windowFrom('0.07')).toEqual({ ms: 70 });
  });

  it('reads nothing from a value a subscription cannot store', () => {
    for (const text of [
      '3600.001',
      '3601',
      '-1',
      '1.0005',
      '0.0001',
      '1.',
      '.',
      '1e3',
      '1,5',
      'soon',
      '9999999',
    ]) {
      expect(windowFrom(text)).toBeUndefined();
    }
  });

  it('shows every window a subscription can store as seconds it reads back the same', () => {
    for (const ms of [0, 1, 70, 999, 1000, 1005, 1500, 59_999, 3_599_999, 3_600_000]) {
      expect(windowFrom(seconds({ ms }))).toEqual({ ms });
    }
    expect(seconds(undefined)).toBe('');
  });

  it('keeps the stored window for a field left as it was, and reads one that was changed', () => {
    const stored = { ms: 3_600_500 };
    expect(windowFrom('3600.5', stored)).toBe(stored);
    expect(windowFrom('3600.50', stored)).toBeUndefined();
    expect(windowFrom('', stored)).toBeNull();
    expect(windowFrom('', undefined)).toBeNull();
    expect(windowFrom('2', stored)).toEqual({ ms: 2000 });
  });
});

describe('filtersFrom', () => {
  const HOST = ['repositories', 'branches', 'labels'] as const;
  const stored = { labels: ['team,backend'], branches: ['main'] };
  const text = { repositories: '', branches: 'main', labels: 'team,backend' };

  it('keeps a stored list whose field was left as it was, commas and all', () => {
    expect(filtersFrom(text, HOST, stored)).toEqual(stored);
  });

  it('splits a field the owner edited', () => {
    expect(filtersFrom({ ...text, labels: 'team, ops' }, HOST, stored)).toEqual({
      branches: ['main'],
      labels: ['team', 'ops'],
    });
  });

  it('keeps every stored dimension it does not render, whatever the rendered fields hold', () => {
    expect(filtersFrom({ types: '' }, ['repositories'], { types: ['invoice.*'] })).toEqual({
      types: ['invoice.*'],
    });
    expect(
      filtersFrom({ ...text, repositories: 'acme/widgets' }, HOST, {
        ...stored,
        types: ['invoice.paid'],
      }),
    ).toEqual({ ...stored, repositories: ['acme/widgets'], types: ['invoice.paid'] });
  });

  it('reads only the rendered dimensions where nothing is stored', () => {
    expect(filtersFrom({ ...text, types: 'invoice.paid' }, ['types'])).toEqual({
      types: ['invoice.paid'],
    });
  });
});

describe('a subscription on a connection whose provider says what it may set', () => {
  const source: ConnectionChoice = {
    id: 'conn_hook',
    provider: 'webhook',
    account: 'Billing alerts',
    status: 'active',
    shape: { filters: ['types'], actors: ['any'], bots: false, window: false, watch: false },
  };
  const host: ConnectionChoice = {
    ...connection,
    shape: {
      filters: ['repositories', 'branches', 'labels'],
      actors: ['linked', 'write', 'any'],
      bots: true,
      window: true,
      watch: true,
    },
  };
  const sourced: Subscription = {
    ...subscription,
    id: 'sub_hook',
    connection: 'conn_hook',
    events: ['webhook.received'],
    actors: 'any',
    filters: { types: ['invoice.*'] },
  };

  async function edit(stored: Subscription, choice: ConnectionChoice) {
    service.getAgentEventConnections.mockResolvedValue({ connections: [choice] });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [stored],
      actors: ['write', 'any'],
    });
    service.updateAgentEventSubscription.mockResolvedValue(stored);
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    return screen.findByRole('dialog');
  }

  it("offers a webhook source's type filter, its one actor rule, and nothing it refuses", async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [source] });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [],
      actors: ['write', 'any'],
    });
    service.createAgentEventSubscription.mockResolvedValue(sourced);
    renderEvents();
    await addEvent('webhook');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('com_ui_events_filter_types')).toBeInTheDocument();
    for (const hidden of [
      'com_ui_events_filter_repositories',
      'com_ui_events_filter_branches',
      'com_ui_events_filter_labels',
      'com_ui_events_window',
      'com_ui_events_bots',
      'com_ui_events_allow_watch',
    ]) {
      expect(within(dialog).queryByLabelText(hidden)).not.toBeInTheDocument();
    }
    expect(within(dialog).getByRole('radio', { name: 'com_ui_events_actors_any' })).toBeChecked();
    expect(
      within(dialog).queryByRole('radio', { name: 'com_ui_events_actors_write' }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_webhook' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Triage it.');
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_filter_types'), 'invoice.*');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith({
        connection: 'conn_hook',
        agentId: 'agent-1',
        events: ['webhook.received'],
        prompt: 'Triage it.',
        actors: 'any',
        bots: false,
        watch: false,
        filters: { types: ['invoice.*'] },
      }),
    );
  });

  it('saves a prompt edit to a webhook subscription without touching its type filter', async () => {
    const dialog = await edit(sourced, source);
    const prompt = within(dialog).getByLabelText('com_ui_events_prompt');
    await userEvent.clear(prompt);
    await userEvent.type(prompt, 'Triage it now.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_hook', {
        prompt: 'Triage it now.',
        expectedRevision: 3,
      }),
    );
  });

  it('keeps a stored dimension the dialog does not render when another filter is edited', async () => {
    const stored: Subscription = {
      ...subscription,
      filters: { branches: ['main'], types: ['legacy.*'] },
    };
    const dialog = await edit(stored, host);
    const labels = within(dialog).getByLabelText('com_ui_events_filter_labels');
    await userEvent.type(labels, 'bug');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
        filters: { branches: ['main'], labels: ['bug'], types: ['legacy.*'] },
        expectedRevision: 3,
      }),
    );
  });

  it('sends nothing when nothing changed, though the stored filters list another order', async () => {
    const stored: Subscription = {
      ...subscription,
      filters: { labels: ['bug'], branches: ['main'] },
    };
    const dialog = await edit(stored, host);
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();
  });

  it("offers a repository host's settings, and starts on write access", async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [host] });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [],
      actors: ['write', 'any'],
    });
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    for (const shown of [
      'com_ui_events_filter_repositories',
      'com_ui_events_filter_branches',
      'com_ui_events_filter_labels',
      'com_ui_events_window',
    ]) {
      expect(within(dialog).getByLabelText(shown)).toBeInTheDocument();
    }
    expect(within(dialog).queryByLabelText('com_ui_events_filter_types')).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_bots' }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_allow_watch' }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: 'com_ui_events_actors_write' })).toBeChecked();
  });

  it('filters connections by provider and updates the actor rule for the next connection', async () => {
    service.getAgentEventConnections.mockResolvedValue({
      connections: [
        host,
        source,
        { ...source, id: 'conn_other', provider: 'github', account: 'Other account' },
      ],
    });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [],
      actors: ['write', 'any'],
    });
    service.createAgentEventSubscription.mockResolvedValue(sourced);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    const picker = () => within(dialog).getByRole('combobox', { name: 'com_ui_events_connection' });
    const pick = async (account: string) => {
      await userEvent.click(picker());
      expect(
        within(dialog).queryByRole('option', { name: /Billing alerts/ }),
      ).not.toBeInTheDocument();
      // Each option names its provider and its account.
      await userEvent.click(
        await within(dialog).findByRole('option', { name: (name) => name.endsWith(`,${account}`) }),
      );
      await waitFor(() => expect(picker()).toHaveTextContent(account));
    };
    await pick('acme');
    await userEvent.click(
      within(dialog).getByRole('radio', { name: 'com_ui_events_actors_write' }),
    );
    await pick('Other account');
    expect(within(dialog).getByRole('radio', { name: 'com_ui_events_actors_any' })).toBeChecked();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Triage it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ connection: 'conn_other', actors: 'any' }),
      ),
    );
  });
});

describe('a subscription on a Linear connection', () => {
  // The shape the server sends for Linear, taken from the one table it is read from.
  const workspace: ConnectionChoice = {
    id: 'conn_linear',
    provider: 'linear',
    account: 'Example workspace',
    status: 'active',
    shape: SUBSCRIPTION_SHAPES.linear,
  };
  const issues: Subscription = {
    ...subscription,
    id: 'sub_linear',
    connection: 'conn_linear',
    events: ['linear.issue.create'],
    actors: 'any',
    filters: { teams: ['ENG'], states: ['In Review'] },
  };

  it("renders a Linear subscription's team, label and state fields and keeps them on a prompt edit", async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [workspace] });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [issues],
      actors: ['write', 'any'],
    });
    service.updateAgentEventSubscription.mockResolvedValue(issues);
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('com_ui_events_filter_teams')).toHaveValue('ENG');
    expect(within(dialog).getByLabelText('com_ui_events_filter_states')).toHaveValue('In Review');
    expect(within(dialog).getByLabelText('com_ui_events_filter_labels')).toHaveValue('');
    const prompt = within(dialog).getByLabelText('com_ui_events_prompt');
    await userEvent.clear(prompt);
    await userEvent.type(prompt, 'Triage it now.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_linear', {
        prompt: 'Triage it now.',
        expectedRevision: 3,
      }),
    );
  });

  it('offers only the rules Linear accepts, and creates with them as the defaults', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [workspace] });
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [],
      actors: ['write', 'any'],
    });
    service.createAgentEventSubscription.mockResolvedValue(issues);
    renderEvents();
    await addEvent('linear');
    const dialog = await screen.findByRole('dialog');
    const write = within(dialog).queryByRole('radio', { name: 'com_ui_events_actors_write' });
    if (SUBSCRIPTION_SHAPES.linear.actors.includes('write')) {
      expect(write).toBeChecked();
    } else {
      expect(write).not.toBeInTheDocument();
      expect(within(dialog).getByRole('radio', { name: 'com_ui_events_actors_any' })).toBeChecked();
    }
    expect(within(dialog).queryByLabelText('com_ui_events_window')).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('checkbox', { name: 'com_ui_events_allow_watch' }),
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText('com_ui_events_filter_repositories')).toBeNull();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_issue_created' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Triage it.');
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_filter_teams'), 'ENG');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith({
        connection: 'conn_linear',
        agentId: 'agent-1',
        events: ['linear.issue.create'],
        prompt: 'Triage it.',
        actors: SUBSCRIPTION_SHAPES.linear.actors.includes('write') ? 'write' : 'any',
        bots: false,
        watch: false,
        filters: { teams: ['ENG'] },
        // An issue tracker's runs share one conversation per issue unless the owner says not.
        group: { by: 'item' },
      }),
    );
  });
});

describe('placeholders in the instructions', () => {
  const adding = async (placeholders?: boolean) => {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [],
      ...(placeholders != null && { placeholders }),
    });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    return screen.findByRole('dialog');
  };
  const typed = (dialog: HTMLElement, value: string) =>
    fireEvent.change(within(dialog).getByLabelText('com_ui_events_prompt'), {
      target: { value },
    });
  const review = (dialog: HTMLElement) =>
    userEvent.click(within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }));

  it('offers no field to insert where the server does not fill them in', async () => {
    const dialog = await adding();
    expect(
      within(dialog).queryByRole('button', { name: 'com_ui_events_fields_insert' }),
    ).not.toBeInTheDocument();
    // Braces typed by hand are saved as written, and nothing warns about them.
    typed(dialog, 'Keep {{title}} as is.');
    expect(within(dialog).queryByTestId('event-fields-refused')).not.toBeInTheDocument();
  });

  it("inserts a chosen event's field at the caret, and saves it as written", async () => {
    const dialog = await adding(true);
    const insert = within(dialog).getByRole('button', { name: 'com_ui_events_fields_insert' });
    expect(insert).toBeDisabled();
    expect(within(dialog).getByText('com_ui_events_fields_none')).toBeInTheDocument();
    await review(dialog);
    expect(insert).toBeEnabled();
    expect(within(dialog).getByText('com_ui_events_fields_note')).toBeInTheDocument();
    const prompt = within(dialog).getByLabelText('com_ui_events_prompt') as HTMLTextAreaElement;
    typed(dialog, 'Review  now.');
    prompt.setSelectionRange(7, 7);
    await userEvent.click(insert);
    const items = await within(dialog).findAllByRole('menuitem');
    // Only safe fields are offered: no title, body or labels.
    expect(items.map((item) => item.textContent)).toEqual([
      'com_ui_events_field_repo {{repo}}',
      'com_ui_events_field_number {{number}}',
      'com_ui_events_field_actor {{actor}}',
      'com_ui_events_field_bot {{bot}}',
      'com_ui_events_field_url {{url}}',
      'com_ui_events_field_base {{base}}',
      'com_ui_events_field_sha {{sha}}',
      'com_ui_events_field_review_state {{review.state}}',
    ]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(within(dialog).queryAllByRole('menuitem')).toHaveLength(0));
    // Escape closes the menu alone: the dialog stays open.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(insert);
    await userEvent.click((await within(dialog).findAllByRole('menuitem'))[0]);
    expect(prompt.value).toBe('Review {{repo}} now.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'Review {{repo}} now.' }),
      ),
    );
  });

  it('will not save a text field in the instructions, and names it', async () => {
    const dialog = await adding(true);
    await review(dialog);
    typed(dialog, 'Read {{ title }} and {{body}} on {{repo}}.');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'com_ui_events_fields_refused:{{title}}, {{body}}',
    );
    expect(within(dialog).getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
    typed(dialog, 'Read {{repo}}.');
    expect(within(dialog).queryByTestId('event-fields-refused')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });

  it('tells fields the chosen events lack, filled with nothing, from names left as written', async () => {
    const dialog = await adding(true);
    await review(dialog);
    typed(dialog, 'Act on {{check.conclusion}}, {{outcome}} and {{nonsense}}.');
    expect(within(dialog).getByTestId('event-fields-empty')).toHaveTextContent(
      'com_ui_events_fields_empty:{{check.conclusion}}, {{outcome}}',
    );
    expect(within(dialog).getByTestId('event-fields-unknown')).toHaveTextContent(
      'com_ui_events_fields_unknown:{{nonsense}}',
    );
    expect(within(dialog).getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });
});
