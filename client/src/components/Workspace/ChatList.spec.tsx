import { fireEvent, render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import ChatList from './ChatList';

let mockActiveJobIds: string[] = [];
let mockWaitingJobIds: string[] | undefined = undefined;

jest.mock('~/components/ui', () => ({
  GridHeading: jest.requireActual('~/components/ui/VirtualGrid').GridHeading,
  VirtualGrid: jest.requireActual('~/components/ui/VirtualGrid').default,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key) => key,
}));

jest.mock('~/data-provider', () => ({
  useActiveJobs: () => ({
    data: {
      activeJobIds: mockActiveJobIds,
      ...(mockWaitingJobIds !== undefined && { waitingJobIds: mockWaitingJobIds }),
    },
  }),
}));

jest.mock('~/components/Conversations/Convo', () => ({
  __esModule: true,
  default: ({ conversation, isGenerating, isWaiting, date }) => (
    <div
      data-testid="convo"
      data-generating={String(isGenerating === true)}
      data-waiting={String(isWaiting === true)}
    >
      {conversation.title}
      {date != null && <time dateTime={date.raw}>{date.label}</time>}
    </div>
  ),
}));

jest.mock('~/utils', () => ({
  cn: (...args) => args.filter(Boolean).join(' '),
}));

const convo = (id: string, title: string): TConversation =>
  ({
    conversationId: id,
    title,
    endpoint: 'openAI',
    model: 'gpt-test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }) as TConversation;

const many = Array.from({ length: 12 }, (_, index) => convo(`id-${index}`, `Chat ${index}`));

function props(over: Partial<React.ComponentProps<typeof ChatList>> = {}) {
  return {
    conversations: many,
    sort: { field: 'updatedAt', direction: 'desc' },
    isLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: true,
    isError: false,
    suspended: false,
    scrollKey: 'all',
    onLoadMore: jest.fn(),
    onRetry: jest.fn(),
    ...over,
  } as React.ComponentProps<typeof ChatList>;
}

function renderList(over: Partial<React.ComponentProps<typeof ChatList>> = {}) {
  const p = props(over);
  return { ...render(<ChatList {...p} />), props: p };
}

/** jsdom has no layout: the virtualizer falls back to its initial viewport, and every
 *  measured row is given the height it was estimated at. */
describe('workspace chat list', () => {
  let height: jest.SpyInstance;

  beforeEach(() => {
    mockActiveJobIds = [];
    mockWaitingJobIds = undefined;
    height = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function mockHeight(this: HTMLElement) {
        return this.hasAttribute('data-index') ? 88 : 0;
      });
  });

  afterEach(() => height.mockRestore());

  it('lists chats as one flat list with no date headings', () => {
    renderList();
    expect(screen.getByRole('list', { name: 'com_ui_chats' })).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('convo')).toHaveLength(12);
  });

  it('numbers each chat within the whole list', () => {
    const { rerender } = renderList({
      conversations: [convo('a', 'Alpha'), convo('b', 'Beta')],
      hasNextPage: false,
    });
    const chats = screen
      .getAllByRole('listitem')
      .filter((item) => item.hasAttribute('aria-posinset'));
    expect(chats).toHaveLength(2);
    expect(chats[1]).toHaveAttribute('aria-posinset', '2');
    expect(chats[1]).toHaveAttribute('aria-setsize', '2');

    rerender(
      <ChatList
        {...props({ conversations: [convo('a', 'Alpha'), convo('b', 'Beta')], hasNextPage: true })}
      />,
    );
    const paged = screen
      .getAllByRole('listitem')
      .filter((item) => item.hasAttribute('aria-posinset'));
    expect(paged[1]).toHaveAttribute('aria-posinset', '2');
    expect(paged[1]).toHaveAttribute('aria-setsize', '-1');
  });

  it('lists a chat once when a later page returns it again', () => {
    renderList({ conversations: [convo('a', 'Alpha'), convo('b', 'Beta'), convo('a', 'Alpha')] });
    expect(screen.getAllByTestId('convo').map((row) => row.textContent)).toEqual([
      expect.stringContaining('Alpha'),
      expect.stringContaining('Beta'),
    ]);
  });

  it('dates archived rows by when they were archived when sorted that way', () => {
    const archivedAt = new Date().toISOString();
    const archived = {
      ...convo('a', 'Archived'),
      updatedAt: '2025-01-02T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
      archivedAt,
    } as TConversation;
    const legacy = { ...convo('b', 'Legacy'), createdAt: '2025-01-01T00:00:00.000Z' };
    const { container } = renderList({
      conversations: [archived, legacy],
      sort: { field: 'archivedAt', direction: 'desc' },
    });
    const times = [...container.querySelectorAll('time')].map((time) =>
      time.getAttribute('datetime'),
    );
    expect(times).toEqual([archivedAt, '2025-01-01T00:00:00.000Z']);
  });

  it('marks a running chat and a waiting chat separately', () => {
    mockActiveJobIds = ['id-1', 'id-2'];
    mockWaitingJobIds = ['id-2'];
    renderList({
      conversations: [convo('id-0', 'Idle'), convo('id-1', 'Running'), convo('id-2', 'Waiting')],
    });
    const rows = screen.getAllByTestId('convo');
    expect(rows[0]).toHaveAttribute('data-generating', 'false');
    expect(rows[0]).toHaveAttribute('data-waiting', 'false');
    expect(rows[1]).toHaveAttribute('data-generating', 'true');
    expect(rows[1]).toHaveAttribute('data-waiting', 'false');
    expect(rows[2]).toHaveAttribute('data-generating', 'true');
    expect(rows[2]).toHaveAttribute('data-waiting', 'true');
  });

  it('fetches the next page when the end of the loaded chats is in reach', () => {
    const { props: p } = renderList({ conversations: many.slice(0, 3) });
    expect(p.onLoadMore).toHaveBeenCalled();
  });

  it('does not fetch while loading, suspended, failed or at the last page', () => {
    for (const over of [
      { isFetchingNextPage: true },
      { suspended: true },
      { isError: true },
      { hasNextPage: false },
    ]) {
      const { props: p, unmount } = renderList({ conversations: many.slice(0, 3), ...over });
      expect(p.onLoadMore).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('asks again when a page held no chats, and not while suspended or failed', () => {
    const waiting = renderList({ conversations: [] });
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
    expect(waiting.props.onLoadMore).toHaveBeenCalled();
    waiting.unmount();
    for (const over of [{ suspended: true }, { isError: true }, { isLoading: true }]) {
      const { props: p, unmount } = renderList({ conversations: [], ...over });
      expect(p.onLoadMore).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('offers Retry when the first page failed, and below the chats after a later one', () => {
    const first = renderList({ conversations: [], isError: true, hasNextPage: false });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(first.props.onRetry).toHaveBeenCalledTimes(1);
    first.unmount();

    const later = renderList({ isError: true });
    expect(screen.getAllByTestId('convo')).toHaveLength(12);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(later.props.onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows an empty list without a fetch, in the words of its tab', () => {
    const { props: p, unmount } = renderList({ conversations: [], hasNextPage: false });
    expect(screen.getByText('com_ui_no_chats')).toBeInTheDocument();
    expect(p.onLoadMore).not.toHaveBeenCalled();
    unmount();

    renderList({ conversations: [], hasNextPage: false, tab: 'pinned' });
    expect(screen.getByText('com_ui_no_pinned_chats')).toBeInTheDocument();
  });

  it('says nothing matched a search', () => {
    renderList({ conversations: [], hasNextPage: false, query: 'zzz' });
    expect(screen.getByText('com_ui_no_chats_match')).toBeInTheDocument();
  });

  it('returns to the top when the listing changes and restores that place on return', () => {
    const view = renderList({ scrollKey: 'restore-a' });
    const scroller = () => screen.getByRole('list', { name: 'com_ui_chats' }).parentElement;
    const node = scroller() as HTMLElement;
    node.scrollTop = 120;
    fireEvent.scroll(node);
    view.unmount();

    const again = renderList({ scrollKey: 'restore-a' });
    expect((scroller() as HTMLElement).scrollTop).toBe(120);
    again.unmount();

    renderList({ scrollKey: 'restore-b' });
    expect((scroller() as HTMLElement).scrollTop).toBe(0);
  });

  /** The virtualizer scrolls the container to the offset it holds as it attaches. A browser does
   *  that, and jsdom has no `scrollTo`, so the test gives it one that moves the container. The
   *  grid also finds its container by the `overflow-y` it computes, which jsdom only knows from a
   *  stylesheet. */
  it('keeps the restored place when the grid attaches to the list', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      writable: true,
      value(this: HTMLElement, options: ScrollToOptions) {
        this.scrollTop = options.top ?? 0;
      },
    });
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = '.overflow-y-auto { overflow-y: auto; }';
    try {
      const view = renderList({ scrollKey: 'attach-a' });
      const scroller = () =>
        screen.getByRole('list', { name: 'com_ui_chats' }).parentElement as HTMLElement;
      scroller().scrollTop = 120;
      fireEvent.scroll(scroller());
      view.unmount();

      renderList({ scrollKey: 'attach-a' });
      expect(scroller().scrollTop).toBe(120);
    } finally {
      style.remove();
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    }
  });
});
