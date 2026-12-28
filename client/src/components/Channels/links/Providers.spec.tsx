import React from 'react';
import userEvent from '@testing-library/user-event';
import { QueryKeys } from 'librechat-data-provider';
import axios, { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type {
  ChannelProviderLinksPage,
  ChannelProviderSummary,
  ChannelLinksRevoked,
  ChannelLinksSummary,
  ChannelProviderLink,
  ChannelLinkRevoked,
  Agent,
} from 'librechat-data-provider';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import { useLinksSummary } from './queries';
import Providers from './Providers';

const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));

const failureToast = (message: string) =>
  expect.objectContaining({ message: expect.stringContaining(message), status: 'error' });

jest.mock('~/data-provider/BackgroundSignIn', () => ({
  useBackgroundSignInQuery: jest.fn(() => ({ data: undefined })),
}));

/**
 * The HTTP boundary. Each endpoint answers through a handler with the data service's own
 * arguments, so the real data service, URLs and response unwrapping run underneath.
 */
const api = {
  getChannelLinksSummary: jest.fn<Promise<ChannelLinksSummary>, []>(),
  getChannelProviderLinks: jest.fn<Promise<ChannelProviderLinksPage>, [string, string?, number?]>(),
  revokeChannelProviderLink: jest.fn<Promise<ChannelLinkRevoked>, [string, string, string]>(),
  revokeChannelProviderLinks: jest.fn<Promise<ChannelLinksRevoked>, [string, number]>(),
  getAgentById: jest.fn<Promise<Partial<Agent>>, [{ agent_id: string }]>(),
};

const ok = <T,>(data: T): AxiosResponse<T> => ({
  data,
  status: 200,
  statusText: 'OK',
  headers: {},
  config: { headers: new AxiosHeaders() },
});

/** Path segments after `/api/channels/links/`, decoded. */
const segments = (pathname: string) =>
  pathname
    .replace(/^\/api\/channels\/links\/?/, '')
    .split('/')
    .filter(Boolean)
    .map(decodeURIComponent);

function serve() {
  jest.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    const { pathname, searchParams } = new URL(url, window.location.origin);
    if (pathname === '/api/channels/links/summary') return ok(await api.getChannelLinksSummary());
    const agent = pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agent) return ok(await api.getAgentById({ agent_id: decodeURIComponent(agent[1]) }));
    const [provider, extra] = segments(pathname);
    if (pathname.startsWith('/api/channels/links/') && provider && !extra) {
      const cursor = searchParams.get('cursor');
      const limit = searchParams.get('limit');
      if (limit != null)
        return ok(await api.getChannelProviderLinks(provider, cursor ?? undefined, Number(limit)));
      if (cursor != null) return ok(await api.getChannelProviderLinks(provider, cursor));
      return ok(await api.getChannelProviderLinks(provider));
    }
    throw new Error(`Unexpected GET ${url}`);
  });
  jest
    .spyOn(axios, 'delete')
    .mockImplementation(async (url: string, config?: AxiosRequestConfig) => {
      const data = (config?.data ?? {}) as { revision?: string; expectedActiveCount?: number };
      const [provider, linkId] = segments(new URL(url, window.location.origin).pathname);
      if (linkId)
        return ok(await api.revokeChannelProviderLink(provider, linkId, String(data.revision)));
      return ok(await api.revokeChannelProviderLinks(provider, Number(data.expectedActiveCount)));
    });
}

const discord: ChannelProviderSummary = {
  provider: 'discord',
  activeCount: 3,
  attentionCount: 1,
  totalCount: 6,
  status: 'attention',
};
const slack: ChannelProviderSummary = {
  provider: 'slack',
  activeCount: 1,
  attentionCount: 0,
  totalCount: 1,
  status: 'active',
};

const link = (linkId: string, extra: Partial<ChannelProviderLink> = {}): ChannelProviderLink => ({
  linkId,
  revision: linkId + '-r1',
  scopeType: 'channel',
  workspaceName: 'Guild ' + linkId,
  channelName: 'chan-' + linkId,
  state: 'active',
  expiresAtMs: Date.now() + 30 * 86400000,
  ...extra,
});

const page = (
  items: ChannelProviderLink[],
  nextCursor: string | null = null,
): ChannelProviderLinksPage => ({ provider: 'discord', items, nextCursor });

