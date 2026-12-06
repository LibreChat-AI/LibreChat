import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConnectionChoice, Subscription } from 'librechat-data-provider';
import Event from '../Event';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useHasAccess: () => true,
  useClockFormat: () => true,
}));

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks/Roles', () => ({
  useProjectsAccess: () => ({ canUse: false, canCreate: false, loaded: true }),
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({ 'agent-1': { name: 'Issue Triage' } }),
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
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    runAgentEventSubscription: jest.fn(),
  },
}));

const service = jest.mocked(dataService);

const linearConnection: ConnectionChoice = {
  id: 'conn-lin',
  provider: 'linear',
  account: 'Acme Linear',
  status: 'active',
  shape: SUBSCRIPTION_SHAPES.linear,
};

const linearSub: Subscription = {
  id: 'sub-lin',
  user: 'user-1',
  connection: 'conn-lin',
  agentId: 'agent-1',
  events: ['linear.issue.created'],
  target: 'new',
  prompt: 'Triage new Linear issues.',
  actors: 'any',
  bots: false,
  watch: false,
  enabled: true,
  revision: 1,
};

describe('Event full-page route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [linearSub],
      rules: 10,
      placeholders: true,
    });
    service.getAgentEventSubscriptionGrant.mockResolvedValue({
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
      offer: { digest: 'offer-1', maxLifetimeHours: 168, everything: true },
    });
    service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [] });
  });

  function renderRunPage(subscription: Subscription, manualRuns = true) {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [subscription],
      manualRuns,
    });
    service.getAgentEventConnections.mockResolvedValue({ connections: [linearConnection] });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={createStore()}>
          <MemoryRouter>
            <Event id={subscription.id} onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );
  }

  it.each([
    ['opt-in is off', linearSub, false],
    ['subscription is paused', { ...linearSub, enabled: false }, true],
    ['prompt needs a provider event', { ...linearSub, prompt: 'Review {{repo}}' }, true],
    ['delivery targets an item', { ...linearSub, group: { by: 'item' as const } }, true],
  ])('hides Run Now when %s', async (_reason, subscription, enabled) => {
    renderRunPage(subscription, enabled);
    await screen.findByRole('button', { name: 'com_ui_events_test' });
    expect(
      screen.queryByRole('button', { name: 'com_ui_schedule_run_now' }),
    ).not.toBeInTheDocument();
  });

  it('sends the saved revision once while pending, then announces queue acceptance', async () => {
    let complete: (value: { key: string }) => void = () => undefined;
    service.runAgentEventSubscription.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    renderRunPage(linearSub);
    const button = await screen.findByRole('button', { name: 'com_ui_schedule_run_now' });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(service.runAgentEventSubscription).toHaveBeenCalledTimes(1);
    expect(service.runAgentEventSubscription).toHaveBeenCalledWith(linearSub.id, {
      expectedRevision: linearSub.revision,
    });
    await act(async () => complete({ key: 'queued' }));
    expect(await screen.findByText('com_ui_events_run_queued')).toBeInTheDocument();
  });

  it('reports a safe failure without retrying or showing server text', async () => {
    service.runAgentEventSubscription.mockRejectedValueOnce(new Error('internal diagnostic'));
    renderRunPage(linearSub);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_schedule_run_now' }));
    expect(await screen.findByText('com_ui_events_run_refused')).toBeInTheDocument();
    expect(screen.queryByText('internal diagnostic')).not.toBeInTheDocument();
    expect(service.runAgentEventSubscription).toHaveBeenCalledTimes(1);
  });

  it('surfaces connection-loading errors for an existing subscription and recovers on Retry', async () => {
    const user = userEvent.setup();
    service.getAgentEventConnections
      .mockRejectedValueOnce(new Error('connections down'))
      .mockResolvedValueOnce({ connections: [linearConnection] });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const store = createStore();

    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>
          <MemoryRouter>
            <Event id="sub-lin" onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_automations_error');
    expect(screen.queryByRole('switch', { name: 'com_ui_automations_active' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'com_ui_automations_active' })).toBeVisible(),
    );
    expect(service.getAgentEventConnections).toHaveBeenCalledTimes(2);
  });

  it('warns and disables controls when a subscription disappears on refetch', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [linearConnection] });
    service.getAgentEventSubscriptions
      .mockResolvedValueOnce({ subscriptions: [linearSub], rules: 10, placeholders: true })
      .mockResolvedValueOnce({ subscriptions: [], rules: 10, placeholders: true });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const store = createStore();

    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>
          <MemoryRouter>
            <Event id="sub-lin" onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    const activeSwitch = await screen.findByRole('switch', { name: 'com_ui_automations_active' });
    expect(activeSwitch).toBeEnabled();

    await client.invalidateQueries();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_automations_event_not_found_description',
    );
    expect(screen.getByRole('switch', { name: 'com_ui_automations_active' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_delete' })).toBeDisabled();
  });

  it('disables Tool access and Delete while an Active toggle is in flight', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [linearConnection] });
    service.getAgentEventSubscriptionGrant.mockResolvedValue({
      ...(await service.getAgentEventSubscriptionGrant('sub-lin')),
      state: 'changed',
    });
    let finish: (value: Subscription) => void = () => undefined;
    service.updateAgentEventSubscription.mockImplementationOnce(
      () =>
        new Promise<Subscription>((resolve) => {
          finish = resolve;
        }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={createStore()}>
          <MemoryRouter>
            <Event id="sub-lin" onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    const activeSwitch = await screen.findByRole('switch', { name: 'com_ui_automations_active' });
    const tools = () => screen.getAllByRole('button', { name: 'com_ui_events_grant_title' });
    const remove = () => screen.getByRole('button', { name: 'com_ui_delete' });
    await waitFor(() => expect(tools()).toHaveLength(2));
    expect(tools().every((button) => button.hasAttribute('disabled'))).toBe(false);
    expect(remove()).toBeEnabled();

    fireEvent.click(activeSwitch);
    await waitFor(() =>
      expect(tools().every((button) => button.hasAttribute('disabled'))).toBe(true),
    );
    expect(remove()).toBeDisabled();

    await act(async () => {
      finish({ ...linearSub, enabled: false, revision: 2 });
    });
    await waitFor(() =>
      expect(tools().every((button) => !button.hasAttribute('disabled'))).toBe(true),
    );
    expect(remove()).toBeEnabled();
  });

  it('does not submit with the save shortcut after the subscription disappears', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [linearConnection] });
    service.getAgentEventSubscriptions
      .mockResolvedValueOnce({ subscriptions: [linearSub], rules: 10, placeholders: true })
      .mockResolvedValueOnce({ subscriptions: [], rules: 10, placeholders: true });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={createStore()}>
          <MemoryRouter>
            <Event id="sub-lin" onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );

    const prompt = await screen.findByDisplayValue('Triage new Linear issues.');
    fireEvent.change(prompt, { target: { value: 'Triage and label new Linear issues.' } });

    await client.invalidateQueries();
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: 's', ctrlKey: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();
  });
});
