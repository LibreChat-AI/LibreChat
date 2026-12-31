import React, { createRef } from 'react';
import { getDefaultStore } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { QueryKeys } from 'librechat-data-provider';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CellMeasurerCache, List } from 'react-virtualized';
import type { TConversation } from 'librechat-data-provider';
import Conversations, { estimateConversationRowHeight } from '../Conversations';
import { hasAttachmentsAtom, resetFacetsAtom } from '../facets';
import { chatSortAtom } from '../chatFilters';
import store from '~/store';

/* The section resolves a conversation's project from the query cache, so the
 * tree needs a client even though the data hooks themselves are mocked. */
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let mockActiveJobIds: string[] = [];
let mockWaitingJobIds: string[] | undefined = undefined;
let mockAnswering: Record<string, string[]> | undefined;
let mockRunningRows: TConversation[] = [];
const mockRunningConversationsQuery = jest.fn((ids: readonly string[]) =>
  mockRunningRows.filter((row) => ids.includes(row.conversationId ?? '')),
);

jest.mock('react-virtualized', () => {
  const actual = jest.requireActual('react-virtualized');
  return {
    ...actual,
    CellMeasurer: ({
      children,
    }: {
      children: (opts: { registerChild: () => void }) => React.ReactNode;
    }) => children({ registerChild: () => {} }),
    List: ({
      rowRenderer,
      rowCount,
      _deferredMeasurementCache,
    }: {
      rowRenderer: (opts: {
        index: number;
        key: string;
        style: object;
        parent: object;
      }) => React.ReactNode;
      rowCount: number;
      deferredMeasurementCache: CellMeasurerCache;
      [key: string]: unknown;
    }) => {
      return (
        <div data-testid="virtual-list" data-row-count={rowCount}>
          {Array.from({ length: Math.min(rowCount, 10) }, (_, i) =>
            rowRenderer({ index: i, key: `row-${i}`, style: {}, parent: {} }),
          )}
        </div>
      );
    },
  };
});

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      search: atom({ key: 'test-conversations-search', default: { query: '' } }),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useElementSize: () => ({ ref: jest.fn(), width: 300, height: 600 }),
  useOuterScrollWindow: () => ({
    ref: jest.fn(),
    height: 600,
    scrollTop: 0,
    isOnScreen: () => true,
  }),
  TranslationKeys: {},
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => false,
  useToastContext: () => ({ showToast: jest.fn() }),
  useRemScale: () => 1,
}));

jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({
    data: {
      activeJobIds: mockActiveJobIds,
      ...(mockWaitingJobIds !== undefined && { waitingJobIds: mockWaitingJobIds }),
      answering: mockAnswering,
    },
  }),
  useRunningConversationsQuery: (ids: readonly string[]) => mockRunningConversationsQuery(ids),
  useAssignConversationToProjectMutation: () => ({ mutate: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/utils', () => ({
  findConvoInAllQueries: jest.requireActual('~/utils/convos').findConvoInAllQueries,
  groupConversations: jest.fn(jest.requireActual('~/utils/convos').groupConversations),
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

jest.mock('../Convo', () => ({
  __esModule: true,
  default: ({
    conversation,
    showProjectBadge,
    isWaiting,
  }: {
    conversation: TConversation;
    showProjectBadge?: boolean;
    isWaiting?: boolean;
  }) => {
    /* Stands in for the row's local state (an open delete dialog, a rename field):
     * captured on mount, so it shows which chat the mounted row was created for. */
    const [openedFor] = jest.requireActual('react').useState(conversation.title);
    return (
      <div
        data-testid="convo"
        data-opened-for={openedFor}
        data-project-badge={String(showProjectBadge === true)}
        data-waiting={String(isWaiting === true)}
      >
        {conversation.title}
      </div>
    );
  },
}));

const pinnedConvo = {
  conversationId: 'pinned-1',
  title: 'Pinned Chat',
  pinned: true,
  endpoint: 'openAI',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
} as TConversation;

describe('Conversations: live running order', () => {
  const containerRef = createRef<List>();
  const newer = {
    conversationId: 'newer',
    title: 'Newer idle chat',
    createdAt: '2026-09-26T00:00:00.000Z',
    updatedAt: '2026-09-26T00:00:00.000Z',
  } as TConversation;
  const running = {
    conversationId: 'running',
    title: 'Older running chat',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  } as TConversation;

  afterEach(() => {
    mockActiveJobIds = [];
  });

  it('promotes and restores a chat without changing its paged input', () => {
    const conversations = [newer, running];
    const renderList = () => (
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>
    );
    const rowOrder = () => screen.getAllByTestId('convo').map((row) => row.textContent);

    const view = render(renderList());
    const groupConversationsMock = jest.requireMock('~/utils').groupConversations as jest.Mock;
    groupConversationsMock.mockClear();
    expect(rowOrder()).toEqual(['Newer idle chat', 'Older running chat']);
    expect(screen.queryByRole('heading', { name: 'com_a11y_chats_running_section' })).toBeNull();

    mockActiveJobIds = ['running'];
    view.rerender(renderList());
    expect(
      screen.getByRole('heading', { name: 'com_a11y_chats_running_section' }),
    ).toBeInTheDocument();
    expect(rowOrder()).toEqual(['Older running chat', 'Newer idle chat']);
    expect(groupConversationsMock).not.toHaveBeenCalled();

    mockActiveJobIds = ['running'];
    view.rerender(renderList());
    expect(groupConversationsMock).not.toHaveBeenCalled();
    expect(rowOrder()).toEqual(['Older running chat', 'Newer idle chat']);

    mockActiveJobIds = [];
    view.rerender(renderList());
    expect(screen.queryByRole('heading', { name: 'com_a11y_chats_running_section' })).toBeNull();
    expect(rowOrder()).toEqual(['Newer idle chat', 'Older running chat']);
    expect(conversations).toEqual([newer, running]);
  });
});

describe('Conversations: row state follows its chat', () => {
  const containerRef = createRef<List>();
  const chats = ['A', 'B', 'C'].map(
    (name) =>
      ({
        conversationId: `chat-${name}`,
        title: `Chat ${name}`,
        createdAt: '2026-09-26T00:00:00.000Z',
        updatedAt: '2026-09-26T00:00:00.000Z',
      }) as TConversation,
  );

  it('keeps each mounted row on the chat it was created for when rows shift', () => {
    const renderList = (conversations: TConversation[]) => (
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>
    );
    const rows = () =>
      screen
        .getAllByTestId('convo')
        .map((row) => [row.textContent, row.getAttribute('data-opened-for')]);

    const view = render(renderList(chats));
    expect(rows()).toEqual([
      ['Chat A', 'Chat A'],
      ['Chat B', 'Chat B'],
      ['Chat C', 'Chat C'],
    ]);

    /* Archiving or deleting the first chat moves every row below it up one slot. */
    view.rerender(renderList(chats.slice(1)));
    expect(rows()).toEqual([
      ['Chat B', 'Chat B'],
      ['Chat C', 'Chat C'],
    ]);
  });
});

describe('Conversations: pinned chats live in PinnedSection', () => {
  const containerRef = createRef<List>();

  const renderConversations = (conversations: TConversation[], searchQuery = '') =>
    render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot
            initializeState={({ set }) => {
              set(store.search, {
                query: searchQuery,
                enabled: true,
                debouncedQuery: searchQuery,
                isSearching: true,
                isTyping: false,
              });
            }}
          >
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );

  it('does not render a pinned header inside the chats list', () => {
    const { queryByText, queryByTestId } = renderConversations([pinnedConvo]);
    expect(queryByText('com_ui_pinned')).not.toBeInTheDocument();
    expect(queryByTestId('convo')).not.toBeInTheDocument();
  });

  it('shows pinned search matches in Chats while the Pinned section is hidden', () => {
    renderConversations([pinnedConvo, pinnedConvo], 'Pinned Chat');

    expect(screen.getAllByTestId('convo')).toHaveLength(1);
    expect(screen.getByTestId('convo')).toHaveTextContent('Pinned Chat');
    expect(screen.queryByText('com_ui_no_search_results')).not.toBeInTheDocument();
  });

  it('keeps running matches promoted when search includes pinned chats', () => {
    mockActiveJobIds = ['running'];
    const running = {
      ...pinnedConvo,
      conversationId: 'running',
      title: 'Running match',
      pinned: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as TConversation;

    try {
      renderConversations([pinnedConvo, running], 'match');

      expect(screen.getAllByTestId('convo').map((row) => row.textContent)).toEqual([
        'Running match',
        'Pinned Chat',
      ]);
      expect(
        screen.getByRole('heading', { name: 'com_a11y_chats_running_section' }),
      ).toBeInTheDocument();
    } finally {
      mockActiveJobIds = [];
    }
  });

  it('does not render a duplicate new chat button in the chats header', () => {
    const { queryByRole } = renderConversations([]);
    expect(queryByRole('button', { name: 'com_ui_new_chat' })).not.toBeInTheDocument();
  });
});

describe('Conversations: all-pin pages still paginate', () => {
  const containerRef = createRef<List>();

  const renderList = ({
    conversations,
    loadMoreConversations,
    isChatsExpanded = true,
    isLoading = false,
    isError = false,
    onRetry,
    hasNextPage = false,
  }: {
    conversations: TConversation[];
    loadMoreConversations: () => void;
    isChatsExpanded?: boolean;
    isLoading?: boolean;
    isError?: boolean;
    onRetry?: () => void;
    hasNextPage?: boolean;
  }) =>
    render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={loadMoreConversations}
              isLoading={isLoading}
              isSearchLoading={false}
              isError={isError}
              onRetry={onRetry}
              isChatsExpanded={isChatsExpanded}
              setIsChatsExpanded={jest.fn()}
              hasNextPage={hasNextPage}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );
  it('renders a retryable load error instead of the empty state', () => {
    const onRetry = jest.fn();
    renderList({
      conversations: [],
      loadMoreConversations: jest.fn(),
      isError: true,
      onRetry,
    });

    expect(screen.getByTestId('convo-list-error')).toHaveTextContent('com_ui_chats_load_error');
    expect(screen.queryByTestId('convo-list-empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('requests another page when grouping leaves the chats list empty', () => {
    const loadMoreConversations = jest.fn();
    renderList({ conversations: [pinnedConvo], loadMoreConversations });
    expect(loadMoreConversations).toHaveBeenCalled();
  });

  it('does not show no chats when a drained unfiltered page contains only pinned rows', () => {
    renderList({
      conversations: [pinnedConvo],
      loadMoreConversations: jest.fn(),
      hasNextPage: false,
    });

    expect(screen.queryByText('com_ui_no_chats')).not.toBeInTheDocument();
  });

  it('does not request another page while chats are collapsed', () => {
    const loadMoreConversations = jest.fn();
    renderList({
      conversations: [pinnedConvo],
      loadMoreConversations,
      isChatsExpanded: false,
    });
    expect(loadMoreConversations).not.toHaveBeenCalled();
  });

  it('does not request another page while a fetch is already in flight', () => {
    const loadMoreConversations = jest.fn();
    renderList({
      conversations: [pinnedConvo],
      loadMoreConversations,
      isLoading: true,
    });
    expect(loadMoreConversations).not.toHaveBeenCalled();
  });

  it('does not retry when an empty-page fetch fails without new data', () => {
    const loadMoreConversations = jest.fn();
    const conversations = [pinnedConvo];
    const { rerender } = renderList({ conversations, loadMoreConversations });
    expect(loadMoreConversations).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={loadMoreConversations}
              isLoading={true}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={loadMoreConversations}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );

    expect(loadMoreConversations).toHaveBeenCalledTimes(1);
  });
});

describe('Conversations: the empty state offers the way back', () => {
  const containerRef = createRef<List>();
  const jotaiStore = getDefaultStore();

  afterEach(() => {
    jotaiStore.set(resetFacetsAtom);
  });

  const renderEmpty = () =>
    render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={[]}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );

  it('says the account is empty, with nothing to clear', () => {
    const { getByTestId, queryByRole } = renderEmpty();

    expect(getByTestId('convo-list-empty')).toHaveTextContent('com_ui_no_chats');
    expect(queryByRole('button', { name: 'com_ui_clear_filters' })).not.toBeInTheDocument();
  });

  it('distinguishes an empty filter result from an empty account', () => {
    jotaiStore.set(hasAttachmentsAtom, true);
    const { getByTestId } = renderEmpty();

    expect(getByTestId('convo-list-empty')).toHaveTextContent('com_ui_no_chats_match_filters');
  });
});

describe('Conversations: Running lists chats outside the Chats list', () => {
  const containerRef = createRef<List>();
  const idle = {
    conversationId: 'idle',
    title: 'Idle chat',
    endpoint: 'openAI',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
  } as TConversation;
  const projectChat = {
    ...idle,
    conversationId: 'project-chat',
    title: 'Project chat',
    chatProjectId: 'project-1',
    updatedAt: '2026-01-02T00:00:00.000Z',
  } as TConversation;

  const renderList = (searchQuery = '') =>
    render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot
            initializeState={({ set }) => {
              set(store.search, {
                query: searchQuery,
                enabled: true,
                debouncedQuery: searchQuery,
                isSearching: searchQuery.length > 0,
                isTyping: false,
              });
            }}
          >
            <Conversations
              conversations={[idle]}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );

  beforeEach(() => {
    mockActiveJobIds = ['project-chat'];
    mockRunningRows = [projectChat];
    mockRunningConversationsQuery.mockClear();
  });

  afterEach(() => {
    mockActiveJobIds = [];
    mockWaitingJobIds = undefined;
    mockRunningRows = [];
  });

  it('shows a waiting project chat in Needs you ahead of Running', () => {
    mockActiveJobIds = ['project-chat', 'idle'];
    mockWaitingJobIds = ['project-chat'];
    renderList();

    expect(
      screen.getByRole('heading', { name: 'com_a11y_chats_waiting_section' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'com_a11y_chats_running_section' }),
    ).toBeInTheDocument();
    const rows = screen.getAllByTestId('convo');
    expect(rows.map((row) => [row.textContent, row.getAttribute('data-waiting')])).toEqual([
      ['Project chat', 'true'],
      ['Idle chat', 'false'],
    ]);
  });

  it('shows a running project chat in Running with its project badge', () => {
    renderList();

    expect(mockRunningConversationsQuery).toHaveBeenLastCalledWith(['project-chat']);
    expect(
      screen.getByRole('heading', { name: 'com_a11y_chats_running_section' }),
    ).toBeInTheDocument();
    const rows = screen.getAllByTestId('convo');
    expect(rows.map((row) => row.textContent)).toEqual(['Project chat', 'Idle chat']);
    /* Project chats list under Chats too, so every row may badge; the row draws it only
       for a chat that is filed in a project. */
    expect(rows.map((row) => row.getAttribute('data-project-badge'))).toEqual(['true', 'true']);
  });

  it('takes the row of an API run from the loaded lists, and asks for none', () => {
    mockActiveJobIds = [];
    mockAnswering = { 'project-chat': ['resp_1'] };
    try {
      renderList();
      expect(screen.queryByRole('heading', { name: 'com_a11y_chats_running_section' })).toBeNull();

      const key = [QueryKeys.allConversations, { isArchived: false, replyDiscovery: true }];
      const pages = [{ conversations: [projectChat], nextCursor: null }];
      act(() => void queryClient.setQueryData(key, { pages, pageParams: [undefined] }));

      expect(
        screen.getByRole('heading', { name: 'com_a11y_chats_running_section' }),
      ).toBeInTheDocument();
      expect(screen.getAllByTestId('convo').map((row) => row.textContent)).toEqual([
        'Project chat',
        'Idle chat',
      ]);
      expect(mockRunningConversationsQuery).toHaveBeenLastCalledWith([]);
    } finally {
      mockAnswering = undefined;
      queryClient.clear();
    }
  });

  it('fetches nothing under a sort that has no Running group', () => {
    const jotaiStore = getDefaultStore();
    const previous = jotaiStore.get(chatSortAtom);
    jotaiStore.set(chatSortAtom, { field: 'title', direction: 'asc' });
    try {
      renderList();

      expect(mockRunningConversationsQuery).toHaveBeenLastCalledWith([]);
      expect(screen.queryByRole('heading', { name: 'com_a11y_chats_running_section' })).toBeNull();
    } finally {
      jotaiStore.set(chatSortAtom, previous);
    }
  });

  it('keeps a search result to its own matches', () => {
    renderList('Idle');

    expect(mockRunningConversationsQuery).toHaveBeenLastCalledWith([]);
    expect(screen.queryByRole('heading', { name: 'com_a11y_chats_running_section' })).toBeNull();
    expect(screen.getAllByTestId('convo').map((row) => row.textContent)).toEqual(['Idle chat']);
  });
});

