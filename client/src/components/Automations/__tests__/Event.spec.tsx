import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, SUBSCRIPTION_SHAPES } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConnectionChoice, RunGrantView, Subscription } from 'librechat-data-provider';
import { leaveGuardAtom, leaveForProvider } from '~/components/Workspace/Page/guard';
import Event from '../Event';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthenticated: true, user: { id: 'user-1' } }),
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

jest.mock('~/hooks/Agents/useCodeWorkspace', () => () => ({ visible: false, environments: [] }));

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
    getAgentEventSubscriptionWatches: async () => ({ watches: [] }),
    getIntegrations: async () => ({ accounts: [], providers: [] }),
    getAgentEventSetupConnections: async () => ({ connections: [] }),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionOffer: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    getAgentEventSubscriptionReceipt: jest.fn(),
    createAgentEventSubscription: jest.fn(),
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
    sessionStorage.clear();
    history.replaceState(null, '', location.pathname);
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
    service.getAgentEventSubscriptionReceipt.mockResolvedValue({ status: 'pending' });
    service.getAgentEventSubscriptionOffer.mockResolvedValue({
      state: 'missing',
      revision: null,
      expiresAtMs: null,
      targets: [],
      allowed: {},
      changed: {},
      asking: {},
      tools: { offered: [], allowed: [] },
      everything: false,
      approval: false,
      required: false,
      requireAfterMs: null,
      offer: null,
    });
  });

  function renderRunPage(
    subscription: Subscription,
    manualRuns = true,
    connection = linearConnection,
  ) {
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [subscription],
      manualRuns,
    });
    service.getAgentEventConnections.mockResolvedValue({ connections: [connection] });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const store = createStore();
    const view = render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>
          <MemoryRouter>
            <Event id={subscription.id} onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );
    return {
      ...view,
      guard: () => store.get(leaveGuardAtom),
      connect: () => act(() => leaveForProvider('#install', store.get(leaveGuardAtom))),
    };
  }

  it('asks with the leave dialog on a provider trip when dirty, and keeps nothing in storage', async () => {
    const page = renderRunPage(linearSub);
    const prompt = await screen.findByDisplayValue(linearSub.prompt);
    expect(page.guard()).toBeNull();

    fireEvent.change(prompt, { target: { value: 'Unfinished instructions' } });
    page.connect();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_keep' }),
    );
    expect(prompt).toHaveValue('Unfinished instructions');
    expect(sessionStorage.length).toBe(0);

    page.connect();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    expect(window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }))).toBe(true);
    expect(sessionStorage.length).toBe(0);
  });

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

  it('finds the accepted delivery after delayed admission without polling the list', async () => {
    jest.useFakeTimers();
    try {
      service.runAgentEventSubscription.mockResolvedValueOnce({ key: 'accepted' });
      service.getAgentEventSubscriptionReceipt
        .mockResolvedValueOnce({ status: 'pending' })
        .mockResolvedValueOnce({ status: 'admitted', conversationId: 'manual-chat' });
      service.getAgentEventSubscriptionRuns
        .mockResolvedValueOnce({ runs: [] })
        .mockResolvedValueOnce({
          runs: [
            {
              key: 'accepted',
              status: 'started',
              firedAt: '2026-12-06T00:00:00Z',
              conversationId: 'manual-chat',
            },
          ],
        });
      renderRunPage(linearSub);
      const button = await screen.findByRole('button', { name: 'com_ui_schedule_run_now' });
      expect(service.getAgentEventSubscriptionReceipt).not.toHaveBeenCalled();
      const lists = service.getAgentEventSubscriptions.mock.calls.length;
      fireEvent.click(button);
      await screen.findByText('com_ui_events_run_queued');
      await waitFor(() =>
        expect(service.getAgentEventSubscriptionReceipt).toHaveBeenCalledTimes(1),
      );
      expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByRole('link', { name: /com_ui_events_run_open/ }),
      ).not.toBeInTheDocument();
      await act(async () => jest.advanceTimersByTimeAsync(1500));
      const link = await screen.findByRole('link', { name: 'com_ui_events_run_open' });
      expect(link).toHaveAttribute('href', '/c/manual-chat');
      expect(await screen.findByTestId('event-last-run')).toHaveTextContent(
        'com_ui_events_activity_run_started',
      );
      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(
        service.getAgentEventSubscriptionReceipt.mock.calls.map(([id, key]) => [id, key]),
      ).toEqual([
        [linearSub.id, 'accepted'],
        [linearSub.id, 'accepted'],
      ]);
      expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(2);
      expect(service.getAgentEventSubscriptions).toHaveBeenCalledTimes(lists);
      expect(button).not.toBeDisabled();
      await act(async () => fireEvent.click(link));
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the hourly-cap receipt without a chat link or more polling', async () => {
    jest.useFakeTimers();
    try {
      service.runAgentEventSubscription.mockResolvedValueOnce({ key: 'capped' });
      service.getAgentEventSubscriptionReceipt
        .mockResolvedValueOnce({ status: 'pending' })
        .mockResolvedValueOnce({ status: 'skipped_cap' });
      renderRunPage(linearSub);
      const button = await screen.findByRole('button', { name: 'com_ui_schedule_run_now' });
      fireEvent.click(button);
      await screen.findByText('com_ui_events_run_queued');
      await act(async () => jest.advanceTimersByTimeAsync(1500));
      expect(await screen.findByText('com_ui_events_activity_run_skipped_cap')).toBeInTheDocument();
      expect(
        screen.queryByRole('link', { name: /com_ui_events_run_open/ }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText('com_ui_events_manual_unconfirmed')).not.toBeInTheDocument();
      expect(button).not.toBeDisabled();
      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(service.getAgentEventSubscriptionReceipt).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops at the bound and keeps an honest pending message', async () => {
    jest.useFakeTimers();
    try {
      service.runAgentEventSubscription.mockResolvedValueOnce({ key: 'pending' });
      renderRunPage(linearSub);
      const button = await screen.findByRole('button', { name: 'com_ui_schedule_run_now' });
      fireEvent.click(button);
      await screen.findByText('com_ui_events_run_queued');
      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(await screen.findByText('com_ui_events_manual_unconfirmed')).toBeInTheDocument();
      expect(button).not.toBeDisabled();
      expect(service.getAgentEventSubscriptionReceipt).toHaveBeenCalledTimes(12);
      expect(service.getAgentEventSubscriptionRuns).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts an in-flight receipt and cancels polling when the editor closes', async () => {
    jest.useFakeTimers();
    try {
      service.runAgentEventSubscription.mockResolvedValueOnce({ key: 'pending' });
      service.getAgentEventSubscriptionReceipt.mockImplementationOnce(() => new Promise(() => {}));
      const { unmount } = renderRunPage(linearSub);
      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_schedule_run_now' }));
      await waitFor(() =>
        expect(service.getAgentEventSubscriptionReceipt).toHaveBeenCalledTimes(1),
      );
      const signal = service.getAgentEventSubscriptionReceipt.mock.calls[0][2].signal;
      unmount();
      expect(signal?.aborted).toBe(true);
      await act(async () => jest.advanceTimersByTimeAsync(30_000));
      expect(service.getAgentEventSubscriptionReceipt).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a safe failure without retrying or showing server text', async () => {
    service.runAgentEventSubscription.mockRejectedValueOnce(new Error('internal diagnostic'));
    renderRunPage(linearSub);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_schedule_run_now' }));
    expect(await screen.findByText('com_ui_events_manual_queue_error')).toBeInTheDocument();
    expect(screen.queryByText('internal diagnostic')).not.toBeInTheDocument();
    expect(service.runAgentEventSubscription).toHaveBeenCalledTimes(1);
  });

  it('names the new automation when its connections cannot load', async () => {
    service.getAgentEventConnections.mockRejectedValueOnce(new Error('connections down'));
    renderRunPage({ ...linearSub, id: 'new' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_automations_item_load_error',
    );
  });

  it('does not ask a refused request again by itself beside one that may answer later', async () => {
    jest.useFakeTimers();
    service.getAgentEventSubscriptions.mockRejectedValue({
      isAxiosError: true,
      response: { status: 500 },
    });
    service.getAgentEventConnections.mockRejectedValue({
      isAxiosError: true,
      response: { status: 403 },
    });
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

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_automations_item_load_error',
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    for (let second = 0; second < 60; second++) {
      await act(async () => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(service.getAgentEventConnections).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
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

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_automations_item_load_error',
    );
    expect(screen.queryByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeVisible(),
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

    const activeSwitch = await screen.findByRole('switch', { name: 'com_ui_schedule_enabled' });
    expect(activeSwitch).toBeEnabled();

    await client.invalidateQueries();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_automations_event_not_found_description',
    );
    expect(screen.getByRole('switch', { name: 'com_ui_schedule_enabled' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_delete' })).toBeDisabled();
  });

  it('disables Tool access and Delete while an Active toggle is in flight', async () => {
    service.getAgentEventConnections.mockResolvedValue({ connections: [linearConnection] });
    service.getAgentEventSubscriptionGrant.mockResolvedValue({
      ...(await service.getAgentEventSubscriptionGrant('sub-lin')),
      state: 'changed',
      tools: { offered: ['web_search'], allowed: [] },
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

    const activeSwitch = await screen.findByRole('switch', { name: 'com_ui_schedule_enabled' });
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

  describe('the tool access a save renews', () => {
    const shown = async (overrides: Partial<RunGrantView>) =>
      service.getAgentEventSubscriptionGrant.mockResolvedValue({
        ...(await service.getAgentEventSubscriptionGrant('sub-lin')),
        everything: false,
        offer: { digest: 'offer-1', maxLifetimeHours: 168 },
        tools: { offered: ['web_search', 'file_search'], allowed: ['web_search'] },
        ...overrides,
      });
    const renewal = { lifetimeHours: 24, tools: ['web_search'] };
    const saveButton = () => screen.getAllByRole('button', { name: 'com_ui_save' })[0];

    it('names the tools, and sends the access it showed with the edit', async () => {
      await shown({ renewal });
      service.updateAgentEventSubscription.mockResolvedValue({ ...linearSub, revision: 2 });
      renderRunPage(linearSub, false);
      const list = await screen.findByRole('list', { name: 'com_ui_events_grant_title' });
      expect(list).toHaveTextContent('com_ui_web_search');
      expect(list).not.toHaveTextContent('com_ui_tool_name_file_search');
      fireEvent.change(screen.getByDisplayValue(linearSub.prompt), { target: { value: 'New.' } });
      await userEvent.click(saveButton());
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-lin', {
        prompt: 'New.',
        expectedRevision: 1,
        authorization: { offerDigest: 'offer-1', expectedRevision: 'grant-1' },
      });
    });

    it('can be saved back once it ended, with nothing else changed', async () => {
      await shown({ state: 'expired', renewal });
      service.updateAgentEventSubscription.mockResolvedValue({ ...linearSub, revision: 2 });
      renderRunPage(linearSub, false);
      await waitFor(() => expect(saveButton()).toBeEnabled());
      await userEvent.click(saveButton());
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-lin', {
        expectedRevision: 1,
        authorization: { offerDigest: 'offer-1', expectedRevision: 'grant-1' },
      });
    });

    it('is not asked for where the server names nothing to renew, and the form says it ends', async () => {
      await shown({});
      service.updateAgentEventSubscription.mockResolvedValue({ ...linearSub, revision: 2 });
      renderRunPage(linearSub, false);
      expect(await screen.findByText('com_ui_events_edit_note')).toBeInTheDocument();
      expect(saveButton()).toBeDisabled();
      fireEvent.change(screen.getByDisplayValue(linearSub.prompt), { target: { value: 'New.' } });
      await userEvent.click(saveButton());
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-lin', {
        prompt: 'New.',
        expectedRevision: 1,
      });
    });

    it('is no warning for an agent with nothing to allow', async () => {
      await shown({ state: 'missing', revision: null, tools: { offered: [], allowed: [] } });
      renderRunPage(linearSub, false);
      await screen.findByRole('button', { name: 'com_ui_events_grant_title' });
      await waitFor(() => expect(service.getAgentEventSubscriptionGrant).toHaveBeenCalled());
      expect(screen.queryByText('com_ui_events_needs_grant')).not.toBeInTheDocument();
    });
  });

  it('keeps focus when replacing the only saved filter', async () => {
    renderRunPage({ ...linearSub, actors: 'write', filters: { teams: ['Design'] } });
    const field = await screen.findByDisplayValue('Design');
    await userEvent.clear(field);
    expect(field).toHaveFocus();
    await userEvent.keyboard('Support');
    expect(field).toHaveValue('Support');
  });

  it('saves an agent follow on a token without a repository filter', async () => {
    const sub: Subscription = {
      ...linearSub,
      connection: 'token',
      events: ['github.issues.closed'],
      madeBy: 'agent',
      group: { by: 'item', only: true },
      watch: true,
    };
    const prompt = 'Summarize the fix';
    service.updateAgentEventSubscription.mockResolvedValue({ ...sub, prompt, revision: 2 });
    renderRunPage(sub, false, {
      id: 'token',
      kind: 'github_token',
      provider: 'github',
      account: 'sam',
      status: 'active',
      shape: SUBSCRIPTION_SHAPES.github,
    });
    const input = await screen.findByDisplayValue(sub.prompt);
    fireEvent.change(input, { target: { value: prompt } });
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith(
        sub.id,
        expect.objectContaining({ prompt }),
      ),
    );
  });

  it('validates repositories into chips, blocks Save on bad text, and handles paste and Ctrl+S', async () => {
    const githubConnection: ConnectionChoice = {
      id: 'conn-gh',
      provider: 'github',
      account: 'acme',
      status: 'active',
      shape: SUBSCRIPTION_SHAPES.github,
    };
    const githubSub: Subscription = {
      ...linearSub,
      id: 'sub-gh',
      connection: 'conn-gh',
      events: ['github.pull_request_review.submitted'],
      filters: { repositories: ['odd saved value', 'spoke-workshop/booking'] },
    };
    service.updateAgentEventSubscription.mockResolvedValue({ ...githubSub, revision: 2 });
    renderRunPage(githubSub, false, githubConnection);

    const input = await screen.findByLabelText('com_ui_events_filter_repositories');
    const saveButton = () => screen.getAllByRole('button', { name: 'com_ui_save' })[0];

    // Already saved odd values stay visible and removable.
    expect(screen.getByText('odd saved value')).toBeVisible();
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_trigger_remove' })[0]);
    expect(screen.queryByText('odd saved value')).not.toBeInTheDocument();

    // Bad text stays in the field with error tied via aria-describedby and blocks Save and Ctrl+S.
    fireEvent.change(input, { target: { value: 'not-a-repo' } });
    expect(saveButton()).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('not-a-repo');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const errorId = input.getAttribute('aria-describedby')?.split(' ')[0];
    expect(errorId && document.getElementById(errorId)).toHaveTextContent(
      'com_ui_trigger_repo_invalid',
    );
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();

    // Pasting mixed values turns valid addresses into chips and keeps invalid ones.
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.paste(input, {
      clipboardData: {
        getData: () =>
          'https://www.github.com/acme/one/pull/12, bad-two git@github.com:acme/two.git',
      },
    });
    expect(screen.getByText('acme/one')).toBeVisible();
    expect(screen.getByText('acme/two')).toBeVisible();
    expect(input).toHaveValue('bad-two');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(saveButton()).toBeDisabled();

    // Space and comma commit valid entries; clearing invalid text restores Save.
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: 'acme/three ' } });
    expect(screen.getByText('acme/three')).toBeVisible();
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: 'acme/four,' } });
    expect(screen.getByText('acme/four')).toBeVisible();

    // Ctrl+S with valid uncommitted text commits it and saves immediately.
    fireEvent.change(input, { target: { value: 'acme/*' } });
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-gh', {
        filters: {
          repositories: [
            'spoke-workshop/booking',
            'acme/one',
            'acme/two',
            'acme/three',
            'acme/four',
            'acme/*',
          ],
        },
        expectedRevision: 1,
      }),
    );
  });

  it('requires repositories on new or emptied GitHub triggers and keeps legacy all-repository triggers editable', async () => {
    const githubConnection: ConnectionChoice = {
      id: 'conn-gh',
      provider: 'github',
      account: 'acme',
      status: 'active',
      shape: SUBSCRIPTION_SHAPES.github,
    };
    const githubSub: Subscription = {
      ...linearSub,
      id: 'sub-gh',
      connection: 'conn-gh',
      events: ['github.pull_request_review.submitted'],
      filters: { repositories: ['acme/widgets'] },
    };

    // 1. New untouched GitHub App trigger: quiet hint, no alert, Save blocked; Ctrl+S reveals alert.
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [], manualRuns: false });
    service.getAgentEventConnections.mockResolvedValue({ connections: [githubConnection] });
    const newView = render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
            logger: { log: () => {}, warn: () => {}, error: () => {} },
          })
        }
      >
        <JotaiProvider store={createStore()}>
          <MemoryRouter>
            <Event id="new" provider="github" agentId="agent-1" onLeave={jest.fn()} />
          </MemoryRouter>
        </JotaiProvider>
      </QueryClientProvider>,
    );
    const newInput = await screen.findByLabelText('com_ui_events_filter_repositories');
    expect(newInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_trigger_repo_required')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'com_ui_create' })[0]).toBeDisabled();

    fireEvent.keyDown(newInput, { key: 's', ctrlKey: true });
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_trigger_repo_required');
    expect(newInput).toHaveAttribute('aria-invalid', 'true');
    expect(service.createAgentEventSubscription).not.toHaveBeenCalled();
    newView.unmount();

    // 2. Saved trigger with repositories: emptying the list shows alert and blocks Save/Ctrl+S.
    const narrowedView = renderRunPage(githubSub, false, githubConnection);
    const narrowedInput = await screen.findByLabelText('com_ui_events_filter_repositories');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_trigger_remove' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_trigger_repo_required');
    expect(narrowedInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled();
    fireEvent.keyDown(narrowedInput, { key: 's', ctrlKey: true });
    expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();
    narrowedView.unmount();

    // 3. Saved trigger without repositories: quiet all-repositories note; add+remove returns to it; edits save.
    const legacySub: Subscription = { ...githubSub, id: 'sub-gh-all', filters: undefined };
    service.updateAgentEventSubscription.mockResolvedValue({
      ...legacySub,
      prompt: 'Updated.',
      revision: 2,
    });
    renderRunPage(legacySub, false, githubConnection);
    const legacyInput = await screen.findByLabelText('com_ui_events_filter_repositories');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_trigger_repo_all')).toBeInTheDocument();

    fireEvent.change(legacyInput, { target: { value: 'acme/widgets' } });
    fireEvent.keyDown(legacyInput, { key: 'Enter' });
    expect(screen.getByText('acme/widgets')).toBeVisible();
    expect(screen.queryByText('com_ui_trigger_repo_all')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_trigger_remove' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_trigger_repo_all')).toBeInTheDocument();

    fireEvent.change(screen.getByDisplayValue(legacySub.prompt), {
      target: { value: 'Updated.' },
    });
    const save = screen.getAllByRole('button', { name: 'com_ui_save' })[0];
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub-gh-all', {
        prompt: 'Updated.',
        expectedRevision: 1,
      }),
    );
  });
});
