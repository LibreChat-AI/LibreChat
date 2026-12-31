import React from 'react';
import { RecoilRoot } from 'recoil';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { request, channelConfigSchema, dataService, QueryKeys } from 'librechat-data-provider';
import type { ChannelLinkView } from 'librechat-data-provider';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import ChannelLinkRoute from '../ChannelLinkRoute';
import { useAuthContext } from '~/hooks';
import store from '~/store';

jest.mock('~/data-provider/Agents', () => ({
  useGetAgentByIdQuery: () => ({ data: { name: 'Forecast assistant' } }),
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getStartupConfig: jest.fn(),
      getUserTerms: jest.fn(),
      acceptTerms: jest.fn(),
    },
  };
});
jest.mock(
  '~/components/Chat/Messages/Content/MarkdownLite',
  () =>
    ({ content }: { content: string }) => <p>{content}</p>,
);
const mockAuthUrls: string[] = [];
jest.mock('~/hooks', () => ({
  useAuthContext: jest.fn(),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => {
    mockAuthUrls.push(globalThis.window.location.href);
    return <>{children}</>;
  },
}));
const ticket = 'Ab_-09'.repeat(8).slice(0, 43);
const nextTicket = 'Zy_-87'.repeat(8).slice(0, 43);
const storageKey = 'channel_link_pending_ticket';
const maxAgeMs = channelConfigSchema.shape.ticketLifetimeMs.removeDefault().maxValue!;
let pending: ChannelLinkView;
let post: jest.SpyInstance;
function authenticated(value = true) {
  jest.mocked(useAuthContext).mockReturnValue({
    user: value ? { id: 'user-a', tenantId: 'tenant', email: 'account@example.com' } : undefined,
    isAuthenticated: value,
    isAuthReady: true,
    logout: jest.fn(),
  } as unknown as ReturnType<typeof useAuthContext>);
}
function savedTicket() {
  return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
}
function renderRoute(seed?: (client: QueryClient) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  seed?.(client);
  const tree = () => (
    <QueryClientProvider client={client}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, true);
          set(store.user, jest.mocked(useAuthContext)().user as never);
        }}
      >
        <ToastProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/channels/link" element={<ChannelLinkRoute />} />
              <Route path="/login" element={<div data-testid="login" />} />
            </Routes>
          </BrowserRouter>
        </ToastProvider>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const mounted = render(tree());
  return { ...mounted, client, rerenderRoute: () => mounted.rerender(tree()) };
}

beforeEach(() => {
  mockAuthUrls.length = 0;
  sessionStorage.clear();
  window.history.replaceState({}, '', '/channels/link');
  authenticated(false);
  jest
    .mocked(dataService.getStartupConfig)
    .mockReset()
    .mockResolvedValue({ interface: {} } as never);
  jest
    .mocked(dataService.getUserTerms)
    .mockReset()
    .mockResolvedValue({ termsAccepted: true, termsAcceptedAt: '2030-01-01' });
  jest
    .mocked(dataService.acceptTerms)
    .mockReset()
    .mockResolvedValue({ message: 'Accepted', termsAcceptedAt: '2030-01-01' });
  pending = {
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
    expiresAtMs: Date.now() + 60_000,
  };
  post = jest.spyOn(request, 'post').mockImplementation(async (url) => {
    if (String(url).endsWith('/accept')) pending = { ...pending, state: 'accepted' };
    return { ok: true, value: pending };
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('preserves mixed-case tickets across login and sends exact POST bodies, never redirect URLs', async () => {
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  const first = renderRoute();
  await screen.findByTestId('login');
  expect(mockAuthUrls.length).toBeGreaterThan(0);
  expect(mockAuthUrls.every((url) => !url.includes(ticket))).toBe(true);
  expect(window.location.href).not.toContain(ticket);
  expect(new URLSearchParams(window.location.search).get('redirect_to')).toBe('/channels/link');
  expect(savedTicket().ticket).toBe(ticket);
  expect(post).not.toHaveBeenCalled();
  first.unmount();
  window.history.replaceState({}, '', '/channels/link');
  authenticated();
  renderRoute();
  await screen.findByText('U1');
  expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket });
  expect(savedTicket()).toMatchObject({ ticket, expiresAtMs: pending.expiresAtMs });
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_confirm_slack');
  expect(post).toHaveBeenCalledWith('/api/channels/links/accept', { ticket, revision: 'revision' });
  expect(post.mock.calls.every(([url]) => !String(url).includes(ticket))).toBe(true);
  await waitFor(() => expect(savedTicket()).toBeNull());
});

test('a ticket older than the default lifetime can still reach authoritative preview', async () => {
  sessionStorage.setItem(
    storageKey,
    JSON.stringify({ ticket, savedAt: Date.now() - 11 * 60 * 1000 }),
  );
  authenticated();
  renderRoute();
  await screen.findByText('U1');
  expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket });
});

