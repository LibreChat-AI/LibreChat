import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, render, screen } from '@testing-library/react';
import ChannelLinkResult from '../ChannelLinkResult';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' } }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  ThemeSelector: () => null,
}));

const open = (query: string) =>
  render(
    <MemoryRouter initialEntries={['/channels/link/result?' + query]}>
      <ChannelLinkResult />
    </MemoryRouter>,
  );

it('confirms a linked account and focuses the heading', () => {
  open('provider=discord&result=linked');
  const heading = screen.getByRole('heading', { name: 'com_ui_discord_link_result_title_linked' });
  expect(heading).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_discord_link_result_linked');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'com_ui_channel_link_go_home' })).toHaveAttribute(
    'href',
    '/',
  );
});

it.each(['identity_mismatch', 'denied', 'invalid_state', 'not_configured', 'unavailable'])(
  'explains the %s failure with its own message',
  (code) => {
    open('provider=discord&error=' + code);
    expect(
      screen.getByRole('heading', { name: 'com_ui_discord_link_result_title_failed' }),
    ).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_link_result_' + code);
  },
);

it.each([
  'error=%3Cscript%3Ealert(1)%3C%2Fscript%3E',
  'error=constructor',
  'error=__proto__',
  'error=linked',
  'result=linked',
  'provider=slack&result=linked',
  '',
])('falls back for an unrecognized result (%s) without echoing the query', (query) => {
  const { container } = open(query);
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_link_result_unknown');
  expect(container.textContent).not.toMatch(/script|constructor|__proto__/);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('offers to try again only while this tab still holds a ticket that can be proved again', () => {
  sessionStorage.setItem(
    'channel_link_pending_ticket',
    JSON.stringify({ ticket: 'discord.' + 'A'.repeat(43), savedAt: Date.now() }),
  );
  try {
    const denied = open('provider=discord&error=denied');
    expect(screen.getByRole('link', { name: 'com_ui_discord_link_result_retry' })).toHaveAttribute(
      'href',
      '/channels/link',
    );
    denied.unmount();
    open('provider=discord&error=identity_mismatch');
    expect(
      screen.queryByRole('link', { name: 'com_ui_discord_link_result_retry' }),
    ).not.toBeInTheDocument();
  } finally {
    sessionStorage.clear();
  }
  open('provider=discord&error=denied');
  expect(
    screen.queryByRole('link', { name: 'com_ui_discord_link_result_retry' }),
  ).not.toBeInTheDocument();
});

it.each([
  {},
  { ticket: 'A'.repeat(43), savedAt: Date.now() },
  { ticket: 'discord.' + 'A'.repeat(43), savedAt: 1 },
])('only resumes a valid unexpired Discord ticket', (stored) => {
  sessionStorage.setItem('channel_link_pending_ticket', JSON.stringify(stored));
  open('provider=discord&error=denied');
  expect(
    screen.queryByRole('link', { name: 'com_ui_discord_link_result_retry' }),
  ).not.toBeInTheDocument();
  sessionStorage.clear();
});

it('replaces Resume linking with restart instructions when the ticket expires on this page', () => {
  jest.useFakeTimers();
  try {
    const savedAt = Date.now();
    sessionStorage.setItem(
      'channel_link_pending_ticket',
      JSON.stringify({ ticket: 'discord.' + 'A'.repeat(43), savedAt, expiresAtMs: savedAt + 1000 }),
    );
    open('provider=discord&error=denied');
    expect(
      screen.getByRole('link', { name: 'com_ui_discord_link_result_retry' }),
    ).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(1000));
    expect(screen.queryByRole('link', { name: 'com_ui_discord_link_result_retry' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_link_restart');
  } finally {
    sessionStorage.clear();
    jest.useRealTimers();
  }
});
