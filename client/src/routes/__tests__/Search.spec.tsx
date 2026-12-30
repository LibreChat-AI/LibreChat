import React from 'react';
import { useRecoilValue } from 'recoil';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { useMessagesInfiniteQuery } from '~/data-provider';
import Search from '../Search';

/* react-virtualized measures nothing in jsdom; render every row flatly so the
   list contents are exercised. */
jest.mock('react-virtualized', () => ({
  __esModule: true,
  CellMeasurerCache: class {
    getHeight() {
      return 100;
    }

    clearAll() {}
  },
  CellMeasurer: ({
    children,
  }: {
    children: (a: { registerChild: () => void }) => React.ReactNode;
  }) => children({ registerChild: () => {} }),
  List: ({
    rowCount,
    rowRenderer,
    onRowsRendered,
    className,
  }: {
    rowCount: number;
    rowRenderer: (p: {
      index: number;
      key: string;
      parent: unknown;
      style: object;
    }) => React.ReactNode;
    onRowsRendered?: (p: { startIndex: number; stopIndex: number }) => void;
    className?: string;
  }) => {
    // expose the near-bottom trigger for the pagination test
    (globalThis as Record<string, unknown>).__triggerRowsRendered = () =>
      onRowsRendered?.({ startIndex: 0, stopIndex: rowCount - 1 });
    return (
      <div data-testid="virtual-list" className={className}>
        {Array.from({ length: rowCount }, (_, i) =>
          rowRenderer({ index: i, key: String(i), parent: {}, style: {} }),
        )}
      </div>
    );
  },
}));

jest.mock('recoil', () => ({ useRecoilValue: jest.fn() }));
jest.mock('~/data-provider', () => ({ useMessagesInfiniteQuery: jest.fn() }));
jest.mock('~/Providers', () => ({ useFileMapContext: () => ({}) }));
jest.mock('@librechat/client', () => ({
  Spinner: () => <div data-testid="spinner" />,
  /* The shared panel empty state, with the glyph dropped: what this route's tests
     read is the line it carries. */
  EmptyState: ({ title, description }: { title?: string; description?: string }) => (
    <div>
      {title != null && <p>{title}</p>}
      {description != null && <p>{description}</p>}
    </div>
  ),
  RetryableError:
    jest.requireActual<typeof import('@librechat/client')>('@librechat/client').RetryableError,
  useToastContext: () => ({ showToast: jest.fn() }),
  useRemScale: () => 1,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ isAuthenticated: true }),
  usePageTitle: jest.fn(),
  useElementSize: () => ({ ref: () => {}, width: 800, height: 600 }),
}));
const mockDrawer = jest.fn(() => false);
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({
  __esModule: true,
  default: () => mockDrawer(),
}));
jest.mock('~/components/Nav/SearchBar', () => ({
  __esModule: true,
  default: () => <input aria-label="search-field" />,
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  default: () => <button type="button" aria-label="open-sidebar" />,
}));
jest.mock('~/store', () => ({ __esModule: true, default: { search: 'search-atom' } }));
/** The row hosts import the whole message renderer; `SearchMessage` is stubbed below. */
jest.mock('~/components/Chat/Messages/hosts', () => ({}));
jest.mock('~/components/Chat/Messages/SearchMessage', () => ({
  __esModule: true,
  default: ({ message }: { message: { text: string } }) => (
    <div className="search-row">{message.text}</div>
  ),
}));
jest.mock('~/utils', () => ({ cn: (...a: unknown[]) => a.filter(Boolean).join(' ') }));
jest.mock('jotai', () => ({
  ...jest.requireActual<typeof import('jotai')>('jotai'),
  useAtomValue: () => 'text-base',
}));
jest.mock('~/store/fontSize', () => ({ fontSizeAtom: {} }));

const mockUseRecoilValue = useRecoilValue as jest.Mock;
const mockUseQuery = useMessagesInfiniteQuery as jest.Mock;

const searchState = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  query: 'zephyrine',
  debouncedQuery: 'zephyrine',
  isSearching: false,
  isTyping: false,
  ...over,
});

const queryResult = (over: Record<string, unknown> = {}) => ({
  data: { pages: [{ messages: [{ messageId: 'm1', text: 'row one' }], nextCursor: null }] },
  isLoading: false,
  isError: false,
  fetchNextPage: jest.fn(),
  isFetchingNextPage: false,
  hasNextPage: false,
  isPreviousData: false,
  ...over,
});