test('authenticated reload retains an unconsumed ticket and authoritative expiry', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  const first = renderRoute();
  await screen.findByText('U1');
  await waitFor(() => expect(savedTicket().expiresAtMs).toBe(pending.expiresAtMs));
  first.unmount();
  renderRoute();
  await screen.findByText('U1');
  expect(post).toHaveBeenCalledTimes(2);
  expect(savedTicket().ticket).toBe(ticket);
});

test('a reload after approving a Discord code ticket shows the code again', async () => {
  authenticated();
  const discord = `discord.${ticket}`;
  post.mockResolvedValue({
    ok: true,
    value: {
      provider: 'discord',
      state: 'accepted',
      revision: 'revision',
      expiresAtMs: Date.now() + 60_000,
      accountLabel: 'Owner',
      scopeType: 'channel',
      authMode: 'modal_pin',
      nextStep: 'modal_pin',
      pin: 'K7QF2M',
    },
  });
  window.history.replaceState({}, '', `/channels/link#${discord}`);
  const first = renderRoute();
  await screen.findByText('K7QF2M');
  await waitFor(() => expect(savedTicket().ticket).toBe(discord));
  first.unmount();
  renderRoute();
  expect(await screen.findByText('K7QF2M')).toBeInTheDocument();
});

test('transient preview 401 retains the ticket for sign-in and retry', async () => {
  authenticated();
  post.mockRejectedValueOnce({ response: { status: 401 } });
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  const first = renderRoute();
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_channel_link_load_error');
  expect(savedTicket().ticket).toBe(ticket);
  first.unmount();
  authenticated(false);
  const login = renderRoute();
  await screen.findByTestId('login');
  expect(window.location.href).not.toContain(ticket);
  login.unmount();
  window.history.replaceState({}, '', '/channels/link');
  authenticated();
  renderRoute();
  await screen.findByText('U1');
  expect(post).toHaveBeenLastCalledWith('/api/channels/links/preview', { ticket });
});

test('same-route fragment replacement uses only the new exact ticket', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  renderRoute();
  await screen.findByText('U1');
  act(() => {
    window.history.pushState({}, '', `/channels/link#${nextTicket}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith('/api/channels/links/preview', { ticket: nextTicket }),
  );
  expect(window.location.hash).toBe('');
  expect(savedTicket().ticket).toBe(nextTicket);
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith('/api/channels/links/accept', {
      ticket: nextTicket,
      revision: 'revision',
    }),
  );
  expect(mockAuthUrls.every((url) => !url.includes('#'))).toBe(true);
});

test('a late preview for the replaced ticket cannot alter the new tab entry', async () => {
  authenticated();
  let resolveOld: (value: { ok: true; value: ChannelLinkView }) => void = () => {};
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  renderRoute();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  act(() => {
    window.history.pushState({}, '', `/channels/link#${nextTicket}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await screen.findByText('U1');
  await act(async () => resolveOld({ ok: true, value: { ...pending, state: 'accepted' } }));
  expect(savedTicket().ticket).toBe(nextTicket);
});

test('authoritative expiry clears an unconsumed ticket while the page stays open', async () => {
  jest.useFakeTimers();
  authenticated();
  pending.expiresAtMs = Date.now() + 1000;
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  renderRoute();
  await waitFor(() => expect(savedTicket().expiresAtMs).toBe(pending.expiresAtMs));
  expect(screen.getByRole('button', { name: 'com_ui_channel_link_accept' })).toBeInTheDocument();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1000);
  });
  expect(savedTicket()).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).not.toBeInTheDocument();
});

