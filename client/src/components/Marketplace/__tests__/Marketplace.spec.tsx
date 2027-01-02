import React from 'react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryKeys, SystemRoles, dataService, roleDefaults } from 'librechat-data-provider';
import type { TListingSummary } from 'librechat-data-provider';
import { MarketplaceHostContext } from '~/components/Agents/MarketplaceContext';
import { invalidate } from '~/data-provider/Marketplace/mutations';
import en from '~/locales/en/translation.json';
import InstallDialog from '../InstallDialog';
import Marketplace from '../Marketplace';
import Detail from '../Detail';

let mockModerator = false;
let mockCanShare = false;
let mockDelays: number[] | undefined;
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listListings: jest.fn(),
      getReviewQueue: jest.fn(),
      getReportedListings: jest.fn(),
      installListing: jest.fn(),
      getPromotedListings: jest.fn(),
      getListing: jest.fn(),
      getListingInstall: jest.fn(),
      getListingReviews: jest.fn(),
      unlistListing: jest.fn(),
      getSkillStates: jest.fn(),
      updateSkillStates: jest.fn(),
      getStartupConfig: jest.fn(),
      getAgentCategories: jest.fn(),
      listAgents: jest.fn(),
      getRole: jest.fn(),
    },
  };
});

jest.mock('~/hooks', () => ({
  useMCPServerManager: () => ({
    availableMCPServers: [{ serverName: 'live', config: { customUserVars: { key: {} } } }],
    isInitializing: () => false,
    getOAuthUrl: () => null,
  }),
  useDebounce: (value: unknown) => value,
  usePageTitle: jest.fn(),
  useOnline: () => true,
  useHasAccess: () => true,
  useAuthContext: () => ({ user: { id: 'me', role: 'USER' }, isAuthenticated: true }),
  useAgentCategories: () => ({ categories: [] }),
  useResourcePermissions: () => ({ hasPermission: () => mockCanShare }),
  useLocalize: () => {
    const english: Record<string, string> = jest.requireActual('~/locales/en/translation.json');
    return (key: string, params: Record<string, string> = {}) =>
      Object.entries(params).reduce(
        (text, [name, value]) => text.replace(`{{${name}}}`, value),
        english[key] ?? key,
      );
  },
}));
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => true }));
jest.mock('../Publish', () => ({ usePublishAccess: () => ({ canShareEveryone: false }) }));
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({ disabled }: { disabled?: boolean }) => (
    <button disabled={disabled} aria-label="Share listing" />
  ),
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useMCPServersQuery: () => ({}),
  useGetStartupConfig: () => ({
    data: {
      marketplaceModerator: mockModerator,
      interface: { marketplace: { retryDelaysMs: mockDelays } },
    },
  }),
}));
jest.mock('~/components/Agents/MarketplaceAdminSettings', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/MCP/MCPConfigDialog', () => () => null);

const listing = (id: string, kind: TListingSummary['kind']): TListingSummary => ({
  id,
  kind,
  slug: id,
  state: 'published',
  visibility: 'tenant',
  card: { name: `Listing ${id}`, summary: 'A summary', category: 'code', tags: [] },
  author: { name: 'Ada' },
  installs: 1200,
  version: 2,
  promoted: false,
  mine: false,
});

type BrowseParams = { q?: string; mine?: boolean };

const mockService = dataService as unknown as Record<
  | 'getReviewQueue'
  | 'getReportedListings'
  | 'listListings'
  | 'installListing'
  | 'getPromotedListings'
  | 'getListing'
  | 'getListingInstall'
  | 'getListingReviews'
  | 'unlistListing'
  | 'getSkillStates'
  | 'updateSkillStates'
  | 'getStartupConfig'
  | 'getAgentCategories'
  | 'listAgents'
  | 'getRole',
  jest.Mock
>;

const wrap = (ui: React.ReactElement, path = '/') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.endpoints], { agents: {} });
  return render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
};

beforeEach(() => {
  mockService.getRole.mockResolvedValue(roleDefaults[SystemRoles.USER]);
});

