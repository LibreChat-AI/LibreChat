/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import DiscordInstall from '../DiscordInstall';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { serverDomain: globalThis.location.origin } }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({
    isAuthenticated: true,
    isAuthReady: true,
    user: { id: 'owner', tenantId: 'tenant' },
  }),
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { connectDiscordGuild: jest.fn() },
}));

function open(query: string) {
  window.history.replaceState(null, '', '/channels/discord/install?' + query);
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  const view = render(
    <BrowserRouter>
      <QueryClientProvider client={client}>
        <DiscordInstall />
      </QueryClientProvider>
    </BrowserRouter>,
  );
  return { ...view, client };
}

it('carries the same installation through sign-in after the server requests reauthentication', async () => {
  const query =
    'applicationId=123456789012345678&installationId=550e8400-e29b-41d4-a716-446655440000';
  jest.mocked(dataService.connectDiscordGuild).mockRejectedValueOnce({
    isAxiosError: true,
    response: {
      status: 409,
      data: { error: { code: 'reauthenticate', lifetimeMs: 60000 } },
    },
  });
  open(query);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_discord_continue_setup' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_discord_install_reauth');
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_session_check_sign_in_again' }));
  expect(window.location.pathname).toBe('/oauth/openid');
  expect(sessionStorage.getItem('post_login_redirect_to')).toBe(
    '/channels/discord/install/resume?' + query,
  );
});

it('rejects invalid application identifiers before requesting an install', () => {
  jest.mocked(dataService.connectDiscordGuild).mockClear();
  open('applicationId=unknown');
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_install_error');
  expect(
    screen.queryByRole('button', { name: 'com_ui_discord_continue_setup' }),
  ).not.toBeInTheDocument();
  expect(dataService.connectDiscordGuild).not.toHaveBeenCalled();
});

it('stays on the new page when a pending Discord installation finishes after navigation', async () => {
  const url = 'https://discord.com/oauth2/authorize?state=pending';
  let complete!: () => void;
  jest.mocked(dataService.connectDiscordGuild).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = () => resolve({ url, flowId: 'pending', expiresInSeconds: 60 });
      }),
  );
  const navigate = jest.spyOn(window.location, 'assign').mockImplementation(() => {});
  try {
    const { unmount, client } = open('applicationId=123456789012345678');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_discord_continue_setup' }));
    await screen.findByRole('status');
    unmount();
    complete();
    await waitFor(() => expect(client.getMutationCache().getAll()[0].state.status).toBe('success'));
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    navigate.mockRestore();
  }
});
