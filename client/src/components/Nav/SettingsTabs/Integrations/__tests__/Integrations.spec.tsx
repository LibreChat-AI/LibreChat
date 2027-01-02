import { RecoilRoot } from 'recoil';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { eventConnectionsDialogAtom } from '~/components/Events/state';
import Integrations from '../Integrations';

const discordConfig = { channels: { enabled: true, discord: { enabled: true } } };
const mockAgents: { agentsConfig?: object; endpointsConfig?: object } = {
  agentsConfig: discordConfig,
  endpointsConfig: {},
};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useClockFormat: () => false,
  useCopyToClipboard: () => jest.fn(),
  useGetAgentsConfig: () => mockAgents,
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'u1' } }) }));

const mockHttp = {
  connectIntegration: jest.fn(),
  clearIntegrationNotice: jest.fn(),
  updateLangfuseConnection: jest.fn(),
  getStartupConfig: jest.fn(),
  getPullRequestConnection: jest.fn(),
  getAgentEventSetupAccess: jest.fn(),
  getAgentEventSetupConnections: jest.fn(),
  getAgentEventDeadLetters: jest.fn(),
  getSlackWorkspaces: jest.fn(),
  getDiscordApplications: jest.fn(),
  getAgentEventSources: jest.fn(),
  getDiscordGuilds: jest.fn(),
  getDiscordCommands: jest.fn(),
  getChannelLinksSummary: jest.fn(),
  getLangfuseConnection: jest.fn(),
};
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    connectIntegration: (...args: unknown[]) => mockHttp.connectIntegration(...args),
    clearIntegrationNotice: (id?: string) => mockHttp.clearIntegrationNotice(id),
    getIntegrations: async () => mockState.integrations,
    getLangfuseConnection: () => mockHttp.getLangfuseConnection(),
    updateLangfuseConnection: (data: object) => mockHttp.updateLangfuseConnection(data),
    getChannelLinksSummary: () => mockHttp.getChannelLinksSummary(),
    getChannelProviderLinks: async () => ({ items: [] }),
    getDiscordCommands: () => mockHttp.getDiscordCommands(),
    getStartupConfig: (...args: unknown[]) => mockHttp.getStartupConfig(...args),
    getPullRequestConnection: () => mockHttp.getPullRequestConnection(),
    getAgentEventSetupAccess: () => mockHttp.getAgentEventSetupAccess(),
    getAgentEventSetupConnections: () => mockHttp.getAgentEventSetupConnections(),
    getAgentEventDeadLetters: () => mockHttp.getAgentEventDeadLetters(),
    getSlackWorkspaces: () => mockHttp.getSlackWorkspaces(),
    getDiscordApplications: () => mockHttp.getDiscordApplications(),
    getAgentEventSources: () => mockHttp.getAgentEventSources(),
    getDiscordGuilds: () => mockHttp.getDiscordGuilds(),
  },
}));

/** What each endpoint answers; a value of `Error` makes that request fail. */
const initial = {
  startup: { agentEventsEnabled: true, pullRequestsConnect: 'github' } as object,
  pull: { provider: 'github', connected: false, configured: true } as object,
  letters: { items: [], total: 0 } as object,
  slack: { configured: false, workspaces: [] } as object,
  list: {
    connections: [
      {
        id: 'c1',
        provider: 'github',
        kind: 'github_token',
        account: { id: '1', name: 'octocat' },
        status: 'active',
      },
    ],
  } as object,
  access: { read: false, manage: false, use: true } as object,
  integrations: { providers: [], accounts: [] } as object,
};
const mockState: Record<keyof typeof initial, object> = { ...initial };

const answer = (value: object) =>
  value instanceof Error ? Promise.reject(value) : Promise.resolve(value);

const destinations = [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }];

beforeEach(() => {
  mockHttp.getLangfuseConnection.mockResolvedValue({ configured: false, destinations });
  mockHttp.getStartupConfig.mockImplementation(() => answer(mockState.startup));
  mockHttp.getPullRequestConnection.mockImplementation(() => answer(mockState.pull));
  mockHttp.getAgentEventSetupAccess.mockImplementation(() => answer(mockState.access));
  mockHttp.getAgentEventSetupConnections.mockImplementation(() => answer(mockState.list));
  mockHttp.getAgentEventDeadLetters.mockImplementation(() => answer(mockState.letters));
  mockHttp.getSlackWorkspaces.mockImplementation(() => answer(mockState.slack));
  mockHttp.getDiscordGuilds.mockResolvedValue({ guilds: [] });
  mockHttp.getDiscordCommands.mockResolvedValue({ state: 'registered' });
  mockHttp.getChannelLinksSummary.mockResolvedValue({ providers: [] });
  mockHttp.getAgentEventSources.mockResolvedValue({
    configured: true,
    sources: [
      { id: 's1', name: 'Deploy events', url: 'https://x.test/hook/s1', status: 'active' },
      { id: 's2', name: 'CI alerts', url: 'https://x.test/hook/s2', status: 'active' },
    ],
  });
  mockHttp.getDiscordApplications.mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/api/channels/discord/oauth/callback' },
  });
});

