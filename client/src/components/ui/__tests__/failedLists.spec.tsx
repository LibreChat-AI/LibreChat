import React from 'react';
import axios from 'axios';
import { Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { useForm, FormProvider } from 'react-hook-form';
import { Button, ToastProvider } from '@librechat/client';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useInfiniteQuery } from '@tanstack/react-query';
import {
  dataService,
  SystemRoles,
  roleDefaults,
  Permissions,
  PermissionTypes,
} from 'librechat-data-provider';
import type { NavLink, TAuthContext } from '~/common';
import ArchivedChatsTable from '~/components/Nav/SettingsTabs/General/ArchivedChatsTable';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import UnifiedPeopleSearch from '~/components/Sharing/PeoplePicker/UnifiedPeopleSearch';
import MCPBuilderPanel from '~/components/SidePanel/MCPBuilder/MCPBuilderPanel';
import SkillsDialog from '~/components/SidePanel/Agents/Tools/SkillsDialog';
import SkillsSidePanel from '~/components/Skills/sidebar/SkillsSidePanel';
import SharedLinks from '~/components/Nav/SettingsTabs/Data/SharedLinks';
import GroupSidePanel from '~/components/Prompts/sidebar/GroupSidePanel';
import MCPServerPage from '~/components/SidePanel/MCPBuilder/Page/Page';
import { PromptGroupsProvider } from '~/Providers/PromptGroupsContext';
import ChatFilterMenu from '~/components/Conversations/ChatFilterMenu';
import { ActivePanelProvider } from '~/Providers/ActivePanelContext';
import { resetCatalogWarmup } from '~/hooks/useCatalogWarmup';
import { useStaleFailure } from '~/hooks/useLoadFailure';
import PromptPage from '~/components/Prompts/page/Page';
import SkillPage from '~/components/Skills/page/Page';
import SidePanelNav from '~/components/SidePanel/Nav';
import ShareView from '~/components/Share/ShareView';
import { AuthContext } from '~/hooks/AuthContext';
import LoadError from '~/components/ui/LoadError';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getMCPServers: jest.fn(),
      getMCPTools: jest.fn(),
      getMCPConnectionStatus: jest.fn(),
      getAllEffectivePermissions: jest.fn(),
      getStartupConfig: jest.fn(),
      listSkills: jest.fn(),
      getPromptGroups: jest.fn(),
      listConversations: jest.fn(),
      listSharedLinks: jest.fn(),
      getSkill: jest.fn(),
      getPromptGroup: jest.fn(),
      getSharedStartupConfig: jest.fn(),
      getAvailableTools: jest.fn(),
      getActions: jest.fn(),
      getConversationTags: jest.fn(),
    },
  };
});

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string) => key,
}));

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } });

const panels = [
  {
    name: 'MCP servers',
    Panel: MCPBuilderPanel,
    list: 'getMCPServers',
    failed: 'com_ui_mcp_servers_load_error',
    empty: 'com_ui_no_mcp_servers',
    nothing: {},
  },
  {
    name: 'skills',
    Panel: SkillsSidePanel,
    list: 'listSkills',
    failed: 'com_ui_skills_list_load_error',
    empty: 'com_ui_skills_empty',
    nothing: { skills: [], has_more: false, after: null },
  },
  {
    name: 'prompts',
    Panel: () => (
      <PromptGroupsProvider>
        <GroupSidePanel />
      </PromptGroupsProvider>
    ),
    list: 'getPromptGroups',
    failed: 'com_ui_prompts_load_error',
    empty: 'com_ui_no_prompts_title',
    nothing: { promptGroups: [], has_more: false, after: null },
  },
] as const;

/* A signed-in user with the default role, but without Chat Projects, which no case here reads. */
const session: TAuthContext = {
  user: { id: 'user-1', role: SystemRoles.USER } as TAuthContext['user'],
  token: 'token',
  isAuthenticated: true,
  isAuthReady: true,
  error: undefined,
  login: jest.fn(),
  logout: jest.fn(),
  completeAuthentication: jest.fn(),
  setError: jest.fn(),
  roles: {
    [SystemRoles.USER]: {
      ...roleDefaults[SystemRoles.USER],
      permissions: {
        ...roleDefaults[SystemRoles.USER].permissions,
        [PermissionTypes.PROJECTS]: {
          ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PROJECTS],
          [Permissions.USE]: false,
          [Permissions.CREATE]: false,
        },
      },
    },
  },
};