test.each(['maximum', 'authoritative'])('expired %s tab ticket cannot be reused', async (kind) => {
  sessionStorage.setItem(
    storageKey,
    JSON.stringify({
      ticket,
      savedAt: Date.now() - (kind === 'maximum' ? maxAgeMs + 1 : 100),
      ...(kind === 'authoritative' ? { expiresAtMs: Date.now() - 1 } : {}),
    }),
  );
  authenticated();
  renderRoute();
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_channel_link_invalid');
  expect(savedTicket()).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

test('restoring an expired Discord ticket gives Discord recovery without submitting the ticket', async () => {
  sessionStorage.setItem(
    storageKey,
    JSON.stringify({
      ticket: 'discord.' + 'B'.repeat(43),
      savedAt: Date.now() - 2000,
      expiresAtMs: Date.now() - 1000,
    }),
  );
  authenticated();
  const first = renderRoute();
  expect(await screen.findByText('com_ui_discord_consent_expired')).toBeInTheDocument();
  expect(savedTicket()).toBeNull();
  first.unmount();
  renderRoute();
  expect(await screen.findByText('com_ui_discord_consent_expired')).toBeVisible();
  expect(post).not.toHaveBeenCalled();
});

test('an expired Discord link keeps only its recovery destination through login', async () => {
  sessionStorage.setItem(
    storageKey,
    JSON.stringify({
      ticket: 'discord.' + 'B'.repeat(43),
      savedAt: Date.now() - 2000,
      expiresAtMs: Date.now() - 1000,
    }),
  );
  const before = renderRoute();
  await screen.findByTestId('login');
  const destination = new URLSearchParams(window.location.search).get('redirect_to');
  expect(destination).toBe('/channels/link?expired=discord');
  expect(savedTicket()).toBeNull();
  before.unmount();
  window.history.replaceState({}, '', destination!);
  authenticated();
  renderRoute();
  expect(await screen.findByText('com_ui_discord_consent_expired')).toBeVisible();
  expect(post).not.toHaveBeenCalled();
});

test.each(['expired', 'invalid_ticket', 'revoked'] as const)(
  'a Discord ticket rejected as %s keeps recovery after a reload',
  async (code) => {
    authenticated();
    window.history.replaceState({}, '', '/channels/link#discord.' + 'B'.repeat(43));
    post.mockResolvedValueOnce({ ok: false, error: { code } });
    const first = renderRoute();
    await screen.findByText('com_ui_discord_consent_expired');
    await waitFor(() => expect(savedTicket()).toBeNull());
    await waitFor(() => expect(window.location.search).toBe('?expired=discord'));
    first.unmount();
    renderRoute();
    expect(await screen.findByText('com_ui_discord_consent_expired')).toBeVisible();
    expect(post).toHaveBeenCalledTimes(1);
  },
);

test.each(['expired', 'revoked', 'invalid_ticket'] as const)(
  'server %s clears persisted ticket',
  async (code) => {
    authenticated();
    window.history.replaceState({}, '', `/channels/link#${ticket}`);
    post.mockResolvedValueOnce({ ok: false, error: { code } });
    renderRoute();
    await screen.findByRole('alert');
    await waitFor(() => expect(savedTicket()).toBeNull());
  },
);

test('blocked storage never puts the ticket into the login URL', async () => {
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Blocked', 'SecurityError');
  });
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  const first = renderRoute();
  await screen.findByTestId('login');
  expect(window.location.href).not.toContain(ticket);
  expect(mockAuthUrls.every((url) => !url.includes(ticket))).toBe(true);
  expect(post).not.toHaveBeenCalled();
  first.unmount();
  window.history.replaceState({}, '', '/channels/link');
  authenticated();
  renderRoute();
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_channel_link_invalid');
});

test('blocked storage permits an already-authenticated in-memory ticket', async () => {
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Blocked', 'SecurityError');
  });
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  renderRoute();
  await screen.findByText('U1');
  expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket });
  expect(window.location.hash).toBe('');
});

test('waits beyond the old redirect timeout for a restored session while keeping the ticket private', async () => {
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  jest.mocked(useAuthContext).mockReturnValue({
    user: undefined,
    isAuthenticated: false,
    isAuthReady: false,
    logout: jest.fn(),
  } as unknown as ReturnType<typeof useAuthContext>);
  const mounted = renderRoute();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  expect(screen.queryByTestId('login')).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
  expect(window.location.href).not.toContain(ticket);
  authenticated();
  mounted.rerenderRoute();
  expect(await screen.findByText('U1')).toBeInTheDocument();
  expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket });
});

test('uses the actual terms modal before preview or acceptance can send a POST', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  jest.mocked(dataService.getStartupConfig).mockResolvedValue({
    interface: { termsOfService: { modalAcceptance: true, modalContent: 'Current terms' } },
  } as never);
  jest
    .mocked(dataService.getUserTerms)
    .mockResolvedValue({ termsAccepted: false, termsAcceptedAt: null });
  renderRoute();
  const accept = await screen.findByRole('button', { name: 'com_ui_accept' });
  expect(post).not.toHaveBeenCalled();
  await userEvent.click(accept);
  expect(dataService.acceptTerms).toHaveBeenCalledTimes(1);
  await screen.findByText('U1');
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket });
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_channel_link_accept' }));
  expect(post).toHaveBeenCalledWith('/api/channels/links/accept', { ticket, revision: 'revision' });
});