describe('Marketplace browse', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockModerator = false;
    mockService.getPromotedListings.mockResolvedValue({ items: [] });
    /* The install leaves the skill explicitly off on the server. */
    mockService.getSkillStates.mockResolvedValue({ 'skill-1': false });
    mockService.updateSkillStates.mockResolvedValue({ 'skill-1': true });
    mockService.getStartupConfig.mockResolvedValue({});
    mockService.getAgentCategories.mockResolvedValue([]);
    mockService.listAgents.mockResolvedValue({ data: [], has_more: false });
  });

  it('announces waiting reviews beyond an empty pending page', async () => {
    mockModerator = true;
    mockService.listListings.mockResolvedValue({ items: [], nextCursor: null });
    mockService.getReportedListings.mockResolvedValue({ items: [], nextCursor: null });
    mockService.getReviewQueue
      .mockResolvedValueOnce({ items: [], nextCursor: 'next' })
      .mockResolvedValueOnce({ items: [{ versionId: 'v1' }], nextCursor: null });

    wrap(<Marketplace />);
    expect(screen.getByRole('link', { name: en.com_marketplace_review })).toBeInTheDocument();
    expect(
      await screen.findByRole('link', { name: /Review queue Items awaiting review/ }),
    ).toBeInTheDocument();
  });

  it('asks for one kind when it is chosen and shows what comes back', async () => {
    const list = mockService.listListings.mockImplementation(async (params) => ({
      items: [listing(params?.kind === 'skill' ? 'skill-1' : 'any-1', params?.kind ?? 'agent')],
      nextCursor: null,
      truncated: false,
    }));
    wrap(<Marketplace />);
    expect(await screen.findByText('Listing any-1')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Skills' }));

    expect(await screen.findByText('Listing skill-1')).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'skill' }));
  });

  it('keeps loaded rows and retries the failed next page, not the first', async () => {
    const list = mockService.listListings
      .mockResolvedValueOnce({
        items: [listing('p1', 'skill')],
        nextCursor: 'c2',
        truncated: false,
      })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({
        items: [listing('p2', 'skill')],
        nextCursor: null,
        truncated: false,
      });
    wrap(<Marketplace />);
    await screen.findByText('Listing p1');

    await screen.findByText(en.com_marketplace_error_load);
    expect(screen.getByText('Listing p1')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: en.com_ui_retry }));
    expect(await screen.findByText('Listing p2')).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c2' }));
  });

  it('restarts from the first page when the server rejects the cursor as out of date', async () => {
    const list = mockService.listListings
      .mockResolvedValueOnce({
        items: [listing('p1', 'skill')],
        nextCursor: 'c2',
        truncated: false,
      })
      .mockRejectedValueOnce({
        response: { status: 409, data: { code: 'cursor_ordering_mismatch' } },
      })
      .mockResolvedValueOnce({
        items: [listing('fresh', 'skill')],
        nextCursor: null,
        truncated: false,
      });
    wrap(<Marketplace />);
    await screen.findByText('Listing p1');

    await screen.findByText(en.com_marketplace_error_load);

    await userEvent.click(screen.getByRole('button', { name: en.com_ui_retry }));
    expect(await screen.findByText('Listing fresh')).toBeInTheDocument();
    expect(list.mock.calls[list.mock.calls.length - 1][0]).not.toHaveProperty('cursor');
  });

  it('offers Retry when a refetch fails over an empty list', async () => {
    mockService.listListings
      .mockResolvedValueOnce({ items: [], nextCursor: null, truncated: false })
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({
        items: [listing('p1', 'skill')],
        nextCursor: null,
        truncated: false,
      });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Marketplace />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByText(en.com_marketplace_empty);

    await act(() => client.invalidateQueries());
    await userEvent.click(await screen.findByRole('button', { name: en.com_ui_retry }));

    expect(await screen.findByText('Listing p1')).toBeInTheDocument();
  });

  it('offers one audience at a time and keeps the chosen sort for Mine', async () => {
    const list = mockService.listListings.mockResolvedValue({
      items: [],
      nextCursor: null,
      truncated: false,
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/?mine=1&shared=1&sort=popular']}>
          <Marketplace />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ mine: true, shared: false, sort: 'popular' }),
      ),
    );
  });

  it('waits for the last listing before showing direct agents, including after Retry', async () => {
    let failed = false;
    mockService.listListings.mockImplementation(async ({ cursor }) => {
      if (!cursor) return { items: [], nextCursor: 'first' };
      if (cursor === 'first') return { items: [listing('one', 'agent')], nextCursor: 'last' };
      if (!failed) {
        failed = true;
        throw new Error('unavailable');
      }
      return { items: [listing('two', 'agent')], nextCursor: 'last' };
    });
    mockService.listAgents.mockResolvedValue({
      data: [{ id: 'agent_1', name: 'Shared helper', description: '' }],
      has_more: false,
    });
    wrap(<Marketplace />, '/?kind=agent&q=helper');
    const retry = await screen.findByRole('button', { name: en.com_ui_retry });
    expect(screen.getByText('Listing one')).toBeVisible();
    expect(screen.queryByText('Shared helper')).not.toBeInTheDocument();
    await userEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'Shared helper' })).toBeVisible();
    const rows = screen.getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[0]).toContain('Listing one');
    expect(rows[1]).toContain('Listing two');
    expect(rows[2]).toBe(en.com_marketplace_shared_with_you);
    expect(rows[3]).toContain('Shared helper');
  });

  it('shows an agent once while a listing on the page stands for it', async () => {
    mockService.listListings.mockImplementation(async ({ q = '' }) => {
      if (q === 'broken') {
        throw new Error('boom');
      }
      return {
        items: q === 'helper' ? [] : [{ ...listing('one', 'agent'), agentIds: ['a1'] }],
        nextCursor: null,
        truncated: false,
      };
    });
    mockService.listAgents.mockImplementation(async ({ search }) => {
      const data = [{ _id: 'a2', id: 'agent_2', name: 'Other helper' }];
      if (!search) data.push({ _id: 'a1', id: 'agent_1', name: 'Published helper' });
      return { data, has_more: false };
    });
    wrap(<Marketplace />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Agents' }));
    const search = screen.getByLabelText(en.com_ui_workspace_search_agents);
    const find = async (word: string) => {
      await userEvent.clear(search);
      await userEvent.type(search, word);
    };
    const heading = () => screen.getByText(en.com_marketplace_shared_with_you);

    expect(await screen.findByText('Other helper')).toBeInTheDocument();
    expect(screen.getByText('Listing one')).toBeInTheDocument();
    expect(screen.queryByText('Published helper')).not.toBeInTheDocument();

    await find('helper');
    expect(await screen.findByText('Other helper')).toBeInTheDocument();
    expect(heading()).toBeVisible();

    await find('broken');
    expect(await screen.findByText(en.com_marketplace_error_load)).toBeInTheDocument();
    expect(screen.queryByText('Other helper')).not.toBeInTheDocument();
  });

  it('keeps the featured agents, whatever the search and the filters leave', async () => {
    mockService.getPromotedListings.mockResolvedValue({ items: [listing('hot', 'agent')] });
    mockService.listListings.mockImplementation(async ({ q = '', mine }: BrowseParams = {}) => ({
      items: !mine && 'hot'.includes(q) ? [listing('hot', 'agent')] : [],
      nextCursor: null,
      truncated: false,
    }));
    wrap(<Marketplace />, '/?kind=agent&mine=1');
    const cards = () =>
      within(screen.getByRole('region', { name: en.com_marketplace_promoted })).getByText(
        'Listing hot',
      );
    const card = await waitFor(cards);

    expect(await screen.findByText(en.com_ui_no_results_found)).toBeInTheDocument();
    expect(cards()).toBe(card);

    await userEvent.click(screen.getByRole('button', { name: en.com_ui_clear_filters }));
    await waitFor(() => expect(screen.getAllByText('Listing hot')).toHaveLength(2));
    await userEvent.type(screen.getByLabelText(en.com_ui_workspace_search_agents), 'cold');

    expect(await screen.findByText(en.com_ui_no_results_found)).toBeInTheDocument();
    expect(cards()).toBe(card);
  });
});

