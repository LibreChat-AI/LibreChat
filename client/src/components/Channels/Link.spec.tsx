import React from 'react';
import userEvent from '@testing-library/user-event';
import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ChannelIdentityClient, ChannelLinkView } from 'librechat-data-provider';
import Link from './Link';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    /slack_(identity|name)$/.test(key) ? `${key}:${Object.values(values ?? {})}` : key,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' }, isError: false }),
}));
const pending: ChannelLinkView = {
  identity: {
    tenantId: 'tenant',
    channelId: 'channel',
    channelRevision: 'c-rev',
    teamId: 'T1',
    externalUserId: 'U1',
    agentId: 'agent',
  },
  linkId: 'link',
  revision: 'revision',
  state: 'pending',
  expiresAtMs: Date.now() + 60000,
};
let api: jest.Mocked<ChannelIdentityClient>;
function renderPage(element: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  return {
    client,
    ...render(<QueryClientProvider client={client}>{element}</QueryClientProvider>),
  };
}
beforeEach(() => {
  window.history.replaceState({}, '', '/channels/link');
  api = {
    preview: jest.fn().mockResolvedValue({ ok: true, value: pending }),
    accept: jest.fn().mockImplementation(async () => {
      const result = { ok: true as const, value: { ...pending, state: 'accepted' as const } };
      api.preview.mockResolvedValue(result);
      return result;
    }),
    list: jest.fn().mockResolvedValue([{ ...pending, state: 'active' }]),
    revoke: jest.fn().mockResolvedValue({ ok: true, value: { ...pending, state: 'revoked' } }),
  };
});

test('preview is read-only, clears the fragment, and requires explicit acceptance then Slack confirmation', async () => {
  const user = userEvent.setup();
  window.history.replaceState({}, '', '/channels/link#private-ticket');
  const { client } = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" />,
  );
  await screen.findByText('U1');
  expect(window.location.hash).toBe('');
  expect(api.preview).toHaveBeenCalledWith('private-ticket');
  expect(api.accept).not.toHaveBeenCalled();
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    ),
  ).not.toContain('private-ticket');
  await user.click(screen.getByRole('button', { name: 'com_ui_channel_link_accept' }));
  await waitFor(() =>
    expect(api.accept).toHaveBeenCalledWith({
      ticket: 'private-ticket',
      expectedRevision: 'revision',
    }),
  );
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'com_ui_channel_link_finish_title' })).toHaveFocus(),
  );
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).not.toBeInTheDocument();
});

test('a failed press focuses the heading with the error and offers a retry', async () => {
  const user = userEvent.setup();
  api.accept.mockRejectedValueOnce(new Error('failed'));
  renderPage(<Link api={api} accountLabel="Account A" principalKey="a" ticket="ticket" />);
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  const title = await screen.findByRole('heading', { name: 'com_ui_channel_link_title' });
  await waitFor(() => expect(title).toHaveFocus());
  expect(title).toHaveAccessibleDescription('com_ui_channel_link_error');
  expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeEnabled();
});

test('keeps Slack IDs folded with and without a display name', async () => {
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, actorName: 'Account A' } });
  const props = { api, accountLabel: 'Account A', principalKey: 'tenant:user-a', ticket: 'ticket' };
  const { unmount } = renderPage(<Link {...props} />);
  expect(await screen.findByText('U1')).not.toBeVisible();
  expect(screen.getByText('T1')).not.toBeVisible();
  expect(screen.getByText('com_ui_channel_link_slack_name:Account A')).toBeVisible();
  expect(screen.queryByText(/com_ui_channel_link_slack_email/)).not.toBeInTheDocument();
  expect(screen.getByText('com_ui_channel_link_slack_caution')).toBeInTheDocument();
  unmount();

  api.preview.mockResolvedValue({ ok: true, value: { ...pending, scope: 'workspace' } });
  renderPage(<Link {...props} />);
  expect(await screen.findByText('U1')).not.toBeVisible();
  expect(screen.getByText('T1')).not.toBeVisible();
  expect(screen.getByText('com_ui_channel_link_unknown')).toBeVisible();
  expect(screen.getByText('com_ui_channel_link_slack_caution')).toBeInTheDocument();
});

