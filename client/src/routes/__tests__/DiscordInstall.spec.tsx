/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { rememberInstall } from '~/utils/redirect';
import en from '~/locales/en/translation.json';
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

function open(query: string, pending = true) {
  const path = '/channels/discord/install/resume?' + query;
  window.history.replaceState(null, '', path);
  if (pending) rememberInstall(path, { id: 'owner', tenantId: 'tenant' }, Date.now() + 60000);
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
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_discord_install_reauth');
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_session_check_sign_in_again' }));
  expect(window.location.pathname).toBe('/oauth/openid');
  expect(sessionStorage.getItem('post_login_redirect_to')).toBe(
    '/channels/discord/install/resume?' + query,
  );
});

it('rejects invalid application identifiers before requesting an install', async () => {
  jest.mocked(dataService.connectDiscordGuild).mockClear();
  open('applicationId=unknown');
  await waitFor(() => expect(window.location.pathname).toBe('/c/new'));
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
    await screen.findByRole('status');
    unmount();
    complete();
    await waitFor(() => expect(client.getMutationCache().getAll()[0].state.status).toBe('success'));
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    navigate.mockRestore();
  }
});

it('retries transient install errors with a refresh hint and omits Retry on 403', async () => {
  const url = 'https://discord.com/oauth2/authorize?state=recovered';
  jest
    .mocked(dataService.connectDiscordGuild)
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500 } })
    .mockResolvedValueOnce({ url, flowId: 'recovered', expiresInSeconds: 60 });
  const assign = jest.spyOn(window.location, 'assign').mockImplementation(() => {});
  const first = open('applicationId=123456789012345678');
  try {
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_discord_install_error');
    expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

    const retry = screen.getByRole('button', { name: 'com_ui_retry' });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint),
    );
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

    fireEvent.click(retry);
    await waitFor(() => expect(assign).toHaveBeenCalledWith(url));
  } finally {
    first.unmount();
    assign.mockRestore();
  }

  jest
    .mocked(dataService.connectDiscordGuild)
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 403 } });
  const denied = open('applicationId=123456789012345678');
  try {
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_discord_install_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  } finally {
    denied.unmount();
  }
});
