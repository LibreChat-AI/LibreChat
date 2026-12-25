import React, { useEffect } from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { Provider, useSetAtom } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { useForm, FormProvider } from 'react-hook-form';
import { Button, ToastProvider } from '@librechat/client';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useInfiniteQuery } from '@tanstack/react-query';
import { SystemRoles, roleDefaults, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { NavLink, TAuthContext } from '~/common';
import ArchivedChatsTable from '~/components/Nav/SettingsTabs/General/ArchivedChatsTable';
import { AgentPanelProvider, useAgentPanelContext } from '~/Providers/AgentPanelContext';
import UnifiedPeopleSearch from '~/components/Sharing/PeoplePicker/UnifiedPeopleSearch';
import { toggleChatFilterTagAtom } from '~/components/Conversations/chatFilters';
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
import Marketplace from '~/components/Agents/Marketplace';
import { useStaleFailure } from '~/hooks/useLoadFailure';
import PromptPage from '~/components/Prompts/page/Page';
import SkillPage from '~/components/Skills/page/Page';
import SidePanelNav from '~/components/SidePanel/Nav';
import ShareView from '~/components/Share/ShareView';
import { AuthContext } from '~/hooks/AuthContext';
import LoadError from '~/components/ui/LoadError';
import en from '~/locales/en/translation.json';

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status } });

/* The server, answered at the HTTP client: everything above it is the app's own. */
const api = {
  mcpServers: jest.fn(),
  mcpTools: jest.fn(),
  mcpStatus: jest.fn(),
  permissions: jest.fn(),
  skills: jest.fn(),
  skill: jest.fn(),
  promptGroups: jest.fn(),
  promptGroup: jest.fn(),
  conversations: jest.fn(),
  sharedLinks: jest.fn(),
  sharedMessages: jest.fn(),
  sharedConfig: jest.fn(),
  tools: jest.fn(),
  actions: jest.fn(),
  tags: jest.fn(),
  principals: jest.fn(),
  categories: jest.fn(),
  agents: jest.fn(),
};

const routes: [RegExp, keyof typeof api][] = [
  [/\/api\/mcp\/servers$/, 'mcpServers'],
  [/\/api\/mcp\/tools$/, 'mcpTools'],
  [/\/api\/mcp\/connection\/status$/, 'mcpStatus'],
  [/\/api\/permissions\/\w+\/effective\/all$/, 'permissions'],
  [/\/api\/permissions\/search-principals$/, 'principals'],
  [/\/api\/skills$/, 'skills'],
  [/\/api\/skills\/[^/]+$/, 'skill'],
  [/\/api\/prompts\/groups$/, 'promptGroups'],
  [/\/api\/prompts\/groups\/[^/]+$/, 'promptGroup'],
  [/\/api\/convos$/, 'conversations'],
  [/\/api\/share$/, 'sharedLinks'],
  [/\/api\/share\/[^/]*$/, 'sharedMessages'],
  [/\/api\/share\/[^/]*\/config$/, 'sharedConfig'],
  [/\/api\/agents\/tools$/, 'tools'],
  [/\/api\/agents\/actions$/, 'actions'],
  [/\/api\/tags$/, 'tags'],
  [/\/api\/agents\/categories$/, 'categories'],
  [/\/api\/agents$/, 'agents'],
];

/** Anything no case here reads is not there. */
async function serve(url: string) {
  const path = url.split('?')[0];
  const route = routes.find(([pattern]) => pattern.test(path));
  if (!route) {
    throw httpError(404);
  }
  return { data: await api[route[1]]() };
}

const retryName = new RegExp(en.com_ui_retry);
const countdown = /Retrying automatically in \d+s/;

