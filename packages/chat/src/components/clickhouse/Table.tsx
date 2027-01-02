import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocalize } from '@librechat/client';
import {
  Grid,
  Text,
  Panel,
  Separator,
  Pagination,
  CheckboxMultiSelect,
} from '@clickhouse/click-ui';
import type { KeyboardEvent, ReactElement } from 'react';
import type { CellProps } from '@clickhouse/click-ui';
import type { Row } from './types';
import { useBooleanLabels } from './labels';
import { formatValue } from './format';

const PAGE_SIZE = 50;
/** What Click UI's grid takes for each row and its header, in pixels. */
const ROW_HEIGHT = 33;
const HEADER_HEIGHT = 34;
/** Vertical cap matching the card's other scrolling lists (`Rows` and `Costs`). */
const MAX_GRID_HEIGHT = 400;
/** The part of Click UI's grid that scrolls, by the one mark it has. */
const SCROLLING_PART = '[data-testid="grid-outer-element"]';

/** Columns that name a row, shown before the others. */
const LEADING = new Set(['name', 'title', 'label']);

/** Every column across the rows, including nested objects, with name columns first. */
function getColumns(rows: Row[]): string[] {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const column of Object.keys(row)) {
      columns.add(column);
    }
  }
  const names = [...columns];
  return [
    ...names.filter((name) => LEADING.has(name)),
    ...names.filter((name) => !LEADING.has(name)),
  ];
}

/**
 * Click UI's grid cancels every key, so Tab could never leave it. It leaves alone an event that is
 * cancelled already, and has no option for this, so it is shown Tab as one.
 */
function hideTab(event: KeyboardEvent): void {
  if (event.key === 'Tab') {
    event.defaultPrevented = true;
  }
}

/** Shows the event as it is again to what is around the grid, such as a dialog that keeps the focus. */
function showTab(event: KeyboardEvent): void {
  event.defaultPrevented = event.nativeEvent.defaultPrevented;
}

export function Table({ rows }: { rows: Row[] }): ReactElement {
  const localize = useLocalize();
  const labels = useBooleanLabels();
  const all = useMemo(() => getColumns(rows), [rows]);
  const [selected, setSelected] = useState<string[]>(all);
  const [page, setPage] = useState(1);
  const [focus, setFocus] = useState({ row: 1, column: 0 });
  const [scrollbar, setScrollbar] = useState(0);

  useEffect(() => {
    setSelected(all);
    setPage(1);
    setFocus({ row: 1, column: 0 });
  }, [all]);

  const columns = useMemo(() => {
    const shown = new Set(selected);
    return all.filter((column) => shown.has(column));
  }, [all, selected]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const offset = (current - 1) * PAGE_SIZE;
  const rowStart = offset + 1;
  const visible = useMemo(() => rows.slice(offset, offset + PAGE_SIZE), [rows, offset]);
  const rowEnd = rowStart + Math.max(0, visible.length - 1);
  const maxColumn = Math.max(0, columns.length - 1);
  const clamp = useCallback(
    (row: number, column: number) => ({
      row: Math.max(rowStart, Math.min(rowEnd, row)),
      column: Math.max(0, Math.min(maxColumn, column)),
    }),
    [rowStart, rowEnd, maxColumn],
  );
  const clampedFocus = useMemo(() => clamp(focus.row, focus.column), [clamp, focus]);
  const handleFocusChange = useCallback(
    (row: number, column: number) => setFocus(clamp(row, column)),
    [clamp],
  );
  const root = useRef<HTMLDivElement>(null);
  const resetScroll = useCallback(() => {
    const outer = root.current?.querySelector<HTMLElement>(SCROLLING_PART);
    if (outer) {
      outer.scrollTop = 0;
      outer.scrollLeft = 0;
    }
  }, []);
  const handlePageChange = useCallback(
    (next: number) => {
      resetScroll();
      setPage(next);
      setFocus({ row: (next - 1) * PAGE_SIZE + 1, column: 0 });
    },
    [resetScroll],
  );

  /* The grid moves the focus from its scrolling part to itself at every key. With both as stops for
     Tab, Tab would go from one to the other without end. Also compensate for a classic horizontal
     scrollbar when wide tables would otherwise cover the bottom of a short page. */
  const syncGrid = useCallback(() => {
    const outer = root.current?.querySelector<HTMLElement>(SCROLLING_PART);
    if (!outer) {
      return;
    }
    outer.setAttribute('tabindex', '-1');
    const bar =
      outer.scrollWidth > outer.offsetWidth
        ? Math.max(0, outer.offsetHeight - outer.clientHeight)
        : 0;
    setScrollbar((prev) => (prev === bar ? prev : bar));
  }, []);

  const prevPage = useRef(current);
  useEffect(() => {
    if (prevPage.current !== current) {
      prevPage.current = current;
      resetScroll();
    }
    syncGrid();
  }, [current, columns.length, resetScroll, syncGrid]);

  const gridHeight = Math.min(
    visible.length * ROW_HEIGHT + HEADER_HEIGHT + scrollbar,
    MAX_GRID_HEIGHT,
  );

  const Cell: CellProps = useCallback(
    ({ rowIndex, columnIndex, type, isScrolling: _isScrolling, ...props }) => {
      const column = columns[columnIndex];
      const text =
        type === 'header-cell' ? column : formatValue(rows[rowIndex - 1]?.[column], labels);
      return <span {...props}>{text}</span>;
    },
    [columns, rows, labels],
  );

  if (all.length === 0) {
    return (
      <Panel
        padding="md"
        gap="none"
        color="default"
        radii="sm"
        orientation="vertical"
        alignItems="start"
        fillWidth
        hasBorder
      >
        <Text size="md" color="muted">
          {localize('com_ch_no_rows')}
        </Text>
      </Panel>
    );
  }

  return (
    <div ref={root} onKeyDown={showTab}>
      {all.length > 3 && (
        <div className="ms-auto mb-2 flex max-w-[220px] justify-end">
          <CheckboxMultiSelect
            value={selected}
            onSelect={(values) => setSelected(values.length > 0 ? values : [all[0]])}
            selectLabel={localize('com_ch_filter_columns', {
              visible: columns.length,
              total: all.length,
            })}
          >
            {all.map((column) => (
              <CheckboxMultiSelect.Item key={column} value={column} label={column} />
            ))}
          </CheckboxMultiSelect>
        </div>
      )}
      <Panel
        fillWidth
        padding="none"
        gap="none"
        orientation="vertical"
        alignItems="start"
        hasBorder
        radii="sm"
      >
        <div className="w-full" style={{ height: `${gridHeight}px` }}>
          <Grid
            cell={Cell}
            rowStart={rowStart}
            rowCount={visible.length}
            columnCount={columns.length}
            focus={clampedFocus}
            onFocusChange={handleFocusChange}
            showHeader
            onKeyDown={hideTab}
            onItemsRendered={syncGrid}
          />
        </div>
        {pages > 1 && (
          <>
            <Separator size="xs" />
            <div className="ch-pagination w-full px-3 py-1">
              <Pagination
                totalPages={pages}
                currentPage={current}
                pageSize={PAGE_SIZE}
                rowCount={rows.length}
                onChange={handlePageChange}
                isResponsive={false}
              />
            </div>
          </>
        )}
      </Panel>
    </div>
  );
}