test('leaves the chosen name out where Slack’s handle is shown, and keeps the email hint', async () => {
  const value = { ...pending, actorName: 'Account A', actorHandle: 'ada', emailMatches: false };
  api.preview.mockResolvedValue({ ok: true, value });
  renderPage(<Link api={api} accountLabel="Account A" principalKey="a" ticket="ticket" />);
  expect(await screen.findByText('@ada')).toBeInTheDocument();
  expect(screen.queryByText(/com_ui_channel_link_slack_name/)).not.toBeInTheDocument();
  expect(screen.getByText('com_ui_channel_link_slack_email_differs')).toBeInTheDocument();
});

test.each([
  [true, 'com_ui_channel_link_slack_email_matches'],
  [false, 'com_ui_channel_link_slack_email_differs'],
])('says whether the emails of both accounts match: %s', async (emailMatches, text) => {
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, emailMatches } });
  renderPage(<Link api={api} accountLabel="Account A" principalKey="a" ticket="ticket" />);
  expect(await screen.findByText(text)).toBeInTheDocument();
});

test('expired or failed tickets cannot activate a link or expose server error text', async () => {
  api.preview.mockResolvedValue({ ok: false, error: { code: 'expired' } });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  expect(await screen.findByText('com_ui_channel_link_expired')).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).not.toBeInTheDocument();
  expect(api.accept).not.toHaveBeenCalled();
});

test('missing ticket cannot issue any link API calls', () => {
  renderPage(<Link api={api} accountLabel="Account A" principalKey="tenant:user-a" />);
  expect(screen.getByText('com_ui_channel_link_invalid')).toBeVisible();
  expect(api.preview).not.toHaveBeenCalled();
  expect(api.accept).not.toHaveBeenCalled();
});

test('renders only the centered loading view while initial preview is pending and stays mounted on refetch', async () => {
  let resolvePreview!: (value: Awaited<ReturnType<ChannelIdentityClient['preview']>>) => void;
  api.preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePreview = resolve;
      }),
  );
  window.history.replaceState({}, '', '/channels/link#private-ticket');
  const { client } = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" />,
  );
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_channel_link_loading');
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  expect(document.querySelectorAll('main')).toHaveLength(1);
  await waitFor(() => expect(window.location.hash).toBe(''));

  await act(async () => {
    resolvePreview({ ok: true, value: pending });
  });
  expect(
    await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();

  api.preview.mockImplementationOnce(() => new Promise(() => {}));
  act(() => {
    void client.invalidateQueries([QueryKeys.channelLinkTicket]);
  });
  await waitFor(() => expect(api.preview).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: 'com_ui_channel_link_title' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
});

test('does not stick on the loading view when preview is disabled or principalKey is empty', () => {
  api.preview.mockImplementation(() => new Promise(() => {}));
  const disabled = renderPage(
    <Link
      api={api}
      accountLabel="Account A"
      principalKey="tenant:user-a"
      ticket="ticket"
      enabled={false}
    />,
  );
  expect(screen.getByRole('heading', { name: 'com_ui_channel_link_title' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
  disabled.unmount();

  renderPage(<Link api={api} accountLabel="Account A" principalKey="" ticket="ticket" />);
  expect(screen.getByRole('heading', { name: 'com_ui_channel_link_title' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
  expect(api.preview).not.toHaveBeenCalled();
});

test.each([
  ['active', 'com_ui_channel_link_connected_description'],
  ['expired', 'com_ui_channel_link_expired'],
  ['revoked', 'com_ui_channel_link_revoked'],
  ['unavailable', 'com_ui_channel_link_unavailable'],
] as const)('a current %s preview replaces an earlier acceptance receipt', async (state, label) => {
  const user = userEvent.setup();
  const { client } = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, state } });
  await act(async () => {
    await client.invalidateQueries([QueryKeys.channelLinkTicket]);
  });
  expect(await screen.findByText(label)).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_confirm_slack')).not.toBeInTheDocument();
  expect(api.accept).toHaveBeenCalledTimes(1);
});

test.each(['expired', 'revoked'] as const)(
  'a current %s preview error replaces an earlier acceptance receipt',
  async (code) => {
    const user = userEvent.setup();
    const { client } = renderPage(
      <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
    );
    await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
    await screen.findByRole('status');
    api.preview.mockResolvedValue({ ok: false, error: { code } });
    await act(async () => {
      await client.invalidateQueries([QueryKeys.channelLinkTicket]);
    });
    expect(await screen.findByText(`com_ui_channel_link_${code}`)).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  },
);

test('an expired successful preview explains how to recover without offering acceptance', async () => {
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'expired' } });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  expect(await screen.findByText('com_ui_channel_link_expired')).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).not.toBeInTheDocument();
});

