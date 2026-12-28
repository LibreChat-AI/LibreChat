import React from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { AdminConnection, EventSetupAccess } from 'librechat-data-provider';
import Connections from '../Connections';
import { returnPath } from '../pending';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupConnections: jest.fn(),
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventConnectionUsage: jest.fn(),
    startAgentEventInstall: jest.fn(),
    markAgentEventConnection: jest.fn(),
    removeAgentEventConnection: jest.fn(),
  },
}));

/** The share dialog stands in as its trigger, saying what it was opened for. */
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({
    children,
    resourceDbId,
    resourceType,
    canSharePublic,
  }: {
    children: React.ReactNode;
    resourceDbId: string;
    resourceType: string;
    canSharePublic?: boolean;
  }) => (
    <div
      data-testid="share-dialog"
      data-resource={resourceDbId}
      data-type={resourceType}
      data-public={String(canSharePublic === true)}
    >
      {children}
    </div>
  ),
}));

const service = dataService as jest.Mocked<typeof dataService>;
const INGRESS = 'https://chat.example.com/api/agents/events/in/github';
const MANAGE: EventSetupAccess = { read: true, manage: true };
const READ: EventSetupAccess = { read: true, manage: false };
const NONE: EventSetupAccess = { read: false, manage: false };

const connection = (overrides: Partial<AdminConnection> = {}): AdminConnection => ({
  id: 'conn_1',
  provider: 'github',
  installation: '4400',
  account: { id: 'acct-1', name: 'acme' },
  status: 'active',
  createdBy: 'user-1',
  ...overrides,
});

const listed = (connections: AdminConnection[] = [connection()], configured = true) =>
  service.getAgentEventSetupConnections.mockResolvedValue({
    connections,
    ingress: INGRESS,
    configured,
  });

const refused = (code: string, status = 409) =>
  Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: { status, data: { code, error: 'server text that must not be shown' } },
  });

function renderConnections(access: EventSetupAccess = MANAGE, go = jest.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <QueryClientProvider client={client}>
      <Connections access={access} go={go} />
    </QueryClientProvider>,
  );
  return { go, client };
}

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  listed();
  service.getAgentEventConnectionUsage.mockResolvedValue({ subscriptions: 3, watches: 2 });
});

