import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, screen, within } from '@testing-library/react';
import { QueryKeys, dataService } from 'librechat-data-provider';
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

    const email = await screen.findByText(longEmail);
    expect(email).toHaveClass('truncate', 'min-w-0');
    expect(email).toHaveAttribute('dir', 'ltr');
    expect(email).not.toHaveAttribute('title');
  });

  /** A menu may only hold items, separators and groups; anything else throws off the count. */
  it('names the group of menu items after the account email', async () => {
    renderMenu(false, { read: false, manage: false });
    await open();

    const group = await screen.findByRole('group', { name: 'ops@example.test' });
    expect(within(group).getByRole('menuitem', { name: 'com_nav_settings' })).toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    /** Let `.popover-ui` anchor transform-origin to Ariakit's `--popover-transform-origin`. */
    expect(screen.getByRole('menu').style.transformOrigin).toBe('');
  });
});