describe('Marketplace failed loads', () => {
  afterEach(() => {
    mockDelays = undefined;
  });

  it.each([
    ['list', '/', en.com_marketplace_error_load],
    ['listing', '/l/live', en.com_marketplace_listing_load_error],
  ])('leaves the retry of a failed %s to the person where set so', async (_, path, title) => {
    mockDelays = [];
    mockService.getPromotedListings.mockResolvedValue({ items: [] });
    mockService.listListings.mockRejectedValue({ response: { status: 500 } });
    mockService.getListing.mockRejectedValue({ response: { status: 500 } });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Marketplace />} />
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(title);
    expect(screen.getByRole('button', { name: en.com_ui_retry })).toBeInTheDocument();
    expect(screen.queryByText(/Retrying automatically/)).not.toBeInTheDocument();
  });

  it('drops the browse error at once when switching tabs and omits Retry on 403 and 404', async () => {
    mockDelays = [];
    mockService.getPromotedListings.mockResolvedValue({ items: [] });
    for (const status of [403, 404]) {
      mockService.listListings.mockRejectedValueOnce(
        Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } }),
      );
      const view = wrap(<Marketplace />);
      expect(await screen.findByRole('alert')).toHaveTextContent(en.com_marketplace_error_load);
      expect(screen.queryByRole('button', { name: en.com_ui_retry })).not.toBeInTheDocument();
      view.unmount();
    }

    mockService.listListings.mockImplementation(async (params) => {
      if (params?.kind === 'skill') {
        return { items: [listing('s1', 'skill')], nextCursor: null, truncated: false };
      }
      throw new Error('all failed');
    });
    wrap(<Marketplace />);
    expect(await screen.findByRole('alert')).toHaveTextContent(en.com_marketplace_error_load);
    await userEvent.click(screen.getByRole('tab', { name: 'Skills' }));
    expect(screen.queryByText(en.com_marketplace_error_load)).not.toBeInTheDocument();
    expect(await screen.findByText('Listing s1')).toBeInTheDocument();
  });
});