describe('Connections', () => {
  it('reads nothing and says so for someone with no events grant', () => {
    renderConnections(NONE);
    expect(screen.getByText('com_ui_events_connect_no_grant')).toBeInTheDocument();
    expect(service.getAgentEventSetupConnections).not.toHaveBeenCalled();
  });

  it('shows that it is loading', () => {
    service.getAgentEventSetupConnections.mockReturnValue(new Promise(() => undefined));
    renderConnections();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_connections_loading');
  });

  it('shows a failed read with a retry that reads again', async () => {
    service.getAgentEventSetupConnections.mockRejectedValueOnce(new Error('down'));
    renderConnections();

    expect(await screen.findByText('com_ui_events_connections_error')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByTestId('event-connection')).toHaveTextContent('acme');
  });

  it('leaves webhook sources to their own section, and says nothing is connected beside them', async () => {
    listed([
      connection({
        id: 'conn_hook',
        provider: 'webhook',
        installation: 'conn_hook',
        account: { id: 'conn_hook', name: 'Billing alerts' },
      }),
    ]);
    renderConnections();
    expect(await screen.findByText('com_ui_events_connections_empty')).toBeInTheDocument();
    expect(screen.queryByTestId('event-connection')).not.toBeInTheDocument();
  });

  it('lists each connection under its provider with whether its events arrive', async () => {
    listed([
      connection(),
      connection({ id: 'conn_2', account: { id: 'acct-2', name: 'widgets' }, status: 'suspended' }),
    ]);
    renderConnections();

    const group = await screen.findByRole('region', { name: 'com_ui_events_provider_github' });
    const rows = within(group).getAllByTestId('event-connection');
    expect(rows[0]).toHaveTextContent('acme');
    expect(rows[0]).toHaveTextContent('com_ui_events_connection_active');
    expect(rows[1]).toHaveTextContent('widgets');
    expect(rows[1]).toHaveTextContent('com_ui_events_connection_suspended');
  });

  it('does not list a removed connection as suspended while the server cleans it up', async () => {
    listed([
      connection(),
      connection({
        id: 'conn_2',
        account: { id: 'acct-2', name: 'widgets' },
        status: 'suspended',
        removing: true,
      }),
    ]);
    renderConnections();
    expect(await screen.findByText('acme')).toBeInTheDocument();
    expect(screen.queryByText('widgets')).not.toBeInTheDocument();
  });

  it('names the owner and offers sharing to whoever may share the connection', async () => {
    const access = { resourceId: 'r1', owner: { id: 'user-1', name: 'Dana' }, permissions: 15 };
    listed([connection({ access })]);
    renderConnections(READ);
    const row = await screen.findByTestId('event-connection');
    expect(row).toHaveTextContent('com_ui_events_connection_owner:Dana');
    const share = within(row).getByTestId('share-dialog');
    expect(share).toHaveAttribute('data-resource', 'r1');
    expect(share).toHaveAttribute('data-type', 'eventConnection');
    // Sharing with everyone is for whoever manages events; an owner shares with people.
    expect(share).toHaveAttribute('data-public', 'false');
    expect(
      within(row).getByRole('button', { name: 'com_ui_events_connection_share:acme' }),
    ).toBeInTheDocument();
  });

  it('lists what is shared with someone who holds only the events permission', async () => {
    listed([connection({ access: { resourceId: 'r1', permissions: 15 } })]);
    renderConnections({ read: false, manage: false, use: true });
    const row = await screen.findByTestId('event-connection');
    expect(within(row).getByTestId('share-dialog')).toHaveAttribute('data-public', 'false');
    expect(
      within(row).queryByRole('button', { name: /com_ui_events_connection_options/ }),
    ).toBeNull();
  });

  it('lets a manager share any connection, with everyone too', async () => {
    listed([connection({ access: { resourceId: 'r1', permissions: 1 } })]);
    renderConnections(MANAGE);
    const share = within(await screen.findByTestId('event-connection')).getByTestId('share-dialog');
    expect(share).toHaveAttribute('data-public', 'true');
  });

  it('offers no sharing to someone who may only use the connection, or from an older server', async () => {
    listed([
      connection({ access: { resourceId: 'r1', permissions: 1 } }),
      connection({ id: 'conn_2', account: { id: 'acct-2', name: 'widgets' } }),
    ]);
    renderConnections(READ);
    const rows = await screen.findAllByTestId('event-connection');
    expect(rows).toHaveLength(2);
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  it('says when nothing is connected, in the words for what the viewer can do about it', async () => {
    listed([]);
    renderConnections(MANAGE);
    expect(await screen.findByText('com_ui_events_connections_empty')).toBeInTheDocument();
  });

  it('gives someone who may only read the list, and no way to change it', async () => {
    listed([]);
    renderConnections(READ);
    expect(
      await screen.findByText('com_ui_events_connections_empty_read_only'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_events_connect_github' })).toBeNull();
    expect(screen.queryByText('com_ui_events_connect_webhook')).toBeNull();
  });

  it('tells a manager what to register on the app: the webhook and the callback address', async () => {
    renderConnections();

    expect(await screen.findByText(INGRESS)).toBeInTheDocument();
    expect(screen.getByText(`${window.location.origin}/events/connect/github`)).toBeInTheDocument();
  });

  it('offers no connect while the deployment has events unconfigured, and says why', async () => {
    listed([], false);
    renderConnections();

    expect(await screen.findByText('com_ui_events_connections_unconfigured')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_events_connect_github' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_events_connect_installed' })).toBeDisabled();
  });

  it("leaves for the provider's install page in this tab, remembering where from", async () => {
    window.history.replaceState(null, '', '/c/new?agent_id=agent_1');
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://github.com/apps/example/installations/new?state=s',
      authorize: 'https://github.com/login/oauth/authorize?client_id=c&state=s',
    });
    const { go } = renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
    );

    await waitFor(() =>
      expect(go).toHaveBeenCalledWith('https://github.com/apps/example/installations/new?state=s'),
    );
    expect(returnPath()).toBe('/c/new?agent_id=agent_1');
  });

  it('leaves for the authorize page when the app is installed already', async () => {
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://github.com/apps/example/installations/new?state=s',
      authorize: 'https://github.com/login/oauth/authorize?client_id=c&state=s',
    });
    const { go } = renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connect_installed' }),
    );

    await waitFor(() =>
      expect(go).toHaveBeenCalledWith(
        'https://github.com/login/oauth/authorize?client_id=c&state=s',
      ),
    );
  });

  it('follows no link that is not an https address, and says something went wrong', async () => {
    service.startAgentEventInstall.mockResolvedValue({
      url: 'javascript:alert(1)',
      authorize: 'javascript:alert(1)',
    });
    const { go } = renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
    );

    expect(await screen.findByText('com_ui_events_error')).toBeInTheDocument();
    expect(go).not.toHaveBeenCalled();
  });

  it("shows the server's code as words when an install cannot start, never its text", async () => {
    service.startAgentEventInstall.mockRejectedValue(refused('CONNECTION_GITHUB_UNAVAILABLE', 503));
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
    );

    expect(
      await screen.findByText(
        'com_ui_events_connect_error_unavailable:com_ui_events_provider_github',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/server text/)).toBeNull();
  });

  it('suspends an active connection and resumes a suspended one from its menu', async () => {
    service.markAgentEventConnection.mockResolvedValue(connection({ status: 'suspended' }));
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_connection_suspend' }),
    );

    await waitFor(() =>
      expect(service.markAgentEventConnection).toHaveBeenCalledWith('conn_1', {
        status: 'suspended',
      }),
    );
    // The list is read again after the change.
    await waitFor(() => expect(service.getAgentEventSetupConnections).toHaveBeenCalledTimes(2));
  });

  it('offers an operator hold when the provider has suspended the connection', async () => {
    listed([connection({ status: 'suspended', operatorSuspended: false })]);
    service.markAgentEventConnection.mockResolvedValue(
      connection({ status: 'suspended', operatorSuspended: true }),
    );
    renderConnections();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_connection_suspend' }),
    );
    await waitFor(() =>
      expect(service.markAgentEventConnection).toHaveBeenCalledWith('conn_1', {
        status: 'suspended',
      }),
    );
  });

  it('offers resume for a suspended connection', async () => {
    listed([connection({ status: 'suspended' })]);
    service.markAgentEventConnection.mockResolvedValue(connection());
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_connection_resume' }),
    );

    await waitFor(() =>
      expect(service.markAgentEventConnection).toHaveBeenCalledWith('conn_1', { status: 'active' }),
    );
  });

  it('asks before removing, saying how many subscriptions and watches stop', async () => {
    service.removeAgentEventConnection.mockResolvedValue({ id: 'conn_1', removed: true });
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_remove' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('com_ui_events_connection_remove_confirm:acme'),
    ).toBeInTheDocument();
    expect(await within(dialog).findByTestId('connection-usage')).toHaveTextContent(
      'com_ui_events_connection_usage:3,2',
    );
    expect(service.getAgentEventConnectionUsage).toHaveBeenCalledWith('conn_1');
    expect(service.removeAgentEventConnection).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_remove' }));

    await waitFor(() => expect(service.removeAgentEventConnection).toHaveBeenCalledWith('conn_1'));
  });

  it('removes nothing when the question is cancelled, and counts nothing until it is asked', async () => {
    renderConnections();
    await screen.findByTestId('event-connection');
    expect(service.getAgentEventConnectionUsage).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_remove' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(service.removeAgentEventConnection).not.toHaveBeenCalled();
  });

  it('still lets a manager remove when the count cannot be read, and says it could not', async () => {
    service.getAgentEventConnectionUsage.mockRejectedValue(new Error('down'));
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_remove' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('com_ui_events_connection_usage_error'),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'com_ui_remove' })).toBeEnabled();
  });

  it('says in words when a change is refused', async () => {
    service.markAgentEventConnection.mockRejectedValue(refused('FORBIDDEN', 403));
    renderConnections();

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connection_options: acme' }),
    );
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_connection_suspend' }),
    );

    expect(await screen.findByText('com_ui_events_connect_error_forbidden')).toBeInTheDocument();
  });
});

