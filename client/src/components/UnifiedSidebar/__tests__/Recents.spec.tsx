import { DndProvider } from 'react-dnd';
import { createStore, Provider } from 'jotai';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConversationListParams, TConversation } from 'librechat-data-provider';
import { chatTabAtom, chatFilterTagsAtom } from '~/components/Conversations/chatFilters';
import { render, screen, waitFor, within, fireEvent } from 'test/layout-test-utils';
import { AuthContext } from '~/hooks/AuthContext';
import Recents from '../Recents';

const mockList = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listConversations: (...args: unknown[]) => mockList(...args),
      getActiveJobs: async () => ({ activeJobIds: [] }),
    },
  };
});

/** The real section with its rows, menus and queries; only the server's answers are made up. */
const day = 86_400_000;
const chat = (index: number, over: Partial<TConversation> = {}) =>
  ({
    conversationId: `chat-${index}`,
    title: `Chat ${index}`,
    endpoint: 'openAI',
    createdAt: new Date(Date.now() - index * day).toISOString(),
    updatedAt: new Date(Date.now() - index * day).toISOString(),
    ...over,
  }) as TConversation;
const chats = (count: number) => Array.from({ length: count }, (_, index) => chat(index + 1));

/** What the server answers for the list; the pinned chats are a request of their own. */
function answer(
  list: (params: ConversationListParams) => TConversation[],
  pinned: TConversation[] = [],
) {
  mockList.mockReset().mockImplementation(async (params: ConversationListParams = {}) => ({
    conversations: params.pinned ? pinned : list(params),
    nextCursor: null,
  }));
}

function mount(store = createStore()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <AuthContext.Provider value={{ isAuthenticated: true } as never}>
          <DndProvider backend={HTML5Backend}>
            <Recents />
          </DndProvider>
        </AuthContext.Provider>
      </Provider>
    </QueryClientProvider>,
  );
  return store;
}

const recents = () => screen.getByRole('region', { name: 'Recents' });
const titles = () =>
  within(recents())
    .queryAllByTestId('convo-item')
    .map((row) => row.textContent);

describe('Recents', () => {
  beforeEach(() => localStorage.clear());

  it('lists the latest twelve and leads to all chats', async () => {
    answer(() => chats(14));
    const store = createStore();
    store.set(chatTabAtom, 'pinned');
    mount(store);

    const all = await screen.findByRole('link', { name: 'View all' });
    expect(titles()).toHaveLength(12);
    expect(titles()[0]).toContain('Chat 1');

    /** A new tab leaves this page as it is. */
    fireEvent.click(all, { ctrlKey: true });
    expect(store.get(chatTabAtom)).toBe('pinned');

    /** The page opens on the chats listed here, not on the tab it was left on. */
    fireEvent.click(all);
    expect(window.location.pathname).toBe('/workspace/conversations');
    expect(store.get(chatTabAtom)).toBe('all');
  });

  it('lists a pinned chat once, above the others', async () => {
    const pinned = chat(2, { pinned: true });
    answer(() => [chat(1), pinned, chat(3)], [pinned]);
    mount();

    await waitFor(() => expect(titles()).toHaveLength(2));
    expect(titles().join()).not.toContain('Chat 2');
    expect(screen.getAllByText('Chat 2')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'View all' })).not.toBeInTheDocument();
  });

  it('keeps its heading, and so the way to clear the filter, when a filter hides every chat', async () => {
    answer(({ tags }) => (tags?.length ? [] : chats(3)));
    const store = createStore();
    store.set(chatFilterTagsAtom, ['Work']);
    mount(store);

    expect(await screen.findByText('No chats match your filters')).toBeInTheDocument();
    expect(screen.getByTestId('recents-filter-menu')).toBeInTheDocument();
  });

  it('shows nothing for an account without chats', async () => {
    answer(() => []);
    mount();

    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Recents' })).not.toBeInTheDocument(),
    );
  });

  it('has no heading over nothing when every chat is pinned', async () => {
    const pinned = [chat(1, { pinned: true }), chat(2, { pinned: true })];
    answer(() => pinned, pinned);
    mount();

    expect(await screen.findByText('Chat 1')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Recents' })).not.toBeInTheDocument(),
    );
  });

  it('still leads to older chats when only pinned ones were loaded', async () => {
    const pinned = [chat(1, { pinned: true }), chat(2, { pinned: true })];
    mockList.mockReset().mockImplementation(async (params: ConversationListParams = {}) => ({
      conversations: pinned,
      nextCursor: params.pinned ? null : 'more',
    }));
    mount();

    expect(await screen.findByRole('link', { name: 'View all' })).toBeInTheDocument();
    expect(titles()).toHaveLength(0);
  });

  it('asks a filter to the end before it says that no chat matches', async () => {
    const last = 8;
    mockList.mockReset().mockImplementation(async (params: ConversationListParams = {}) => {
      const page = Number(params.cursor ?? 1);
      const pinned = chat(page, { pinned: true });
      if (params.pinned) {
        return { conversations: [], nextCursor: null };
      }
      return page < last
        ? { conversations: [pinned], nextCursor: String(page + 1) }
        : { conversations: [chat(page)], nextCursor: null };
    });
    const store = createStore();
    store.set(chatFilterTagsAtom, ['Work']);
    mount(store);

    await waitFor(() => expect(titles()).toHaveLength(1));
    expect(titles()[0]).toContain(`Chat ${last}`);
    expect(screen.queryByText('No chats match your filters')).not.toBeInTheDocument();
  });

  it('offers a retry after a failed load, which then lists the chats', async () => {
    let isDown = true;
    answer(() => {
      if (isDown) {
        throw new Error('down');
      }
      return chats(2);
    });
    mount();

    const retry = await screen.findByRole('button', { name: 'Retry' });
    isDown = false;
    fireEvent.click(retry);
    await waitFor(() => expect(titles()).toHaveLength(2));
  });

  it('says so when only the pinned chats failed to load, and a retry brings them', async () => {
    let isDown = true;
    mockList.mockReset().mockImplementation(async (params: ConversationListParams = {}) => {
      if (params.pinned && isDown) {
        throw new Error('down');
      }
      return {
        conversations: params.pinned ? [chat(40, { pinned: true })] : chats(2),
        nextCursor: null,
      };
    });
    mount();

    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(titles()).toHaveLength(2);
    isDown = false;
    fireEvent.click(retry);
    expect(await screen.findByText('Chat 40')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument(),
    );
  });
});
