import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocalize } from '@librechat/client';
import {
  Grid,
  Panel,
  Container,
  Separator,
  Pagination,
  CheckboxMultiSelect,
} from '@clickhouse/click-ui';
import type { CellProps } from '@clickhouse/click-ui';
import type { ReactElement } from 'react';
import type { Row } from './types';
import { useBooleanLabels } from './labels';
import { formatValue } from './format';
import { isRecord } from './input';

const PAGE_SIZE = 50;
/** What Click UI's grid takes for each row, its header and its borders, in pixels. */
const ROW_HEIGHT = 33;
const HEADER_HEIGHT = 34;
const BORDER_HEIGHT = 2.5;

/** Columns that name a row, shown before the others. */
const LEADING = new Set(['name', 'title', 'label']);

/** Every column that holds something a cell can show. A nested object is left out. */
function getColumns(rows: Row[]): string[] {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (!isRecord(value) || Array.isArray(value)) {
        columns.add(column);
      }
    }
  }
  const names = [...columns];
  return [
    ...names.filter((name) => LEADING.has(name)),
    ...names.filter((name) => !LEADING.has(name)),
  ];
}

export function Table({ rows }: { rows: Row[] }): ReactElement {
  const localize = useLocalize();
  const labels = useBooleanLabels();
  const all = useMemo(() => getColumns(rows), [rows]);
  const [selected, setSelected] = useState<string[]>(all);
  const [page, setPage] = useState(1);

  useEffect(() => {
    setSelected(all);
    setPage(1);
  }, [all]);

  const columns = useMemo(() => {
    const shown = new Set(selected);
    return all.filter((column) => shown.has(column));
  }, [all, selected]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const visible = useMemo(
    () => rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE),
    [rows, current],
  );
  const height = visible.length * ROW_HEIGHT + HEADER_HEIGHT + BORDER_HEIGHT;

  const Cell: CellProps = useCallback(
    ({ rowIndex, columnIndex, type, isScrolling: _isScrolling, ...props }) => {
      const column = columns[columnIndex];
      /* The grid counts its rows from 1. */
      const text =
        type === 'header-cell' ? column : formatValue(visible[rowIndex - 1]?.[column], labels);
      return <span {...props}>{text}</span>;
    },
    [columns, visible, labels],
  );

  return (
    <div>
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
      <Panel height={`${height}px`} fillWidth padding="none" hasBorder radii="sm">
        <Container orientation="vertical" padding="none" gap="none" fillWidth fillHeight>
          <Grid
            cell={Cell}
            rowStart={1}
            rowCount={visible.length}
            columnCount={columns.length}
            showHeader
          />
          {pages > 1 && (
            <>
              <Separator size="xs" />
              <Pagination
                totalPages={pages}
                currentPage={current}
                pageSize={PAGE_SIZE}
                rowCount={rows.length}
                onChange={setPage}
              />
            </>
          )}
        </Container>
      </Panel>
    </div>
  );
}