describe('Connections with Linear', () => {
  const LINEAR_INGRESS = 'https://chat.example.com/api/agents/events/in/linear';
  const LINEAR_CALLBACK = 'https://chat.example.com/events/connect/linear';
  const both = (github: boolean, linear: boolean, connections: AdminConnection[] = []) =>
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections,
      ingress: INGRESS,
      configured: github,
      providers: [
        { provider: 'github', configured: github, ingress: INGRESS },
        {
          provider: 'linear',
          configured: linear,
          ingress: LINEAR_INGRESS,
          ...(linear && { callback: LINEAR_CALLBACK }),
        },
      ],
    });

  it("offers Linear with the addresses its application registers, and leaves for Linear's page", async () => {
    both(true, true);
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://linear.app/oauth/authorize?state=s1',
      authorize: 'https://linear.app/oauth/authorize?state=s1',
    });
    const { go } = renderConnections();

    // Two providers are listed as rows; Linear's details open from its row.
    await userEvent.click(await screen.findByTestId('event-provider-row-linear'));
    const section = await screen.findByRole('region', { name: 'com_ui_events_provider_linear' });
    expect(
      within(section).getByRole('heading', { name: 'com_ui_events_provider_linear' }),
    ).toBeInTheDocument();
    expect(within(section).getByText(LINEAR_INGRESS)).toBeInTheDocument();
    expect(within(section).getByText(LINEAR_CALLBACK)).toBeInTheDocument();
    expect(
      within(section).queryByRole('button', { name: 'com_ui_events_connect_installed' }),
    ).toBeNull();
    await userEvent.click(
      within(section).getByRole('button', { name: 'com_ui_events_connect_linear' }),
    );

    await waitFor(() =>
      expect(go).toHaveBeenCalledWith('https://linear.app/oauth/authorize?state=s1'),
    );
    expect(service.startAgentEventInstall).toHaveBeenCalledWith({ provider: 'linear' });
  });

  it('offers only what the deployment set up', async () => {
    both(true, false);
    renderConnections();
    expect(
      await screen.findByRole('button', { name: 'com_ui_events_connect_github' }),
    ).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'com_ui_events_connect_linear' })).toBeNull();
    expect(screen.queryByText(LINEAR_INGRESS)).toBeNull();
  });

  it('offers Linear alone where GitHub is not set up, and does not say events are off', async () => {
    both(false, true);
    renderConnections();
    expect(
      await screen.findByRole('button', { name: 'com_ui_events_connect_linear' }),
    ).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'com_ui_events_connect_github' })).toBeNull();
    expect(screen.queryByText('com_ui_events_connections_unconfigured')).toBeNull();
  });

  it('says events are off, with GitHub held, while nothing is set up', async () => {
    both(false, false);
    renderConnections();
    expect(await screen.findByText('com_ui_events_connections_unconfigured')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_events_connect_github' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'com_ui_events_connect_linear' })).toBeNull();
  });

  it('lists connected workspaces under Linear, and names Linear when it cannot be reached', async () => {
    both(true, true, [
      connection({
        id: 'conn_lin',
        provider: 'linear',
        installation: 'dc844923-f9a4-40a3-825c-dea7747e57d6',
        account: { id: 'dc844923-f9a4-40a3-825c-dea7747e57d6', name: 'Example workspace' },
      }),
    ]);
    service.startAgentEventInstall.mockRejectedValue(refused('CONNECTION_GITHUB_UNAVAILABLE', 503));
    renderConnections();

    await userEvent.click(await screen.findByTestId('event-provider-row-linear'));
    const listing = await screen.findByRole('region', { name: 'com_ui_events_provider_linear' });
    expect(within(listing).getByTestId('event-connection')).toHaveTextContent('Example workspace');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_connect_linear' }));
    expect(
      await screen.findByText(
        'com_ui_events_connect_error_unavailable:com_ui_events_provider_linear',
      ),
    ).toBeInTheDocument();
  });
});