describe('Marketplace promoted rail', () => {
  it('offers the agent categories by label and never the synthetic ones', async () => {
    mockService.getAgentCategories.mockResolvedValue([
      { value: 'promoted', label: 'com_agents_top_picks' },
      { value: 'all', label: 'com_agents_all_category' },
      { value: 'rd', label: 'R&D' },
      { value: 'general', label: 'com_agents_category_general' },
    ]);
    mockService.listListings.mockResolvedValue({
      items: [listing('one', 'agent')],
      nextCursor: null,
      truncated: false,
    });
    wrap(<Marketplace />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Agents' }));

    await userEvent.click(await screen.findByRole('combobox', { name: /^Category/ }));

    expect(await screen.findByRole('option', { name: 'R&D' })).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: en.com_agents_category_general }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: en.com_agents_top_picks })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'all' })).not.toBeInTheDocument();
  });
});

describe('Listing detail', () => {
  it('starts a fresh chat with the agent returned by the refreshed listing', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detail = {
      listing: listing('guide', 'agent'),
      version: { version: 1, payload: {}, capabilities: [], requires: [] },
      versions: [{ version: 1 }],
    };
    mockService.getListing.mockResolvedValue(detail);
    mockService.getListingInstall.mockResolvedValue({ installed: false });
    let transcript = 'Previous chat';
    const host = {
      resetNewConversation: () => {
        transcript = 'New chat';
      },
    };
    function Chat() {
      const { search } = useLocation();
      return <p>{transcript + search}</p>;
    }
    render(
      <QueryClientProvider client={client}>
        <MarketplaceHostContext.Provider value={host}>
          <MemoryRouter initialEntries={['/l/guide']}>
            <Routes>
              <Route path="/l/:slug" element={<Detail />} />
              <Route path="/c/new" element={<Chat />} />
            </Routes>
          </MemoryRouter>
        </MarketplaceHostContext.Provider>
      </QueryClientProvider>,
    );
    const start = () => screen.queryByRole('button', { name: en.com_agents_start_chat });
    expect(await screen.findByRole('button', { name: 'Install' })).toBeEnabled();
    expect(start()).toBeNull();

    mockService.getListing.mockResolvedValue({ ...detail, agentId: 'agent_copy' });
    mockService.getListingInstall.mockResolvedValue({
      installed: true,
      state: 'active',
      updateAvailable: true,
    });
    await act(async () => {
      await invalidate(client, 'guide', 'agent');
    });
    expect(await screen.findByRole('button', { name: 'Uninstall' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: en.com_agents_start_chat }));
    expect(await screen.findByText('New chat?endpoint=agents&agent_id=agent_copy')).toBeVisible();
  });

  it('says the listing, not the marketplace, could not be loaded', async () => {
    mockService.getListing.mockRejectedValue(new Error('boom'));
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/l/live']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this listing");
  });

  it.each(['mcpServer', 'agent'] as const)(
    'offers live setup for an installed %s after the latest version drops its key',
    async (kind) => {
      mockService.getListing.mockResolvedValue({
        listing: listing('live', kind),
        version: { version: 2, payload: {}, capabilities: [], requires: [] },
        versions: [{ version: 2 }],
      });
      mockService.getListingInstall.mockResolvedValue({
        installed: true,
        state: 'needs_auth',
        ...(kind === 'agent'
          ? { agentSetup: { agentId: 'agent_copy', servers: ['live'] } }
          : { serverName: 'live' }),
        version: 1,
        updateAvailable: true,
      });
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <MemoryRouter initialEntries={['/l/live']}>
            <Routes>
              <Route path="/l/:slug" element={<Detail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );

      expect(await screen.findByRole('button', { name: 'Connect live' })).toBeVisible();
      if (kind === 'agent') {
        expect(screen.getByRole('link', { name: 'Open agent settings' })).toHaveAttribute(
          'href',
          '/workspace/agents?agent=agent_copy',
        );
      }
    },
  );

  it.each([false, true])('shows takedown status with a retained copy: %s', async (installed) => {
    mockService.getListing.mockResolvedValue({
      listing: { ...listing('gone', 'skill'), state: 'removed' },
      version: { version: 2, payload: {}, capabilities: [], requires: [] },
      versions: [{ version: 2 }],
    });
    mockService.getListingInstall.mockResolvedValue({
      installed,
      state: installed ? 'disabled' : undefined,
      updateAvailable: false,
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/l/gone']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(en.com_marketplace_state_removed)).toBeInTheDocument();
    if (installed) {
      expect(await screen.findByText(en.com_marketplace_install_state_disabled)).toBeVisible();
      expect(screen.queryByText(en.com_marketplace_installed)).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
  });

  it('shows the whole approved content and the approved tools', async () => {
    const tail = 'TAIL-MARKER-AFTER-400';
    mockService.getListing.mockResolvedValue({
      listing: listing('full', 'mcpServer'),
      version: {
        version: 2,
        payload: { description: `${'x'.repeat(500)} ${tail}` },
        approvedTools: ['search_docs'],
        capabilities: [],
        requires: [],
      },
      versions: [{ version: 2 }],
    });
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/l/full']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(new RegExp(tail))).toBeInTheDocument();
    expect(screen.getByText('search_docs')).toBeInTheDocument();
  });

  const renderDetail = (
    mine: boolean,
    state: TListingSummary['state'] = 'published',
    visibility: TListingSummary['visibility'] = 'tenant',
  ) => {
    mockCanShare = mine;
    mockService.getListing.mockResolvedValue({
      listing: { ...listing('own', 'skill'), mine, state, visibility },
      version: { version: 2, payload: {}, capabilities: [], requires: [] },
      versions: [{ version: 2 }],
    });
    return render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/l/own']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('shows an error with retry, not Install, when the install status fails', async () => {
    mockService.getListingInstall.mockRejectedValue(new Error('boom'));
    renderDetail(false);

    expect(await screen.findByText(en.com_marketplace_error_install_status)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.com_ui_retry })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
  });

  it('shows the author the reviewer notes of a rejected version', async () => {
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    mockService.getListingReviews.mockResolvedValue([
      { versionId: 'v2', version: 2, state: 'rejected', notes: 'Remove the API key' },
    ]);
    renderDetail(true);

    expect(await screen.findByText('Remove the API key')).toBeInTheDocument();
    expect(screen.getByText(en.com_marketplace_review_history)).toBeInTheDocument();
  });

  it('tells the author when an approval could not share the listing with all users', async () => {
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    mockService.getListingReviews.mockResolvedValue([
      { versionId: 'v1', version: 1, state: 'approved', unshared: true },
    ]);
    renderDetail(true, 'published', 'private');
    expect(await screen.findByText(en.com_marketplace_unshared)).toBeInTheDocument();
  });

  it('lets only the owner share a listing, whether or not it is listed', async () => {
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    mockService.getListingReviews.mockResolvedValue([]);
    const first = renderDetail(true, 'pending');
    /* An unlisted listing keeps its share dialog so the owner can still revoke grants. */
    expect(await screen.findByRole('button', { name: 'Share listing' })).toBeEnabled();
    first.unmount();

    const second = renderDetail(true);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Share listing' })).toBeEnabled(),
    );
    second.unmount();

    renderDetail(false);
    await screen.findByText('Listing own');
    expect(screen.queryByRole('button', { name: 'Share listing' })).not.toBeInTheDocument();
  });

  it('keeps the loaded listing visible on refresh failure and drops the error when changing slugs', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    mockService.getListing
      .mockResolvedValueOnce({
        listing: listing('alpha', 'skill'),
        version: { version: 1, payload: {}, capabilities: [], requires: [] },
        versions: [{ version: 1 }],
      })
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockRejectedValueOnce(new Error('retry failed'))
      .mockResolvedValueOnce({
        listing: listing('alpha', 'skill'),
        version: { version: 1, payload: {}, capabilities: [], requires: [] },
        versions: [{ version: 1 }],
      });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/l/alpha']}>
          <Link to="/l/beta">{'Switch listing'}</Link>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Listing alpha')).toBeInTheDocument();

    await act(() => client.invalidateQueries([QueryKeys.listing]));
    expect(await screen.findByText(en.com_marketplace_listing_load_error)).toBeInTheDocument();
    expect(screen.getByText('Listing alpha')).toBeInTheDocument();

    const retry = screen.getByRole('button', { name: en.com_ui_retry });
    await userEvent.click(retry);
    expect(await screen.findByText(en.com_ui_retry_refresh_hint)).toBeInTheDocument();
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.queryByText(en.com_marketplace_listing_load_error)).not.toBeInTheDocument(),
    );

    // Changing to another listing while an error shows drops the error immediately on the same mount.
    let resolveBeta: ((value: unknown) => void) | undefined;
    mockService.getListing
      .mockRejectedValueOnce(new Error('alpha down'))
      .mockReturnValueOnce(new Promise((resolve) => (resolveBeta = resolve)));
    await act(() => client.invalidateQueries([QueryKeys.listing]));
    expect(await screen.findByText(en.com_marketplace_listing_load_error)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('link', { name: 'Switch listing' }));
    expect(screen.queryByText(en.com_marketplace_listing_load_error)).not.toBeInTheDocument();
    await act(async () => {
      resolveBeta?.({
        listing: listing('beta', 'skill'),
        version: { version: 1, payload: {}, capabilities: [], requires: [] },
        versions: [{ version: 1 }],
      });
    });
    expect(await screen.findByText('Listing beta')).toBeInTheDocument();
  });
});

