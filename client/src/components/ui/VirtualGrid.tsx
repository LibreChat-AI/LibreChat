import {
  Children,
  isValidElement,
  useRef,
  useMemo,
  useEffect,
  useCallback,
  useLayoutEffect,
  useState,
} from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import type { Range, VirtualItem } from '@tanstack/react-virtual';
import type { ReactElement, ReactNode } from 'react';
import ListLoading from './ListLoading';
import { cn } from '~/utils';

/** The breakpoints `md:grid-cols-2 xl:grid-cols-3` use, which Tailwind measures against the viewport. */
const MD_QUERY = '(min-width: 768px)';
const XL_QUERY = '(min-width: 1280px)';

/** Rows the next page is requested ahead of the last one on screen. */
const PAGE_AHEAD_ROWS = 3;

/** Rows painted beyond the viewport on each side, so a scroll never reveals a blank. */
const OVERSCAN_ROWS = 4;

/** Before the scroll container is known, enough to cover a tall window without a flash. */
const INITIAL_HEIGHT = 900;

const GAP_CLASS = { 1: 'pb-px', 2: 'gap-2 pb-2', 3: 'gap-3 pb-3' } as const;
/** Each row carries its gap below it; the last row's is pulled back so the list ends flush. */
const GAP_TRIM = { 1: '-mb-px', 2: '-mb-2', 3: '-mb-3' } as const;

const COLUMN_CLASS = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3' } as const;

function columnsFor(md: boolean, xl: boolean): 1 | 2 | 3 {
  if (xl) {
    return 3;
  }
  return md ? 2 : 1;
}

function scrollParent(node: HTMLElement | null): HTMLElement | null {
  for (let el = node?.parentElement ?? null; el != null; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') {
      return el;
    }
  }
  return null;
}

function useTileColumns(tiles: boolean): 1 | 2 | 3 {
  const [columns, setColumns] = useState(() => {
    if (!tiles || typeof window.matchMedia !== 'function') {
      return 1;
    }
    return columnsFor(window.matchMedia(MD_QUERY).matches, window.matchMedia(XL_QUERY).matches);
  });

  useLayoutEffect(() => {
    if (!tiles || typeof window.matchMedia !== 'function') {
      return;
    }
    const md = window.matchMedia(MD_QUERY);
    const xl = window.matchMedia(XL_QUERY);
    const update = () => setColumns(columnsFor(md.matches, xl.matches));
    update();
    md.addEventListener('change', update);
    xl.addEventListener('change', update);
    return () => {
      md.removeEventListener('change', update);
      xl.removeEventListener('change', update);
    };
  }, [tiles]);

  return tiles ? columns : 1;
}

/** A label between groups of items. It takes a row of its own across every column, so a
 *  grouped list keeps its sections however many columns the width allows. */