describe('Connections as providers', () => {
  const USE: EventSetupAccess = { read: true, manage: true, use: true };
  const LINEAR_INGRESS = 'https://chat.example.com/api/agents/events/in/linear';
  const providers = (connections: AdminConnection[], extra: Record<string, unknown> = {}) =>
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections,
      ingress: INGRESS,
      configured: true,
      providers: [
        { provider: 'github', configured: true, ingress: INGRESS },
        { provider: 'linear', configured: true, ingress: LINEAR_INGRESS },
      ],
      ...extra,
    });

  function renderWithWebhooks(access: EventSetupAccess = USE, go = jest.fn()) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    render(
      <QueryClientProvider client={client}>
        <Connections access={access} go={go} webhooks={<p data-testid="webhook-sources-form" />} />
      </QueryClientProvider>,
    );
    return { go };
  }

  it('lists each provider as a row with what uses it, and connects one with nothing connected from its row', async () => {
    providers([connection()]);
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [
        { id: 's1', connection: 'conn_1' },
        { id: 's2', connection: 'conn_1' },
      ],
    } as never);
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://linear.app/oauth/authorize?state=s1',
      authorize: 'https://linear.app/oauth/authorize?state=s1',
    });
    const { go } = renderWithWebhooks();

    const first = await screen.findByTestId('event-provider-row-github');
    await waitFor(() => expect(first).toHaveTextContent('com_ui_events_provider_used_by:2'));
    expect(first).toHaveTextContent('com_ui_events_provider_connected:1');
    const rows = screen.getByRole('list', { name: 'com_ui_events_providers' });
    // The first provider has a connection, so its row offers no connect; Linear has none.
    expect(within(rows).queryByRole('button', { name: /com_ui_events_connect_github/ })).toBeNull();
    expect(screen.getByTestId('event-provider-row-linear')).toHaveTextContent(
      'com_ui_events_provider_not_connected',
    );
    await userEvent.click(
      within(rows).getByRole('button', { name: /com_ui_events_connect_linear/ }),
    );
    await waitFor(() =>
      expect(go).toHaveBeenCalledWith('https://linear.app/oauth/authorize?state=s1'),
    );

    // Webhooks open their own form as that provider's details, with a way back to the list.
    await userEvent.click(screen.getByTestId('event-provider-row-webhook'));
    expect(screen.getByTestId('webhook-sources-form')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_all_providers' }));
    expect(screen.getByTestId('event-provider-row-github')).toBeInTheDocument();
  });

  it('names each connection by its kind, and offers the account way as a token where sign-in is not offered', async () => {
    providers(
      [
        connection(),
        connection({
          id: 'conn_tok',
          kind: 'github_token',
          account: { id: 'acct-2', name: 'octo' },
        } as Partial<AdminConnection>),
      ],
      { tokens: true },
    );
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] } as never);
    renderWithWebhooks();

    await userEvent.click(await screen.findByTestId('event-provider-row-github'));
    const rows = await screen.findAllByTestId('event-connection');
    expect(rows[0]).toHaveTextContent('com_ui_events_kind_github_app');
    expect(rows[1]).toHaveTextContent('com_ui_events_kind_github_account');
    expect(
      screen.getByRole('button', { name: 'com_ui_events_way_github_token' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_events_way_github_sign_in' })).toBeNull();
  });

  it('puts sign-in first where the server offers it, with the token as the other way', async () => {
    providers([connection()], {
      tokens: true,
      tokenSignIn: 'https://github.com/login/oauth/authorize?state=t1',
    });
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] } as never);
    const { go } = renderWithWebhooks();

    await userEvent.click(await screen.findByTestId('event-provider-row-github'));
    expect(
      await screen.findByRole('button', { name: 'com_ui_events_way_github_token_instead' }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_way_github_sign_in' }));
    expect(go).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=t1');
  });

  it('counts a token-only deployment as set up, so its row does not ask for an administrator', async () => {
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections: [],
      ingress: INGRESS,
      configured: false,
      providers: [{ provider: 'github', configured: false, ingress: INGRESS }],
      tokens: true,
    });
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] } as never);
    renderWithWebhooks();

    const row = await screen.findByTestId('event-provider-row-github');
    expect(row).toHaveTextContent('com_ui_events_provider_not_connected');
    expect(row).not.toHaveTextContent('com_ui_events_provider_not_set_up');
  });

  it('keeps webhook sources reachable when the connections list cannot be read', async () => {
    service.getAgentEventSetupConnections.mockRejectedValue(new Error('down'));
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] } as never);
    renderWithWebhooks();

    expect(await screen.findByText('com_ui_events_connections_error')).toBeInTheDocument();
    // Webhooks is the only provider left to list, so its own form opens directly.
    expect(screen.getByTestId('webhook-sources-form')).toBeInTheDocument();
  });

  it('allows connect actions to wrap on narrow viewports and keeps label mounted while pending', async () => {
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections: [],
      ingress: INGRESS,
      configured: true,
      providers: [{ provider: 'github', configured: true, ingress: INGRESS }],
    });
    service.startAgentEventInstall.mockReturnValue(new Promise(() => undefined));
    renderConnections(MANAGE);

    const installedButton = await screen.findByRole('button', {
      name: 'com_ui_events_connect_installed',
    });
    const connectButton = screen.getByRole('button', { name: 'com_ui_events_connect_github' });
    const actionsContainer = connectButton.parentElement;

    expect(actionsContainer).toHaveClass('min-w-0', 'max-w-full', 'flex-wrap');
    expect(actionsContainer).not.toHaveClass('shrink-0');
    expect(installedButton).toHaveClass('max-w-full', 'whitespace-normal', 'h-auto');
    expect(connectButton).toHaveClass('max-w-full', 'whitespace-normal', 'h-auto');

    await userEvent.click(connectButton);

    await waitFor(() => expect(connectButton).toHaveAttribute('aria-busy', 'true'));
    expect(connectButton).toBeDisabled();
    const label = within(connectButton).getByText('com_ui_events_connect_github');
    expect(label).toHaveClass('opacity-0');
    expect(label).toHaveAttribute('aria-hidden', 'true');
    const spinner = connectButton.querySelector('svg.spinner');
    expect(spinner).toHaveAttribute('width', '16');
    expect(spinner).toHaveAttribute('height', '16');
  });

  it('wraps provider-list connect CTAs so they cannot overlap row status text on narrow screens', async () => {
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections: [],
      ingress: INGRESS,
      configured: true,
      providers: [
        { provider: 'github', configured: true, ingress: INGRESS },
        { provider: 'linear', configured: true, ingress: INGRESS },
      ],
    });
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] } as never);
    renderConnections(MANAGE);

    const githubTrigger = await screen.findByTestId('event-provider-row-github');
    const listItem = githubTrigger.closest('li');
    const cta = within(listItem as HTMLElement).getByRole('button', {
      name: 'com_ui_events_connect_github',
    });

    expect(listItem).toHaveClass('flex-wrap');
    expect(cta).toHaveClass('max-w-full', 'whitespace-normal', 'h-auto');
  });
});