describe('Conversations loading, row sizing, empty results, and RTL disclosure', () => {
  const containerRef = createRef<List>();

  it('estimates row heights by row kind and scales with remScale', () => {
    const sampleConvo = {
      conversationId: 'c1',
      title: 'Chat 1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as TConversation;

    expect(
      estimateConversationRowHeight({ type: 'header', groupName: 'com_ui_date_today' }, 0, 36, 1),
    ).toBe(18);
    expect(
      estimateConversationRowHeight(
        { type: 'header', groupName: 'com_ui_date_yesterday' },
        3,
        36,
        1,
      ),
    ).toBe(24);
    expect(estimateConversationRowHeight({ type: 'loading' }, 0, 36, 1)).toBe(28);
    expect(estimateConversationRowHeight({ type: 'convo', convo: sampleConvo }, 1, 36, 1)).toBe(36);
    expect(estimateConversationRowHeight({ type: 'convo', convo: sampleConvo }, 1, 48, 1)).toBe(48);
    expect(estimateConversationRowHeight({ type: 'convo', convo: sampleConvo }, 1, 36, 1.25)).toBe(
      45,
    );
    expect(
      estimateConversationRowHeight(
        { type: 'header', groupName: 'com_ui_date_today' },
        0,
        36,
        1.25,
      ),
    ).toBe(23);
  });

  it('replaces the initial loading row with a fresh header node rather than reusing the same DOM node', () => {
    const renderList = (conversations: TConversation[], isLoading: boolean) => (
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={conversations}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={isLoading}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>
    );

    const view = render(renderList([], true));
    const loadingRow = screen.getByTestId('convo-list-row');
    expect(loadingRow.querySelector('[role="gridcell"]')).toHaveClass('flow-root');

    view.rerender(
      renderList(
        [
          {
            conversationId: 'c1',
            title: 'Fresh chat',
            updatedAt: new Date().toISOString(),
          } as TConversation,
        ],
        false,
      ),
    );

    const rowsAfter = screen.getAllByTestId('convo-list-row');
    expect(rowsAfter[0]).not.toBe(loadingRow);
    expect(screen.getByText('Fresh chat')).toBeInTheDocument();
  });

  it('holds empty-account copy while projects are pending', () => {
    const renderEmpty = (props: { isProjectsPending?: boolean; isError?: boolean }) => (
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={[]}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={true}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
              {...props}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>
    );

    const view = render(renderEmpty({ isProjectsPending: true }));
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('convo-list-empty')).not.toBeInTheDocument();

    view.rerender(renderEmpty({ isProjectsPending: false }));
    expect(screen.getByText('com_ui_no_chats')).toBeInTheDocument();
    view.rerender(renderEmpty({ isError: true }));
    expect(screen.getByText('com_ui_chats_load_error')).toBeInTheDocument();
  });

  it('rotates the collapsed Chats chevron inward in both LTR and RTL', () => {
    render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <RecoilRoot>
            <Conversations
              conversations={[]}
              moveToTop={jest.fn()}
              toggleNav={jest.fn()}
              containerRef={containerRef}
              loadMoreConversations={jest.fn()}
              isLoading={false}
              isSearchLoading={false}
              isChatsExpanded={false}
              setIsChatsExpanded={jest.fn()}
              scrollViewport={null}
              scrollContent={null}
            />
          </RecoilRoot>
        </DndProvider>
      </QueryClientProvider>,
    );

    const toggle = screen.getByRole('button', { name: 'com_ui_chats' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const chevron = toggle.querySelector('span[aria-hidden="true"]');
    expect(chevron).toHaveClass('-rotate-90', 'rtl:rotate-90');
  });
});