describe('Search route', () => {
  beforeEach(() => jest.clearAllMocks());

  it('says a failed search failed and holds Retry while it runs again', async () => {
    let settle = () => {};
    const refetch = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    mockUseRecoilValue.mockReturnValue(searchState());
    /** An empty page loaded earlier keeps the query in error while it refetches. */
    mockUseQuery.mockReturnValue(
      queryResult({ data: { pages: [{ messages: [] }] }, isError: true, refetch }),
    );
    render(<Search />);

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_search_error');
    expect(screen.queryByText('com_ui_nothing_found')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    const busy = screen.getByRole('button', { name: /com_agents_error_retrying/ });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(busy);
    expect(refetch).toHaveBeenCalledTimes(1);

    await act(async () => settle());
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('keeps the earlier results when the next search fails', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult());
    const { rerender } = render(<Search />);

    mockUseRecoilValue.mockReturnValue(searchState({ debouncedQuery: 'zephyrine two' }));
    mockUseQuery.mockReturnValue(queryResult({ data: undefined, isError: true }));
    rerender(<Search />);

    expect(screen.getByText('row one')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_search_error')).not.toBeInTheDocument();
  });

  it('carries its own field and the sidebar button on a phone, where the sidebar is closed', () => {
    mockUseRecoilValue.mockReturnValue(searchState({ query: '', debouncedQuery: '' }));
    mockUseQuery.mockReturnValue(queryResult({ data: undefined }));
    const { rerender } = render(<Search />);
    expect(screen.queryByLabelText('search-field')).not.toBeInTheDocument();

    mockDrawer.mockReturnValue(true);
    rerender(<Search />);
    expect(screen.getByLabelText('search-field')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'open-sidebar' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_search_a_message')).toBeInTheDocument();
    mockDrawer.mockReturnValue(false);
  });

  it('does not ask for a query when the server has message search off', () => {
    mockUseRecoilValue.mockReturnValue(
      searchState({ query: '', debouncedQuery: '', enabled: false }),
    );
    mockUseQuery.mockReturnValue(queryResult({ data: undefined }));
    render(<Search />);
    expect(screen.getByText('com_ui_search_off')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_search_a_message')).not.toBeInTheDocument();
  });

  it('renders result rows when data is present', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult());
    const { container } = render(<Search />);
    expect(screen.getByText('row one')).toBeInTheDocument();
    expect(screen.queryByTestId('spinner')).not.toBeInTheDocument();
    expect(screen.getByTestId('virtual-list')).toHaveClass(
      'focus-visible:ring-2',
      'focus-visible:ring-focus-control',
    );
    expect(container.firstElementChild).toHaveClass('bg-surface-canvas');
    expect(container.querySelector('.bg-gradient-to-t')).toHaveClass('from-surface-canvas');
  });

  it('keeps results mounted while typing (does NOT flash the full spinner)', () => {
    mockUseRecoilValue.mockReturnValue(searchState({ isTyping: true }));
    mockUseQuery.mockReturnValue(queryResult());
    render(<Search />);
    // The whole list must stay — this is the core regression fix.
    expect(screen.getByText('row one')).toBeInTheDocument();
  });

  it('shows the full spinner only on initial load with no results', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult({ isLoading: true, data: undefined }));
    render(<Search />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    expect(screen.queryByText('row one')).not.toBeInTheDocument();
  });

  it('shows nothing-found when the query returned no results', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(
      queryResult({ data: { pages: [{ messages: [], nextCursor: null }] } }),
    );
    render(<Search />);
    expect(screen.getAllByText('com_ui_nothing_found').length).toBeGreaterThan(0);
  });

  it('shows the spinner (not a false nothing-found) when stale empty data is held during a refetch', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(
      queryResult({
        data: { pages: [{ messages: [], nextCursor: null }] },
        isPreviousData: true,
      }),
    );
    render(<Search />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_nothing_found')).not.toBeInTheDocument();
  });

  /** Standing on the results route with nothing searched for: a blank page reads as
   *  a failure, so the route says what it is waiting for. */
  it('invites a query when there is none and the user is idle', () => {
    mockUseRecoilValue.mockReturnValue(searchState({ query: '', debouncedQuery: '' }));
    mockUseQuery.mockReturnValue(queryResult({ data: undefined }));
    render(<Search />);
    expect(screen.getByText('com_ui_search_a_message')).toBeInTheDocument();
    expect(screen.queryByTestId('spinner')).not.toBeInTheDocument();
  });

  it('shows the spinner during the initial debounce (query typed, not yet debounced)', () => {
    mockUseRecoilValue.mockReturnValue(
      searchState({ query: 'zephyrine', debouncedQuery: '', isTyping: true }),
    );
    mockUseQuery.mockReturnValue(queryResult({ data: undefined }));
    render(<Search />);
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  it('states the result count above the list, once', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult());
    render(<Search />);

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_result_found');
    /** The visible line IS the live region: a second, off-screen copy would have a
     *  screen reader announce the count twice. */
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks the count as partial while more pages remain', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult({ hasNextPage: true }));
    render(<Search />);

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_results_found_more');
  });

  it('announces empty results through a live region', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(
      queryResult({ data: { pages: [{ messages: [], nextCursor: null }] } }),
    );
    render(<Search />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_nothing_found');
  });

  it('fetches the next page when scrolled near the bottom', () => {
    const fetchNextPage = jest.fn();
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult({ hasNextPage: true, fetchNextPage }));
    render(<Search />);
    (globalThis as unknown as Record<string, () => void>).__triggerRowsRendered();
    expect(fetchNextPage).toHaveBeenCalled();
  });

  it('does NOT paginate the outgoing query while the user is still typing', () => {
    const fetchNextPage = jest.fn();
    mockUseRecoilValue.mockReturnValue(searchState({ isTyping: true }));
    mockUseQuery.mockReturnValue(queryResult({ hasNextPage: true, fetchNextPage }));
    render(<Search />);
    (globalThis as unknown as Record<string, () => void>).__triggerRowsRendered();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('does NOT paginate while previous-query results are still mounted (refetch in flight)', () => {
    const fetchNextPage = jest.fn();
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(
      queryResult({ hasNextPage: true, isPreviousData: true, fetchNextPage }),
    );
    render(<Search />);
    (globalThis as unknown as Record<string, () => void>).__triggerRowsRendered();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('renders a trailing spacer row so the last result clears the bottom overlay', () => {
    mockUseRecoilValue.mockReturnValue(searchState());
    mockUseQuery.mockReturnValue(queryResult());
    render(<Search />);
    expect(screen.getByText('row one')).toBeInTheDocument();
    expect(screen.getByTestId('search-footer')).toBeInTheDocument();
  });
});
