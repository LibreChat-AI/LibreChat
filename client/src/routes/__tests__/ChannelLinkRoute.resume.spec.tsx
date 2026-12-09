/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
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
jest.mock('~/components/Channels/Link', () => {
  const { Button } = jest.requireActual('@librechat/client');
  const label = 'reauthenticate';
  return ({ ticket, onReauthenticate }: { ticket: string; onReauthenticate?: () => void }) => (
    <Button type="button" data-ticket={ticket} onClick={onReauthenticate}>
      {label}
    </Button>
  );
});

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
  return render(
    <BrowserRouter>
      <Routes>
        <Route path="/channels/link" element={<ChannelLinkRoute />} />
        <Route path="/c/new" element={<div data-testid="home" />} />
      </Routes>
    </BrowserRouter>,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  mockLogout.mockReset();
  const savedAt = Date.now();
  sessionStorage.setItem(
    ticketKey,
    JSON.stringify({ ticket, savedAt, expiresAtMs: savedAt + 60_000 }),
  );
});

it('signs an OpenID account in again without a logout and resumes the same ticket', async () => {
  signedIn('user-a');
  const first = open();
  fireEvent.click(await screen.findByRole('button', { name: 'reauthenticate' }));
  expect(mockLogout).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe('/oauth/openid');
  expect(sessionStorage.getItem('post_login_redirect_to')).toBe('/channels/link');
  first.unmount();

  open();
  const resumed = await screen.findByRole('button', { name: 'reauthenticate' });
  expect(resumed).toHaveAttribute('data-ticket', ticket);
  expect(sessionStorage.getItem('channel-link-return')).toBeNull();
  expect(JSON.parse(sessionStorage.getItem(ticketKey) ?? 'null')?.ticket).toBe(ticket);
});

it('drops the ticket when a different account comes back from that sign-in', async () => {
  signedIn('user-a');
  const first = open();
  fireEvent.click(await screen.findByRole('button', { name: 'reauthenticate' }));
  first.unmount();

  signedIn('user-b');
  open();
  expect(await screen.findByTestId('home')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'reauthenticate' })).not.toBeInTheDocument();
  expect(sessionStorage.getItem(ticketKey)).toBeNull();
  expect(sessionStorage.getItem('channel-link-return')).toBeNull();
});

it('logs a non-OpenID account out but still remembers who owns the ticket', async () => {
  signedIn('user-a', 'local');
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'reauthenticate' }));
  await waitFor(() =>
    expect(mockLogout).toHaveBeenCalledWith('/login?redirect_to=%2Fchannels%2Flink'),
  );
  // A different account signing in on this tab is then told apart and never sees the ticket.
  expect(sessionStorage.getItem('channel-link-return')).toContain('"user-a"');
});
