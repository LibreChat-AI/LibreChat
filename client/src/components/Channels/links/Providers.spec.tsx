import React from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type {
  ChannelProviderLinksPage,
  ChannelProviderSummary,
  ChannelProviderLink,
} from 'librechat-data-provider';
import Providers from './Providers';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getChannelLinksSummary: jest.fn(),
      getChannelProviderLinks: jest.fn(),
      revokeChannelProviderLink: jest.fn(),
      revokeChannelProviderLinks: jest.fn(),
      getAgentById: jest.fn(),
    },
  };
});

/** Real English copy, so plural forms are checked as a reader sees them. */
jest.mock('~/hooks', () => {
  const { createInstance } = jest.requireActual('i18next');
  const i18n = createInstance();
  i18n.init({
    lng: 'en',
    initAsync: false,
    interpolation: { escapeValue: false },
    resources: { en: { translation: jest.requireActual('~/locales/en/translation.json') } },
  });
  return { useLocalize: () => (key: string, options?: object) => i18n.t(key, options) };
});

const service = jest.mocked(dataService);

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
  expiresAtMs: Date.UTC(2027, 0, 15),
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

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Providers principalKey="tenant:user" />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), ...view };
}

async function openDiscord(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Manage Discord connections' }));
  return screen.findByRole('dialog', { name: 'Discord connections' });
}

beforeEach(() => {
  service.getChannelLinksSummary.mockResolvedValue({ providers: [discord, slack] });
  service.getChannelProviderLinks.mockResolvedValue(
    page([link('d1'), link('d2'), link('d3', { state: 'revoked' })]),
  );
  service.revokeChannelProviderLink.mockResolvedValue({
    provider: 'discord',
    linkId: 'd1',
    state: 'revoked',
    revision: 'next',
  });
  service.revokeChannelProviderLinks.mockResolvedValue({ provider: 'discord', revokedCount: 3 });
});