const failure = (status: number) =>
  new AxiosError('failed', String(status), undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: { code: status === 409 ? 'changed' : 'rate_limited' } },
  });

function Accounts() {
  const summary = useLinksSummary('tenant:user');
  return <Providers principalKey="tenant:user" summary={summary} />;
}

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const signInKey = [QueryKeys.backgroundSignIn, 'user'];
  client.setQueryData(signInKey, { enabled: true, connected: true });
  const view = render(
    <QueryClientProvider client={client}>
      <Accounts />
    </QueryClientProvider>,
  );
  const isSignInStale = () => client.getQueryState(signInKey)?.isInvalidated;
  return { user: userEvent.setup(), client, isSignInStale, ...view };
}

async function openDiscord(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Manage Discord connections' }));
  return screen.findByRole('dialog', { name: 'Discord' });
}

beforeEach(() => {
  mockToast.mockClear();
  serve();
  api.getChannelLinksSummary.mockResolvedValue({ providers: [discord, slack] });
  api.getChannelProviderLinks.mockResolvedValue(
    page([link('d1'), link('d2'), link('d3', { state: 'revoked' })]),
  );
  api.revokeChannelProviderLink.mockResolvedValue({
    provider: 'discord',
    linkId: 'd1',
    state: 'revoked',
    revision: 'next',
  });
  api.revokeChannelProviderLinks.mockResolvedValue({ provider: 'discord', revokedCount: 3 });
});

