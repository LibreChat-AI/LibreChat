import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TBackgroundSignInStatus } from 'librechat-data-provider';
import BackgroundSignInRoute from '../BackgroundSignInRoute';

const mockHttp = { startup: jest.fn(), status: jest.fn(), start: jest.fn(), remove: jest.fn() };
const mockAuth = { user: { id: 'u1' }, isAuthenticated: true };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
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

const open = (status: TBackgroundSignInStatus, query = '', offered = true) => {
  mockHttp.startup.mockResolvedValue(offered ? { backgroundSignIn: true } : {});
  mockHttp.status.mockResolvedValue(status);
  render(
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

  it('shows a stored sign-in and lets the user remove it', async () => {
    mockHttp.remove.mockResolvedValue(undefined);
    open(
      { enabled: true, connected: true, expiresAt: Date.now() + 1000 },
      '?background_sign_in=connected',
    );

    expect(await screen.findByText('com_ui_background_sign_in_done')).toBeInTheDocument();
    mockHttp.status.mockResolvedValue({ enabled: true, connected: false });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_background_sign_in_remove' }));

    expect(
      await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' }),
    ).toBeInTheDocument();
    expect(mockHttp.remove).toHaveBeenCalledTimes(1);
  });

  it('does not claim success from the address alone', async () => {
    open({ enabled: true, connected: false }, '?background_sign_in=connected');

    await screen.findByRole('button', { name: 'com_ui_background_sign_in_connect' });
    expect(screen.queryByText('com_ui_background_sign_in_done')).not.toBeInTheDocument();
  });

  it('says when a sign-in failed and when there is nothing to sign in to', async () => {
    open({ enabled: true, connected: false }, '?background_sign_in=failed');
    expect(await screen.findByText('com_ui_background_sign_in_failed')).toBeInTheDocument();

    open({ enabled: false, connected: false });
    expect(await screen.findByText('com_ui_background_sign_in_unavailable')).toBeInTheDocument();
  });

  it('asks nothing while the deployment has it turned off', async () => {
    open({ enabled: true, connected: true }, '', false);
    expect(await screen.findByText('com_ui_background_sign_in_unavailable')).toBeInTheDocument();
    expect(mockHttp.status).not.toHaveBeenCalled();
  });
});
