import React from 'react';
import { getDefaultStore } from 'jotai';
import { DndProvider } from 'react-dnd';
import { BrowserRouter } from 'react-router-dom';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryKeys, request } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { atom, RecoilRoot, useRecoilValue, useSetRecoilState } from 'recoil';
import { render, act, screen, fireEvent, waitFor } from '@testing-library/react';
import type { SetterOrUpdater } from 'recoil';
import type { SearchState } from '~/store/search';

/**
 * Real recoil atom used to force ConversationsSection to re-render on demand,
 * standing in for the conversation-list / title-generation cache churn that
 * happens while a message is streaming. The mocked `useTitleGeneration`
 * subscribes to it, so bumping it re-renders ConversationsSection (and only
 * ConversationsSection) exactly like a streaming update would.
 */
const streamTickAtom = atom<number>({ key: 'conversations-section-stream-tick', default: 0 });

const TEST_TIMEOUT = 30_000;

const mockUseFavorites = jest.fn(() => ({
  favorites: [] as unknown[],
  reorderFavorites: jest.fn(),
  isLoading: false,
}));
const mockUseGetConversationTags = jest.fn(() => ({ data: [] as unknown[] }));
const mockConversationsRender = jest.fn();
/** The projects the section reads to word an empty Chats list; none, loaded, by default. */
type ProjectsResult = {
  data?: { pages: { projects: unknown[]; nextCursor: null }[]; pageParams: undefined[] };
  isLoading?: boolean;
  isFetching?: boolean;
  isSuccess: boolean;
  isError?: boolean;
};
const mockUseProjectsInfiniteQuery = jest.fn(
  (): ProjectsResult => ({
    data: { pages: [{ projects: [], nextCursor: null }], pageParams: [undefined] },
    isSuccess: true,
  }),
);
/** What the chats list asks the server for, captured per render. */
const mockListParams = jest.fn();
const mockSetChatsExpanded = jest.fn();
const mockMoveToTop = jest.fn();
const mockUseTitleGeneration = jest.fn(() => {
  useRecoilValue(streamTickAtom);
});

/** One stable identity across renders, like react-query's cached data: the
 *  section's derived `conversations` memo (and so the PinnedSection props)
 *  keeps referential stability mid-stream, which is what the memoized-children
 *  guarantee below depends on. */
const mockConversationsResult = {
  data: { pages: [{ conversations: [] as unknown[], nextCursor: null }] } as
    | { pages: Array<{ conversations: unknown[]; nextCursor: string | null }> }
    | undefined,
  fetchNextPage: jest.fn(),
  refetch: jest.fn(),
  isFetchingNextPage: false,
  isLoading: false,
  isFetching: false,
  isPreviousData: false,
  isError: false,
};

/** Same identity rule as above: a fresh `pinnedData.conversations` array would
 *  rebuild `pinnedConversations` and re-render PinnedSection on every tick. */
const mockPinnedResult = { data: { conversations: [] as unknown[], nextCursor: null } };

jest.mock('~/store', () => {
  const { atom: recoilAtom, atomFamily: recoilAtomFamily } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      sidebarExpanded: recoilAtom({ key: 'mock-cs-sidebarExpanded', default: false }),
      search: recoilAtom({
        key: 'mock-cs-search',
        default: { query: '', debouncedQuery: '', enabled: false, isTyping: false },
      }),
      conversationByIndex: recoilAtomFamily({ key: 'mock-cs-conversationByIndex', default: null }),
    },
  };
});

const mockProjectsAccess = { current: { loaded: true, canUse: true, canCreate: true } };
jest.mock('~/hooks', () => ({
  useProjectsAccess: () => mockProjectsAccess.current,
  __esModule: true,
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
  useAuthContext: () => ({ isAuthenticated: true }),
  useLocalStorage: () => [true, mockSetChatsExpanded],
  useNavScrolling: () => ({ moveToTop: mockMoveToTop }),
  useFavorites: () => mockUseFavorites(),
  useShowMarketplace: () => false,
  useNewConvo: () => ({ newConversation: jest.fn() }),
  useGetConversation: () => () => null,
}));

let useRealConversationsQuery = false;