function open(Panel: React.ComponentType) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  });
  render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={session}>
        <RecoilRoot>
          <Provider>
            <ToastProvider>
              <MemoryRouter>
                <Panel />
              </MemoryRouter>
            </ToastProvider>
          </Provider>
        </RecoilRoot>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  /* Every test starts with the catalogs held back, as after signing in. */
  resetCatalogWarmup();
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  jest.mocked(dataService.getMCPTools).mockResolvedValue({ servers: {} });
  jest.mocked(dataService.getMCPConnectionStatus).mockResolvedValue({
    success: true,
    connectionStatus: {},
  });
  jest.mocked(dataService.getAllEffectivePermissions).mockResolvedValue({});
  jest.mocked(dataService.getSharedStartupConfig).mockResolvedValue({} as never);
});

describe.each(panels)('the $name panel', ({ Panel, list, failed, empty, nothing }) => {
  const request = () => jest.mocked(dataService[list] as () => Promise<unknown>);

  it('says the list failed, keeps saying so while it retries, then shows what loaded', async () => {
    request().mockRejectedValue(httpError(500));
    open(Panel);

    expect(await screen.findByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(empty)).not.toBeInTheDocument();

    let answer: (value: unknown) => void = () => undefined;
    request().mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const retry = screen.getByRole('button', { name: /com_ui_retry/ });
    await userEvent.click(retry);

    expect(screen.getByRole('alert')).toHaveTextContent(failed);
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(retry).toHaveFocus();

    answer(nothing);
    expect(await screen.findByText(empty)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });

  it('stays failed when the retry fails too', async () => {
    request().mockRejectedValue(httpError(500));
    open(Panel);
    const retry = await screen.findByRole('button', { name: /com_ui_retry/ });
    const asked = request().mock.calls.length;

    await userEvent.click(retry);

    await waitFor(() => expect(request().mock.calls.length).toBeGreaterThan(asked));
    /* Held busy for a moment, however fast the answer comes. */
    expect(retry).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 3000 });
    expect(screen.getByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
  });

  it('keeps what it showed when a later refresh fails, and says so beside it', async () => {
    request().mockResolvedValue(nothing);
    const client = open(Panel);
    expect(await screen.findByText(empty)).toBeInTheDocument();

    request().mockRejectedValue(httpError(500));
    await act(() => client.refetchQueries());

    expect(screen.getByText(empty)).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(failed);

    request().mockResolvedValue(nothing);
    await userEvent.click(screen.getByRole('button', { name: /com_ui_retry/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText(empty)).toBeInTheDocument();
  });

  it('does not ask again by itself after a rate limit', async () => {
    request().mockRejectedValue(httpError(429));
    open(Panel);

    expect(await screen.findByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText('com_agents_error_retry_countdown')).not.toBeInTheDocument();
  });
});

const dialogs = [
  {
    name: 'archived chats',
    Table: ArchivedChatsTable,
    trigger: null,
    list: 'listConversations',
    failed: 'com_ui_archived_chats_load_error',
    nothing: { conversations: [], nextCursor: null },
  },
  {
    name: 'shared links',
    Table: SharedLinks,
    trigger: 'com_nav_shared_links',
    list: 'listSharedLinks',
    failed: 'com_ui_shared_links_load_error',
    nothing: { links: [], hasNextPage: false, nextCursor: undefined },
  },
] as const;

describe.each(dialogs)('the $name table', ({ Table, trigger, list, failed, nothing }) => {
  const request = () => jest.mocked(dataService[list] as () => Promise<unknown>);

  it('says the list failed instead of having no data, then shows what a retry loads', async () => {
    request().mockRejectedValue(httpError(500));
    open(Table);
    if (trigger != null) {
      await userEvent.click(screen.getByRole('button', { name: trigger }));
    }

    expect(await screen.findByText(failed)).toBeInTheDocument();
    expect(screen.queryByText('Nothing here yet')).not.toBeInTheDocument();

    request().mockResolvedValue(nothing);
    await userEvent.click(screen.getByRole('button', { name: /com_ui_retry/ }));

    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });
});

const pages = [
  {
    name: 'skill',
    Page: () => <SkillPage skillId="skill-1" onLeave={jest.fn()} onOpen={jest.fn()} />,
    item: 'getSkill',
    failed: 'com_ui_skill_load_error',
    gone: 'com_ui_skill_not_found_description',
  },
  {
    name: 'prompt',
    Page: () => <PromptPage promptId="prompt-1" onLeave={jest.fn()} onOpen={jest.fn()} />,
    item: 'getPromptGroup',
    failed: 'com_ui_prompt_load_error',
    gone: 'com_ui_prompt_not_found_description',
  },
] as const;

describe.each(pages)('the $name page', ({ Page, item, failed, gone }) => {
  const request = () => jest.mocked(dataService[item] as () => Promise<unknown>);

  it('says it could not be loaded when the server fails', async () => {
    request().mockRejectedValue(httpError(500));
    open(Page);

    expect(await screen.findByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(gone)).not.toBeInTheDocument();
  });

  it('keeps saying it is not there when the server says so', async () => {
    request().mockRejectedValue(httpError(404));
    open(Page);

    expect(await screen.findByText(gone)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
  });
});

describe('a shared chat that could not be fetched', () => {
  /* The page's own hook runs; only the request it sends is answered here. */
  const request = () => jest.spyOn(axios, 'get');
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [500, 'com_ui_shared_link_load_error', 'com_ui_shared_link_not_found'],
    [404, 'com_ui_shared_link_not_found', 'com_ui_shared_link_load_error'],
  ])('answers a %s with %s', async (status, shown, hidden) => {
    request().mockRejectedValue(httpError(status));
    open(ShareView);

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  });
});

function infinite(
  fetch: (context: { pageParam?: number }) => Promise<number>,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
  }),
) {
  const view = renderHook(
    () => {
      const query = useInfiniteQuery(['list'], fetch, {
        getNextPageParam: (page) => (page < 2 ? page + 1 : undefined),
        refetchOnMount: false,
      });
      return { query, paging: query.isFetchingNextPage, failure: useStaleFailure(query) };
    },
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return { ...view, client };
}

describe('a list whose next page failed', () => {
  it('asks again for that page, not only for the pages it has', async () => {
    let fail: (error: Error) => void = () => undefined;
    let down = true;
    const fetch = jest.fn(({ pageParam = 1 }: { pageParam?: number }) =>
      pageParam === 2 && down
        ? new Promise<number>((_, reject) => (fail = reject))
        : Promise.resolve(pageParam),
    );
    const { result } = infinite(fetch);
    await waitFor(() => expect(result.current.query.data?.pages).toEqual([1]));

    act(() => {
      void result.current.query.fetchNextPage();
    });
    await waitFor(() => expect(result.current.paging).toBe(true));
    act(() => fail(httpError(500)));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    down = false;
    act(() => result.current.failure?.retry());

    await waitFor(() => expect(result.current.query.data?.pages).toEqual([1, 2]));
    expect(result.current.failure).toBeNull();
  });
});

describe('a next page that failed before the view was closed', () => {
  it('is still what Retry asks for when the view is opened again', async () => {
    let down = true;
    let fail: (error: Error) => void = () => undefined;
    const fetch = jest.fn(({ pageParam = 1 }: { pageParam?: number }) =>
      pageParam === 2 && down
        ? new Promise<number>((_, reject) => (fail = reject))
        : Promise.resolve(pageParam),
    );
    const first = infinite(fetch);
    await waitFor(() => expect(first.result.current.query.data?.pages).toEqual([1]));
    act(() => {
      void first.result.current.query.fetchNextPage();
    });
    await waitFor(() => expect(first.result.current.paging).toBe(true));
    act(() => fail(httpError(500)));
    await waitFor(() => expect(first.result.current.failure).not.toBeNull());
    first.unmount();

    const { result } = infinite(fetch, first.client);
    down = false;
    act(() => result.current.failure?.retry());

    await waitFor(() => expect(result.current.query.data?.pages).toEqual([1, 2]));
  });
});

describe('a refresh that fails after a next page did', () => {
  it('is what Retry repeats, so the rows shown are asked for again', async () => {
    const down = new Set([2]);
    let fail: (error: Error) => void = () => undefined;
    const fetch = jest.fn(({ pageParam = 1 }: { pageParam?: number }) =>
      down.has(pageParam)
        ? new Promise<number>((_, reject) => (fail = reject))
        : Promise.resolve(pageParam),
    );
    const { result } = infinite(fetch);
    await waitFor(() => expect(result.current.query.data?.pages).toEqual([1]));
    act(() => {
      void result.current.query.fetchNextPage();
    });
    await waitFor(() => expect(result.current.paging).toBe(true));
    act(() => fail(httpError(500)));
    await waitFor(() => expect(result.current.failure).not.toBeNull());

    down.add(1);
    act(() => {
      void result.current.query.refetch();
    });
    await waitFor(() => expect(result.current.query.isFetching).toBe(true));
    act(() => fail(httpError(500)));
    await waitFor(() => expect(result.current.query.isFetching).toBe(false));
    down.clear();
    fetch.mockClear();
    act(() => result.current.failure?.retry());

    await waitFor(() => expect(result.current.failure).toBeNull());
    expect(fetch.mock.calls.map(([page]) => page.pageParam ?? 1)).toEqual([1]);
  });
});

describe('a failed list in a sidebar panel that is folded away', () => {
  const links: NavLink[] = [
    { id: 'skills', title: 'com_ui_skills', icon: () => null, Component: SkillsSidePanel },
  ];

  it.each([
    [true, 1],
    [false, 0],
  ])('counts down to its next attempt only while on screen (%s)', async (expanded, countdowns) => {
    jest.mocked(dataService.listSkills).mockRejectedValue(httpError(500));
    open(() => (
      <ActivePanelProvider>
        <SidePanelNav links={links} expanded={expanded} />
      </ActivePanelProvider>
    ));

    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
      'com_ui_skills_list_load_error',
    );
    expect(screen.queryAllByText('com_agents_error_retry_countdown')).toHaveLength(countdowns);
  });
});

