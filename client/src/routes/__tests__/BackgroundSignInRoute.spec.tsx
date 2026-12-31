import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TBackgroundSignInStatus } from 'librechat-data-provider';
import BackgroundSignInRoute from '../BackgroundSignInRoute';
import en from '~/locales/en/translation.json';

const mockHttp = { startup: jest.fn(), status: jest.fn(), start: jest.fn(), remove: jest.fn() };
const mockAuth = {
  user: { id: 'u1', email: 'ada@example.test', username: 'ada' },
  isAuthenticated: true,
};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}(${Object.values(values).join(' | ')})` : key,
  useAuthContext: () => mockAuth,
}));
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => mockAuth }));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getStartupConfig: () => mockHttp.startup(),
    getBackgroundSignIn: () => mockHttp.status(),
    startBackgroundSignIn: (returnTo: string) => mockHttp.start(returnTo),
    removeBackgroundSignIn: () => mockHttp.remove(),
  },
}));

const open = (
  status: TBackgroundSignInStatus,
  query = '',
  offered = true,
  openidLabel: string | undefined = 'Continue with Example',
) => {
  mockHttp.startup.mockResolvedValue(offered ? { backgroundSignIn: true, openidLabel } : {});
  mockHttp.status.mockResolvedValue(status);
  return render(
    <RecoilRoot>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={[`/background-sign-in${query}`]}>
          <BackgroundSignInRoute />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
};

describe('BackgroundSignInRoute', () => {
  beforeEach(() => jest.resetAllMocks());

  it('starts nothing until the user presses the button, then returns to this page', async () => {
    mockHttp.start.mockRejectedValue(new Error('unavailable'));
    open({ enabled: true, connected: false });

    const button = await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' });
    expect(mockHttp.start).not.toHaveBeenCalled();
    fireEvent.click(button);

    await waitFor(() => expect(mockHttp.start).toHaveBeenCalledWith('/background-sign-in'));
    expect(await screen.findByText('com_ui_background_sign_in_error')).toBeInTheDocument();
  });

  it('says what it is for, which account it is and that it is not active', async () => {
    open({ enabled: true, connected: false, runs: ['channels'] });

    const name = 'com_ui_background_sign_in';
    expect(
      await screen.findByText(`${name}_description(${name}_run_channels)`),
    ).toBeInTheDocument();
    expect(
      screen.getByText(`${name}_account(ada@example.test | Continue with Example)`),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(`${name}_inactive`);
    expect(screen.queryByRole('button', { name: `${name}_remove` })).not.toBeInTheDocument();
  });

  it('calls it single sign-on where the login button has no label', async () => {
    open({ enabled: true, connected: false }, '', true, '');

    expect(
      await screen.findByText('com_ui_background_sign_in_account_sso(ada@example.test)'),
    ).toBeInTheDocument();
  });

  it('lets a user with a working sign-in renew it before it ends', async () => {
    mockHttp.start.mockRejectedValue(new Error('unavailable'));
    const expiresAt = Date.now() + 1000;
    open({ enabled: true, connected: true, expiresAt });

    const day = new Date(expiresAt).toLocaleDateString();
    expect(await screen.findByText(`com_ui_background_sign_in_active(${day})`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_background_sign_in_renew' }));
    await waitFor(() => expect(mockHttp.start).toHaveBeenCalledWith('/background-sign-in'));
    expect(mockHttp.remove).not.toHaveBeenCalled();
  });

  it('says what stops before it removes a stored sign-in', async () => {
    mockHttp.remove.mockResolvedValue(undefined);
    open(
      {
        enabled: true,
        connected: true,
        expiresAt: Date.now() + 1000,
        runs: ['channels', 'automations', 'apiKeys'],
      },
      '?background_sign_in=connected',
    );

    expect(await screen.findByText('com_ui_background_sign_in_done')).toBeInTheDocument();
    mockHttp.status.mockResolvedValue({ enabled: true, connected: false });
    const ask = screen.getByRole('button', { name: 'com_ui_background_sign_in_remove' });
    fireEvent.click(ask);
    let dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      'com_ui_background_sign_in_remove_effect(com_ui_background_sign_in_run_channels, com_ui_background_sign_in_run_automations, com_ui_background_sign_in_run_api_keys)',
    );
    expect(dialog).toHaveTextContent('com_ui_background_sign_in_remove_provider');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockHttp.remove).not.toHaveBeenCalled();

    fireEvent.click(ask);
    dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_background_sign_in_remove' }),
    );
    const signIn = await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' });
    expect(mockHttp.remove).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(signIn).toHaveFocus());
  });

  it('keeps focus on the button left to press when a removal fails and when it works', async () => {
    mockHttp.remove.mockRejectedValueOnce(new Error('unavailable'));
    open({ enabled: true, connected: true, expiresAt: 1 });
    const confirm = async () => {
      const name = 'com_ui_background_sign_in_remove';
      fireEvent.click(await screen.findByRole('button', { name }));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    };

    await confirm();
    expect(await screen.findByText('com_ui_background_sign_in_error')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'com_ui_background_sign_in_remove' }),
      ).toHaveFocus(),
    );

    mockHttp.remove.mockResolvedValue(undefined);
    mockHttp.status.mockResolvedValue({ enabled: true, connected: false });
    await confirm();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'com_ui_background_sign_in_connect' }),
      ).toHaveFocus(),
    );
  });

  it('does not claim success from the address alone', async () => {
    open({ enabled: true, connected: false }, '?background_sign_in=connected');

    await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' });
    expect(screen.queryByText('com_ui_background_sign_in_done')).not.toBeInTheDocument();
  });

  it('says when a sign-in failed and when there is nothing to sign in to', async () => {
    const first = open({ enabled: true, connected: false }, '?background_sign_in=failed');
    expect(await screen.findByText('com_ui_background_sign_in_failed')).toBeInTheDocument();
    first.unmount();

    open({ enabled: false, connected: false });
    expect(await screen.findByText('com_ui_background_sign_in_unavailable')).toBeInTheDocument();
  });

  it('offers Retry on load failure, hints refresh after a failed retry, and omits Retry on 403/404', async () => {
    mockHttp.startup.mockResolvedValue({ backgroundSignIn: true, openidLabel: 'SSO' });
    mockHttp.status
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce({ enabled: true, connected: false });
    const first = render(
      <RecoilRoot>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <MemoryRouter initialEntries={['/background-sign-in']}>
            <BackgroundSignInRoute />
          </MemoryRouter>
        </QueryClientProvider>
      </RecoilRoot>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_background_sign_in_load_error');
    expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

    const retry = screen.getByRole('button', { name: 'com_ui_retry' });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint),
    );
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });
    fireEvent.click(retry);
    expect(
      await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' }),
    ).toBeInTheDocument();
    first.unmount();

    for (const status of [403, 404]) {
      mockHttp.status.mockRejectedValueOnce({ isAxiosError: true, response: { status } });
      const view = render(
        <RecoilRoot>
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <MemoryRouter initialEntries={['/background-sign-in']}>
              <BackgroundSignInRoute />
            </MemoryRouter>
          </QueryClientProvider>
        </RecoilRoot>,
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'com_ui_background_sign_in_load_error',
      );
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it('asks nothing while the deployment has it turned off', async () => {
    open({ enabled: true, connected: true }, '', false);
    expect(await screen.findByText('com_ui_background_sign_in_unavailable')).toBeInTheDocument();
    expect(mockHttp.status).not.toHaveBeenCalled();
  });
});
