import { createRef } from 'react';
import { Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, PermissionBits, QueryKeys } from 'librechat-data-provider';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import type {
  AdminConnections,
  TIntegrationList,
  TPullRequestConnection,
} from 'librechat-data-provider';
import type { ComponentProps, ReactNode } from 'react';
import { stopPullRequestSignIns } from '~/data-provider/PullRequest/signIn';
import { OAUTH_SETTLED_CHANNEL } from '~/data-provider/PullRequest/signIn';
import { leave } from '~/components/Events/pending';
import Detail from '../Detail';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupConnections: jest.fn(),
    markAgentEventConnection: jest.fn(),
    startAgentEventInstall: jest.fn(),
    getIntegrations: jest.fn(),
    connectIntegration: jest.fn(),
    clearIntegrationNotice: jest.fn(),
    createAgentEventTokenConnection: jest.fn(),
    getPullRequestConnection: jest.fn(),
    connectPullRequestAccount: jest.fn(),
    disconnectPullRequestAccount: jest.fn(),
    setIntegrationDefault: jest.fn(),
  },
}));
jest.mock('~/components/Events/pending', () => ({
  ...jest.requireActual('~/components/Events/pending'),
  leave: jest.fn(() => true),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values == null ? key : `${key}:${Object.values(values).join(',')}`,
}));
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('~/data-provider/Endpoints', () => ({
  ...jest.requireActual('~/data-provider/Endpoints'),
  useGetStartupConfig: () => ({ data: mockStartup.current }),
}));

const mockStartup: { current: object } = { current: {} };

const list = {
  tokens: true,
  connections: [
    {
      id: 'c1',
      provider: 'github',
      kind: 'github_token',
      account: { id: '1', name: 'octocat' },
      status: 'suspended',
      operatorSuspended: true,
    },
  ],
} as unknown as AdminConnections;

const none: TIntegrationList = { providers: [], accounts: [] };
const offered: TIntegrationList = {
  providers: [
    { provider: 'github', host: 'github.com', client: 'oauth_app', features: ['pulls', 'events'] },
  ],
  accounts: [],
};

const manager = { read: true, manage: true, use: true };
const member = { read: false, manage: false, use: true };

/** Rejections are part of these tests; keep React Query from logging each one. */
const logger = { log: () => undefined, warn: () => undefined, error: () => undefined };

const show = (
  props: Partial<ComponentProps<typeof Detail>> = {},
  client = new QueryClient({ logger, defaultOptions: { queries: { retry: false } } }),
) =>
  render(
    <QueryClientProvider client={client}>
      <Provider>
        <Detail
          open
          provider="github"
          access={manager}
          pull={false}
          onOpenChange={() => {}}
          triggerRef={createRef()}
          {...props}
        />
      </Provider>
    </QueryClientProvider>,
  );

beforeEach(() => {
  mockStartup.current = {};
  jest.mocked(dataService.getIntegrations).mockResolvedValue(none);
});

afterEach(() => {
  stopPullRequestSignIns();
  jest.clearAllMocks();
});

const started = {
  url: 'https://github.test/login/oauth/authorize',
  flowId: 'flow-1',
  expiresInSeconds: 600,
};
function offerSignIn() {
  jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
    tokens: true,
    connections: [],
  } as unknown as AdminConnections);
  jest.mocked(dataService.getIntegrations).mockResolvedValue(offered);
  jest.mocked(dataService.connectIntegration).mockResolvedValue(started);
  const popup = {
    closed: false,
    opener: {},
    location: { href: '' },
    close() {
      this.closed = true;
    },
  };
  jest.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  return popup;
}

