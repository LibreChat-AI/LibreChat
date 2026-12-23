import { RecoilRoot } from 'recoil';
import { createStore, Provider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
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
};
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getIntegrations: async () => ({ providers: [], accounts: [] }),
    getLangfuseConnection: async () => ({
      configured: false,
      destinations: [{ key: 'eu', baseUrl: 'https://cloud.langfuse.com' }],
    }),
    updateLangfuseConnection: (data: object) => mockHttp.updateLangfuseConnection(data),
    getChannelLinksSummary: async () => ({ providers: [] }),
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
};
const mockState: Record<keyof typeof initial, object> = { ...initial };

const answer = (value: object) =>
  value instanceof Error ? Promise.reject(value) : Promise.resolve(value);

beforeEach(() => {
  mockHttp.getStartupConfig.mockImplementation(() => answer(mockState.startup));
  mockHttp.getPullRequestConnection.mockImplementation(() => answer(mockState.pull));
  mockHttp.getAgentEventSetupAccess.mockImplementation(() => answer(mockState.access));
  mockHttp.getAgentEventSetupConnections.mockImplementation(() => answer(mockState.list));
  mockHttp.getAgentEventDeadLetters.mockImplementation(() => answer(mockState.letters));
  mockHttp.getSlackWorkspaces.mockImplementation(() => answer(mockState.slack));
  mockHttp.getDiscordGuilds.mockResolvedValue({ guilds: [] });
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
    jest.clearAllMocks();
  });

  it('keeps a pull request grant reachable after its app was removed', async () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: false, pullRequestsEnabled: true },
      pull: { connected: true, configured: false },
    });
    renderList();
    expect(await screen.findByText('com_ui_pr_account_not_in_use')).toBeInTheDocument();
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
    expect(await screen.findByText('com_ui_slack_workspaces_error')).toBeInTheDocument();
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
    await screen.findByText('octocat');
    const connected = text('com_ui_integrations_connected');
    const available = text('com_ui_integrations_available');
    for (const key of ['com_ui_pr_provider_github', 'octocat', 'com_ui_events_provider_webhooks']) {
      expect(before(connected, text(key))).toBe(true);
      expect(before(text(key), available)).toBe(true);
    }
    expect(before(available, await screen.findByText('com_ui_discord_name'))).toBe(true);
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
});