describe('summary', () => {
  test('announces loading without presenting an empty section', () => {
    api.getChannelLinksSummary.mockReturnValue(new Promise(() => {}));
    setup();
    expect(screen.getByRole('status')).toHaveTextContent('Checking this connection');
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  test('shows an error with a retry that loads the rows', async () => {
    api.getChannelLinksSummary.mockRejectedValueOnce(new Error('offline'));
    const { user } = setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Discord' })).toBeInTheDocument();
  });

  test('hides the whole section when no provider has links', async () => {
    api.getChannelLinksSummary.mockResolvedValue({ providers: [] });
    const { container } = setup();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  test('one row per provider in a stable order, with plural counts, attention and a status pill', async () => {
    setup();
    const rows = await screen.findAllByRole('listitem');
    expect(rows.map((row) => within(row).getByRole('heading').textContent)).toEqual([
      'Slack',
      'Discord',
    ]);
    expect(rows[0]).toHaveTextContent('1 connection');
    expect(rows[0]).not.toHaveTextContent('attention');
    expect(within(rows[0]).getByText('Active')).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('3 connections');
    expect(rows[1]).toHaveTextContent('1 connection needs attention');
    expect(within(rows[1]).getAllByText('1 connection needs attention')).toHaveLength(1);
    expect(
      within(rows[1]).getByRole('button', { name: 'Manage Discord connections' }),
    ).toBeVisible();
  });
});

describe('manage dialog', () => {
  test('moves focus in on open and back to its Manage button on close', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Manage Discord connections' })).toHaveFocus(),
    );
  });

  test('pages with Load more and shows the filter only above five loaded rows', async () => {
    api.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor
        ? page([
            link('d5'),
            link('d6', {
              workspaceName: undefined,
              state: 'unavailable',
              reason: 'server_disconnected',
            }),
          ])
        : page([link('d1'), link('d2'), link('d3'), link('d4')], 'c2'),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    await within(dialog).findByText('Guild d1');
    expect(within(dialog).queryByRole('searchbox')).not.toBeInTheDocument();
    expect(within(dialog).queryByPlaceholderText('Filter connections')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Load more' }));
    expect(await within(dialog).findByText('#chan-d6')).toBeInTheDocument();
    expect(api.getChannelProviderLinks).toHaveBeenLastCalledWith('discord', 'c2');
    expect(within(dialog).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(within(dialog).getByText('#chan-d1')).toBeInTheDocument();
    await user.type(within(dialog).getByPlaceholderText('Filter connections'), 'chan-d4');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog).getByText('Guild d4')).toBeInTheDocument();
  });

  test('a rate-limited page read says so instead of the generic error', async () => {
    api.getChannelProviderLinks.mockRejectedValue(failure(429));
    const { user } = setup();
    const dialog = await openDiscord(user);
    expect(
      await within(dialog).findByText('Too many requests. Try again in a moment.'),
    ).toBeInTheDocument();
  });

  test('Retry after a failed Load more loads that page again', async () => {
    api.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5')]) : page([link('d1')], 'c2'),
    );
    api.getChannelProviderLinks.mockImplementationOnce(async () => page([link('d1')], 'c2'));
    api.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Load more' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText('Guild d5')).toBeInTheDocument();
    expect(api.getChannelProviderLinks.mock.calls).toEqual([
      ['discord', undefined],
      ['discord', 'c2'],
      ['discord', 'c2'],
    ]);
  });

  test('Retry after a failed refresh rereads the loaded pages instead of the next one', async () => {
    api.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5')]) : page([link('d1')], 'c2'),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    await within(dialog).findByText('Guild d1');
    // A failed Load more, then a successful retry, then a failed reconciliation refresh.
    api.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(dialog).getByRole('button', { name: 'Load more' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }));
    await within(dialog).findByText('Guild d5');
    api.revokeChannelProviderLink.mockRejectedValueOnce(failure(409));
    api.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ }));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    const retry = await within(dialog).findByRole('button', { name: 'Retry' });
    // The rejected revision stays on screen until a reread succeeds, so it cannot be resent.
    expect(within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ })).toBeDisabled();
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)).toBeEnabled();
    const reads = api.getChannelProviderLinks.mock.calls.length;
    api.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5', { state: 'revoked' })]) : page([link('d1')], 'c2'),
    );
    await user.click(retry);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(api.getChannelProviderLinks.mock.calls.slice(reads)).toEqual([
      ['discord', undefined],
      ['discord', 'c2'],
    ]);
    expect(within(dialog).getByText('Revoked')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ })).toBeEnabled();
  });

  test('explains an unavailable row and offers no Disconnect for a revoked one', async () => {
    api.getChannelProviderLinks.mockResolvedValue(
      page([
        link('d1', { state: 'unavailable', reason: 'binding_changed' }),
        link('d2', { state: 'revoked' }),
      ]),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    const [unavailable, revoked] = await within(dialog).findAllByRole('listitem');
    expect(unavailable).toHaveTextContent('Unavailable');
    expect(unavailable).toHaveTextContent('The agent assigned to this channel changed');
    expect(within(unavailable).getByRole('button', { name: /^Unlink #chan-d1/ })).toBeEnabled();
    expect(within(revoked).queryByRole('button', { name: /^Unlink/ })).not.toBeInTheDocument();
  });

  test('says that the stored sign-in goes too, only where there is one', async () => {
    const notice = /also removes your background sign-in/;
    const first = setup();
    let dialog = await openDiscord(first.user);
    await first.user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    expect(screen.getByRole('alertdialog', { name: /Unlink #chan-d1/ })).toBeVisible();
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
    first.unmount();

    const signIn = { data: { enabled: true, connected: true } };
    jest
      .mocked(useBackgroundSignInQuery)
      .mockReturnValue(signIn as ReturnType<typeof useBackgroundSignInQuery>);
    const { user } = setup();
    dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    expect(
      screen.getByRole('alertdialog', { name: /Unlink #chan-d1/ }),
    ).toHaveAccessibleDescription(notice);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(within(dialog).getByRole('button', { name: /^Unlink active/ }));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(notice);
    jest.mocked(useBackgroundSignInQuery).mockReset();
    jest
      .mocked(useBackgroundSignInQuery)
      .mockReturnValue({ data: undefined } as ReturnType<typeof useBackgroundSignInQuery>);
  });

  test('keeps dates off the row and reveals them on hover or focus', async () => {
    const lastUsedAtMs = Date.UTC(2027, 0, 1);
    api.getChannelProviderLinks.mockResolvedValue(
      page([
        link('d1', { lastUsedAtMs, actorHandle: '@maya' }),
        link('d2', { state: 'revoked', lastUsedAtMs }),
      ]),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    const [active, revoked] = await within(dialog).findAllByRole('listitem');
    expect(screen.queryByText(/Last used/)).toBeNull();
    expect(within(active).getByText('@maya in Guild d1')).toBeVisible();
    const status = within(active).getByRole('button', { name: /Connection status/ });
    await user.hover(status);
    await waitFor(() =>
      expect(status).toHaveAccessibleDescription(/^Active\s+Expires .+\s+Last used /),
    );
    const previous = within(revoked).getByRole('button', { name: /Connection status/ });
    act(() => previous.focus());
    await waitFor(() => expect(previous).toHaveAccessibleDescription(/^Revoked\s+Last used /));
  });

  test('holds Unlink active until a summary that failed to refresh is read again', async () => {
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    const counts = api.getChannelLinksSummary.getMockImplementation();
    api.getChannelLinksSummary.mockRejectedValue(new Error('offline'));
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    const retry = await within(dialog).findByRole('button', { name: 'Retry' });
    expect(within(dialog).getByRole('button', { name: /^Unlink active/ })).toBeDisabled();
    api.getChannelLinksSummary.mockImplementation(counts);
    await user.click(retry);
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /^Unlink active/ })).toBeEnabled(),
    );
  });

  test('a confirmation blocks other rows until dismissed', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d2/ }));
    expect(screen.getByRole('alertdialog', { name: /Unlink #chan-d2/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.revokeChannelProviderLink).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ }));
    expect(screen.getByRole('alertdialog', { name: /Unlink #chan-d1/ })).toBeVisible();
  });

  test('unlinks in a confirmation dialog: Escape cancels back to the button, Confirm revokes and focus moves on', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    const ask = await within(dialog).findByRole('button', {
      name: 'Unlink #chan-d1, Guild d1',
    });
    await user.click(ask);
    const confirm = screen.getByRole('button', { name: 'Unlink' });
    expect(confirm).toBeEnabled();
    expect(screen.getByRole('alertdialog')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    const again = within(dialog).getByRole('button', {
      name: 'Unlink #chan-d1, Guild d1',
    });
    await waitFor(() => expect(again).toHaveFocus());
    expect(api.revokeChannelProviderLink).not.toHaveBeenCalled();

    await user.click(again);
    const summaryReads = api.getChannelLinksSummary.mock.calls.length;
    api.getChannelProviderLinks.mockResolvedValue(
      page([link('d1', { state: 'revoked' }), link('d2'), link('d3', { state: 'revoked' })]),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(api.revokeChannelProviderLink).toHaveBeenCalledWith('discord', 'd1', 'd1-r1');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /^Unlink #chan-d2/ })).toHaveFocus(),
    );
    expect(api.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads);
    expect(within(dialog).getAllByText('Revoked')).toHaveLength(2);
  });

  test('focuses the title when no later row can be disconnected', async () => {
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1', { state: 'revoked' })]));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord' })).toHaveFocus(),
    );
  });

  test.each([
    [409, 'The link or channel changed. Reload before continuing.', true],
    [429, 'Too many requests. Try again in a moment.', false],
    [500, "Couldn't update the account link. Try again.", true],
  ])('a %s revocation keeps the row and says why', async (status, message, rereads) => {
    api.revokeChannelProviderLink.mockRejectedValue(failure(status));
    const { user, isSignInStale } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    const pageReads = api.getChannelProviderLinks.mock.calls.length;
    const summaryReads = api.getChannelLinksSummary.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(failureToast(message)));
    const ask = within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ });
    await waitFor(() => expect(ask).toHaveFocus());
    if (rereads) {
      await waitFor(() =>
        expect(api.getChannelProviderLinks.mock.calls.length).toBeGreaterThan(pageReads),
      );
      expect(api.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads);
    } else {
      expect(api.getChannelProviderLinks.mock.calls.length).toBe(pageReads);
      expect(api.getChannelLinksSummary.mock.calls.length).toBe(summaryReads);
    }
    /** The link may be gone, and the stored sign-in with it, although the request failed. */
    expect(isSignInStale()).toBe(rereads);
  });

  test.each([
    ['one link', /^Unlink #chan-d1/, 'Unlink'],
    ['all links', /^Unlink active/, 'Unlink'],
  ])('reads the stored sign-in again after disconnecting %s', async (_name, ask, confirm) => {
    const { user, isSignInStale } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: ask }));
    expect(isSignInStale()).toBe(false);
    await user.click(screen.getByRole('button', { name: confirm }));
    await waitFor(() => expect(isSignInStale()).toBe(true));
  });

  test('a conflict keeps revocation disabled until the reread settles', async () => {
    api.revokeChannelProviderLink.mockRejectedValue(failure(409));
    const { user } = setup();
    const dialog = await openDiscord(user);
    const askFirst = await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ });
    const actions = within(dialog).getAllByRole('button', { name: /^Unlink .*Guild d/ });
    await user.click(askFirst);
    let release = () => {};
    api.getChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(page([link('d1', { revision: 'd1-r2' }), link('d2')]));
        }),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(api.getChannelProviderLinks).toHaveBeenCalledTimes(2));
    for (const button of actions) expect(button).toBeDisabled();
    release();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(failureToast('The link or channel changed')),
    );
    const ask = within(dialog).getByRole('button', { name: /^Unlink #chan-d1/ });
    await waitFor(() => expect(ask).toBeEnabled());
    await user.click(ask);
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(api.revokeChannelProviderLink).toHaveBeenLastCalledWith('discord', 'd1', 'd1-r2');
  });

  test('the dialog cannot be closed while a disconnect is in flight', async () => {
    let finish = () => {};
    api.revokeChannelProviderLink.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          finish = () => reject(failure(409));
        }),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() =>
      expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument(),
    );
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    finish();
    expect(await within(dialog).findByRole('button', { name: 'Close' })).toBeEnabled();
    expect(mockToast).toHaveBeenCalledWith(failureToast('The link or channel changed'));
  });

  test('Escape pressed once the row reads Revoked closes when the summary reread lands', async () => {
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ }));
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1', { state: 'revoked' })]));
    let release = () => {};
    api.getChannelLinksSummary.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ providers: [{ ...discord, activeCount: 2 }, slack] });
        }),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(await within(dialog).findByText('Revoked')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    release();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(api.revokeChannelProviderLink).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Manage Discord connections' })).toHaveFocus();
  });

  test('Escape pressed during Unlink active closes once it succeeds', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink active/ }));
    let finish = () => {};
    api.revokeChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ provider: 'discord', revokedCount: 3 });
        }),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    finish();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  test('Load more waits for the reread after a disconnect', async () => {
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')], 'c2'));
    const { user } = setup();
    const dialog = await openDiscord(user);
    const askFirst = await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ });
    const more = within(dialog).getByRole('button', { name: 'Load more' });
    await user.click(askFirst);
    let release = () => {};
    api.getChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(page([link('d1', { state: 'revoked' }), link('d2')], 'c2'));
        }),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(api.getChannelProviderLinks).toHaveBeenCalledTimes(2));
    expect(more).toBeDisabled();
    release();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Load more' })).toBeEnabled(),
    );
  });

  test('Load more asks for no next page when the reload it waited for fails', async () => {
    api.getChannelProviderLinks.mockResolvedValue(page([link('d1')], 'c2'));
    const { user, client } = setup();
    const dialog = await openDiscord(user);
    const more = await within(dialog).findByRole('button', { name: 'Load more' });
    let fail = () => {};
    api.getChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error('offline'));
        }),
    );
    act(() => void client.invalidateQueries([QueryKeys.channelProviderLinks]));
    await waitFor(() => expect(api.getChannelProviderLinks).toHaveBeenCalledTimes(2));
    await user.click(more);
    act(() => fail());
    expect(await within(dialog).findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(api.getChannelProviderLinks.mock.calls).toEqual([
      ['discord', undefined],
      ['discord', undefined],
    ]);
  });

  test('Unlink active names the count, can be cancelled, and sends the summary count', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    const all = await within(dialog).findByRole('button', { name: /^Unlink active/ });
    await user.click(all);
    const group = screen.getByRole('alertdialog', {
      name: 'Unlink 3 active Discord accounts?',
    });
    expect(group).toHaveAccessibleDescription(
      /Discord replies will stop using these accounts.*Pending Discord approvals/,
    );
    expect(within(group).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(group).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /^Unlink active/ })).toHaveFocus(),
    );
    expect(api.revokeChannelProviderLinks).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: /^Unlink active/ }));
    api.getChannelLinksSummary.mockResolvedValue({
      providers: [{ ...discord, activeCount: 0, attentionCount: 0, status: 'inactive' }, slack],
    });
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    expect(api.revokeChannelProviderLinks).toHaveBeenCalledWith('discord', 3);
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord' })).toHaveFocus(),
    );
    expect(
      within(dialog).queryByRole('button', { name: /^Unlink active/ }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText('0 connections')).toBeInTheDocument();
  });

  test('a successful Unlink active focuses the title before the summary drops its button', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink active/ }));
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord' })).toHaveFocus(),
    );
    expect(within(dialog).getByRole('button', { name: /^Unlink active/ })).not.toHaveFocus();
  });

  test.each(['active', 'expired'] as const)(
    'no bulk action for a single active account with a visible %s link',
    async (state) => {
      api.getChannelLinksSummary.mockResolvedValue({
        providers: [{ ...discord, activeCount: 1, attentionCount: 0, status: 'active' }],
      });
      api.getChannelProviderLinks.mockResolvedValue(page([link('d1', { state })]));
      const { user } = setup();
      const dialog = await openDiscord(user);
      expect(await within(dialog).findByRole('button', { name: /^Unlink #chan-d1/ })).toBeEnabled();
      expect(
        within(dialog).queryByRole('button', { name: /^Unlink active/ }),
      ).not.toBeInTheDocument();
    },
  );

  test('a changed bulk revocation rereads both and says so', async () => {
    api.revokeChannelProviderLinks.mockRejectedValue(failure(409));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Unlink active/ }));
    const summaryReads = api.getChannelLinksSummary.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(failureToast('The link or channel changed')),
    );
    await waitFor(() =>
      expect(api.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads),
    );
  });

  test('Slack rows use a human label for an unavailable agent', async () => {
    api.getChannelProviderLinks.mockResolvedValue({
      provider: 'slack',
      nextCursor: null,
      items: [
        link('s1', {
          scopeType: 'agent',
          agentId: 'agent_a',
          workspaceName: 'Acme',
          channelName: undefined,
        }),
        link('s2', {
          scopeType: 'agent',
          agentId: 'agent_gone',
          workspaceName: undefined,
          channelName: undefined,
          actorHandle: 'U42',
        }),
        link('s3', {
          scopeType: 'agent',
          agentId: 'agent_a',
          workspaceName: 'Acme',
          channelName: undefined,
          actorHandle: 'U1',
        }),
        link('s4', {
          scopeType: 'agent',
          agentId: 'agent_a',
          workspaceName: 'Acme',
          channelName: undefined,
          actorHandle: 'U2',
        }),
      ],
    });
    api.getAgentById.mockImplementation(async ({ agent_id }) => {
      if (agent_id === 'agent_gone') throw new Error('gone');
      return { id: agent_id, name: 'Support agent' };
    });
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Manage Slack connections' }));
    const dialog = await screen.findByRole('dialog', { name: 'Slack' });
    expect(await within(dialog).findAllByText('Support agent')).toHaveLength(3);
    expect(within(dialog).getByText('Acme')).toBeInTheDocument();
    expect(await within(dialog).findByText('Slack agent')).toBeInTheDocument();
    expect(within(dialog).getByText('Slack user U42')).toBeInTheDocument();
    expect(within(dialog).getByText('Acme, Slack user U1')).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('button', { name: 'Unlink Support agent, Acme, Slack user U2' }),
    );
    expect(
      screen.getByRole('alertdialog', { name: /Unlink Support agent, Acme, Slack user U2/ }),
    ).toBeVisible();
  });

  test('workspace-scoped Slack rows show workspace name and @handle without querying an agent', async () => {
    api.getChannelProviderLinks.mockResolvedValue({
      provider: 'slack',
      nextCursor: null,
      items: [
        link('ws1', {
          scopeType: 'workspace',
          workspaceName: 'Acme Corp',
          channelName: undefined,
          actorHandle: 'alice',
        }),
        link('ws2', {
          scopeType: 'workspace',
          workspaceName: undefined,
          channelName: undefined,
          actorHandle: undefined,
        }),
      ],
    });
    api.getAgentById.mockClear();
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Manage Slack connections' }));
    const dialog = await screen.findByRole('dialog', { name: 'Slack' });
    expect(await within(dialog).findByText('Acme Corp')).toBeInTheDocument();
    expect(within(dialog).getByText('@alice')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Unlink Acme Corp, @alice' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: 'Unlink Slack' })).toBeEnabled();
    expect(api.getAgentById).not.toHaveBeenCalled();
  });
});
