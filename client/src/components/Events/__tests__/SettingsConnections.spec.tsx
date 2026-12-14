import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { AdminConnection, EventSetupAccess, TStartupConfig } from 'librechat-data-provider';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { useEventSetupAccess } from '~/data-provider/Events';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import SettingsConnections from '../SettingsConnections';
import { eventConnectionsDialogAtom } from '../state';

let mockStartup: Partial<TStartupConfig> | undefined = { agentEventsEnabled: true };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useClockFormat: () => true,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupAccess: jest.fn(),
    getAgentEventSetupConnections: jest.fn(),
    getAgentEventSources: jest.fn(),
    getAgentEventDeadLetters: jest.fn(),
    getAgentEventSubscriptions: jest.fn(),
    startAgentEventInstall: jest.fn(),
  },
}));

const service = jest.mocked(dataService);

const activeConnection: AdminConnection = {
  id: 'conn-1',
  provider: 'github',
  installation: '4400',
  account: { id: 'acct-1', name: 'acme' },
  status: 'active',
  createdBy: 'user-1',
};

function renderRow({
  store = createStore(),
}: {
  store?: ReturnType<typeof createStore>;
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const result = render(
    <QueryClientProvider client={client}>
      <JotaiProvider store={store}>
        <SettingsConnections />
      </JotaiProvider>
    </QueryClientProvider>,
  );
  return { ...result, store, client };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStartup = { agentEventsEnabled: true };
  service.getAgentEventSetupAccess.mockResolvedValue({ read: true, manage: true });
  service.getAgentEventSetupConnections.mockResolvedValue({
    connections: [],
    ingress: 'https://chat.example.com/api/agents/events/in/github',
    configured: true,
    providers: [
      {
        provider: 'github',
        configured: true,
        ingress: 'https://chat.example.com/api/agents/events/in/github',
      },
    ],
  });
  service.getAgentEventSources.mockResolvedValue({ sources: [], configured: true });
  service.getAgentEventDeadLetters.mockResolvedValue({
    letters: [],
    total: 0,
    limit: 10,
    offset: 0,
  });
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [] });
});

describe('SettingsConnections', () => {
  it('renders nothing when agent events are disabled or viewer has no grant', async () => {
    mockStartup = { agentEventsEnabled: false };
    const disabled = renderRow();
    expect(screen.queryByTestId('settings-event-connections')).toBeNull();
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();
    disabled.unmount();

    mockStartup = { agentEventsEnabled: true };
    service.getAgentEventSetupAccess.mockResolvedValue({
      read: false,
      manage: false,
    } as EventSetupAccess);
    renderRow();
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('settings-event-connections')).toBeNull());
  });

  it('summarizes active connections, opens the dialog with Connections/Sources/Letters, and restores focus', async () => {
    const user = userEvent.setup();
    service.getAgentEventSetupConnections.mockResolvedValue({
      connections: [activeConnection],
      ingress: 'https://chat.example.com/api/agents/events/in/github',
      configured: true,
      providers: [
        {
          provider: 'github',
          configured: true,
          ingress: 'https://chat.example.com/api/agents/events/in/github',
        },
      ],
    });

    renderRow();

    expect(
      await screen.findByText('com_ui_events_connections_connected_one:1'),
    ).toBeInTheDocument();
    const manageButton = screen.getByRole('button', { name: 'com_ui_manage' });
    await user.click(manageButton);

    const dialog = await screen.findByRole('dialog', { name: 'com_ui_events_connections' });
    expect(within(dialog).getByTestId('event-provider-row-github')).toBeInTheDocument();
    expect(within(dialog).getByTestId('event-provider-row-webhook')).toBeInTheDocument();
    expect(within(dialog).getByText('com_ui_events_dead_title')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'com_ui_close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(manageButton).toHaveFocus());
  });

  it('auto-opens directly to the requested provider when eventConnectionsDialogAtom is set', async () => {
    const store = createStore();
    store.set(eventConnectionsDialogAtom, { nonce: 1, provider: 'github' });

    renderRow({ store });

    const dialog = await screen.findByRole('dialog', { name: 'com_ui_events_connections' });
    expect(await within(dialog).findByTestId('event-provider-github')).toBeInTheDocument();
    expect(store.get(eventConnectionsDialogAtom)).toBeNull();
  });

  it('closes Settings and the Connections dialog before invoking leaveGuardAtom on OAuth redirect', async () => {
    const user = userEvent.setup();
    const store = createStore();
    const guard = jest.fn();
    store.set(settingsOpenAtom, true);
    store.set(leaveGuardAtom, () => guard);
    store.set(eventConnectionsDialogAtom, { nonce: 2, provider: 'github' });
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://github.com/apps/librechat/installations/new',
      authorize: 'https://github.com/login/oauth/authorize',
    });

    renderRow({ store });

    const dialog = await screen.findByRole('dialog', { name: 'com_ui_events_connections' });
    await user.click(
      await within(dialog).findByRole('button', { name: 'com_ui_events_connect_github' }),
    );
    await waitFor(() => expect(guard).toHaveBeenCalledTimes(1));
    expect(store.get(settingsOpenAtom)).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'com_ui_events_connections' })).toBeNull();
  });

  it('does not loop retries when mounting the access-error row and keeps it mounted during manual Retry', async () => {
    const user = userEvent.setup();
    const retry: { resolve: ((value: EventSetupAccess) => void) | null } = { resolve: null };
    service.getAgentEventSetupAccess
      .mockRejectedValueOnce(new Error('down'))
      .mockImplementationOnce(
        () =>
          new Promise<EventSetupAccess>((resolve) => {
            retry.resolve = resolve;
          }),
      );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const store = createStore();

    function GatedHost() {
      const setup = useEventSetupAccess(true);
      const show =
        setup.isError ||
        setup.errorUpdatedAt > setup.dataUpdatedAt ||
        setup.data?.read === true ||
        setup.data?.manage === true ||
        setup.data?.use === true;
      return show ? <SettingsConnections /> : null;
    }

    render(
      <QueryClientProvider client={client}>
        <JotaiProvider store={store}>
          <GatedHost />
        </JotaiProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_connections_error');
    // Second observer mounted without triggering an automatic retry loop.
    expect(service.getAgentEventSetupAccess).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalledTimes(2));
    // Row stays mounted while the manual retry is in flight.
    expect(screen.getByTestId('settings-event-connections')).toBeInTheDocument();

    retry.resolve?.({ read: true, manage: true });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'com_ui_events_connections_setup' })).toBeEnabled(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('discards a pending dialog request on access error so Retry does not unexpectedly pop the dialog', async () => {
    const user = userEvent.setup();
    const store = createStore();
    store.set(eventConnectionsDialogAtom, { nonce: 3, provider: 'github' });
    service.getAgentEventSetupAccess
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ read: true, manage: true });

    renderRow({ store });

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_connections_error');
    expect(screen.getByRole('button', { name: 'com_ui_manage' })).toBeDisabled();
    expect(store.get(eventConnectionsDialogAtom)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'com_ui_events_connections_setup' })).toBeEnabled(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