describe('Detail', () => {
  it('signs in to GitHub in a popup, lists the account once it lands, and backs events with it', async () => {
    const popup = offerSignIn();
    jest.mocked(dataService.createAgentEventTokenConnection).mockResolvedValue({} as never);
    show();
    fireEvent.click(await screen.findByLabelText('com_ui_github_private_short'));
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'com_ui_github_continue',
      }),
    );
    await waitFor(() =>
      expect(popup.location.href).toBe('https://github.test/login/oauth/authorize'),
    );
    expect(dataService.connectIntegration).toHaveBeenCalledWith('github', {
      features: ['pulls', 'events'],
      privateRepos: true,
    });
    expect(popup.opener).toBeNull();
    expect(await screen.findByRole('button', { name: 'com_ui_github_waiting' })).toBeDisabled();

    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [
        {
          id: 'acct-1',
          flowId: 'flow-1',
          provider: 'github',
          account: { id: '1', login: 'octocat' },
          features: { pulls: true, events: true, tools: false },
          defaults: { pulls: true, events: false, tools: false },
          status: 'active',
        },
      ],
    } as unknown as TIntegrationList);
    // The sign-in page, in the popup, announces how the flow settled.
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: OAUTH_SETTLED_CHANNEL,
        newValue: JSON.stringify({ outcome: 'succeeded', flowId: 'flow-1', announcement: 'a1' }),
      }),
    );
    expect(await screen.findByText('octocat')).toBeInTheDocument();
    expect(screen.queryByText(/com_ui_integrations_finish_sign_in/)).not.toBeInTheDocument();
    /** One account serves pull requests without saying so. */
    expect(screen.queryByText('com_ui_integrations_used_pulls')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(dataService.createAgentEventTokenConnection).toHaveBeenCalledWith({
        integration: 'acct-1',
      }),
    );
  });

  it('lets a manager resume a token account from its own dialog and still paste a token when sign-in is offered', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue(list);
    jest.mocked(dataService.getIntegrations).mockResolvedValue(offered);
    jest.mocked(dataService.markAgentEventConnection).mockResolvedValue({} as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider>
          <Detail
            open
            provider="github"
            access={{ read: true, manage: true, use: true }}
            pull={false}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_manage octocat' }));
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_events_connection_resume' }));
    await waitFor(() =>
      expect(dataService.markAgentEventConnection).toHaveBeenCalledWith('c1', { status: 'active' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    expect(screen.getByRole('button', { name: 'com_ui_manage octocat' })).toHaveFocus();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_github_add_account' }));
    await userEvent.click(await screen.findByLabelText('com_ui_github_token'));
    expect(await screen.findByLabelText('com_ui_events_token_field')).toBeInTheDocument();
  });

  it('labels Share in a connection dialog, which has no row to reveal it', async () => {
    const access = { resourceId: 'r1', permissions: PermissionBits.SHARE };
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      ...list,
      connections: [{ ...list.connections[0], access }],
    } as AdminConnections);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_manage octocat' }));
    expect(
      await screen.findByRole('button', { name: 'com_ui_events_connection_share:octocat' }),
    ).toHaveTextContent('com_ui_share');
  });

  it('offers the authorize flow for a GitHub app that is already installed', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [],
      providers: [{ provider: 'github', configured: true }],
    } as unknown as AdminConnections);
    jest.mocked(dataService.startAgentEventInstall).mockResolvedValue({
      url: 'https://github.test/install',
      authorize: 'https://github.test/authorize',
    } as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider>
          <Detail
            open
            provider="github"
            access={{ read: true, manage: true, use: true }}
            pull={false}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'com_ui_integrations_link_install' }),
    );
    await waitFor(() =>
      expect(leave).toHaveBeenCalledWith('https://github.test/authorize', expect.any(Function)),
    );
  });

  const GITHUB = 'com_ui_pr_provider_github';
  const acme = (overrides: object = {}) => ({
    id: 'c9',
    provider: 'github',
    installation: '1',
    createdBy: 'u1',
    account: { id: '9', name: 'acme-robotics' },
    status: 'active',
    ...overrides,
  });
  const paused = acme({ status: 'suspended', operatorSuspended: true });
  /** A server with both parts of GitHub, the pull request sign-in and the app. */
  function both(
    status: Partial<TPullRequestConnection> | Error,
    connections: object[] = [acme()],
    tokens = false,
  ) {
    mockStartup.current = { pullRequestsConnect: 'github', pullRequestsEnabled: true };
    const read = jest.mocked(dataService.getPullRequestConnection);
    if (status instanceof Error) read.mockRejectedValue(status);
    else
      read.mockResolvedValue({ configured: true, provider: 'github', connected: false, ...status });
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      tokens,
      connections,
      providers: [{ provider: 'github', configured: true, ingress: '' }],
    } as unknown as AdminConnections);
  }
  const account = { login: 'mona-lane', avatar: 'https://img.test/1' };
  const connected = { connected: true, account };
  const follow = () => screen.findByTestId('integration-follow');
  const own = () => screen.findByRole('group', { name: GITHUB });

  it('shows whose account it is, the organizations, and that chats can follow', async () => {
    both(connected);
    show({ pull: true, follows: true });
    const row = await own();
    expect(await within(row).findByText('mona-lane')).toBeInTheDocument();
    expect(row.querySelector('img')).toHaveAttribute('src', 'https://img.test/1');
    fireEvent.error(row.querySelector('img') as HTMLImageElement);
    expect(within(row).getByText('mo')).toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: 'com_ui_manage_var:mona-lane' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'com_ui_integrations_your_account' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_manage acme-robotics' })).toBeInTheDocument();
    expect(await follow()).toHaveTextContent('com_ui_integrations_follow_ready');
  });

  it.each<[string, Partial<TPullRequestConnection> | Error, string, string, string | null]>([
    [
      'no name is known',
      { connected: true },
      `com_ui_integrations_connected_to:${GITHUB}`,
      `com_ui_manage_var:${GITHUB}`,
      'com_ui_integrations_follow_ready',
    ],
    [
      'not connected',
      {},
      'com_ui_pr_account_not_connected',
      `com_ui_pr_account_connect_aria:${GITHUB}`,
      'com_ui_integrations_follow_connect',
    ],
    [
      'the sign-in ended',
      { expired: true, account },
      'mona-lanecom_ui_integrations_sign_in_expired',
      'com_ui_integrations_account_reconnect_aria:mona-lane',
      'com_ui_integrations_follow_reconnect',
    ],
    [
      'the sign-in ended without a name',
      { expired: true },
      'com_ui_integrations_sign_in_expired',
      `com_ui_integrations_account_reconnect_aria:${GITHUB}`,
      'com_ui_integrations_follow_reconnect',
    ],
    [
      'the status could not be read',
      new Error('down'),
      'com_ui_integrations_account_error',
      'com_ui_retry',
      null,
    ],
  ])('account: %s', async (_label, status, text, button, line) => {
    both(status);
    show({ pull: true, follows: true });
    const row = await own();
    const role = status instanceof Error ? 'alert' : 'status';
    await waitFor(() => expect(within(row).getByRole(role)).toHaveTextContent(text));
    expect(within(row).getByRole('button', { name: button })).toBeInTheDocument();
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    if (line != null) expect(await follow()).toHaveTextContent(line);
    else expect(screen.queryByTestId('integration-follow')).not.toBeInTheDocument();
  });

  it('says a sign-in is open in another window, also after the window was closed', async () => {
    both({});
    jest.mocked(dataService.connectPullRequestAccount).mockResolvedValue({
      url: 'https://github.test/authorize',
      flowId: 'f1',
    });
    const popup = { closed: false, close: jest.fn(), opener: {}, location: { href: '' } };
    jest.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const first = show({ pull: true });
    const connect = await screen.findByRole('button', {
      name: `com_ui_pr_account_connect_aria:${GITHUB}`,
    });
    connect.focus();
    await userEvent.keyboard('{Enter}');
    const again = await screen.findByRole('button', { name: 'com_ui_integrations_start_again' });
    expect(again).toHaveFocus();
    first.unmount();
    show({ pull: true });
    expect(
      await screen.findByText(`com_ui_integrations_finish_sign_in:${GITHUB}`),
    ).toBeInTheDocument();
  });

  it('resumes a paused organization from its row and keeps the focus there', async () => {
    both(connected, [paused]);
    jest.mocked(dataService.markAgentEventConnection).mockResolvedValue({} as never);
    show({ pull: true, follows: true });
    expect(await screen.findByText('com_ui_integrations_paused')).toBeInTheDocument();
    expect(await follow()).toHaveTextContent('com_ui_integrations_follow_resume');
    both(connected);
    screen.getByRole('button', { name: 'com_ui_events_connection_resume acme-robotics' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(dataService.markAgentEventConnection).toHaveBeenCalledWith('c9', { status: 'active' }),
    );
    await waitFor(() =>
      expect(screen.queryByText('com_ui_integrations_paused')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: 'com_ui_manage acme-robotics' })).toHaveFocus();
  });

  it('offers no Resume for what only GitHub can resume', async () => {
    both(connected, [acme({ status: 'suspended', operatorSuspended: false })]);
    show({ pull: true, follows: true });
    expect(await screen.findByText(`com_ui_integrations_paused_on:${GITHUB}`)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /com_ui_events_connection_resume/ }),
    ).not.toBeInTheDocument();
    expect(await follow()).toHaveTextContent('com_ui_integrations_follow_paused');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_manage acme-robotics' }));
    expect(screen.getByRole('button', { name: 'com_ui_integrations_pause' })).toBeEnabled();
  });

  it.each([
    ['nothing installed', [], 'com_ui_integrations_app_missing', 'com_ui_integrations_follow_ask'],
    [
      'a paused organization',
      [paused],
      'com_ui_integrations_paused',
      'com_ui_integrations_follow_paused',
    ],
  ])('gives a member no button for %s', async (_label, connections, text, line) => {
    both(connected, connections);
    show({ pull: true, follows: true, access: member });
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(await follow()).toHaveTextContent(line);
    /** Their own Manage and the window's Close are all there is. */
    expect(
      screen.getAllByRole('button').map((one) => one.getAttribute('aria-label') ?? one.textContent),
    ).toEqual(['com_ui_close', 'com_ui_manage_var:mona-lane']);
  });

  it('shows someone without agent events only their account', async () => {
    both(connected);
    show({ pull: true, access: undefined });
    expect(await screen.findByText('mona-lane')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_integrations_organizations')).not.toBeInTheDocument();
    expect(screen.queryByTestId('integration-follow')).not.toBeInTheDocument();
    expect(dataService.getAgentEventSetupConnections).not.toHaveBeenCalled();
  });

  it('offers both ways to add an organization by keyboard', async () => {
    both(connected);
    jest.mocked(dataService.startAgentEventInstall).mockResolvedValue({
      url: 'https://github.test/install',
      authorize: 'https://github.test/authorize',
    } as never);
    show({ pull: true });
    const add = await screen.findByRole('button', { name: 'com_ui_github_add_org' });
    expect(screen.getByRole('button', { name: 'com_ui_integrations_link_install' })).toBeEnabled();
    add.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(leave).toHaveBeenCalledWith('https://github.test/install', expect.any(Function)),
    );
  });

  it('stops a cancelled start but keeps listening if GitHub isolates the next popup', async () => {
    const cancelled = offerSignIn();
    const pending = Promise.withResolvers<typeof started>();
    jest.mocked(dataService.connectIntegration).mockReturnValueOnce(pending.promise);
    show();
    const proceed = await screen.findByRole('button', { name: 'com_ui_github_continue' });
    await userEvent.click(proceed);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    pending.resolve(started);
    await waitFor(() => expect(cancelled.closed).toBe(true));
    expect(cancelled.location.href).toBe('');
    const popup = offerSignIn();
    await userEvent.click(proceed);
    expect(await screen.findByRole('button', { name: 'com_ui_github_waiting' })).toBeDisabled();
    popup.closed = true;
    expect(await screen.findByRole('button', { name: 'com_ui_github_continue' })).toBeEnabled();
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: OAUTH_SETTLED_CHANNEL,
        newValue: JSON.stringify({
          outcome: 'failed',
          flowId: started.flowId,
          error: 'connect_failed',
        }),
      }),
    );
    expect(await screen.findByText('com_ui_pr_account_connect_error')).toBeVisible();
  });

  it('keeps a token draft alongside Retry after a failed account refresh', async () => {
    both({}, [], true);
    const client = new QueryClient({ logger });
    const read = jest.mocked(dataService.getIntegrations).mockResolvedValue(offered);
    show({}, client);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_github_add_account' }));
    await userEvent.click(await screen.findByLabelText('com_ui_github_token'));
    const token = await screen.findByLabelText('com_ui_events_token_field');
    await userEvent.type(token, 'draft');
    read.mockRejectedValueOnce(new Error('offline'));
    await client.invalidateQueries([QueryKeys.integrations]);
    expect(await screen.findByRole('button', { name: 'com_ui_retry' })).toBeEnabled();
    expect(screen.getByLabelText('com_ui_events_token_field')).toHaveValue('draft');
  });

  it('offers retry instead of a disconnected account when GitHub accounts cannot load', async () => {
    both({}, []);
    jest.mocked(dataService.getIntegrations).mockRejectedValueOnce(new Error('offline'));
    show({ pull: true });
    expect(await screen.findByText('com_ui_integrations_accounts_error')).toBeVisible();
    expect(screen.queryByText('com_ui_pr_account_not_connected')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('com_ui_pr_account_not_connected')).toBeVisible();
  });

  it('says what could not be read and reads it again', async () => {
    both(connected);
    const read = jest.mocked(dataService.getAgentEventSetupConnections);
    read.mockRejectedValueOnce(new Error('down'));
    show({ pull: true, follows: true });
    expect(await screen.findByText('com_ui_events_connections_error')).toBeInTheDocument();
    expect(screen.queryByTestId('integration-follow')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('acme-robotics')).toBeInTheDocument();
  });

  it('says which of several accounts serves pull requests, and lets another take over', async () => {
    both({});
    const one = (id: string, login: string, pulls: boolean) => ({
      id,
      provider: 'github',
      account: { id, login },
      features: { pulls: true, events: false, tools: false },
      defaults: { pulls, events: false, tools: false },
      status: 'active',
    });
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [one('a1', 'mona-lane', true), one('a2', 'mona-oss', false)],
    } as unknown as TIntegrationList);
    show({ pull: true, follows: true });
    const pulls = await screen.findByRole('combobox', { name: 'com_ui_github_pulls' });
    expect(pulls).toHaveTextContent('mona-lane');
    await userEvent.click(pulls);
    await userEvent.click(await screen.findByRole('option', { name: 'mona-oss' }));
    expect(dataService.setIntegrationDefault).toHaveBeenCalledWith('a2', 'pulls');
  });

  const mine = (features: object) => ({
    id: 'a1',
    provider: 'github',
    account: { id: 'a1', login: 'octocat' },
    features: { pulls: false, events: false, tools: false, ...features },
    defaults: { pulls: false, events: false, tools: false },
    status: 'active',
  });

  it.each([
    ['is switched off or half configured', [], {}],
    ['no longer looks up pull requests', ['events'], {}],
  ])('claims no lookups when the server %s', async (_label, features) => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [],
    } as unknown as AdminConnections);
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      providers: features.length > 0 ? [{ ...offered.providers[0], features }] : [],
      accounts: [mine({ pulls: true })],
    } as unknown as TIntegrationList);
    show();
    expect(await screen.findByText('com_ui_integrations_account_unused')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_integrations_account_about')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_github_manage:octocat' }));
    expect(
      screen.getByRole('button', { name: 'com_ui_pr_account_disconnect_aria:octocat' }),
    ).toBeEnabled();
  });

  it('claims no lookups for a pull request sign-in whose app is off', async () => {
    mockStartup.current = { pullRequestsEnabled: true };
    jest
      .mocked(dataService.getPullRequestConnection)
      .mockResolvedValue({ configured: false, connected: true, provider: 'github', account });
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [],
    } as unknown as AdminConnections);
    show({ pull: true });
    expect(await screen.findByText('com_ui_integrations_account_unused')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_integrations_account_about')).not.toBeInTheDocument();
  });

  it('calls no stored account the one for pull requests once only the older sign-in looks them up', async () => {
    mockStartup.current = { pullRequestsEnabled: true };
    jest.mocked(dataService.getPullRequestConnection).mockResolvedValue({
      configured: true,
      connected: true,
      provider: 'github',
      account: { login: 'octocat' },
    });
    /** The connection that account backs gets no token while the integration is off. */
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [{ ...list.connections[0], status: 'active', integration: 'a1' }],
    } as unknown as AdminConnections);
    const second = { ...mine({ pulls: true }), id: 'a2', account: { id: 'a2', login: 'hubot' } };
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      providers: [],
      accounts: [
        { ...mine({ pulls: true }), defaults: { pulls: true, events: false, tools: false } },
        second,
      ],
    } as unknown as TIntegrationList);
    show({ pull: true, follows: true });
    expect(await screen.findAllByText('com_ui_pr_account_not_in_use')).toHaveLength(2);
    expect(screen.queryByText('com_ui_integrations_used_pulls')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_integrations_follow_triggers')).not.toBeInTheDocument();
  });

  it.each(['{Escape}', 'com_ui_cancel'])(
    'puts the focus back on Disconnect after %s on the question',
    async (way) => {
      both(connected, []);
      jest.mocked(dataService.getIntegrations).mockResolvedValue({
        ...offered,
        accounts: [mine({ pulls: true })],
      } as unknown as TIntegrationList);
      show({ pull: true });
      await userEvent.click(
        await screen.findByRole('button', { name: 'com_ui_github_manage:octocat' }),
      );
      const disconnect = await screen.findByRole('button', {
        name: 'com_ui_pr_account_disconnect_aria:octocat',
      });
      disconnect.focus();
      await userEvent.keyboard('{Enter}');
      const question = await screen.findByRole('alertdialog');
      if (way === '{Escape}') await userEvent.keyboard(way);
      else await userEvent.click(within(question).getByRole('button', { name: way }));
      await waitFor(() => expect(question).not.toBeInTheDocument());
      await waitFor(() => expect(disconnect).toHaveFocus());
    },
  );

  it('is the same window with one part for GitLab', async () => {
    both(connected);
    mockStartup.current = { pullRequestsConnect: 'gitlab' };
    jest
      .mocked(dataService.getPullRequestConnection)
      .mockResolvedValue({ configured: true, provider: 'gitlab', ...connected });
    show({ provider: 'gitlab', pull: true });
    expect(await screen.findByText('mona-lane')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_manage_var:mona-lane' }));
    expect(
      await screen.findByRole('button', { name: /com_ui_pr_account_disconnect_aria/ }),
    ).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back' }));
    expect(screen.getByRole('button', { name: 'com_ui_manage_var:mona-lane' })).toHaveFocus();
  });

  it('is the same window with one part for Linear', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [],
      providers: [{ provider: 'linear', configured: true, ingress: '' }],
    } as unknown as AdminConnections);
    jest.mocked(dataService.startAgentEventInstall).mockResolvedValue({
      url: 'https://linear.test/install',
      authorize: 'https://linear.test/authorize',
    } as never);
    show({ provider: 'linear' });
    expect(await screen.findByText('com_ui_integrations_workspaces')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1);
    expect(
      screen.queryByRole('button', { name: 'com_ui_integrations_link_install' }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_slack_add_workspace' }));
    await waitFor(() =>
      expect(dataService.startAgentEventInstall).toHaveBeenCalledWith({ provider: 'linear' }),
    );
  });

  it('shows blocked popup once inside the account notice below Reconnect', async () => {
    both({ connected: false }, []);
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [{ ...mine({ pulls: true, events: true }), status: 'expired' }],
    } as unknown as TIntegrationList);
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    try {
      show({ pull: true });
      const reconnect = await screen.findByRole('button', {
        name: 'com_ui_integrations_account_reconnect',
      });
      await userEvent.click(reconnect);
      const msg = screen.getByText('com_ui_pr_account_popup_blocked');
      expect(msg).toHaveAttribute('role', 'alert');
      expect(reconnect).toBeEnabled();
      expect(screen.getAllByText('com_ui_pr_account_popup_blocked')).toHaveLength(1);
    } finally {
      open.mockRestore();
    }
  });

  it('names the expected account on a mismatch and dismisses the cleanup warning only on success', async () => {
    const popup = offerSignIn();
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [{ ...mine({ pulls: true }), status: 'expired' }],
      cleanupFailed: true,
      cleanupNotice: 'notice-1',
    } as unknown as TIntegrationList);
    jest.mocked(dataService.clearIntegrationNotice).mockRejectedValueOnce(new Error('down'));
    const onOpenChange = jest.fn();
    show({ onOpenChange });
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_integrations_account_reconnect' }),
    );
    await waitFor(() => expect(popup.location.href).toContain('authorize'));
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: OAUTH_SETTLED_CHANNEL,
        newValue: JSON.stringify({
          outcome: 'failed',
          flowId: started.flowId,
          error: 'account_mismatch',
        }),
      }),
    );
    expect(
      await screen.findByText('com_ui_oauth_error_account_mismatch_named:octocat'),
    ).toBeVisible();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    await userEvent.click(dismiss);
    expect(dataService.clearIntegrationNotice).toHaveBeenCalledWith('notice-1');
    expect(screen.getByText('com_ui_integrations_cleanup_failed')).toBeVisible();
    jest.mocked(dataService.clearIntegrationNotice).mockResolvedValueOnce(undefined);
    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [{ ...mine({ pulls: true }), status: 'expired' }],
    } as unknown as TIntegrationList);
    await userEvent.click(dismiss);
    await waitFor(() =>
      expect(screen.queryByText('com_ui_integrations_cleanup_failed')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('heading', { name: 'com_ui_pr_provider_github' })).toHaveFocus();
  });
});