describe('summary', () => {
  test('announces loading without presenting an empty section', () => {
    service.getChannelLinksSummary.mockReturnValue(new Promise(() => {}));
    setup();
    expect(screen.getByRole('status')).toHaveTextContent('Checking this connection');
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  test('shows an error with a retry that loads the rows', async () => {
    service.getChannelLinksSummary.mockRejectedValueOnce(new Error('offline'));
    const { user } = setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Discord' })).toBeInTheDocument();
  });

  test('hides the whole section when no provider has links', async () => {
    service.getChannelLinksSummary.mockResolvedValue({ providers: [] });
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
    expect(within(rows[1]).getByText('Needs attention')).toBeInTheDocument();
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
    service.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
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
    expect(await within(dialog).findByText('Server unavailable')).toBeInTheDocument();
    expect(service.getChannelProviderLinks).toHaveBeenLastCalledWith('discord', 'c2');
    expect(within(dialog).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(within(dialog).getByText('#chan-d1 only')).toBeInTheDocument();
    await user.type(within(dialog).getByPlaceholderText('Filter connections'), 'chan-d4');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog).getByText('Guild d4')).toBeInTheDocument();
  });

  test('a rate-limited page read says so instead of the generic error', async () => {
    service.getChannelProviderLinks.mockRejectedValue(failure(429));
    const { user } = setup();
    const dialog = await openDiscord(user);
    expect(
      await within(dialog).findByText('Too many requests. Try again in a moment.'),
    ).toBeInTheDocument();
  });

  test('Retry after a failed Load more loads that page again', async () => {
    service.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5')]) : page([link('d1')], 'c2'),
    );
    service.getChannelProviderLinks.mockImplementationOnce(async () => page([link('d1')], 'c2'));
    service.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Load more' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText('Guild d5')).toBeInTheDocument();
    expect(service.getChannelProviderLinks.mock.calls).toEqual([
      ['discord', undefined],
      ['discord', 'c2'],
      ['discord', 'c2'],
    ]);
  });

  test('Retry after a failed refresh rereads the loaded pages instead of the next one', async () => {
    service.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5')]) : page([link('d1')], 'c2'),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    await within(dialog).findByText('Guild d1');
    // A failed Load more, then a successful retry, then a failed reconciliation refresh.
    service.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(dialog).getByRole('button', { name: 'Load more' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }));
    await within(dialog).findByText('Guild d5');
    service.revokeChannelProviderLink.mockRejectedValueOnce(failure(409));
    service.getChannelProviderLinks.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ }));
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    const retry = await within(dialog).findByRole('button', { name: 'Retry' });
    // The rejected revision stays on screen until a reread succeeds, so it cannot be resent.
    expect(within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ })).toBeDisabled();
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)).toBeEnabled();
    const reads = service.getChannelProviderLinks.mock.calls.length;
    service.getChannelProviderLinks.mockImplementation(async (_provider, cursor) =>
      cursor ? page([link('d5', { state: 'revoked' })]) : page([link('d1')], 'c2'),
    );
    await user.click(retry);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(service.getChannelProviderLinks.mock.calls.slice(reads)).toEqual([
      ['discord', undefined],
      ['discord', 'c2'],
    ]);
    expect(within(dialog).getByText('Revoked')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ })).toBeEnabled();
  });

  test('explains an unavailable row and offers no Disconnect for a revoked one', async () => {
    service.getChannelProviderLinks.mockResolvedValue(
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
    expect(within(unavailable).getByRole('button', { name: /^Disconnect Guild d1/ })).toBeEnabled();
    expect(within(revoked).queryByRole('button')).not.toBeInTheDocument();
  });

  test('holds Disconnect all until a summary that failed to refresh is read again', async () => {
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    const counts = service.getChannelLinksSummary.getMockImplementation();
    service.getChannelLinksSummary.mockRejectedValue(new Error('offline'));
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    const retry = await within(dialog).findByRole('button', { name: 'Retry' });
    expect(within(dialog).getByRole('button', { name: 'Disconnect all' })).toBeDisabled();
    service.getChannelLinksSummary.mockImplementation(counts);
    await user.click(retry);
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Disconnect all' })).toBeEnabled(),
    );
  });

  test('keeps focus on a row confirmation opened while Disconnect all was asking', async () => {
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Disconnect all' }));
    await user.click(within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ }));
    await waitFor(() =>
      expect(
        within(dialog).getByRole('button', { name: /^Confirm disconnecting Guild d1/ }),
      ).toHaveFocus(),
    );
  });

  test('keeps focus on a newly opened confirmation when another row had one open', async () => {
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d2/ }));
    await user.click(within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ }));
    await waitFor(() =>
      expect(
        within(dialog).getByRole('button', { name: /^Confirm disconnecting Guild d1/ }),
      ).toHaveFocus(),
    );
  });

  test('disconnects inline: Escape cancels back to the button, Confirm revokes and focus moves on', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    const ask = await within(dialog).findByRole('button', {
      name: 'Disconnect Guild d1, #chan-d1 only',
    });
    await user.click(ask);
    const confirm = within(dialog).getByRole('button', {
      name: 'Confirm disconnecting Guild d1, #chan-d1 only',
    });
    expect(confirm).toHaveFocus();
    expect(screen.queryAllByRole('dialog')).toHaveLength(1);
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    const again = within(dialog).getByRole('button', {
      name: 'Disconnect Guild d1, #chan-d1 only',
    });
    await waitFor(() => expect(again).toHaveFocus());
    expect(service.revokeChannelProviderLink).not.toHaveBeenCalled();

    await user.click(again);
    const summaryReads = service.getChannelLinksSummary.mock.calls.length;
    service.getChannelProviderLinks.mockResolvedValue(
      page([link('d1', { state: 'revoked' }), link('d2'), link('d3', { state: 'revoked' })]),
    );
    await user.click(
      within(dialog).getByRole('button', { name: /^Confirm disconnecting Guild d1/ }),
    );
    expect(service.revokeChannelProviderLink).toHaveBeenCalledWith('discord', 'd1', 'd1-r1');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /^Disconnect Guild d2/ })).toHaveFocus(),
    );
    expect(service.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads);
    expect(within(dialog).getAllByText('Revoked')).toHaveLength(2);
  });

  test('focuses the title when no later row can be disconnected', async () => {
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1')]));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1', { state: 'revoked' })]));
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord connections' })).toHaveFocus(),
    );
  });

  test.each([
    [409, 'The link or channel changed. Reload before continuing.', true],
    [429, 'Too many requests. Try again in a moment.', false],
    [500, "Couldn't update the account link. Try again.", true],
  ])('a %s revocation keeps the row and says why', async (status, message, rereads) => {
    service.revokeChannelProviderLink.mockRejectedValue(failure(status));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    const pageReads = service.getChannelProviderLinks.mock.calls.length;
    const summaryReads = service.getChannelLinksSummary.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    const ask = within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ });
    await waitFor(() => expect(ask).toHaveFocus());
    if (rereads) {
      await waitFor(() =>
        expect(service.getChannelProviderLinks.mock.calls.length).toBeGreaterThan(pageReads),
      );
      expect(service.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads);
    } else {
      expect(service.getChannelProviderLinks.mock.calls.length).toBe(pageReads);
      expect(service.getChannelLinksSummary.mock.calls.length).toBe(summaryReads);
    }
  });

  test('a conflict keeps revocation disabled until the reread settles', async () => {
    service.revokeChannelProviderLink.mockRejectedValue(failure(409));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    let release = () => {};
    service.getChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(page([link('d1', { revision: 'd1-r2' }), link('d2')]));
        }),
    );
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    await waitFor(() => expect(service.getChannelProviderLinks).toHaveBeenCalledTimes(2));
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    for (const button of within(dialog).getAllByRole('button', { name: /Guild d/ }))
      expect(button).toBeDisabled();
    release();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The link or channel changed',
    );
    const ask = within(dialog).getByRole('button', { name: /^Disconnect Guild d1/ });
    await waitFor(() => expect(ask).toBeEnabled());
    await user.click(ask);
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    expect(service.revokeChannelProviderLink).toHaveBeenLastCalledWith('discord', 'd1', 'd1-r2');
  });

  test('the dialog cannot be closed while a disconnect is in flight', async () => {
    let finish = () => {};
    service.revokeChannelProviderLink.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          finish = () => reject(failure(409));
        }),
    );
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    const close = within(dialog).getByRole('button', { name: 'Close' });
    await waitFor(() => expect(close).toBeDisabled());
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();
    finish();
    await waitFor(() => expect(close).toBeEnabled());
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
  });

  test('Load more waits for the reread after a disconnect', async () => {
    service.getChannelProviderLinks.mockResolvedValue(page([link('d1'), link('d2')], 'c2'));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: /^Disconnect Guild d1/ }));
    let release = () => {};
    service.getChannelProviderLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(page([link('d1', { state: 'revoked' }), link('d2')], 'c2'));
        }),
    );
    await user.click(within(dialog).getByRole('button', { name: /^Confirm disconnecting/ }));
    await waitFor(() => expect(service.getChannelProviderLinks).toHaveBeenCalledTimes(2));
    expect(within(dialog).getByRole('button', { name: 'Load more' })).toBeDisabled();
    release();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Load more' })).toBeEnabled(),
    );
  });

  test('Disconnect all names the count, can be cancelled, and sends the summary count', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    const all = await within(dialog).findByRole('button', { name: 'Disconnect all' });
    await user.click(all);
    const group = within(dialog).getByRole('group', {
      name: 'Disconnect all 3 Discord connections?',
    });
    expect(within(group).getByRole('button', { name: 'Confirm' })).toHaveFocus();
    await user.click(within(group).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Disconnect all' })).toHaveFocus(),
    );
    expect(service.revokeChannelProviderLinks).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Disconnect all' }));
    service.getChannelLinksSummary.mockResolvedValue({
      providers: [{ ...discord, activeCount: 0, attentionCount: 0, status: 'inactive' }, slack],
    });
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(service.revokeChannelProviderLinks).toHaveBeenCalledWith('discord', 3);
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord connections' })).toHaveFocus(),
    );
    expect(
      within(dialog).queryByRole('button', { name: 'Disconnect all' }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText('0 connections')).toBeInTheDocument();
  });

  test('a successful Disconnect all focuses the title before the summary drops its button', async () => {
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Disconnect all' }));
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('heading', { name: 'Discord connections' })).toHaveFocus(),
    );
    expect(within(dialog).getByRole('button', { name: 'Disconnect all' })).not.toHaveFocus();
  });

  test('a single active link uses the singular confirmation', async () => {
    service.getChannelLinksSummary.mockResolvedValue({
      providers: [{ ...discord, activeCount: 1, attentionCount: 0, status: 'active' }],
    });
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Disconnect all' }));
    expect(
      within(dialog).getByRole('group', { name: 'Disconnect 1 Discord connection?' }),
    ).toBeInTheDocument();
  });

  test('a changed bulk revocation rereads both and says so', async () => {
    service.revokeChannelProviderLinks.mockRejectedValue(failure(409));
    const { user } = setup();
    const dialog = await openDiscord(user);
    await user.click(await within(dialog).findByRole('button', { name: 'Disconnect all' }));
    const summaryReads = service.getChannelLinksSummary.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The link or channel changed',
    );
    await waitFor(() =>
      expect(service.getChannelLinksSummary.mock.calls.length).toBeGreaterThan(summaryReads),
    );
  });

  test('Slack rows name their agent, falling back to its id', async () => {
    service.getChannelProviderLinks.mockResolvedValue({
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
    service.getAgentById.mockImplementation(async ({ agent_id }) => {
      if (agent_id === 'agent_gone') throw new Error('gone');
      return { id: agent_id, name: 'Support agent' } as Awaited<
        ReturnType<typeof dataService.getAgentById>
      >;
    });
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Manage Slack connections' }));
    const dialog = await screen.findByRole('dialog', { name: 'Slack connections' });
    expect(await within(dialog).findAllByText('Support agent')).toHaveLength(3);
    expect(within(dialog).getByText('Acme')).toBeInTheDocument();
    expect(await within(dialog).findByText('agent_gone')).toBeInTheDocument();
    expect(within(dialog).getByText('Slack user U42')).toBeInTheDocument();
    expect(within(dialog).getByText('Acme, Slack user U1')).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('button', { name: 'Disconnect Support agent, Acme, Slack user U2' }),
    );
    expect(
      within(dialog).getByRole('button', {
        name: 'Confirm disconnecting Support agent, Acme, Slack user U2',
      }),
    ).toHaveFocus();
  });
});
