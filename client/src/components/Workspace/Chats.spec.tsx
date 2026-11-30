import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import Chats from './Chats';

let mockHoldSearch = false;

jest.mock('~/components/ui', () => ({
  GridHeading: jest.requireActual('~/components/ui/VirtualGrid').GridHeading,
  VirtualGrid: jest.requireActual('~/components/ui/VirtualGrid').default,
  NoMatches: ({ message }) => <p>{message}</p>,
}));

jest.mock('~/components/Agents/ErrorDisplay', () => ({
  __esModule: true,
  default: ({ onRetry }) => <button type="button" aria-label="com_ui_retry" onClick={onRetry} />,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key) => key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useDebounce: (value) => (mockHoldSearch ? '' : value),
}));

const mockConversations = jest.fn();
const mockPins = jest.fn();
const fetchNextPage = jest.fn();
const refetchListing = jest.fn();
const refetchPins = jest.fn();

jest.mock('~/data-provider', () => ({
  useConversationsInfiniteQuery: (...args: unknown[]) => mockConversations(...args),
  usePinnedConversationsQuery: (...args: unknown[]) => mockPins(...args),
  useTitleGeneration: () => undefined,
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
  groupConversations: jest.requireActual('~/utils/convos').groupConversations,
  cn: (...args) => args.filter(Boolean).join(' '),
}));

const convo = (id: string, title: string): TConversation =>
  ({
    conversationId: id,
    title,
    updatedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  }) as TConversation;

const rows = [convo('1', 'Alpha'), convo('2', 'Pinned chat')];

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

function mount() {
  return render(
    <MemoryRouter>
      <Chats />
    </MemoryRouter>,
  );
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
    fetchNextPage.mockClear();
    refetchListing.mockClear();
    refetchPins.mockClear();
    mockConversations.mockReturnValue(listing());
    mockPins.mockReturnValue({
      data: { conversations: rows },
      isLoading: false,
      isError: false,
      refetch: refetchPins,
    });
  });

  it('starts a chat from an icon button named New chat', () => {
    mount();
    expect(screen.getByRole('button', { name: 'com_ui_new_chat' })).toBeInTheDocument();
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
    fireEvent.change(screen.getByRole('textbox', { name: 'com_nav_search_placeholder' }), {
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

  it('keeps the pinned view whole, with no further page', () => {
    mount();
    fetchNextPage.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_pinned' }));
    expect(mockConversations).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ enabled: false }),
    );
    expect(mockPins).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    reachEnd();
    expect(fetchNextPage).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'com_nav_search_placeholder' }), {
      target: { value: 'pinned' },
    });
    expect(screen.getByText('Pinned chat')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
  });

  it('refetches a failed first page and retries only the failed cursor page', () => {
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
    view.rerender(
      <MemoryRouter>
        <Chats />
      </MemoryRouter>,
    );
    mockConversations.mockReturnValue(
      listing({ isFetchingNextPage: false, isFetching: false, isError: true }),
    );
    view.rerender(
      <MemoryRouter>
        <Chats />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(refetchListing).toHaveBeenCalledTimes(1);
  });

  it('shows a pinned chat the server matched on its messages when searching All', () => {
    const match = { ...convo('3', 'Quarterly notes'), pinned: true } as TConversation;
    mockConversations.mockReturnValue(
      listing({
        data: { pages: [{ conversations: [match], nextCursor: null }] },
        hasNextPage: false,
      }),
    );
    mockPins.mockReturnValue({
      data: { conversations: [match] },
      isLoading: false,
      isError: false,
      refetch: refetchPins,
    });
    mount();
    fireEvent.change(screen.getByRole('textbox', { name: 'com_nav_search_placeholder' }), {
      target: { value: 'budget' },
    });
    expect(screen.getByText('Quarterly notes')).toBeInTheDocument();
  });

  it('keeps pinned chats in the list while the pins request has failed, and Retry asks for them again', () => {
    mockConversations.mockReturnValue(listing({ hasNextPage: false }));
    mockPins.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: refetchPins,
    });
    mount();
    expect(screen.getByText('Pinned chat')).toBeInTheDocument();
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetchPins).toHaveBeenCalledTimes(1);
    expect(refetchListing).not.toHaveBeenCalled();
  });
});
