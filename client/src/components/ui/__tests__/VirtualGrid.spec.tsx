import { Component, Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import VirtualGrid, { GridHeading } from '../VirtualGrid';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const items = (count: number) =>
  Array.from({ length: count }, (_, index) => <p key={index}>{`item ${index}`}</p>);

const focusable = (count: number) =>
  Array.from({ length: count }, (_, index) => <p key={index} tabIndex={0}>{`item ${index}`}</p>);

type Watcher = { callback: ResizeObserverCallback; targets: Set<Element> };

/** Remembers what is observed, so a test can deliver the size changes jsdom never reports. */
class FakeResizeObserver {
  static watchers: Watcher[] = [];
  private readonly watcher: Watcher;

  constructor(callback: ResizeObserverCallback) {
    this.watcher = { callback, targets: new Set() };
    FakeResizeObserver.watchers.push(this.watcher);
  }

  observe(target: Element) {
    this.watcher.targets.add(target);
  }

  unobserve(target: Element) {
    this.watcher.targets.delete(target);
  }

  disconnect() {
    this.watcher.targets.clear();
  }
}

class Boundary extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** jsdom has no layout: the virtualizer falls back to its initial viewport of 900px, and
 *  every measured row is given the 80px it was estimated at. */
describe('VirtualGrid', () => {
  let height: jest.SpyInstance;

  beforeEach(() => {
    height = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function mockHeight(this: HTMLElement) {
        return this.hasAttribute('data-index') ? 80 : 0;
      });
  });

  afterEach(() => height.mockRestore());

  it('renders only a window of a long list and keeps the full size in aria-setsize', () => {
    render(
      <VirtualGrid label="things" estimateSize={80}>
        {items(500)}
      </VirtualGrid>,
    );
    const rendered = screen.getAllByRole('listitem');
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(40);
    expect(screen.getByRole('list', { name: 'things' })).toBeInTheDocument();
    expect(rendered[0]).toHaveAttribute('aria-posinset', '1');
    expect(rendered[0]).toHaveAttribute('aria-setsize', '500');
    expect(screen.getByText('item 0')).toBeInTheDocument();
    expect(screen.queryByText('item 499')).not.toBeInTheDocument();
  });

  it('gives a heading its own row and numbers only the items', () => {
    render(
      <VirtualGrid label="things" tiles={false}>
        {[
          <GridHeading key="h1">
            <h2>{'Today'}</h2>
          </GridHeading>,
          <p key="a">{'first'}</p>,
          <GridHeading key="h2">
            <h2>{'Older'}</h2>
          </GridHeading>,
          <p key="b">{'second'}</p>,
        ]}
      </VirtualGrid>,
    );
    expect(screen.getAllByRole('heading')).toHaveLength(2);
    const numbered = screen
      .getAllByRole('listitem')
      .filter((el) => el.hasAttribute('aria-posinset'));
    expect(numbered.map((el) => el.getAttribute('aria-posinset'))).toEqual(['1', '2']);
    expect(numbered[0]).toHaveAttribute('aria-setsize', '2');
  });

  it('renders a short list completely', () => {
    render(<VirtualGrid label="things">{items(3)}</VirtualGrid>);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  /** A list reload adds or removes entries above the one a dialog was opened from. */
  it('keeps what a one-column item holds when entries are added or removed above it', () => {
    const list = (ids: string[]) => (
      <VirtualGrid label="things">
        {ids.map((id) => (
          <input key={id} aria-label={id} />
        ))}
      </VirtualGrid>
    );
    const { rerender } = render(list(['a', 'b']));
    fireEvent.change(screen.getByLabelText('b'), { target: { value: 'typed' } });

    rerender(list(['new', 'a', 'b']));
    expect(screen.getByLabelText('b')).toHaveValue('typed');

    rerender(list(['b']));
    expect(screen.getByLabelText('b')).toHaveValue('typed');
  });

  it('requests the next page when the end of the loaded rows is in reach', () => {
    const onLoadMore = jest.fn();
    render(
      <VirtualGrid label="things" hasMore onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(onLoadMore).toHaveBeenCalled();
    expect(screen.getAllByRole('listitem')[0]).toHaveAttribute('aria-setsize', '-1');
  });

  it('does not request a page while loading, after a failure, or with nothing more', () => {
    const onLoadMore = jest.fn();
    const { rerender } = render(
      <VirtualGrid label="things" hasMore loading onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(screen.getByRole('status')).toBeInTheDocument();
    rerender(
      <VirtualGrid label="things" hasMore disabled onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    rerender(
      <VirtualGrid label="things" onLoadMore={onLoadMore}>
        {items(5)}
      </VirtualGrid>,
    );
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('does not request a page while the end of a long list is far away', () => {
    const onLoadMore = jest.fn();
    render(
      <VirtualGrid label="things" hasMore onLoadMore={onLoadMore}>
        {items(500)}
      </VirtualGrid>,
    );
    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it('requests the next page before rows that the pages do not continue', () => {
    const onLoadMore = jest.fn();
    const grid = (tailRows: number) => (
      <VirtualGrid label="things" hasMore tailRows={tailRows} onLoadMore={onLoadMore}>
        {items(500)}
      </VirtualGrid>
    );
    const { rerender } = render(grid(400));
    expect(onLoadMore).not.toHaveBeenCalled();
    rerender(grid(495));
    expect(onLoadMore).toHaveBeenCalled();
  });

  describe('inside a scrolling container', () => {
    let original: typeof ResizeObserver;

    beforeEach(() => {
      original = window.ResizeObserver;
      FakeResizeObserver.watchers = [];
      window.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      height.mockImplementation(function mockHeight(this: HTMLElement) {
        if (this.hasAttribute('data-index')) {
          return 80;
        }
        return this.hasAttribute('data-scroller') ? 600 : 0;
      });
      jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function mockWidth(
        this: HTMLElement,
      ) {
        return this.hasAttribute('data-scroller') ? 800 : 0;
      });
    });

    afterEach(() => {
      window.ResizeObserver = original;
    });

    /** `measure` runs after every commit. Writing a state it already held still queued a render
     *  while an earlier update was pending, and that render's commit ran `measure` again, so a
     *  scroll that landed on a pending update committed until React gave up with "Maximum update
     *  depth exceeded". The pending update here is the one a size change from a ResizeObserver
     *  callback leaves; the scroll then renders the list synchronously, before it is applied. */
    it('stops committing when a scroll renders the list over a pending update', async () => {
      const failures: Error[] = [];
      let commits = 0;
      const { container } = render(
        <Boundary onError={(error) => failures.push(error)}>
          <Profiler
            id="grid"
            onRender={() => {
              commits += 1;
            }}
          >
            <div data-scroller="" style={{ overflowY: 'auto' }}>
              <VirtualGrid label="things" estimateSize={80}>
                {items(400)}
              </VirtualGrid>
            </div>
          </Profiler>
        </Boundary>,
      );
      const scroller = container.querySelector<HTMLElement>('[data-scroller]') as HTMLElement;
      let top = 0;
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = value;
        },
      });
      const row = container.querySelector<HTMLElement>('[data-row]') as HTMLElement;
      const rows = FakeResizeObserver.watchers.find((watcher) => watcher.targets.has(row));
      expect(rows).toBeDefined();

      const settled = commits;
      const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      env.IS_REACT_ACT_ENVIRONMENT = false;
      try {
        rows?.callback(
          [
            { target: row, borderBoxSize: [{ blockSize: 100, inlineSize: 800 }] },
          ] as unknown as ResizeObserverEntry[],
          {} as ResizeObserver,
        );
        top = 6000;
        scroller.dispatchEvent(new Event('scroll'));
      } finally {
        env.IS_REACT_ACT_ENVIRONMENT = true;
      }

      expect(failures).toEqual([]);
      expect(commits - settled).toBeLessThan(10);

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
    });

    /** Mounts `ui` in a scroller the test moves, and renders the window each offset puts on
     *  screen, as the browser's scroll event would. The list sits at the top of the scrolled
     *  content, so its rect moves up as the scroller moves down, which is what keeps the grid's
     *  measured scroll margin at 0. */
    function scrollable(ui: ReactNode) {
      let top = 0;
      jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function mockRect(this: HTMLElement) {
          const y = this.getAttribute('role') === 'list' ? -top : 0;
          return { top: y, bottom: y, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
        });
      const frame = (content: ReactNode) => (
        <div data-scroller="" style={{ overflowY: 'auto' }}>
          {content}
        </div>
      );
      const view = render(frame(ui));
      const scroller = view.container.querySelector<HTMLElement>('[data-scroller]') as HTMLElement;
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = value;
        },
      });
      return {
        update: (content: ReactNode) => view.rerender(frame(content)),
        scrollTo: (value: number) =>
          act(() => {
            top = value;
            scroller.dispatchEvent(new Event('scroll'));
          }),
        mounted: () =>
          Array.from(view.container.querySelectorAll<HTMLElement>('[data-row]'), (row) =>
            Number(row.dataset.row),
          ),
      };
    }

    it('mounts no row from the top of a long list while nothing has focus or is dragged', () => {
      const { scrollTo, mounted } = scrollable(
        <VirtualGrid label="things" estimateSize={80}>
          {items(400)}
        </VirtualGrid>,
      );
      expect(mounted()).toContain(0);

      scrollTo(6000);
      expect(mounted()).toContain(75);
      expect(mounted()).not.toContain(0);
    });

    it('keeps the focused row and its neighbours through a scroll and lets them go on blur', () => {
      const { scrollTo, mounted } = scrollable(
        <VirtualGrid label="things" estimateSize={80}>
          {focusable(400)}
        </VirtualGrid>,
      );
      scrollTo(6000);
      act(() => screen.getByText('item 75').focus());
      scrollTo(20000);
      expect(mounted()).toEqual(expect.arrayContaining([74, 75, 76]));
      expect(mounted()).not.toContain(0);

      act(() => screen.getByText('item 75').blur());
      expect(mounted()).not.toContain(75);
      expect(mounted()).not.toContain(0);
    });

    const entries = (ids: number[]) => (
      <VirtualGrid label="things" estimateSize={80}>
        {ids.map((id) => (
          <p key={id} tabIndex={0}>{`item ${id}`}</p>
        ))}
      </VirtualGrid>
    );
    const range = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => from + index);

    it('keeps the focused item mounted after entries added above it move its row', () => {
      const { update, scrollTo } = scrollable(entries(range(0, 400)));
      act(() => screen.getByText('item 2').focus());

      update(entries(range(-5, 400)));
      scrollTo(20000);

      expect(screen.getByText('item 2')).toHaveFocus();
    });

    it('lets go of the row of a focused item that was removed', () => {
      const { update, scrollTo, mounted } = scrollable(entries(range(0, 400)));
      act(() => screen.getByText('item 2').focus());

      update(entries(range(0, 400).filter((id) => id !== 2)));
      scrollTo(20000);

      expect(mounted()).not.toContain(2);
    });

    it('keeps the row an item is dragged from while the list scrolls under the pointer', () => {
      const { scrollTo, mounted } = scrollable(
        <VirtualGrid label="things" estimateSize={80}>
          {items(400)}
        </VirtualGrid>,
      );
      scrollTo(6000);
      fireEvent.dragStart(screen.getByText('item 75'));
      scrollTo(20000);
      expect(mounted()).toContain(75);
      expect(mounted()).not.toContain(0);

      fireEvent.dragEnd(screen.getByText('item 75'));
      expect(mounted()).not.toContain(75);
    });

    it('keeps measuring how far the list sits below the top of its scroller', () => {
      let offset = 0;
      jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function mockRect(this: HTMLElement) {
          const top = this.getAttribute('role') === 'list' ? offset : 0;
          return { top, bottom: top, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
        });
      const view = () => (
        <div data-scroller="" style={{ overflowY: 'auto' }}>
          <VirtualGrid label="things" estimateSize={80}>
            {items(400)}
          </VirtualGrid>
        </div>
      );
      const flush = render(view());
      const flushRows = flush.container.querySelectorAll('[data-row]').length;
      flush.unmount();

      offset = 300;
      const lower = render(view());
      expect(lower.container.querySelectorAll('[data-row]').length).toBeLessThan(flushRows);
    });

    /** A browser's `scrollTo` moves the container, and the virtualizer calls it as it attaches,
     *  with the offset it holds. jsdom has none, so the reset an attach causes cannot be seen
     *  without this. */
    function scrollToMovesContainer() {
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value(this: HTMLElement, options: ScrollToOptions) {
          this.scrollTop = options.top ?? 0;
        },
      });
      return () => {
        delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      };
    }

    /** A parent that scrolls its container before the grid has attached to it, as `ChatList`
     *  does to put a reader back where they left. A ref runs in the commit, after the grid's own
     *  layout effects and before it attaches. */
    function Restored({
      top,
      ...grid
    }: { top: number } & Partial<Parameters<typeof VirtualGrid>[0]>) {
      return (
        <div
          ref={(node) => {
            if (node != null) {
              node.scrollTop = top;
            }
          }}
          data-scroller=""
          style={{ overflowY: 'auto' }}
        >
          <VirtualGrid label="things" estimateSize={80} {...grid}>
            {items(400)}
          </VirtualGrid>
        </div>
      );
    }

    /** The list sits at the top of the scrolled content, so its rect moves up as the container
     *  moves down, which keeps the grid's measured scroll margin at 0. */
    function listFollowsScroll() {
      jest
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function mockRect(this: HTMLElement) {
          const y =
            this.getAttribute('role') === 'list' ? -(this.parentElement?.scrollTop ?? 0) : 0;
          return { top: y, bottom: y, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
        });
    }

    it('keeps a container scrolled before the grid attached where it is, and shows its window', () => {
      const restore = scrollToMovesContainer();
      listFollowsScroll();
      try {
        const { container } = render(<Restored top={6000} initialOffset={6000} />);
        const scroller = container.querySelector<HTMLElement>('[data-scroller]') as HTMLElement;
        expect(scroller.scrollTop).toBe(6000);
        expect(screen.getByText('item 75')).toBeInTheDocument();
        expect(screen.queryByText('item 40')).not.toBeInTheDocument();
      } finally {
        restore();
      }
    });

    /** Rows the reader scrolled past are not measured again. Here every row measures 80 and the
     *  estimate is 120, so the offset 6000 is row 50 by the estimate and row 75 by the sizes. */
    it('starts from the row sizes it is given and reports the ones it measures', () => {
      const restore = scrollToMovesContainer();
      listFollowsScroll();
      const sizes = Array.from({ length: 400 }, (_, index) => ({
        index,
        start: index * 80,
        size: 80,
        end: (index + 1) * 80,
        key: `.$${index}`,
        lane: 0,
      }));
      const onMeasure = jest.fn();
      try {
        render(
          <Restored
            top={6000}
            estimateSize={120}
            initialOffset={6000}
            initialMeasurements={sizes}
            onMeasure={onMeasure}
          />,
        );
        expect(screen.getByText('item 75')).toBeInTheDocument();
        expect(screen.queryByText('item 50')).not.toBeInTheDocument();
        expect(onMeasure).toHaveBeenLastCalledWith(
          expect.arrayContaining([expect.objectContaining({ index: 75, size: 80 })]),
        );
      } finally {
        restore();
      }
    });
  });
});