jest.mock('~/data-provider', () => ({
  __esModule: true,
  useConversationsInfiniteQuery: (
    params: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => {
    mockListParams(params);
    if (useRealConversationsQuery) {
      return jest.requireActual('~/data-provider').useConversationsInfiniteQuery(params, config);
    }
    return mockConversationsResult;
  },
  usePinnedConversationsQuery: () => mockPinnedResult,
  /** The section reads the same projects ProjectsSection does, to tell an empty
   *  unassigned list from an empty account; these specs carry no projects. */
  useProjectsInfiniteQuery: () => mockUseProjectsInfiniteQuery(),
  useTitleGeneration: () => mockUseTitleGeneration(),
  useGetEndpointsQuery: () => ({ data: {}, isLoading: false }),
  useGetStartupConfig: () => ({ data: { modelSpecs: { list: [] } } }),
  useGetConversationTags: () => mockUseGetConversationTags(),
}));

jest.mock('~/Providers/ChatTransportContext', () => ({
  useSignedInTransport: () => null,
}));

jest.mock('~/Providers', () => ({
  __esModule: true,
  useAgentsMapContext: () => ({}),
}));

jest.mock('~/hooks/Input/useSelectMention', () => ({
  __esModule: true,
  default: () => ({ onSelectEndpoint: jest.fn(), onSelectSpec: jest.fn() }),
}));

jest.mock('~/components/Conversations', () => {
  const { memo } = jest.requireActual('react');
  const ConversationsStub = memo(function ConversationsStub(props: {
    accountHasProjects?: boolean;
    conversations: Array<{ conversationId: string; title: string }>;
    isSearchLoading: boolean;
    isError: boolean;
    onRetry: () => void;
  }) {
    const { conversations, isSearchLoading, isError, onRetry } = props;
    mockConversationsRender(props);
    const localize: (key: string) => string = jest.requireMock('~/hooks').useLocalize();
    let body: React.ReactNode = conversations.map((convo) => (
      <span key={convo.conversationId}>{convo.title}</span>
    ));
    if (isError && conversations.length === 0) {
      body = (
        <button type="button" onClick={onRetry}>
          {localize('com_ui_retry')}
        </button>
      );
    }
    if (isSearchLoading) {
      body = <div data-testid="search-spinner" />;
    }
    return <div data-testid="conversations-stub">{body}</div>;
  });
  return { __esModule: true, Conversations: ConversationsStub };
});

jest.mock('~/components/Conversations/ProjectsSection', () => ({
  __esModule: true,
  default: () => <div data-testid="projects-stub" />,
}));

jest.mock('~/components/Conversations/PinnedSection', () => {
  const { memo } = jest.requireActual('react');
  /** Mirrors the real merged section closely enough for the streaming test:
   *  memoized like it, and its first act is the same `useFavorites` call
   *  through the ~/hooks mock, so that hook's call count tracks its renders. */
  const PinnedSectionStub = memo(function PinnedSectionStub() {
    mockUseFavorites();
    return <div data-testid="pinned-stub" />;
  });
  PinnedSectionStub.displayName = 'PinnedSectionStub';
  return { __esModule: true, default: PinnedSectionStub };
});

jest.mock('~/components/Nav/SearchBar', () => ({
  __esModule: true,
  default: () => <div data-testid="searchbar-stub" />,
}));

jest.mock('~/components/Nav/Favorites/FavoriteItem', () => ({
  __esModule: true,
  default: () => <div data-testid="favorite-item-stub" />,
}));

import { showProjectChatsAtom } from '~/components/Conversations/chatFilters';
import ConversationsSection from '../ConversationsSection';
import store from '~/store';

let setStreamTick: SetterOrUpdater<number>;
let setSearchState: SetterOrUpdater<SearchState>;

function TickController() {
  setStreamTick = useSetRecoilState(streamTickAtom);
  setSearchState = useSetRecoilState(store.search);
  return null;
}

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const renderCount = () =>
  mockUseFavorites.mock.calls.length + mockUseTitleGeneration.mock.calls.length;

/**
 * Yield a full event-loop turn inside act, so follow-up work that lands in the real
 * scheduler as a macrotask is flushed before render counts are compared.
 */
const flushEventLoopTurn = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** Flush event-loop turns until two consecutive turns add no renders (bounded). */
const settleRenders = async () => {
  let stableTurns = 0;
  for (let turn = 0; turn < 20 && stableTurns < 2; turn++) {
    const before = renderCount();
    await flushEventLoopTurn();
    stableTurns = renderCount() === before ? stableTurns + 1 : 0;
  }
};

const renderSection = (searchQuery = '') =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RecoilRoot
        initializeState={({ set }) => {
          if (searchQuery) {
            set(store.search, {
              query: searchQuery,
              debouncedQuery: searchQuery,
              enabled: true,
              isTyping: false,
              isSearching: false,
            });
          }
        }}
      >
        <BrowserRouter>
          <DndProvider backend={HTML5Backend}>
            <TickController />
            <ConversationsSection />
          </DndProvider>
        </BrowserRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

describe('ConversationsSection section order', () => {
  it('renders Pinned above Projects and Chats', async () => {
    const { getByTestId } = renderSection();
    await settleRenders();

    const projects = getByTestId('projects-stub');
    const pinned = getByTestId('pinned-stub');
    const chats = getByTestId('conversations-stub');

    expect(
      pinned.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(projects.compareDocumentPosition(chats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('ConversationsSection without PROJECTS.USE', () => {
  beforeEach(() => {
    mockListParams.mockClear();
    mockProjectsAccess.current = { loaded: true, canUse: false, canCreate: false };
  });

  afterEach(() => {
    mockProjectsAccess.current = { loaded: true, canUse: true, canCreate: true };
  });

  it('renders no Projects section', async () => {
    const { queryByTestId, getByTestId } = renderSection();
    await settleRenders();

    expect(queryByTestId('projects-stub')).not.toBeInTheDocument();
    expect(getByTestId('conversations-stub')).toBeInTheDocument();
  });

  it('lists project chats under Chats, since no section holds them', async () => {
    renderSection();
    await settleRenders();

    expect(mockListParams.mock.calls.at(-1)?.[0]).toMatchObject({ projectId: undefined });
  });

  it('keeps the default list query while the role is still loading', async () => {
    mockProjectsAccess.current = { loaded: false, canUse: false, canCreate: false };
    renderSection();
    await settleRenders();

    expect(mockListParams.mock.calls.at(-1)?.[0]).toMatchObject({ projectId: 'unassigned' });
  });
});

describe('ConversationsSection streaming re-renders', () => {
  beforeEach(() => {
    mockConversationsRender.mockClear();
    mockUseFavorites.mockImplementation(() => ({
      favorites: [],
      reorderFavorites: jest.fn(),
      isLoading: false,
    }));
    mockUseGetConversationTags.mockImplementation(() => ({ data: [] }));
    mockUseTitleGeneration.mockImplementation(() => {
      useRecoilValue(streamTickAtom);
    });
  });

  it(
    'does not re-render memoized children when the section re-renders mid-stream',
    async () => {
      renderSection();
      await settleRenders();

      expect(mockUseFavorites.mock.calls.length).toBeGreaterThan(0);

      const favBaseline = mockUseFavorites.mock.calls.length;
      const conversationsBaseline = mockConversationsRender.mock.calls.length;
      const titleBaseline = mockUseTitleGeneration.mock.calls.length;

      // Simulate a stream: repeatedly re-render ConversationsSection.
      for (let i = 0; i < 5; i++) {
        act(() => {
          setStreamTick((prev) => prev + 1);
        });
      }

      // Sanity check: the section genuinely re-rendered each tick.
      expect(mockUseTitleGeneration.mock.calls.length).toBeGreaterThan(titleBaseline);

      // The memoized children, fed referentially stable props, did not re-render.
      expect(mockUseFavorites.mock.calls.length).toBe(favBaseline);
      expect(mockConversationsRender.mock.calls.length).toBe(conversationsBaseline);
    },
    TEST_TIMEOUT,
  );
});

describe('ConversationsSection project chats', () => {
  beforeEach(() => {
    mockListParams.mockClear();
  });

  afterEach(() => {
    act(() => getDefaultStore().set(showProjectChatsAtom, false));
  });

  /** A project chat is shown only under its project, not twice, unless the user opts in. */
  it('asks only for chats that belong to no project by default', async () => {
    renderSection();
    await settleRenders();

    expect(mockListParams).toHaveBeenCalled();
    expect(mockListParams.mock.calls.at(-1)?.[0]).toMatchObject({ projectId: 'unassigned' });
  });

  /** Turned on, a chat filed in a project is listed under Chats too, with its folder badge. */
  it('lists project chats under Chats once they are shown', async () => {
    act(() => getDefaultStore().set(showProjectChatsAtom, true));
    renderSection();
    await settleRenders();

    expect(mockListParams.mock.calls.at(-1)?.[0]).toMatchObject({ projectId: undefined });
  });

  /** Searching is how a chat is found, and Projects is not rendered while a search
   *  is on: excluding project chats there would make them unreachable. */
  it('searches across every chat, project or not', async () => {
    let setSearch: SetterOrUpdater<SearchState>;

    function SearchController() {
      setSearch = useSetRecoilState(store.search);
      return null;
    }

    render(
      <QueryClientProvider client={createQueryClient()}>
        <RecoilRoot>
          <BrowserRouter>
            <DndProvider backend={HTML5Backend}>
              <SearchController />
              <ConversationsSection />
            </DndProvider>
          </BrowserRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    await settleRenders();

    act(() => {
      setSearch({
        query: 'draft',
        debouncedQuery: 'draft',
        enabled: true,
        isTyping: false,
        isSearching: true,
      });
    });

    expect(mockListParams.mock.calls.at(-1)?.[0]).toMatchObject({
      search: 'draft',
      projectId: undefined,
    });
  });
});

describe('ConversationsSection empty Chats wording', () => {
  const lastAccountHasProjects = () =>
    (mockConversationsRender.mock.calls.at(-1)?.[0] as { accountHasProjects?: boolean })
      .accountHasProjects;

  /** The empty wording only distinguishes an empty account while Chats leaves project
   *  chats to their projects. */
  beforeEach(() => {
    mockConversationsRender.mockClear();
    mockUseProjectsInfiniteQuery.mockReset();
    act(() => getDefaultStore().set(showProjectChatsAtom, false));
  });

  afterEach(() => {
    act(() => getDefaultStore().set(showProjectChatsAtom, false));
  });

  it('calls the account empty only once its projects have loaded and there are none', async () => {
    mockUseProjectsInfiniteQuery.mockReturnValue({
      data: { pages: [{ projects: [], nextCursor: null }], pageParams: [undefined] },
      isSuccess: true,
    });
    renderSection();
    await settleRenders();
    expect(lastAccountHasProjects()).toBe(false);
  });

  it('does not call the account empty while its projects are still loading', async () => {
    mockUseProjectsInfiniteQuery.mockReturnValue({ data: undefined, isSuccess: false });
    renderSection();
    await settleRenders();
    expect(lastAccountHasProjects()).toBe(true);
  });

  it('lists every chat when the projects failed to load, so project chats keep a way back', async () => {
    mockUseProjectsInfiniteQuery.mockReturnValue({
      data: undefined,
      isSuccess: false,
      isError: true,
    });
    mockListParams.mockClear();
    renderSection();
    await settleRenders();
    expect(mockListParams.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ projectId: undefined }),
    );
    expect(lastAccountHasProjects()).toBe(false);
  });
});

describe('ConversationsSection search refetch', () => {
  it('does not display old matches as unfiltered chats while clearing the search', async () => {
    const previousData = mockConversationsResult.data;
    mockConversationsResult.data = {
      pages: [
        {
          conversations: [{ conversationId: 'chat-1', title: 'Old search match' }],
          nextCursor: null,
        },
      ],
    };

    try {
      renderSection('draft');
      await settleRenders();
      expect(screen.getByText('Old search match')).toBeInTheDocument();

      act(() => {
        setSearchState({
          query: '',
          debouncedQuery: 'draft',
          enabled: true,
          isTyping: true,
          isSearching: false,
        });
      });

      expect(screen.getByTestId('projects-stub')).toBeInTheDocument();
      expect(screen.queryByText('Old search match')).not.toBeInTheDocument();
      expect(screen.getByTestId('search-spinner')).toBeInTheDocument();
    } finally {
      mockConversationsResult.data = previousData;
    }
  });

  it('shows progress while retrying a failed cached search with no results', async () => {
    const previousData = mockConversationsResult.data;
    mockConversationsResult.isError = true;

    try {
      renderSection('draft');
      await settleRenders();
      expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(mockConversationsResult.refetch).toHaveBeenCalledTimes(1);

      act(() => {
        mockConversationsResult.isFetching = true;
        setStreamTick((prev) => prev + 1);
      });

      expect(screen.getByTestId('search-spinner')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();

      act(() => {
        mockConversationsResult.isFetching = false;
        mockConversationsResult.isError = false;
        mockConversationsResult.data = {
          pages: [
            {
              conversations: [{ conversationId: 'chat-1', title: 'Found match' }],
              nextCursor: null,
            },
          ],
        };
        setStreamTick((prev) => prev + 1);
      });

      expect(screen.getByText('Found match')).toBeInTheDocument();
      expect(screen.queryByTestId('search-spinner')).not.toBeInTheDocument();
    } finally {
      mockConversationsResult.data = previousData;
      mockConversationsResult.isError = false;
      mockConversationsResult.isFetching = false;
      mockConversationsResult.refetch.mockClear();
    }
  });

  it('shows loading for an uncached search', async () => {
    const previousData = mockConversationsResult.data;
    mockConversationsResult.data = undefined;
    mockConversationsResult.isLoading = true;

    try {
      renderSection('draft');
      await settleRenders();
      expect(screen.getByTestId('search-spinner')).toBeInTheDocument();
    } finally {
      mockConversationsResult.data = previousData;
      mockConversationsResult.isLoading = false;
    }
  });

  it('does not show results from the previous search while the next one loads', async () => {
    const previousData = mockConversationsResult.data;
    mockConversationsResult.data = {
      pages: [
        {
          conversations: [{ conversationId: 'chat-1', title: 'Previous match' }],
          nextCursor: null,
        },
      ],
    };
    mockConversationsResult.isPreviousData = true;

    try {
      renderSection('new term');
      await settleRenders();
      expect(screen.getByTestId('search-spinner')).toBeInTheDocument();
      expect(screen.queryByText('Previous match')).not.toBeInTheDocument();
    } finally {
      mockConversationsResult.data = previousData;
      mockConversationsResult.isPreviousData = false;
    }
  });

  it('keeps cached results visible when a message triggers a background list refetch', async () => {
    const previousData = mockConversationsResult.data;
    mockConversationsResult.data = {
      pages: [
        {
          conversations: [{ conversationId: 'chat-1', title: 'Matching chat' }],
          nextCursor: null,
        },
      ],
    };

    try {
      renderSection('draft');
      await settleRenders();
      expect(screen.getByText('Matching chat')).toBeInTheDocument();

      act(() => {
        mockConversationsResult.isFetching = true;
        setStreamTick((prev) => prev + 1);
      });

      expect(screen.getByText('Matching chat')).toBeInTheDocument();
      expect(screen.queryByTestId('search-spinner')).not.toBeInTheDocument();
    } finally {
      mockConversationsResult.isFetching = false;
      mockConversationsResult.data = previousData;
    }
  });
});

describe('ConversationsSection shared scroll surface', () => {
  /** Searching swaps what the one surface holds — Projects and Pinned leave,
   *  the chats become results — and a position kept from the previous contents
   *  would open those results partway down. */
  it('returns the surface to the top when a search replaces its contents', async () => {
    let setSearch: SetterOrUpdater<SearchState>;

    function SearchController() {
      setSearch = useSetRecoilState(store.search);
      return null;
    }

    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <RecoilRoot>
          <BrowserRouter>
            <DndProvider backend={HTML5Backend}>
              <SearchController />
              <ConversationsSection />
            </DndProvider>
          </BrowserRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    await settleRenders();

    const surface = container.querySelector<HTMLElement>('.overflow-y-auto');
    expect(surface).not.toBeNull();
    surface!.scrollTop = 420;

    act(() => {
      setSearch({
        query: 'draft',
        debouncedQuery: 'draft',
        enabled: true,
        isTyping: false,
        isSearching: true,
      });
    });

    expect(surface!.scrollTop).toBe(0);
  });
});

describe('ConversationsSection desktop search and projects loading stability', () => {
  it('holds the desktop scroll pane behind a loading status until searchEnabled settles, then mounts without shifting', async () => {
    const queryClient = createQueryClient();
    let resolveSearch!: (enabled: boolean) => void;
    const searchPromise = queryClient.fetchQuery(
      [QueryKeys.searchEnabled],
      () =>
        new Promise<boolean>((resolve) => {
          resolveSearch = resolve;
        }),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.search, {
              query: '',
              debouncedQuery: '',
              enabled: null,
              isTyping: false,
              isSearching: false,
            });
          }}
        >
          <BrowserRouter>
            <DndProvider backend={HTML5Backend}>
              <ConversationsSection />
            </DndProvider>
          </BrowserRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('convo-section-loading')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('searchbar-stub')).not.toBeInTheDocument();

    resolveSearch(true);
    await searchPromise;

    await waitFor(() => {
      expect(screen.queryByTestId('convo-section-loading')).not.toBeInTheDocument();
      expect(screen.getByTestId('searchbar-stub')).toBeInTheDocument();
    });
  });

  it('omits SearchBar cleanly when searchEnabled resolves false', async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData([QueryKeys.searchEnabled], false);

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.search, {
              query: '',
              debouncedQuery: '',
              enabled: null,
              isTyping: false,
              isSearching: false,
            });
          }}
        >
          <BrowserRouter>
            <DndProvider backend={HTML5Backend}>
              <ConversationsSection />
            </DndProvider>
          </BrowserRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );

    await settleRenders();
    expect(screen.queryByTestId('convo-section-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('searchbar-stub')).not.toBeInTheDocument();
  });

  it('forwards isProjectsPending while initial projects are loading', async () => {
    mockConversationsRender.mockClear();
    mockUseProjectsInfiniteQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetching: true,
      isSuccess: false,
    });

    try {
      renderSection();
      await settleRenders();
      const lastCall = mockConversationsRender.mock.calls.at(-1)?.[0] as
        | { isProjectsPending?: boolean }
        | undefined;
      expect(lastCall?.isProjectsPending).toBe(true);
    } finally {
      mockUseProjectsInfiniteQuery.mockReset();
    }
  });

  it('does not treat a disabled projects query as pending when role loading failed or permissions are absent', async () => {
    mockConversationsRender.mockClear();
    const prevAccess = mockProjectsAccess.current;
    mockProjectsAccess.current = { loaded: false, canUse: false, canCreate: false };
    mockUseProjectsInfiniteQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetching: false,
      isSuccess: false,
    });

    try {
      renderSection();
      await settleRenders();
      const lastCall = mockConversationsRender.mock.calls.at(-1)?.[0] as
        | { isProjectsPending?: boolean }
        | undefined;
      expect(lastCall?.isProjectsPending).toBe(false);
    } finally {
      mockProjectsAccess.current = prevAccess;
      mockUseProjectsInfiniteQuery.mockReset();
    }
  });

  it('loads page 2 when loadMoreConversations is requested during an in-flight refetch returning identical data', async () => {
    const page1 = {
      conversations: [{ conversationId: 'c1', title: 'Chat 1', isArchived: false }],
      nextCursor: 'cursor-2',
    };
    const page2 = {
      conversations: [{ conversationId: 'c2', title: 'Chat 2', isArchived: false }],
      nextCursor: null,
    };
    let resolveRefetch!: (value: typeof page1) => void;
    let page1Calls = 0;
    const listSpy = jest.spyOn(request, 'get').mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl, 'http://localhost');
      if (parsed.pathname !== '/api/convos') {
        return {};
      }
      if (parsed.searchParams.get('cursor') === 'cursor-2') {
        return page2;
      }
      page1Calls += 1;
      if (page1Calls === 1) {
        return page1;
      }
      return new Promise((resolve) => {
        resolveRefetch = resolve;
      });
    });

    useRealConversationsQuery = true;
    mockUseProjectsInfiniteQuery.mockReturnValue({
      data: { pages: [{ projects: [], nextCursor: null }], pageParams: [undefined] },
      isSuccess: true,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData([QueryKeys.searchEnabled], false);

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <RecoilRoot>
            <BrowserRouter>
              <DndProvider backend={HTML5Backend}>
                <ConversationsSection />
              </DndProvider>
            </BrowserRouter>
          </RecoilRoot>
        </QueryClientProvider>,
      );

      expect(await screen.findByText('Chat 1')).toBeInTheDocument();

      let refetchPromise!: Promise<void>;
      act(() => {
        refetchPromise = queryClient.refetchQueries([QueryKeys.allConversations]);
      });
      await waitFor(() => expect(page1Calls).toBe(2));

      const loadMore = (
        mockConversationsRender.mock.calls.at(-1)?.[0] as {
          loadMoreConversations?: () => void;
        }
      )?.loadMoreConversations;
      expect(loadMore).toBeDefined();

      act(() => {
        loadMore?.();
      });

      await act(async () => {
        resolveRefetch({
          conversations: [{ conversationId: 'c1', title: 'Chat 1', isArchived: false }],
          nextCursor: 'cursor-2',
        });
        await refetchPromise;
      });

      expect(await screen.findByText('Chat 2')).toBeInTheDocument();
    } finally {
      useRealConversationsQuery = false;
      listSpy.mockRestore();
      queryClient.clear();
    }
  });
});