test('a link that cannot be used gets its own heading, no stepper and a way back', async () => {
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'revoked' } });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  expect(
    await screen.findByRole('heading', { name: 'com_ui_channel_link_unusable_title' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('list', { name: 'com_ui_channel_link_steps' })).toBeNull();
  expect(screen.getByRole('link', { name: 'com_ui_channel_link_go_home' })).toHaveAttribute(
    'href',
    '/',
  );
  expect(screen.queryByRole('button', { name: 'com_ui_channel_link_accept' })).toBeNull();
});

test('the way back keeps a subdirectory deployment inside the app', async () => {
  const base = document.createElement('base');
  base.setAttribute('href', '/librechat/');
  document.head.append(base);
  try {
    api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'revoked' } });
    renderPage(
      <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
    );
    expect(
      await screen.findByRole('link', { name: 'com_ui_channel_link_go_home' }),
    ).toHaveAttribute('href', '/librechat/');
  } finally {
    base.remove();
  }
});

test('a pending link past its expiry says so instead of leaving a silent disabled button', async () => {
  api.preview.mockResolvedValue({
    ok: true,
    value: { ...pending, expiresAtMs: Date.now() - 1000 },
  });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  expect(await screen.findByText('com_ui_channel_link_expired')).toBeInTheDocument();
  expect(
    screen.getByRole('heading', { name: 'com_ui_channel_link_unusable_title' }),
  ).toBeInTheDocument();
});

test('a late acceptance failure after unmount does not refetch under a new session', async () => {
  const user = userEvent.setup();
  let fail!: (error: Error) => void;
  api.accept.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const mounted = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  mounted.unmount();
  await act(async () => {
    fail(new Error('late lost acknowledgement'));
  });
  expect(api.preview).toHaveBeenCalledTimes(1);
});

test('an earlier in-flight preview cannot roll back successful acceptance', async () => {
  const user = userEvent.setup();
  let accept!: (value: Awaited<ReturnType<ChannelIdentityClient['accept']>>) => void;
  let oldPreview!: (value: Awaited<ReturnType<ChannelIdentityClient['preview']>>) => void;
  api.accept.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const { client } = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  api.preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        oldPreview = resolve;
      }),
  );
  act(() => {
    void client.invalidateQueries([QueryKeys.channelLinkTicket]);
  });
  await waitFor(() => expect(api.preview).toHaveBeenCalledTimes(2));
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'accepted' } });
  await act(async () => {
    accept({ ok: true, value: { ...pending, state: 'accepted' } });
  });
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  await act(async () => {
    oldPreview({ ok: true, value: pending });
  });
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).not.toBeInTheDocument();
});

test('a delayed acceptance acknowledgement cannot replace a newer active preview', async () => {
  const user = userEvent.setup();
  let accept!: (value: Awaited<ReturnType<ChannelIdentityClient['accept']>>) => void;
  api.accept.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const { client } = renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'active' } });
  await act(async () => {
    await client.invalidateQueries([QueryKeys.channelLinkTicket]);
  });
  expect(await screen.findByRole('status')).toHaveTextContent(
    'com_ui_channel_link_connected_description',
  );
  await act(async () => {
    accept({ ok: true, value: { ...pending, state: 'accepted' } });
  });
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_channel_link_connected_description');
  expect(screen.queryByText('com_ui_channel_link_confirm_slack')).not.toBeInTheDocument();
});

