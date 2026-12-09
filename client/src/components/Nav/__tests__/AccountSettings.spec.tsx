import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EventSetupAccess, TStartupConfig } from 'librechat-data-provider';
import AccountSettings from '../AccountSettings';

const mockStartup: { data?: Partial<TStartupConfig> } = { data: {} };
const defaultUser = { id: 'user-1', name: 'Ops', username: 'ops-user', email: 'ops@example.test' };
let mockUser: { id: string; name?: string; username?: string; email?: string } = { ...defaultUser };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/components/Nav/SettingsTabs/General/ArchivedChatsModal', () => ({
  ArchivedChatsModal: () => null,
}));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    user: mockUser,
    logout: jest.fn(),
  }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartup,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupAccess: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const ENTRY = 'com_nav_event_connections';

function renderMenu(
  enabled: boolean | undefined,
  access: EventSetupAccess,
  cached?: EventSetupAccess,
  unavailable?: TStartupConfig['automationsUnavailable'],
) {
  mockStartup.data = { agentEventsEnabled: enabled, automationsUnavailable: unavailable };
  service.getAgentEventSetupAccess.mockResolvedValue(access);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  if (cached) client.setQueryData([QueryKeys.agentEventSetupAccess], cached);
  render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/c/new']}>
          <Routes>
            <Route path="/c/new" element={<AccountSettings />} />
            <Route
              path="/workspace/automations/activity"
              element={<main data-testid="connect-page" />}
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}

const open = () =>
  userEvent.click(screen.getByRole('button', { name: 'com_nav_account_settings' }));

beforeEach(() => {
  jest.clearAllMocks();
  mockUser = { ...defaultUser };
});

describe('the event connections entry in the account menu', () => {
  it('asks nothing before the menu opens, then asks once', async () => {
    renderMenu(true, { read: true, manage: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();

    await open();

    expect(await screen.findByRole('menuitem', { name: ENTRY })).toBeInTheDocument();
    expect(service.getAgentEventSetupAccess).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['may only read', { read: true, manage: false }],
    ['may manage', { read: true, manage: true }],
    ['owns or uses a connection without a grant', { read: false, manage: false, use: true }],
  ])('is offered to someone who %s', async (_name, access) => {
    renderMenu(true, access);
    await open();
    expect(await screen.findByRole('menuitem', { name: ENTRY })).toBeInTheDocument();
  });

  it('is not offered to someone with no events grant', async () => {
    renderMenu(true, { read: false, manage: false });
    await open();
    await waitFor(() => expect(service.getAgentEventSetupAccess).toHaveBeenCalled());
    await screen.findByRole('menuitem', { name: 'com_nav_settings' });
    expect(screen.queryByRole('menuitem', { name: ENTRY })).toBeNull();
  });

  it.each([
    ['turned off', false],
    ['not said by an older server', undefined],
  ])('is not offered, and nothing is asked, where events are %s', async (_name, enabled) => {
    renderMenu(enabled, { read: true, manage: true });
    await open();
    await screen.findByRole('menuitem', { name: 'com_nav_settings' });
    expect(screen.queryByRole('menuitem', { name: ENTRY })).toBeNull();
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();
  });

  it('is not offered where events are off, even with a grant already read for the Events panel', async () => {
    renderMenu(false, { read: true, manage: true }, { read: true, manage: true });
    await open();
    await screen.findByRole('menuitem', { name: 'com_nav_settings' });
    expect(screen.queryByRole('menuitem', { name: ENTRY })).toBeNull();
  });

  it('does not query or advertise Event Connections in clustered mode, even with a cached grant', async () => {
    const grant = { read: true, manage: true };
    renderMenu(true, grant, grant, 'clustered');
    await open();
    await screen.findByRole('menuitem', { name: 'com_nav_settings' });
    expect(screen.queryByRole('menuitem', { name: ENTRY })).toBeNull();
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();
  });

  it('uses the grant the Events panel already read, without asking again', async () => {
    renderMenu(true, { read: false, manage: false }, { read: true, manage: false });
    await open();
    expect(await screen.findByRole('menuitem', { name: ENTRY })).toBeInTheDocument();
    expect(service.getAgentEventSetupAccess).not.toHaveBeenCalled();
  });

  it('leads to the event connections page, from the keyboard as well', async () => {
    renderMenu(true, { read: true, manage: false });
    await open();
    const entry = await screen.findByRole('menuitem', { name: ENTRY });
    entry.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByTestId('connect-page')).toBeInTheDocument();
  });
});

describe('account identifiers, tooltips, and menu stability', () => {
  it('falls back from blank name to username and then to the generic user label', () => {
    mockUser = { id: 'u-blank', name: '   ', username: 'ops-handle', email: 'ops@example.test' };
    const { unmount } = render(
      <RecoilRoot>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <AccountSettings />
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>,
    );
    const trigger = screen.getByTestId('nav-user');
    expect(trigger).toHaveTextContent('ops-handle');
    expect(trigger).not.toHaveAttribute('title');
    expect(trigger).toHaveClass(
      'transition-colors',
      'duration-theme-fast',
      'ease-out',
      'motion-reduce:transition-none',
    );
    expect(trigger).not.toHaveClass('transition-all');
    unmount();

    mockUser = { id: 'u-empty', name: '', username: '   ', email: '   ' };
    renderMenu(false, { read: false, manage: false });
    expect(screen.getByTestId('nav-user')).toHaveTextContent('com_nav_user');
  });

  it('truncates long emails cleanly without a native title attribute', async () => {
    const longEmail = 'bartholomew.fitzgerald@northwind-industries-holdings.example.com';
    mockUser = { id: 'u-long', name: 'Aleksandra', email: longEmail };
    renderMenu(false, { read: false, manage: false });
    await open();

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(longEmail);
    expect(note).toHaveClass('truncate', 'min-w-0');
    expect(note).toHaveAttribute('dir', 'ltr');
    expect(note).not.toHaveAttribute('title');
  });

  it('reserves the Event Connections row while the initial access check is in flight and clears it on denial or error', async () => {
    let resolveAccess!: (value: EventSetupAccess) => void;
    mockStartup.data = { agentEventsEnabled: true };
    service.getAgentEventSetupAccess.mockImplementation(
      () =>
        new Promise<EventSetupAccess>((resolve) => {
          resolveAccess = resolve;
        }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const { unmount } = render(
      <RecoilRoot>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <AccountSettings />
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>,
    );

    await open();
    const placeholder = await screen.findByTestId('nav-event-connections-loading');
    expect(placeholder).toHaveAttribute('aria-hidden', 'true');
    expect(placeholder).not.toHaveAttribute('role', 'menuitem');

    resolveAccess({ read: true, manage: false });
    expect(await screen.findByRole('menuitem', { name: ENTRY })).toBeInTheDocument();
    expect(screen.queryByTestId('nav-event-connections-loading')).toBeNull();
    unmount();

    let rejectAccess!: (error: Error) => void;
    service.getAgentEventSetupAccess.mockImplementation(
      () =>
        new Promise<EventSetupAccess>((_resolve, reject) => {
          rejectAccess = reject;
        }),
    );
    const errorClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    render(
      <RecoilRoot>
        <QueryClientProvider client={errorClient}>
          <MemoryRouter>
            <AccountSettings />
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>,
    );

    await open();
    expect(await screen.findByTestId('nav-event-connections-loading')).toBeInTheDocument();
    rejectAccess(new Error('network error'));
    await waitFor(() => expect(screen.queryByTestId('nav-event-connections-loading')).toBeNull());
    expect(screen.queryByRole('menuitem', { name: ENTRY })).toBeNull();
  });
});