export function GridHeading({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

interface GridRow {
  heading?: ReactElement;
  items: ReactElement[];
  /** Position of the row's first item among the items, headings not counted. */
  first: number;
}

/** Packs items into rows of `columns`, starting a new row after every heading. */
function toRows(nodes: ReactNode[], columns: number): { rows: GridRow[]; count: number } {
  const rows: GridRow[] = [];
  let count = 0;
  nodes.forEach((node) => {
    if (!isValidElement(node)) {
      return;
    }
    if (node.type === GridHeading) {
      rows.push({ heading: node, items: [], first: count });
      return;
    }
    const last = rows[rows.length - 1];
    if (last == null || last.heading != null || last.items.length >= columns) {
      rows.push({ items: [node], first: count });
    } else {
      last.items.push(node);
    }
    count += 1;
  });
  return { rows, count };
}

/** What a grid measured of its rows: how tall each one is, for a caller that reopens the list. */
export type GridMeasurements = VirtualItem[];

export interface VirtualGridProps {
  /** Accessible name of the list. */
  label: string;
  /** One element per item; each is wrapped in the list item that carries its position. */
  children: ReactNode;
  /** Lay items out as the workspace tile grid (1 column, 2 from md, 3 from xl) rather than one column. */
  tiles?: boolean;
  /** Space between items, in Tailwind spacing steps (1 is a single pixel). */
  gap?: 1 | 2 | 3;
  /** Height of a row before it has been measured. */
  estimateSize?: number;
  /** More pages exist beyond the items given. */
  hasMore?: boolean;
  /** Rows at the end that the pages do not continue, such as a group of another kind after them.
   *  The next page is asked for before they are reached, as it comes in above them. */
  tailRows?: number;
  /** The next page is being fetched; shows the footer and holds further requests. */
  loading?: boolean;
  /** Stop asking for pages, for example after a failed one, until the caller retries. */
  disabled?: boolean;
  /** Called when the last rows come into reach and another page can be requested. */
  onLoadMore?: () => void;
  /** Where the scroll container sits when the grid mounts, for a list reopened where the reader
   *  left it. Read once: the window starts there, and the virtualizer scrolls the container to
   *  it as it attaches, where it would otherwise scroll it back to the top. */
  initialOffset?: number;
  /** The row sizes an earlier mount reported through `onMeasure`. Rows the reader scrolled past
   *  are not measured again, so without them an offset lands on the rows `estimateSize` puts
   *  there and not on the ones the reader saw. Read once. */
  initialMeasurements?: GridMeasurements;
  /** Called with the row sizes whenever they change, for the caller to keep. */
  onMeasure?: (measurements: GridMeasurements) => void;
  /** Scrolls to the item at this index each time a new object is passed. */
  reveal?: { index: number };
}

/**
 * A list that renders only the rows near the viewport. Items flow into rows of 1 to 3 columns
 * and each row is measured, so tiles of different heights keep their natural size. It
 * virtualizes against the nearest scrolling ancestor, so it drops into a page or a panel
 * without being handed the container.
 *
 * Every item is a `listitem` with its position and the list's size, since most are not in
 * the DOM. The row holding focus, and its neighbours, stay mounted so Tab and focus survive
 * a scroll, and so does the row an item is dragged from.
 */
export default function VirtualGrid({
  label,
  children,
  tiles = false,
  gap = 3,
  estimateSize = 80,
  hasMore = false,
  tailRows = 0,
  loading = false,
  disabled = false,
  onLoadMore,
  initialOffset = 0,
  initialMeasurements,
  onMeasure,
  reveal,
}: VirtualGridProps) {
  const columns = useTileColumns(tiles);
  const { rows, count: itemCount } = toRows(Children.toArray(children), columns);
  const rowCount = rows.length;

  const listRef = useRef<HTMLDivElement | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [focusedRow, setFocusedRow] = useState(-1);
  const [draggedRow, setDraggedRow] = useState(-1);
  const held = useRef<{ focus?: HTMLElement; drag?: HTMLElement }>({});

  /** What `scroller` and `scrollMargin` were last set to. `measure` runs after every commit,
   *  and a state write that changes nothing is not free: while an older update is still
   *  pending, React cannot bail out of it early and queues another render, whose commit runs
   *  `measure` again, so a burst of fast scrolling could keep the list committing until React
   *  gave up with "Maximum update depth exceeded". Writing only a changed value ends that. */
  const measured = useRef<{ scroller: HTMLElement | null; margin: number }>({
    scroller: null,
    margin: 0,
  });

  /** The list's distance from the top of the scrolled content, which headers or filters
   *  above it change. Measured after every render and whenever the container resizes. */
  const measure = useCallback(() => {
    const list = listRef.current;
    const parent = scrollParent(list);
    if (measured.current.scroller !== parent) {
      measured.current.scroller = parent;
      setScroller(parent);
    }
    if (list == null || parent == null) {
      return;
    }
    const margin = Math.round(
      list.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop,
    );
    if (measured.current.margin !== margin) {
      measured.current.margin = margin;
      setScrollMargin(margin);
    }
  }, []);

  useLayoutEffect(() => {
    measure();
    if (scroller == null || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  });

  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      /* -1 means no row has focus; its "next row" is row 0, which would stay mounted. */
      const near = focusedRow < 0 ? [] : [focusedRow - 1, focusedRow, focusedRow + 1];
      const keep = [...near, draggedRow].filter(
        (row) => row >= 0 && row < range.count && !indexes.includes(row),
      );
      return keep.length === 0 ? indexes : [...indexes, ...keep].sort((a, b) => a - b);
    },
    [focusedRow, draggedRow],
  );

  /* In one column a row holds one item and is known by it, so an entry added or removed above
     moves the row without remounting what it holds, such as an open edit dialog. Tile rows are
     shared by several items and stay known by position. The function changes only with the
     keys, which is when the virtualizer has to read them again. */
  const rowKeys =
    columns === 1
      ? JSON.stringify(rows.map(({ heading, items }) => (heading ?? items[0])?.key))
      : '[]';
  const getItemKey = useMemo(() => {
    const keys: (string | null)[] = JSON.parse(rowKeys);
    return (index: number) => keys[index] ?? index;
  }, [rowKeys]);

  /* A row known by its item can move or leave without raising another focus or drag event, so
     the rows kept mounted are read again from their elements. */
  useLayoutEffect(() => {
    const rowOf = (element?: HTMLElement) =>
      element?.isConnected ? Number(element.dataset.row) : -1;
    const { focus, drag } = held.current;
    if (focusedRow >= 0 && rowOf(focus) !== focusedRow) {
      setFocusedRow(rowOf(focus));
    }
    if (draggedRow >= 0 && rowOf(drag) !== draggedRow) {
      setDraggedRow(rowOf(drag));
    }
  }, [rowKeys, focusedRow, draggedRow]);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getItemKey,
    getScrollElement: () => scroller,
    estimateSize: () => estimateSize,
    overscan: OVERSCAN_ROWS,
    scrollMargin,
    rangeExtractor,
    initialOffset,
    initialMeasurementsCache: initialMeasurements,
    initialRect: { width: 0, height: INITIAL_HEIGHT },
  });

  const virtualRows = virtualizer.getVirtualItems();
  const sizes = virtualizer.measurementsCache;

  useEffect(() => {
    onMeasure?.(sizes);
  }, [sizes, onMeasure]);

  const revealed = useRef(reveal);
  useEffect(() => {
    if (reveal == null || revealed.current === reveal) {
      return;
    }
    revealed.current = reveal;
    const row = rows.findIndex(
      ({ first, items }) => reveal.index >= first && reveal.index < first + items.length,
    );
    if (row >= 0) {
      virtualizer.scrollToIndex(row);
    }
  }, [reveal, rows, virtualizer]);

  const lastRow = virtualRows[virtualRows.length - 1]?.index ?? -1;
  const canLoad = hasMore && !loading && !disabled && onLoadMore != null;
  const reachedEnd = rowCount === 0 || lastRow >= rowCount - tailRows - 1 - PAGE_AHEAD_ROWS;

  useEffect(() => {
    if (canLoad && reachedEnd) {
      onLoadMore?.();
    }
  }, [canLoad, reachedEnd, onLoadMore, rowCount]);

  return (
    <>
      <div
        ref={listRef}
        role="list"
        aria-label={label}
        className={cn('relative w-full', GAP_TRIM[gap])}
        /* The total already leaves out the scroll margin; taking it off again cut the
           list short by the height of whatever sits above it. */
        style={{ height: virtualizer.getTotalSize() }}
        onFocus={(event) => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[data-row]');
          if (row != null) {
            held.current.focus = row;
            setFocusedRow(Number(row.dataset.row));
          }
        }}
        /* A dragged item's row stays mounted while the list scrolls under the pointer; a
           source that leaves the document ends the drag. */
        onDragStart={(event) => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[data-row]');
          held.current.drag = row ?? undefined;
          setDraggedRow(row == null ? -1 : Number(row.dataset.row));
        }}
        onDragEnd={() => setDraggedRow(-1)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocusedRow(-1);
          }
        }}
      >
        {virtualRows.map((virtualRow) => {
          const row = rows[virtualRow.index];
          if (row == null) {
            return null;
          }
          return (
            <div
              key={virtualRow.key}
              ref={virtualizer.measureElement}
              data-index={virtualRow.index}
              data-row={virtualRow.index}
              className={cn(
                'absolute start-0 top-0 grid w-full',
                row.heading ? 'grid-cols-1' : COLUMN_CLASS[columns],
                GAP_CLASS[gap],
              )}
              style={{
                transform: `translateY(${virtualRow.start - scrollMargin}px)`,
              }}
            >
              {row.heading ? (
                <div role="listitem" className="contents">
                  {row.heading}
                </div>
              ) : (
                row.items.map((item, offset) => (
                  <div
                    key={item.key ?? row.first + offset}
                    role="listitem"
                    aria-posinset={row.first + offset + 1}
                    aria-setsize={itemCount}
                    className="contents"
                  >
                    {item}
                  </div>
                ))
              )}
            </div>
          );
        })}
      </div>
      {loading && (
        <div className="flex min-h-10 justify-center py-3">
          <ListLoading />
        </div>
      )}
    </>
  );
}
