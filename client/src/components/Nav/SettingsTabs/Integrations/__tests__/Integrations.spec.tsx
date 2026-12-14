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
  useGetAgentsConfig: () => mockAgents,
}));

const initial = {
  startup: { agentEventsEnabled: true, pullRequestsConnect: 'github' } as object,
  pull: { provider: 'github', connected: false, configured: true } as object,
  letters: {} as object,
  slack: { data: { pages: [{ configured: false, workspaces: [] }] } } as object,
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
  access: {
    isInitialLoading: false,
    data: { read: false, manage: false, use: true },
  } as object,
};
const mockState = { ...initial };

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockState.startup }),
  usePullRequestConnectionQuery: () => ({ isInitialLoading: false, data: mockState.pull }),
}));

jest.mock('~/data-provider/Events', () => ({
  useEventSetupAccess: () => mockState.access,
  useEventSetupConnections: () => ({ isInitialLoading: false, data: mockState.list }),
  useEventDeadLetters: () => mockState.letters,
  useEventTokenMutations: () => ({ remove: { isLoading: false, isError: false } }),
  useEventSetupMutations: () => ({ install: {}, mark: {}, remove: {} }),
  useEventConnectionUsage: () => ({}),
}));

jest.mock('~/components/Channels/useSlackWorkspaces', () => ({
  useSlackWorkspaces: () => mockState.slack,
}));
const mockDiscord = { available: true, hasApplications: false, query: { isInitialLoading: false } };
jest.mock('~/components/Channels/discord/queries', () => ({
  useDiscordApplications: () => mockDiscord,
}));
jest.mock('~/components/Nav/Settings/ConnectedAccounts', () => ({
  ...jest.requireActual('~/components/Nav/Settings/ConnectedAccounts'),
  __esModule: true,
  default: () => <div data-testid="pull-account" />,
}));
jest.mock('~/components/Channels/discord/Settings', () => () => <p data-testid="discord" />);
jest.mock('~/components/Channels/Workspaces', () => () => <div data-testid="slack-row" />);
jest.mock('~/components/Events/Letters', () => () => <div data-testid="letters" />);
jest.mock('~/components/Events/Sources', () => () => <div data-testid="sources" />);

function renderList(store = createStore()) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Provider store={store}>
        <Integrations />
      </Provider>
    </QueryClientProvider>,
  );
}

describe('Integrations', () => {
  afterEach(() => Object.assign(mockState, initial));

  it('keeps a pull request grant reachable after its app was removed', () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: false },
      pull: { connected: true, configured: false },
    });
    renderList();
    expect(screen.getByTestId('pull-account')).toBeInTheDocument();
  });

  it('lists no GitHub entry when the deployment offers only Linear', () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: true },
      access: { isInitialLoading: false, data: { read: true, manage: true, use: true } },
      list: { connections: [], providers: [{ provider: 'linear', configured: true }] },
    });
    renderList();
    expect(screen.getByTestId('integration-linear')).toBeInTheDocument();
    expect(screen.queryByTestId('integration-github')).not.toBeInTheDocument();
  });

  it('lists GitHub for a manager when an older server answers without a provider list', () => {
    Object.assign(mockState, {
      startup: { agentEventsEnabled: true },
      access: { isInitialLoading: false, data: { read: true, manage: true, use: true } },
      list: { connections: [], configured: true, ingress: 'https://chat.acme.dev/hook' },
    });
    renderList();
    expect(screen.getByTestId('integration-github')).toBeInTheDocument();
  });

  it('keeps Slack listed when its workspaces fail to load, so its row can offer Retry', () => {
    Object.assign(mockState, { slack: { isError: true } });
    renderList();
    expect(screen.getByTestId('slack-row')).toBeInTheDocument();
  });

  it.each([
    { listed: 'beside providers', state: {} },
    {
      listed: 'with no provider listed',
      state: { startup: { agentEventsEnabled: true }, list: { connections: [] } },
    },
  ])('keeps failed deliveries reachable $listed', ({ state }) => {
    Object.assign(mockState, {
      access: { isInitialLoading: false, data: { read: true, manage: false, use: true } },
      letters: { isError: true },
      ...state,
    });
    renderList();
    expect(screen.getByTestId('letters')).toBeInTheDocument();
  });

  it('offers Retry when reading event access fails', () => {
    const refetch = jest.fn();
    Object.assign(mockState, { access: { isError: true, refetch } });
    renderList();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('lists what is connected under Connected and the rest under Available', () => {
    renderList();
    const text = (key: string) => screen.getByText(key);
    const before = (a: HTMLElement, b: HTMLElement) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    const connected = text('com_ui_integrations_connected');
    const available = text('com_ui_integrations_available');
    for (const key of ['com_ui_pr_provider_github', 'octocat']) {
      expect(before(connected, text(key))).toBe(true);
      expect(before(text(key), available)).toBe(true);
    }
    expect(before(available, screen.getByTestId('discord'))).toBe(true);
  });

  it('keeps webhook sources manageable from the list', async () => {
    renderList();
    fireEvent.click(screen.getByTestId('integration-webhook'));
    expect(await screen.findByTestId('sources')).toBeInTheDocument();
  });

  it('opens the provider a deep link asks for, once', async () => {
    const store = createStore();
    store.set(eventConnectionsDialogAtom, { nonce: 1, provider: 'github' });
    renderList(store);
    expect(await screen.findByTestId('integration-dialog-github')).toBeInTheDocument();
    await waitFor(() => expect(store.get(eventConnectionsDialogAtom)).toBeNull());
  });
});