function renderList(store = createStore()) {
  return render(
    <RecoilRoot>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })}
      >
        <Provider store={store}>
          <Integrations />
        </Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}

const manager = { read: true, manage: true, use: true };

describe('Integrations', () => {
  afterEach(() => {
    Object.assign(mockState, initial);
    mockAgents.agentsConfig = discordConfig;
  });

  it('reconnects only the eligible account even if another disconnect failed and pull status is offline', async () => {
    const account = {
      provider: 'github',
      status: 'expired',
      account: { login: 'sam' },
      defaults: { pulls: false },
      features: { pulls: true },
    };
    mockState.pull = new Error('offline');
    mockState.integrations = {
      providers: [{ provider: 'github', features: ['pulls'] }],
      accounts: [
        { ...account, id: 'left', disconnectFailed: true },
        { ...account, id: 'right', account: { login: 'pat' } },
      ],
    };
    const popup = { closed: false, location: { href: '' }, close: jest.fn() };
    const open = jest.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    mockHttp.connectIntegration.mockRejectedValueOnce(new Error('offline'));
    try {
      renderList();
      expect(await screen.findByText('com_ui_pr_account_status_error')).toBeVisible();
      await userEvent.click(
        await screen.findByRole('button', { name: 'com_ui_integrations_account_reconnect' }),
      );
      await waitFor(() =>
        expect(mockHttp.connectIntegration).toHaveBeenCalledWith('github', {
          features: ['pulls'],
          account: 'right',
        }),
      );
    } finally {
      open.mockRestore();
    }
  });

  it('keeps a pull request grant reachable after its app was removed', async () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: false, pullRequestsEnabled: true },
      pull: { connected: true, configured: false },
    });
    renderList();
    expect(await screen.findByText('com_ui_pr_account_not_in_use')).toBeInTheDocument();
  });

  it('says a connected account is not in use when the server offers GitHub no longer', async () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: false },
      integrations: {
        providers: [],
        accounts: [
          {
            id: 'a1',
            provider: 'github',
            account: { id: '1', login: 'octocat' },
            features: { pulls: true, events: false, tools: false },
            defaults: { pulls: true, events: false, tools: false },
            status: 'expired',
          },
        ],
      },
    });
    renderList();
    expect(await screen.findByText('com_ui_pr_account_not_in_use')).toBeInTheDocument();
    expect(
      screen.queryByText('com_ui_integrations_account_reconnect_needed'),
    ).not.toBeInTheDocument();
  });

  it.each(['github', 'gitlab'])(
    'lists the %s account by its login once the server knows it',
    async (provider) => {
      const startup = { pullRequestsConnect: provider };
      const pull = { provider, connected: true, configured: true };
      Object.assign(mockState, { startup, pull: { ...pull, naming: true } });
      renderList();
      await screen.findByTestId(`integration-${provider}`);
      expect(screen.queryByText('mona-lane')).not.toBeInTheDocument();
      /** The provider was still being asked: the list reads again by itself, then stops. */
      mockState.pull = { ...pull, account: { login: 'mona-lane' } };
      expect(
        await screen.findByText('mona-lane', undefined, { timeout: 3000 }),
      ).toBeInTheDocument();
      const reads = mockHttp.getPullRequestConnection.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(mockHttp.getPullRequestConnection).toHaveBeenCalledTimes(reads);
    },
  );

  it('keeps an ended sign-in with the connected ones and says it needs a reconnect', async () => {
    Object.assign(mockState, {
      startup: { pullRequestsConnect: 'gitlab' },
      pull: {
        provider: 'gitlab',
        connected: false,
        configured: true,
        expired: true,
        account: { login: 'mona-lane' },
      },
    });
    renderList();
    expect(await screen.findByText('mona-lane')).toBeInTheDocument();
    expect(screen.getByText('com_ui_integrations_account_reconnect_needed')).toBeInTheDocument();
    expect(screen.getByTestId('integration-gitlab')).toHaveTextContent('com_ui_manage');
  });

  it('lists no GitHub entry when the deployment offers only Linear', async () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: true },
      access: manager,
      list: { connections: [], providers: [{ provider: 'linear', configured: true }] },
    });
    renderList();
    expect(await screen.findByTestId('integration-linear')).toBeInTheDocument();
    expect(screen.queryByTestId('integration-github')).not.toBeInTheDocument();
  });

  it('lists GitHub for a manager when an older server answers without a provider list', async () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: true },
      access: manager,
      list: { connections: [], configured: true, ingress: 'https://chat.acme.dev/hook' },
    });
    renderList();
    expect(await screen.findByTestId('integration-github')).toBeInTheDocument();
  });

  it('keeps Slack listed when its workspaces fail to load, so its row can offer Retry', async () => {
    Object.assign(mockState, { slack: new Error('down') });
    renderList();
    expect(await screen.findByText('com_ui_slack_workspaces_load_error')).toBeInTheDocument();
    /* Opening the dialog reads the list again, which must not take the row and dialog away. */
    const row = screen.getByRole('region', { name: 'com_ui_slack_workspaces_title' });
    await userEvent.click(within(row).getByRole('button', { name: 'com_ui_manage' }));
    expect(
      await screen.findByRole('dialog', { name: 'com_ui_slack_workspaces_title' }),
    ).toBeInTheDocument();
  });

  it('keeps a disabled Discord listed when its stored apps fail to load', async () => {
    mockAgents.agentsConfig = {};
    mockHttp.getDiscordApplications.mockRejectedValue(new Error('down'));
    renderList();
    expect(await screen.findByText('com_ui_discord_inventory_error')).toBeInTheDocument();
  });

  it.each([
    { listed: 'beside providers', state: {} },
    {
      listed: 'with no provider listed',
      state: { startup: { agentEventsEnabled: true }, list: { connections: [] } },
    },
  ])('keeps failed deliveries reachable $listed', async ({ state }) => {
    Object.assign(mockState, {
      access: { read: true, manage: false, use: true },
      letters: new Error('down'),
      ...state,
    });
    renderList();
    expect(await screen.findByText('com_ui_events_dead_error')).toBeInTheDocument();
  });

  it('offers Retry when reading event access fails', async () => {
    Object.assign(mockState, { access: new Error('down') });
    renderList();
    const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
    Object.assign(mockState, { access: manager });
    fireEvent.click(retry);
    await waitFor(() => expect(mockHttp.getAgentEventSetupAccess).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('integration-webhook')).toBeInTheDocument();
  });

  it('lists what is connected under Connected and the rest under Available', async () => {
    renderList();
    const text = (key: string) => screen.getByText(key);
    const before = (a: HTMLElement, b: HTMLElement) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const shared = await screen.findByText('com_ui_integrations_github_shared');
    const connected = text('com_ui_integrations_connected');
    const available = text('com_ui_integrations_available');
    expect(before(connected, shared)).toBe(true);
    for (const key of ['com_ui_pr_provider_github', 'com_ui_events_provider_webhooks']) {
      expect(before(connected, text(key))).toBe(true);
      expect(before(text(key), available)).toBe(true);
    }
    expect(before(available, await screen.findByText('com_ui_discord_name'))).toBe(true);
  });

  it.each([
    { provider: 'slack', works: true },
    { provider: 'slack', works: false },
    { provider: 'discord', works: true },
    { provider: 'discord', works: false },
  ])(
    'explains $provider linking once in the linked accounts, only if it works: $works',
    async ({ provider, works }) => {
      const slack = provider === 'slack';
      Object.assign(mockState, {
        slack: {
          configured: true,
          canManage: true,
          workspaces: [
            {
              workspaceId: 'w1',
              appId: 'A1',
              teamId: 'T1',
              teamName: 'Engineering',
              scopes: [],
              status: works ? 'active' : 'disconnected',
            },
          ],
        },
      });
      mockHttp.getChannelLinksSummary.mockResolvedValue({
        providers: [{ provider, activeCount: 1, attentionCount: 0, status: 'active' }],
      });
      mockHttp.getDiscordApplications.mockResolvedValue({
        applications: [{ applicationId: '1', name: 'Support', revision: 'r1' }],
        setup: { oauthCallbackUrl: 'https://chat.test/callback' },
      });
      mockHttp.getDiscordGuilds.mockResolvedValue({
        guilds: works
          ? [
              {
                installationId: 'i1',
                applicationId: '1',
                guildId: 'g1',
                name: 'Team',
                state: 'active',
              },
            ]
          : [],
      });
      renderList();
      const hint = `com_ui_channel_link_hint_${provider}`;
      fireEvent.click(await screen.findByRole('button', { name: /com_ui_channel_links_manage/ }));
      const row = await screen.findByRole('button', {
        name: slack ? /^com_ui_(manage|slack_setup)$/ : 'com_ui_discord_manage_apps',
      });
      await waitFor(() => expect(row).toBeEnabled());
      if (works) expect(await screen.findByText(hint)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_channel_link_accept' })).toBeNull();

      fireEvent.click(row);
      /* The nested dialog has read its list once it offers the row's Manage button. */
      await screen.findByRole('button', {
        name: slack ? /com_ui_slack_manage_named/ : /com_ui_discord_manage_named/,
      });
      if (!slack) await waitFor(() => expect(mockHttp.getDiscordCommands).toHaveBeenCalled());
      expect(screen.queryAllByText(hint)).toHaveLength(works ? 1 : 0);
    },
  );

  it.each([
    { state: 'not_configured', connection: { configured: false } },
    {
      state: 'not_verified',
      connection: { configured: true, enabled: true, destination: 'eu', publicKey: 'example' },
    },
  ])('explains the Langfuse dot on hover and on focus: $state', async ({ state, connection }) => {
    Object.assign(mockState, { startup: { langfuseConnectionAccess: true } });
    mockHttp.getLangfuseConnection.mockResolvedValue({ ...connection, destinations });
    renderList();
    const name = `com_ui_langfuse_status_${state}`;
    const tile = await screen.findByRole('img', { name });

    fireEvent.mouseEnter(tile);
    fireEvent.mouseMove(tile, { screenX: 10, screenY: 10 });
    fireEvent.mouseMove(tile, { screenX: 20, screenY: 20 });
    expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
      name,
    );
    fireEvent.mouseLeave(tile);
    fireEvent.mouseMove(document.body, { screenX: 900, screenY: 900 });
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

    await userEvent.tab();
    expect(tile).toHaveFocus();
    expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
      name,
    );
    /** The name already says it, so the tooltip must not be read as a description as well. */
    expect(tile).not.toHaveAccessibleDescription();
  });

  it('saves a connection from the Langfuse dialog', async () => {
    Object.assign(mockState, { startup: { langfuseConnectionAccess: true } });
    mockHttp.updateLangfuseConnection.mockResolvedValue({
      configured: true,
      enabled: true,
      destination: 'eu',
      publicKey: 'example',
    });
    renderList();
    fireEvent.click(await screen.findByTestId('integration-langfuse'));
    expect(
      await screen.findByRole('dialog', { name: 'com_ui_settings_section_langfuse' }),
    ).toBeVisible();
    fireEvent.click(await screen.findByTestId('langfuse-destination'));
    fireEvent.click(await screen.findByRole('option', { name: /eu - https/ }));
    fireEvent.change(screen.getByLabelText('com_ui_langfuse_public_key'), {
      target: { value: 'example' },
    });
    fireEvent.change(screen.getByLabelText(/com_ui_langfuse_secret_key/), {
      target: { value: 'test-secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(mockHttp.updateLangfuseConnection).toHaveBeenCalledWith({
        enabled: true,
        destination: 'eu',
        publicKey: 'example',
        secretKey: 'test-secret',
      }),
    );
  });

  it('keeps webhook sources manageable from the list', async () => {
    Object.assign(mockState, { access: manager });
    renderList();
    fireEvent.click(await screen.findByTestId('integration-webhook'));
    expect(await screen.findByRole('button', { name: 'Deploy events' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('opens the provider a deep link asks for, once', async () => {
    const store = createStore();
    store.set(eventConnectionsDialogAtom, { nonce: 1, provider: 'github' });
    renderList(store);
    expect(await screen.findByTestId('integration-dialog-github')).toBeInTheDocument();
    await waitFor(() => expect(store.get(eventConnectionsDialogAtom)).toBeNull());
  });

  it('closes the GitHub dialog cleanly when dismissing the cleanup warning removes the only row', async () => {
    mockAgents.agentsConfig = {};
    mockHttp.clearIntegrationNotice.mockImplementation(async () => {
      mockState.integrations = { providers: [], accounts: [] };
    });
    Object.assign(mockState, {
      startup: { agentEventsEnabled: false },
      pull: { connected: false, configured: false },
      integrations: { providers: [], accounts: [], cleanupFailed: true },
    });
    renderList();
    await userEvent.click(await screen.findByTestId('integration-github'));
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByText('com_ui_integrations_empty')).toBeVisible();
    expect(screen.queryByTestId('integration-dialog-github')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });
});