describe('the MCP server page without its server list', () => {
  it('does not report the server as missing', () => {
    open(() => (
      <MCPServerPage
        serverName="docs"
        servers={[]}
        isLoading={false}
        loadError={{ error: httpError(500), isRetrying: false, retry: jest.fn() }}
        onLeave={jest.fn()}
      />
    ));

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_servers_load_error');
    expect(screen.queryByText('com_ui_mcp_server_not_found')).not.toBeInTheDocument();
  });
});

describe('the agent builder tool catalog', () => {
  function Catalog() {
    const { catalogFailure } = useAgentPanelContext();
    const state = catalogFailure == null ? 'whole' : 'short';
    return <Button aria-label={state} onClick={catalogFailure?.retry} />;
  }

  function Notice() {
    const { catalogFailure } = useAgentPanelContext();
    return catalogFailure && <LoadError title="short" failure={catalogFailure} />;
  }

  it('does not ask again by itself when one of the failed sources refused for now', async () => {
    jest.mocked(dataService.getMCPServers).mockResolvedValue({});
    jest.mocked(dataService.getAvailableTools).mockRejectedValue(httpError(500));
    jest.mocked(dataService.getActions).mockRejectedValue(httpError(429));
    const client = open(() => (
      <AgentPanelProvider>
        <Notice />
      </AgentPanelProvider>
    ));

    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(await screen.findByRole('alert')).toHaveTextContent('short');
    expect(screen.queryByText('com_agents_error_retry_countdown')).not.toBeInTheDocument();
  });

  it('is marked short when the tools could not be loaded, until a retry brings them', async () => {
    jest.mocked(dataService.getMCPServers).mockResolvedValue({});
    jest.mocked(dataService.getActions).mockResolvedValue([]);
    jest.mocked(dataService.getAvailableTools).mockRejectedValue(httpError(500));
    const client = open(() => (
      <AgentPanelProvider>
        <Catalog />
      </AgentPanelProvider>
    ));

    const retry = await screen.findByRole('button', { name: 'short' });
    jest.mocked(dataService.getAvailableTools).mockResolvedValue([]);
    await userEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'whole' })).toBeInTheDocument();

    /* Tools already loaded stay, and a refresh that fails leaves the catalog short too. */
    jest.mocked(dataService.getAvailableTools).mockRejectedValue(httpError(500));
    await act(() => client.refetchQueries());
    expect(await screen.findByRole('button', { name: 'short' })).toBeInTheDocument();
  });
});

