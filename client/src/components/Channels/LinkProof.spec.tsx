/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import copy from 'copy-to-clipboard';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChannelIdentityClient } from 'librechat-data-provider';
import Link from './Link';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' }, isError: false }),
}));
jest.mock('copy-to-clipboard', () => jest.fn(() => true));

let api: jest.Mocked<ChannelIdentityClient>;
function renderPage(element: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}
beforeEach(() => {
  api = {
    preview: jest.fn(),
    accept: jest.fn(),
    list: jest.fn().mockResolvedValue([]),
    revoke: jest.fn(),
  };
});

describe('Discord identity proof', () => {
  const ticket = 'discord.' + 'x'.repeat(43);
  const value = {
    provider: 'discord' as const,
    revision: 'revision',
    expiresAtMs: Date.now() + 60000,
    accountLabel: 'Verification code ABCD0123',
    state: 'pending' as const,
    scopeType: 'channel' as const,
    authMode: 'oauth' as const,
  };
  const authorize = 'https://discord.com/oauth2/authorize?client_id=1&state=s&code_challenge=c';
  let assign: jest.SpyInstance;
  beforeEach(() => {
    assign = jest.spyOn(window.location, 'assign').mockImplementation(() => {});
  });
  afterEach(() => assign.mockRestore());
  const answer = (redirectUrl: string) =>
    api.accept.mockImplementation(async () => {
      const accepted = {
        ok: true as const,
        value: {
          ...value,
          state: 'accepted' as const,
          nextStep: 'oauth_redirect' as const,
          redirectUrl,
        },
      };
      api.preview.mockResolvedValue(accepted);
      return accepted;
    });
  const show = (props: Partial<React.ComponentProps<typeof Link>> = {}) =>
    renderPage(
      <Link
        api={api}
        ticket={ticket}
        principalKey="secret-user"
        agentLabel="Private agent"
        accountLabel="secret@example.test"
        {...props}
      />,
    );

  test('shows where the link applies and who ran /link, and hides LibreChat identifiers', async () => {
    api.preview.mockResolvedValue({
      ok: true,
      value: { ...value, workspaceName: 'Guild', channelName: 'support', actorHandle: 'sam_01' },
    });
    show();
    await screen.findByText('Verification code ABCD0123');
    expect(screen.getByText('com_ui_discord_consent_disclosure')).toBeVisible();
    expect(screen.getByText('com_ui_discord_link_destination')).toBeVisible();
    expect(screen.getByText('@sam_01')).toBeVisible();
    expect(screen.getByText('com_ui_discord_consent_step')).toBeVisible();
    expect(screen.queryByText('secret@example.test')).not.toBeInTheDocument();
    expect(screen.queryByText('Private agent')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_channel_link_details')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_discord_link_verify' })).toBeEnabled();
  });

  test('uses the private wording when the destination names are not shared', async () => {
    api.preview.mockResolvedValue({ ok: true, value });
    show();
    expect(await screen.findByText('com_ui_channel_links_server_unavailable')).toBeVisible();
    expect(screen.getByText('com_ui_discord_link_handle')).toBeVisible();
  });

  test('sends the browser to the Discord authorize URL after acceptance', async () => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({ ok: true, value });
    answer(authorize);
    show();
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(authorize));
    expect(api.accept).toHaveBeenCalledWith({ ticket, expectedRevision: 'revision' });
  });

  test.each([
    'https://discord.com.evil.example/oauth2/authorize?state=s',
    'https://evil.example/oauth2/authorize',
    'http://discord.com/oauth2/authorize?state=s',
    'https://discord.com/oauth2/token',
    'javascript:alert(1)',
    '/oauth2/authorize',
  ])('refuses to navigate to %s', async (redirectUrl) => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({ ok: true, value });
    answer(redirectUrl);
    show();
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }));
    expect(await screen.findByText('com_ui_channel_link_error')).toBeVisible();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByText('com_ui_discord_consent_confirm')).not.toBeInTheDocument();
  });

  test('continues an accepted ticket whose Discord proof did not finish', async () => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({
      ok: true,
      value: { ...value, state: 'accepted', revision: 'accepted-revision' },
    });
    answer(authorize);
    show();
    expect(await screen.findByText('com_ui_discord_link_resume')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'com_ui_discord_link_continue' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(authorize));
    expect(api.accept).toHaveBeenCalledWith({ ticket, expectedRevision: 'accepted-revision' });
  });

  test('can start the proof again after Back from Discord restores the page', async () => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({ ok: true, value });
    answer(authorize);
    show();
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(authorize));
    expect(screen.getByRole('button', { name: 'com_ui_discord_link_verify' })).toBeDisabled();
    act(() => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    });
    expect(
      await screen.findByRole('button', { name: 'com_ui_discord_link_continue' }),
    ).toBeEnabled();
  });

  test('asks the user to sign in again when the browser has no bindable session', async () => {
    const user = userEvent.setup();
    const onReauthenticate = jest.fn();
    api.preview.mockResolvedValue({ ok: true, value });
    api.accept.mockResolvedValue({ ok: false, error: { code: 'reauthenticate' } });
    show({ onReauthenticate });
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_link_verify' }));
    expect(await screen.findByText('com_ui_discord_link_reauthenticate')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_auth_session_check_sign_in_again' }));
    expect(onReauthenticate).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('Discord modal code proof', () => {
  const ticket = 'discord.' + 'y'.repeat(43);
  const value = {
    provider: 'discord' as const,
    revision: 'revision',
    expiresAtMs: Date.now() + 60000,
    accountLabel: 'Owner',
    state: 'pending' as const,
    scopeType: 'channel' as const,
    authMode: 'modal_pin' as const,
    workspaceName: 'Guild',
    channelName: 'support',
    actorHandle: 'sam_01',
  };
  const approved = {
    ok: true as const,
    value: { ...value, state: 'accepted' as const, nextStep: 'modal_pin' as const, pin: 'K7QF2M' },
  };
  let assign: jest.SpyInstance;
  beforeEach(() => {
    assign = jest.spyOn(window.location, 'assign').mockImplementation(() => {});
    jest.mocked(copy).mockClear();
  });
  afterEach(() => assign.mockRestore());
  const show = () =>
    renderPage(
      <Link api={api} ticket={ticket} principalKey="user" accountLabel="secret@example.test" />,
    );

  test('names the Discord account that asked and warns before approving', async () => {
    api.preview.mockResolvedValue({ ok: true, value });
    show();
    expect(await screen.findByText('@' + value.actorHandle)).toBeVisible();
    expect(screen.getByText('com_ui_discord_pin_caution')).toBeVisible();
    expect(screen.getByText('com_ui_discord_pin_disclosure')).toBeVisible();
    expect(screen.getByText('com_ui_discord_pin_step')).toBeVisible();
    expect(screen.queryByText('com_ui_discord_consent_disclosure')).not.toBeInTheDocument();
    expect(screen.queryByText('secret@example.test')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'com_ui_discord_pin_code' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_discord_pin_approve' })).toBeEnabled();
  });

  test('uses the neutral wording when Discord shared no handle', async () => {
    api.preview.mockResolvedValue({ ok: true, value: { ...value, actorHandle: undefined } });
    show();
    expect(await screen.findByText('com_ui_discord_link_handle')).toBeVisible();
  });

  test('shows the code after approval without leaving the page, and copies it', async () => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({ ok: true, value });
    api.accept.mockImplementation(async () => {
      api.preview.mockResolvedValue(approved);
      return approved;
    });
    show();
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_pin_approve' }));
    expect(await screen.findByRole('heading', { name: 'com_ui_discord_pin_code' })).toBeVisible();
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('K7QF2M');
    expect(region).toHaveTextContent('com_ui_discord_pin_instructions');
    expect(api.accept).toHaveBeenCalledWith({ ticket, expectedRevision: 'revision' });
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByText('com_ui_discord_pin_caution')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_discord_consent_confirm')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_discord_pin_approve' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_discord_pin_copy' }));
    expect(copy).toHaveBeenCalledWith('K7QF2M', { format: 'text/plain' });
    expect(await screen.findByRole('button', { name: 'com_ui_copied' })).toBeVisible();
  });

  test('shows the same code again when the page reloads after approval', async () => {
    api.preview.mockResolvedValue(approved);
    show();
    expect(await screen.findByRole('heading', { name: 'com_ui_discord_pin_code' })).toBeVisible();
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('K7QF2M');
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('falls back to the waiting notice when an accepted ticket carries no code', async () => {
    api.preview.mockResolvedValue({ ok: true, value: { ...value, state: 'accepted' } });
    show();
    expect(await screen.findByText('com_ui_discord_consent_confirm')).toBeVisible();
    expect(
      screen.queryByRole('heading', { name: 'com_ui_discord_pin_code' }),
    ).not.toBeInTheDocument();
  });
});