test('a lost acknowledgement reconciles successful acceptance without offering a duplicate retry', async () => {
  const user = userEvent.setup();
  api.accept.mockImplementationOnce(async () => {
    api.preview.mockResolvedValue({ ok: true, value: { ...pending, state: 'accepted' } });
    throw new Error('lost acknowledgement');
  });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  expect(screen.queryByText('com_ui_channel_link_error')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
});

test('shows the account and agent name while keeping identifiers in expandable details', async () => {
  const user = userEvent.setup();
  renderPage(
    <Link
      api={api}
      accountLabel="reader@example.com"
      agentLabel="Forecast assistant"
      principalKey="tenant:user-a"
      ticket="ticket"
    />,
  );
  expect(await screen.findByText('Forecast assistant')).toBeVisible();
  expect(screen.getByText('reader@example.com')).toBeVisible();
  const details = screen.getByText('com_ui_channel_link_details').closest('details');
  expect(details).not.toHaveAttribute('open');
  expect(within(details!).getByText('U1')).not.toBeVisible();
  await user.click(screen.getByText('com_ui_channel_link_details'));
  expect(within(details!).getByText('U1')).toBeVisible();
  expect(
    screen.queryByRole('link', { name: 'com_ui_channel_link_open_slack' }),
  ).not.toBeInTheDocument();
});

test('accepted consent clearly points back to the verified Slack workspace without activating the link', async () => {
  const user = userEvent.setup();
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_channel_link_finish_title' }),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'com_ui_channel_link_open_slack' })).toHaveAttribute(
    'href',
    'slack://open?team=T1',
  );
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  expect(screen.queryByText('com_ui_channel_link_connected_description')).not.toBeInTheDocument();
});

test('directs an invalid Discord ticket back to Discord', async () => {
  api.preview.mockResolvedValue({ ok: false, error: { code: 'invalid_ticket' } });
  renderPage(
    <Link api={api} ticket={'discord.' + 'x'.repeat(43)} principalKey="user" accountLabel="User" />,
  );
  expect(await screen.findByText('com_ui_discord_consent_expired')).toBeVisible();
  expect(screen.queryByText('com_ui_channel_link_invalid')).not.toBeInTheDocument();
});

test('shows replay confirmation instructions when a Slack ticket holds a first prompt', async () => {
  const user = userEvent.setup();
  const queued = { ...pending, hasPendingPrompt: true };
  api.preview.mockResolvedValue({ ok: true, value: queued });
  api.accept.mockImplementationOnce(async () => {
    const result = { ok: true as const, value: { ...queued, state: 'accepted' as const } };
    api.preview.mockResolvedValue(result);
    return result;
  });
  renderPage(
    <Link api={api} accountLabel="Account A" principalKey="tenant:user-a" ticket="ticket" />,
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'com_ui_channel_link_confirm_slack_replay',
  );
});

test('workspace-scoped Slack link shows workspace, @handle, queued-replay copy, and channel deep link', async () => {
  const user = userEvent.setup();
  const workspacePending: ChannelLinkView = {
    ...pending,
    scope: 'workspace',
    workspaceName: 'Acme Corp',
    actorHandle: 'alice',
    originExternalChannelId: 'C04ABC123',
    hasPendingPrompt: true,
    identity: { ...pending.identity, appId: 'A1', channelId: 'workspace:A1:T1' },
  };
  api.preview.mockResolvedValue({ ok: true, value: workspacePending });
  api.accept.mockImplementationOnce(async () => {
    const result = {
      ok: true as const,
      value: { ...workspacePending, state: 'accepted' as const },
    };
    api.preview.mockResolvedValue(result);
    return result;
  });

  renderPage(
    <Link
      api={api}
      accountLabel="alice@example.com"
      principalKey="tenant:user-a"
      ticket="ticket"
    />,
  );
  expect(await screen.findByText('Acme Corp')).toBeVisible();
  expect(screen.getByText('@alice')).toBeVisible();
  expect(screen.getByText('com_ui_channel_link_workspace_description_replay')).toBeVisible();
  expect(screen.queryByText('com_ui_channel_link_agent')).not.toBeInTheDocument();
  expect(screen.queryByText('agent')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'com_ui_channel_link_confirm_slack_replay',
  );
  expect(screen.getByRole('link', { name: 'com_ui_channel_link_open_slack' })).toHaveAttribute(
    'href',
    'slack://channel?team=T1&id=C04ABC123',
  );
});

test('workspace-scoped Slack link falls back to workspace open URL when origin channel ID is invalid', async () => {
  api.preview.mockResolvedValue({
    ok: true,
    value: {
      ...pending,
      scope: 'workspace',
      state: 'accepted',
      originExternalChannelId: 'not/a/channel',
      identity: { ...pending.identity, appId: 'A1', channelId: 'workspace:A1:T1' },
    },
  });
  renderPage(
    <Link
      api={api}
      accountLabel="alice@example.com"
      principalKey="tenant:user-a"
      ticket="ticket"
    />,
  );
  expect(
    await screen.findByRole('link', { name: 'com_ui_channel_link_open_slack' }),
  ).toHaveAttribute('href', 'slack://open?team=T1');
});