test.each(['config', 'terms'] as const)(
  'blocks private POSTs until a failed %s read succeeds',
  async (failed) => {
    authenticated();
    window.history.replaceState({}, '', `/channels/link#${ticket}`);
    jest
      .mocked(dataService.getStartupConfig)
      .mockResolvedValue({ interface: { termsOfService: { modalAcceptance: true } } } as never);
    if (failed === 'config')
      jest.mocked(dataService.getStartupConfig).mockRejectedValueOnce(new Error('private failure'));
    else jest.mocked(dataService.getUserTerms).mockRejectedValueOnce(new Error('private failure'));
    renderRoute();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_channel_link_load_error');
    expect(post).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('private failure');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('U1')).toBeInTheDocument();
  },
);

test('an old owner acknowledgement cannot replace the new owner preview or consume its tab ticket', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  let finish!: (value: { ok: true; value: ChannelLinkView }) => void;
  post.mockImplementation(async (url) =>
    String(url).endsWith('/accept')
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { ok: true, value: pending },
  );
  const mounted = renderRoute();
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }));
  jest.mocked(useAuthContext).mockReturnValue({
    user: { id: 'user-b', tenantId: 'other-tenant', email: 'b@example.com' },
    isAuthenticated: true,
    isAuthReady: true,
    logout: jest.fn(),
  } as unknown as ReturnType<typeof useAuthContext>);
  mounted.rerenderRoute();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'com_ui_channel_link_accept' })).toBeEnabled(),
  );
  await act(async () => {
    finish({ ok: true, value: { ...pending, state: 'accepted' } });
  });
  expect(screen.queryByText('com_ui_channel_link_confirm_slack')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_ui_channel_link_accept' })).toBeEnabled();
  expect(savedTicket().ticket).toBe(ticket);
});

test('does not mount Link alongside Loading while startup policy is still pending', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  let resolveConfig!: (value: never) => void;
  jest.mocked(dataService.getStartupConfig).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
  );
  renderRoute();
  expect(await screen.findByRole('status')).toHaveTextContent('com_ui_channel_link_loading');
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  expect(document.querySelectorAll('main')).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();

  await act(async () => {
    resolveConfig({ interface: {} } as never);
  });
  expect(await screen.findByText('U1')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
  expect(document.querySelectorAll('main')).toHaveLength(1);
});

test('renders only the policy error state without mounting Link when config fails and ticket is absent', async () => {
  authenticated();
  jest
    .mocked(dataService.getStartupConfig)
    .mockRejectedValueOnce(new Error('private config error'));
  renderRoute();
  const alerts = await screen.findAllByRole('alert');
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toHaveTextContent('com_ui_channel_link_load_error');
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  expect(document.querySelectorAll('main')).toHaveLength(1);
});

test('does not mount Loading or Link behind the terms modal while terms are unaccepted', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  jest.mocked(dataService.getStartupConfig).mockResolvedValue({
    interface: { termsOfService: { modalAcceptance: true, modalContent: 'Current terms' } },
  } as never);
  jest
    .mocked(dataService.getUserTerms)
    .mockResolvedValue({ termsAccepted: false, termsAcceptedAt: null });
  renderRoute();
  expect(await screen.findByRole('button', { name: 'com_ui_accept' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_title')).not.toBeInTheDocument();
});

test('keeps the centered loading view until the ticket preview resolves so the card mounts once', async () => {
  authenticated();
  window.history.replaceState({}, '', `/channels/link#${ticket}`);
  let resolvePreview!: (value: { ok: true; value: ChannelLinkView }) => void;
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePreview = resolve;
      }),
  );
  renderRoute();
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/channels/links/preview', { ticket }));
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_channel_link_loading');
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  expect(document.querySelectorAll('main')).toHaveLength(1);

  await act(async () => {
    resolvePreview({ ok: true, value: pending });
  });
  expect(
    await screen.findByRole('button', { name: 'com_ui_channel_link_accept' }),
  ).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_loading')).not.toBeInTheDocument();
});

test.each(['config', 'terms'] as const)(
  'surfaces a failed %s refetch over cached policy data and recovers on retry',
  async (failed) => {
    authenticated();
    window.history.replaceState({}, '', `/channels/link#${ticket}`);
    const cachedConfig = { interface: { termsOfService: { modalAcceptance: true } } };
    const cachedTerms = { termsAccepted: true, termsAcceptedAt: '2030-01-01' };
    jest.mocked(dataService.getStartupConfig).mockResolvedValue(cachedConfig as never);
    jest.mocked(dataService.getUserTerms).mockResolvedValue(cachedTerms);
    if (failed === 'config') {
      jest.mocked(dataService.getStartupConfig).mockRejectedValueOnce(new Error('stale config'));
    } else {
      jest.mocked(dataService.getUserTerms).mockRejectedValueOnce(new Error('stale terms'));
    }
    renderRoute((client) => {
      client.setQueryData(startupConfigKey(true), cachedConfig);
      client.setQueryData([QueryKeys.userTerms], cachedTerms);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_channel_link_load_error');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('U1')).toBeInTheDocument();
  },
);
