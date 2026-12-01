import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DiscordInstall from '../DiscordInstall';

const mockLogout = jest.fn();
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthenticated: true, isAuthReady: true, logout: mockLogout }),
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
  return render(
    <BrowserRouter>
      <QueryClientProvider client={client}>
        <DiscordInstall />
      </QueryClientProvider>
    </BrowserRouter>,
  );
}

it('carries the same installation through sign-in after the server requests reauthentication', async () => {
  const query = 'applicationId=123456789012345678&installationId=install_1';
  jest.mocked(dataService.connectDiscordGuild).mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 409, data: { error: { code: 'reauthenticate' } } },
  });
  open(query);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_continue' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_discord_install_reauth');
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_login' }));
  const login = new URL(mockLogout.mock.calls[0][0], 'https://chat.example');
  expect(login.pathname).toBe('/login');
  expect(login.searchParams.get('redirect_to')).toBe('/channels/discord/install?' + query);
});

it('rejects invalid application identifiers before requesting an install', () => {
  open('applicationId=unknown');
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_install_error');
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