describe('a people search that failed', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not say nobody matches, and searches again on request', async () => {
    const get = jest.spyOn(axios, 'get').mockRejectedValue(httpError(500));
    open(() => <UnifiedPeopleSearch onAddPeople={jest.fn()} />);
    await userEvent.type(screen.getByRole('combobox'), 'des');

    expect(await screen.findByText('com_ui_search_error')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_results_found')).not.toBeInTheDocument();

    get.mockResolvedValue({ data: { results: [] } });
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(screen.queryByText('com_ui_search_error')).not.toBeInTheDocument());
    expect(screen.getByRole('combobox')).toHaveFocus();
  });
});

describe('a bookmark filter whose bookmarks could not be loaded', () => {
  it('does not say there are none, and offers to load them again', async () => {
    const request = jest.mocked(dataService.getConversationTags);
    request.mockRejectedValue(httpError(500));
    open(() => <ChatFilterMenu />);
    await userEvent.click(screen.getByTestId('chat-filter-menu'));
    await userEvent.click(await screen.findByTestId('chat-filter-facets'));
    await userEvent.click(await screen.findByTestId('chat-filter-bookmarks'));

    expect(await screen.findByText('com_ui_bookmarks_load_error')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_bookmarks_title')).not.toBeInTheDocument();

    const asked = request.mock.calls.length;
    await userEvent.click(screen.getByRole('menuitem', { name: 'com_ui_retry' }));
    await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(asked));
  });
});

describe('a skills dialog whose skills could not be loaded', () => {
  function Dialog() {
    const methods = useForm();
    return (
      <FormProvider {...methods}>
        <SkillsDialog open={true} onOpenChange={jest.fn()} agentId="agent-1" />
      </FormProvider>
    );
  }

  it('says so instead of finding none', async () => {
    jest.mocked(dataService.listSkills).mockRejectedValue(httpError(500));
    open(Dialog);

    expect(await screen.findByText('com_ui_skills_list_load_error')).toBeInTheDocument();
  });
});