const panels = [
  {
    name: 'MCP servers',
    Panel: MCPBuilderPanel,
    list: 'mcpServers',
    failed: en.com_ui_mcp_servers_load_error,
    empty: en.com_ui_no_mcp_servers,
    nothing: {},
  },
  {
    name: 'skills',
    Panel: SkillsSidePanel,
    list: 'skills',
    failed: en.com_ui_skills_list_load_error,
    empty: en.com_ui_skills_empty,
    nothing: { skills: [], has_more: false, after: null },
  },
  {
    name: 'prompts',
    Panel: () => (
      <PromptGroupsProvider>
        <GroupSidePanel />
      </PromptGroupsProvider>
    ),
    list: 'promptGroups',
    failed: en.com_ui_prompts_load_error,
    empty: en.com_ui_no_prompts_title,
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
        [PermissionTypes.MARKETPLACE]: {
          ...roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MARKETPLACE],
          [Permissions.USE]: true,
        },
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

afterEach(() => jest.restoreAllMocks());

beforeEach(() => {
  Object.values(api).forEach((answer) => answer.mockReset().mockRejectedValue(httpError(404)));
  jest.spyOn(axios, 'get').mockImplementation(serve);
  /* Every test starts with the catalogs held back, as after signing in. */
  resetCatalogWarmup();
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  api.mcpTools.mockResolvedValue({ servers: {} });
  api.mcpStatus.mockResolvedValue({
    success: true,
    connectionStatus: {},
  });
  api.permissions.mockResolvedValue({});
  api.sharedConfig.mockResolvedValue({} as never);
});

describe.each(panels)('the $name panel', ({ Panel, list, failed, empty, nothing }) => {
  const request = () => api[list];

  it('says the list failed, keeps saying so while it retries, then shows what loaded', async () => {
    request().mockRejectedValue(httpError(500));
    open(Panel);

    expect(await screen.findByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(empty)).not.toBeInTheDocument();

    let answer: (value: unknown) => void = () => undefined;
    request().mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const retry = screen.getByRole('button', { name: retryName });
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
    const retry = await screen.findByRole('button', { name: retryName });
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
    await userEvent.click(screen.getByRole('button', { name: retryName }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText(empty)).toBeInTheDocument();
  });

  it('does not ask again by itself after a rate limit', async () => {
    request().mockRejectedValue(httpError(429));
    open(Panel);

    expect(await screen.findByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(countdown)).not.toBeInTheDocument();
  });
});

const dialogs = [
  {
    name: 'archived chats',
    Table: ArchivedChatsTable,
    trigger: null,
    list: 'conversations',
    failed: en.com_ui_archived_chats_load_error,
    nothing: { conversations: [], nextCursor: null },
  },
  {
    name: 'shared links',
    Table: SharedLinks,
    trigger: en.com_nav_shared_links,
    list: 'sharedLinks',
    failed: en.com_ui_shared_links_load_error,
    nothing: { links: [], hasNextPage: false, nextCursor: undefined },
  },
] as const;

describe.each(dialogs)('the $name table', ({ Table, trigger, list, failed, nothing }) => {
  const request = () => api[list];

  it('says the list failed instead of having no data, then shows what a retry loads', async () => {
    request().mockRejectedValue(httpError(500));
    open(Table);
    if (trigger != null) {
      await userEvent.click(screen.getByRole('button', { name: trigger }));
    }

    expect(await screen.findByText(failed)).toBeInTheDocument();
    expect(screen.queryByText('Nothing here yet')).not.toBeInTheDocument();

    request().mockResolvedValue(nothing);
    await userEvent.click(screen.getByRole('button', { name: retryName }));

    expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });
});

const pages = [
  {
    name: 'skill',
    Page: () => <SkillPage skillId="skill-1" onLeave={jest.fn()} onOpen={jest.fn()} />,
    item: 'skill',
    failed: en.com_ui_skill_load_error,
    gone: en.com_ui_skill_not_found_description,
  },
  {
    name: 'prompt',
    Page: () => <PromptPage promptId="prompt-1" onLeave={jest.fn()} onOpen={jest.fn()} />,
    item: 'promptGroup',
    failed: en.com_ui_prompt_load_error,
    gone: en.com_ui_prompt_not_found_description,
  },
] as const;

describe.each(pages)('the $name page', ({ Page, item, failed, gone }) => {
  const request = () => api[item];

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
  const request = () => api.sharedMessages;

  it.each([
    [500, en.com_ui_shared_link_load_error, en.com_ui_shared_link_not_found],
    [404, en.com_ui_shared_link_not_found, en.com_ui_shared_link_load_error],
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
    api.skills.mockRejectedValue(httpError(500));
    open(() => (
      <ActivePanelProvider>
        <SidePanelNav links={links} expanded={expanded} />
      </ActivePanelProvider>
    ));

    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(
      en.com_ui_skills_list_load_error,
    );
    expect(screen.queryAllByText(countdown)).toHaveLength(countdowns);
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

    expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_mcp_servers_load_error);
    expect(screen.queryByText(en.com_ui_mcp_server_not_found)).not.toBeInTheDocument();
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
    api.mcpServers.mockResolvedValue({});
    api.tools.mockRejectedValue(httpError(500));
    api.actions.mockRejectedValue(httpError(429));
    const client = open(() => (
      <AgentPanelProvider>
        <Notice />
      </AgentPanelProvider>
    ));

    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(await screen.findByRole('alert')).toHaveTextContent('short');
    expect(screen.queryByText(countdown)).not.toBeInTheDocument();
  });

  it('is marked short when the tools could not be loaded, until a retry brings them', async () => {
    api.mcpServers.mockResolvedValue({});
    api.actions.mockResolvedValue([]);
    api.tools.mockRejectedValue(httpError(500));
    const client = open(() => (
      <AgentPanelProvider>
        <Catalog />
      </AgentPanelProvider>
    ));

    const retry = await screen.findByRole('button', { name: 'short' });
    api.tools.mockResolvedValue([]);
    await userEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'whole' })).toBeInTheDocument();

    /* Tools already loaded stay, and a refresh that fails leaves the catalog short too. */
    api.tools.mockRejectedValue(httpError(500));
    await act(() => client.refetchQueries());
    expect(await screen.findByRole('button', { name: 'short' })).toBeInTheDocument();
  });
});

