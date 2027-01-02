import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import { resetChatFilterSessionAtom } from '~/components/Conversations/chatFilters';
import Chats from './Chats';

let mockHoldSearch = false;
let mockSearch = 'enabled';

jest.mock('~/hooks/Nav/useSidebarReadiness', () => ({
  useSearchEnabledStatus: () => mockSearch,
}));

jest.mock('~/components/ui', () => ({
  GridHeading: jest.requireActual('~/components/ui/VirtualGrid').GridHeading,
  VirtualGrid: jest.requireActual('~/components/ui/VirtualGrid').default,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key) => key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useDebounce: (value) => (mockHoldSearch ? '' : value),
  useProjectsAccess: () => ({ canCreate: false }),
}));

const mockConversations = jest.fn();
const fetchNextPage = jest.fn();
const refetchListing = jest.fn();

jest.mock('~/data-provider', () => ({
  useConversationsInfiniteQuery: (...args: unknown[]) => mockConversations(...args),
  useActiveJobs: () => ({ data: { activeJobIds: [] } }),
}));

jest.mock('~/components/Conversations/ChatFilterMenu', () => ({
  __esModule: true,
  default: () => <div data-testid="chat-filter" />,
}));

jest.mock('~/hooks/Conversations/useNewChat', () => ({
  __esModule: true,
  default: () => ({ startNewChat: jest.fn() }),
}));

jest.mock('~/components/Conversations/Convo', () => ({
  __esModule: true,
  default: ({ conversation }) => <div data-testid="convo">{conversation.title}</div>,
}));

jest.mock('~/utils', () => ({
  cn: (...args) => args.filter(Boolean).join(' '),
}));

const convo = (id: string, title: string): TConversation =>
  ({
    conversationId: id,
    title,
    updatedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  }) as TConversation;

const rows = [convo('1', 'Alpha'), convo('2', 'Beta')];

function listing(over: Record<string, unknown> = {}) {
  return {
    data: { pages: [{ conversations: rows, nextCursor: 'cursor-2' }] },
    isLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    isError: false,
    isPreviousData: false,
    hasNextPage: true,
    fetchNextPage,
    refetch: refetchListing,
    ...over,
  };
}

/** Each test gets its own store, so a tab chosen in one does not open the next. */
function page() {
  return (
    <MemoryRouter>
      <Chats />
    </MemoryRouter>
  );
}

function mount() {
  return render(page(), { wrapper: Provider });
}

/** The grid asks for the next page on its own once the last chats are in reach, which
 *  two short rows always are. */
const reachEnd = () => undefined;

describe('workspace chats page', () => {
  beforeEach(() => {
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function mockHeight(
      this: HTMLElement,
    ) {
      return this.hasAttribute('data-index') ? 88 : 0;
    });
    mockHoldSearch = false;
    mockSearch = 'enabled';
    fetchNextPage.mockClear();
    refetchListing.mockClear();
    mockConversations.mockClear();
    mockConversations.mockReturnValue(listing());
  });

  it.each(['com_ui_pinned', 'com_ui_shared'])('keeps %s only within the session', (name) => {
    const store = createStore();
    const open = () => render(<Provider store={store}>{page()}</Provider>);
    const tab = () => screen.getByRole('tab', { name });
    const first = open();
    fireEvent.click(tab());
    first.unmount();

    const next = open();
    expect(tab()).toHaveAttribute('aria-selected', 'true');
    next.unmount();

    store.set(resetChatFilterSessionAtom);
    open();
    expect(screen.getByRole('tab', { name: 'com_ui_all_proper' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('starts a chat from a button named New chat and omits New project', () => {
    mount();
    expect(screen.getByRole('button', { name: 'com_ui_new_chat' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();
  });

  it('offers no search where the server has none', () => {
    mockSearch = 'disabled';
    mount();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-filter')).toBeInTheDocument();
  });

  it('fetches the next page from the list and does not offer Load more', () => {
    mount();
    expect(screen.queryByRole('button', { name: 'com_ui_load_more' })).not.toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    reachEnd();
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(fetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });
  });

  it('does not page while a search is still settling', () => {
    mockHoldSearch = true;
    mount();
    fetchNextPage.mockClear();
    fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_search_chats' }), {
      target: { value: 'alpha' },
    });
    reachEnd();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('does not page the previous filter while its replacement is loading', () => {
    mockConversations.mockReturnValue(listing({ isPreviousData: true }));
    mount();
    reachEnd();
    expect(fetchNextPage).not.toHaveBeenCalled();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
  });

  it('refetches a failed first page and retries only the failed cursor page', () => {
    jest.useFakeTimers();
    mockConversations.mockReturnValue(
      listing({
        data: undefined,
        isError: true,
        hasNextPage: false,
        isLoading: false,
      }),
    );
    const view = mount();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetchListing).toHaveBeenCalledTimes(1);
    expect(fetchNextPage).not.toHaveBeenCalled();

    mockConversations.mockReturnValue(listing({ isFetchingNextPage: true, isFetching: true }));
    view.rerender(page());
    mockConversations.mockReturnValue(
      listing({ isFetchingNextPage: false, isFetching: false, isError: true }),
    );
    view.rerender(page());
    /* Retry holds for a moment, so the next one is asked for after it. */
    act(() => {
      jest.runOnlyPendingTimers();
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(refetchListing).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });

  it('waits for the answer before asking an emptied list again', () => {
    jest.useFakeTimers();
    const failed = {
      data: { pages: [{ conversations: [], nextCursor: null }] },
      hasNextPage: false,
      isError: true,
      error: { isAxiosError: true, response: { status: 500 } },
    };
    mockConversations.mockReturnValue(listing(failed));
    const view = mount();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    mockConversations.mockReturnValue(listing({ ...failed, isFetching: true }));
    view.rerender(page());
    for (let second = 0; second < 60; second++) {
      act(() => {
        jest.advanceTimersByTime(1000);
      });
    }

    expect(refetchListing).toHaveBeenCalledTimes(1);
    jest.useRealTimers();
  });

  it('narrows the one list to the chosen tab', () => {
    mount();
    const lastParams = () => mockConversations.mock.calls.at(-1)?.[0];
    expect(lastParams()).toMatchObject({ pinned: undefined, isArchived: undefined });

    fireEvent.click(screen.getByRole('tab', { name: 'com_ui_pinned' }));
    expect(lastParams()).toMatchObject({ pinned: true, isArchived: undefined });

    fireEvent.click(screen.getByRole('tab', { name: 'com_ui_shared' }));
    expect(lastParams()).toMatchObject({ pinned: undefined, sharedOnly: true });

    fireEvent.click(screen.getByRole('tab', { name: 'com_ui_archived' }));
    expect(lastParams()).toMatchObject({ isArchived: true, sharedOnly: undefined });
    expect(screen.getByRole('tab', { name: 'com_ui_archived' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});