describe('Detail actions', () => {
  const open = (mine: boolean, state: TListingSummary['state'] = 'published') => {
    mockCanShare = mine;
    mockService.getListingInstall.mockResolvedValue({ installed: false, updateAvailable: false });
    mockService.getListingReviews.mockResolvedValue([]);
    mockService.getListing.mockResolvedValue({
      listing: { ...listing('own', 'skill'), mine, state },
      version: { version: 2, payload: {}, capabilities: [], requires: [] },
      versions: [{ version: 2 }],
    });
    return render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/l/own']}>
          <Routes>
            <Route path="/l/:slug" element={<Detail />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('offers a report only on a live listing the caller does not own', async () => {
    const first = open(false);
    expect(await screen.findByRole('button', { name: en.com_marketplace_report })).toBeVisible();
    first.unmount();

    const second = open(true);
    await screen.findByText('Listing own');
    expect(
      screen.queryByRole('button', { name: en.com_marketplace_report }),
    ).not.toBeInTheDocument();
    second.unmount();

    open(false, 'pending');
    await screen.findByText('Listing own');
    expect(
      screen.queryByRole('button', { name: en.com_marketplace_report }),
    ).not.toBeInTheDocument();
  });

  it('asks before unlisting a listing', async () => {
    mockService.unlistListing.mockResolvedValue({ ok: true });
    open(true);
    await userEvent.click(await screen.findByRole('button', { name: en.com_marketplace_unlist }));
    expect(mockService.unlistListing).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: en.com_marketplace_unlist }));
    await waitFor(() => expect(mockService.unlistListing).toHaveBeenCalledWith('own'));
  });
});