describe('a people search that failed', () => {
  it('does not say nobody matches, and searches again on request', async () => {
    api.principals.mockRejectedValue(httpError(500));
    open(() => <UnifiedPeopleSearch onAddPeople={jest.fn()} />);
    await userEvent.type(screen.getByRole('combobox'), 'des');

    expect(await screen.findByText(en.com_ui_search_error)).toBeInTheDocument();
    expect(screen.queryByText(en.com_ui_no_results_found)).not.toBeInTheDocument();

    api.principals.mockResolvedValue({ results: [] });
    await userEvent.click(screen.getByRole('button', { name: en.com_ui_retry }));
    await waitFor(() => expect(screen.queryByText(en.com_ui_search_error)).not.toBeInTheDocument());
    expect(screen.getByRole('combobox')).toHaveFocus();
  });
});

describe('a bookmark filter whose bookmarks could not be loaded', () => {
  it('does not say there are none, and offers to load them again', async () => {
    const request = api.tags;
    request.mockRejectedValue(httpError(500));
    open(() => <ChatFilterMenu />);
    await userEvent.click(screen.getByTestId('chat-filter-menu'));
    await userEvent.click(await screen.findByTestId('chat-filter-facets'));
    await userEvent.click(await screen.findByTestId('chat-filter-bookmarks'));

    expect(await screen.findByText(en.com_ui_bookmarks_load_error)).toBeInTheDocument();
    expect(screen.queryByText(en.com_ui_no_bookmarks_title)).not.toBeInTheDocument();

    const asked = request.mock.calls.length;
    await userEvent.click(screen.getByRole('menuitem', { name: en.com_ui_retry }));
    await waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(asked));
  });
});

describe('a bookmark filter with a choice made, whose bookmarks could not be loaded', () => {
  function Filtered() {
    const toggle = useSetAtom(toggleChatFilterTagAtom);
    useEffect(() => toggle('travel'), [toggle]);
    return <ChatFilterMenu />;
  }

  it('still lists the choice, so it can be switched off', async () => {
    api.tags.mockRejectedValue(httpError(500));
    open(Filtered);
    await userEvent.click(screen.getByTestId('chat-filter-menu'));
    await userEvent.click(await screen.findByTestId('chat-filter-facets'));
    await userEvent.click(await screen.findByTestId('chat-filter-bookmarks'));

    expect(await screen.findByText(en.com_ui_bookmarks_load_error)).toBeInTheDocument();
    const choice = screen.getByRole('menuitemcheckbox', { name: /travel/ });
    expect(choice).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(choice);
    expect(screen.queryByRole('menuitemcheckbox', { name: /travel/ })).not.toBeInTheDocument();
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
    api.skills.mockRejectedValue(httpError(500));
    open(Dialog);

    expect(await screen.findByText(en.com_ui_skills_list_load_error)).toBeInTheDocument();
  });
});

describe('agent store categories that could not be loaded', () => {
  it('are not reported as none, and are loaded again on request', async () => {
    api.categories.mockRejectedValue(httpError(500));
    api.agents.mockResolvedValue({ object: 'list', data: [], has_more: false, after: null });
    open(Marketplace);
    expect(await screen.findByText(en.com_ui_categories_load_error)).toBeInTheDocument();

    api.categories.mockResolvedValue([]);
    await userEvent.click(screen.getByRole('button', { name: retryName }));
    await waitFor(() =>
      expect(screen.queryByText(en.com_ui_categories_load_error)).not.toBeInTheDocument(),
    );
  });
});
