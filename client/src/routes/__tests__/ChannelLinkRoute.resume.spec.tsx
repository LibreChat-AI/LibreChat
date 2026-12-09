/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { dataService } from 'librechat-data-provider';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ChannelLinkRoute from '../ChannelLinkRoute';
import { useAuthContext } from '~/hooks';

const mockLogout = jest.fn();
jest.mock('~/hooks', () => ({
  useAuthContext: jest.fn(),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/hooks/useOwnerActionPolicy', () => ({
  useOwnerActionPolicy: () => ({
    config: { data: { serverDomain: globalThis.location.origin } },
    terms: { data: { termsAccepted: true } },
    requiresTerms: false,
    termsReady: true,
    policyError: false,
  }),
  OwnerTermsModal: () => null,
}));
jest.mock('~/data-provider/Agents', () => ({
  useGetAgentByIdQuery: () => ({ data: undefined }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' }, isError: false }),
}));

const ticket = 'discord.' + 'Ab_-09'.repeat(8).slice(0, 43);
const ticketKey = 'channel_link_pending_ticket';

function signedIn(id: string, provider = 'openid') {
  jest.mocked(useAuthContext).mockReturnValue({
    user: { id, tenantId: 'tenant', provider, email: id + '@example.com' },
    isAuthenticated: true,
    isAuthReady: true,
    logout: mockLogout,
  } as unknown as ReturnType<typeof useAuthContext>);
}

function open() {
  window.history.replaceState(null, '', '/channels/link');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <Routes>
          <Route path="/channels/link" element={<ChannelLinkRoute />} />
          <Route path="/c/new" element={<div data-testid="home" />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

/** The identity API is the HTTP boundary: the browser has no bindable session for the proof. */
let preview: jest.SpyInstance;

/** Accepts through the real link page until it asks for a fresh sign-in, then takes that path. */
async function reauthenticate() {
  fireEvent.click(await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }));
  fireEvent.click(
    await screen.findByRole('button', { name: 'com_auth_session_check_sign_in_again' }),
  );
}

beforeEach(() => {
  sessionStorage.clear();
  mockLogout.mockReset();
  preview = jest.spyOn(dataService.channelIdentityClient, 'preview').mockResolvedValue({
    ok: true,
    value: {
      provider: 'discord',
      state: 'pending',
      revision: 'revision',
      expiresAtMs: Date.now() + 60_000,
      accountLabel: 'Verification code ABCD0123',
      scopeType: 'channel',
      authMode: 'oauth',
    },
  });
  jest
    .spyOn(dataService.channelIdentityClient, 'accept')
    .mockResolvedValue({ ok: false, error: { code: 'reauthenticate' } });
  const savedAt = Date.now();
  sessionStorage.setItem(
    ticketKey,
    JSON.stringify({ ticket, savedAt, expiresAtMs: savedAt + 60_000 }),
  );
});

it('signs an OpenID account in again without a logout and resumes the same ticket', async () => {
  signedIn('user-a');
  const first = open();
  await reauthenticate();
  expect(mockLogout).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe('/oauth/openid');
  expect(sessionStorage.getItem('post_login_redirect_to')).toBe('/channels/link');
  first.unmount();

  open();
  expect(
    await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }),
  ).toBeInTheDocument();
  expect(preview).toHaveBeenLastCalledWith(ticket);
  expect(sessionStorage.getItem('channel-link-return')).toBeNull();
  expect(JSON.parse(sessionStorage.getItem(ticketKey) ?? 'null')?.ticket).toBe(ticket);
});

it('drops the ticket when a different account comes back from that sign-in', async () => {
  signedIn('user-a');
  const first = open();
  await reauthenticate();
  first.unmount();

  signedIn('user-b');
  open();
  expect(await screen.findByTestId('home')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'com_ui_discord_link_verify' }),
  ).not.toBeInTheDocument();
  expect(sessionStorage.getItem(ticketKey)).toBeNull();
  expect(sessionStorage.getItem('channel-link-return')).toBeNull();
});

it('logs a non-OpenID account out but still remembers who owns the ticket', async () => {
  signedIn('user-a', 'local');
  open();
  await reauthenticate();
  await waitFor(() =>
    expect(mockLogout).toHaveBeenCalledWith('/login?redirect_to=%2Fchannels%2Flink'),
  );
  // A different account signing in on this tab is then told apart and never sees the ticket.
  expect(sessionStorage.getItem('channel-link-return')).toContain('"user-a"');
});