describe('InstallDialog', () => {
  const detail = (kind: TListingSummary['kind']) => ({
    listing: listing('l1', kind),
    version: { id: 'v2id', version: 2, payload: {}, capabilities: [], requires: [] },
    versions: [{ version: 2 }],
  });
  const open = (kind: TListingSummary['kind']) =>
    wrap(
      <InstallDialog
        listing={listing('l1', kind)}
        detail={detail(kind)}
        intent="install"
        open
        onOpenChange={jest.fn()}
      />,
    );

  it('sends the reviewed version and explains a refusal when it changed', async () => {
    mockService.installListing.mockRejectedValue({
      response: { data: { code: 'INSTALL_VERSION_CHANGED' } },
    });
    open('skill');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    expect(await screen.findByText(en.com_marketplace_error_version_changed)).toBeInTheDocument();
    expect(mockService.installListing).toHaveBeenCalledWith(
      'l1',
      expect.objectContaining({ versionId: 'v2id' }),
    );
  });

  it('leaves an installed skill off until the user turns it on', async () => {
    mockService.installListing.mockResolvedValue({
      installed: true,
      state: 'active',
      targetId: 'skill-1',
      updateAvailable: false,
    });
    open('skill');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    const toggle = await screen.findByRole('switch', { name: en.com_marketplace_use_in_chat });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(mockService.updateSkillStates).not.toHaveBeenCalled();

    await userEvent.click(toggle);
    await waitFor(() => expect(mockService.updateSkillStates).toHaveBeenCalledWith({}));
  });

  it('waits for a pending install to finish before showing success', async () => {
    mockService.installListing.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    let finished = false;
    mockService.getListingInstall.mockImplementation(async () => ({
      installed: finished,
      state: finished ? 'active' : 'pending',
      updateAvailable: false,
    }));
    open('prompt');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    expect(await screen.findByText(en.com_marketplace_installing)).toBeInTheDocument();
    expect(screen.queryByText(en.com_marketplace_done)).not.toBeInTheDocument();
    finished = true;
    expect(await screen.findByText(en.com_marketplace_done, {}, { timeout: 5000 })).toBeVisible();
  });

  it('accepts a settled status fetched while the install request was still open', async () => {
    mockService.installListing.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    mockService.getListingInstall.mockResolvedValue({
      installed: true,
      state: 'active',
      updateAvailable: false,
    });
    open('prompt');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    /* Well inside the 2 s poll: the status from the mutation's own refetch settles it. */
    expect(await screen.findByText(en.com_marketplace_done, {}, { timeout: 1000 })).toBeVisible();
  });

  it('ignores a status request from before the click that settles after it', async () => {
    mockService.installListing.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    let release: (value: unknown) => void = () => undefined;
    mockService.getListingInstall.mockReturnValueOnce(
      new Promise((resolve) => (release = resolve)),
    );
    mockService.getListingInstall.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    open('prompt');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText(en.com_marketplace_installing)).toBeInTheDocument();

    release({ installed: true, state: 'active', updateAvailable: false });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByText(en.com_marketplace_done)).not.toBeInTheDocument();
  });

  it('does not report success when a takedown disables the install', async () => {
    mockService.installListing.mockResolvedValue({
      installed: false,
      state: 'pending',
      updateAvailable: false,
    });
    mockService.getListingInstall.mockResolvedValue({
      installed: false,
      state: 'disabled',
      targetId: 'skill-1',
      updateAvailable: false,
    });
    open('skill');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    expect(await screen.findByText(en.com_marketplace_error_removed)).toBeVisible();
    expect(screen.queryByText(en.com_marketplace_done)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('switch', { name: en.com_marketplace_use_in_chat }),
    ).not.toBeInTheDocument();
  });

  it('shows the localized message for a failure code', async () => {
    mockService.installListing.mockRejectedValue({
      response: { data: { code: 'INSTALL_NAME_CONFLICT' } },
    });
    open('prompt');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.com_marketplace_error_name_conflict),
    );
  });

  it('refetches the saved actions, even unmounted, after an agent install', async () => {
    const client = new QueryClient();
    const spy = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();

    await invalidate(client, 'l1', 'agent');

    expect(spy).toHaveBeenCalledWith([QueryKeys.actions], { refetchType: 'all' });
  });

  it('shows skill status error in TurnOn and omits Retry on 403', async () => {
    mockService.installListing.mockResolvedValue({
      installed: true,
      state: 'active',
      targetId: 'skill-1',
      updateAvailable: false,
    });
    mockService.getSkillStates.mockRejectedValueOnce(
      Object.assign(new Error('403'), { isAxiosError: true, response: { status: 403 } }),
    );
    open('skill');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));

    expect(await screen.findByText(en.com_marketplace_error_skill_state)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: en.com_ui_retry })).not.toBeInTheDocument();
  });
});
