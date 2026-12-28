import { useLocalize } from '@librechat/client';
import { Button, Text, Separator } from '@clickhouse/click-ui';
import type { ReactElement, ReactNode } from 'react';
import type { Row } from './types';
import { usePanelMark, usePanelState } from '../../react/parts/panel';
import { formatValue, getRowLabel, isFilled } from './format';
import { isRecord, safeString } from './input';
import { useBooleanLabels } from './labels';
import { Section } from './Section';
import { Code } from './Code';
import { Fade } from './Fade';

/** Fields whose text is SQL. */
const SQL_FIELDS = new Set(['create_table_query', 'engine_full']);

const CHIP = 'bg-surface-tertiary flex items-center gap-2 rounded-md px-2 py-1';

function Endpoint({ endpoint }: { endpoint: Row }): ReactElement {
  return (
    <div className={CHIP}>
      <Text size="md" color="muted" weight="medium">
        {safeString(endpoint.protocol ?? '')}
      </Text>
      <Text size="md" className="break-all">
        {safeString(endpoint.host ?? '')}:{safeString(endpoint.port)}
      </Text>
    </div>
  );
}

function Column({ column }: { column: Row }): ReactElement {
  return (
    <div className="flex items-baseline gap-2">
      <Text size="md" weight="medium">
        {safeString(column.name)}
      </Text>
      <Text size="md" color="muted">
        {safeString(column.column_type)}
      </Text>
    </div>
  );
}

function Item({ item }: { item: Row }): ReactElement {
  return (
    <div className={CHIP}>
      {Object.entries(item)
        .filter(([, value]) => isFilled(value))
        .map(([key, value], i) => (
          <span key={key}>
            <Text
              size="md"
              color={i === 0 ? 'muted' : 'default'}
              weight={i === 0 ? 'medium' : 'normal'}
            >
              {safeString(value)}
            </Text>
          </span>
        ))}
    </div>
  );
}

/** A list of endpoints, of a table's columns, or of anything else. */
function List({ items }: { items: Row[] }): ReactElement {
  const [first] = items;
  if ('protocol' in first && 'host' in first) {
    return (
      <div className="flex flex-col gap-1">
        {items.map((item, i) => (
          <Endpoint key={i} endpoint={item} />
        ))}
      </div>
    );
  }
  if ('column_type' in first && 'name' in first) {
    return (
      <div className="flex flex-col gap-0.5">
        {items.map((item, i) => (
          <Column key={i} column={item} />
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      {items.map((item, i) => (
        <Item key={i} item={item} />
      ))}
    </div>
  );
}

function Value({ name, value }: { name: string; value: unknown }): ReactElement {
  const labels = useBooleanLabels();
  if (SQL_FIELDS.has(name) && typeof value === 'string') {
    return (
      <div className="max-h-[200px] overflow-auto rounded">
        <Code language="sql">{value}</Code>
      </div>
    );
  }
  if (Array.isArray(value) && value.length === 0) {
    return (
      <Text size="md" color="muted">
        []
      </Text>
    );
  }
  if (Array.isArray(value) && value.every(isRecord)) {
    return <List items={value} />;
  }
  if (isRecord(value)) {
    return (
      <Text size="md" weight="mono">
        {JSON.stringify(value, null, 2)}
      </Text>
    );
  }
  return <Text size="md">{formatValue(value, labels)}</Text>;
}

/** The fields of one row that have a value. */
export function Fields({ row }: { row: Row }): ReactElement {
  const entries = Object.entries(row).filter(([, value]) => isFilled(value));
  return (
    <div className="w-full py-1">
      {entries.map(([name, value], i) => (
        <div key={name}>
          <div className="flex gap-3 px-3 py-1">
            <Text size="md" color="muted" weight="medium" className="w-36 shrink-0 break-words">
              {name}
            </Text>
            <div className="min-w-0 break-words">
              <Value name={name} value={value} />
            </div>
          </div>
          {i < entries.length - 1 && <Separator size="xs" />}
        </div>
      ))}
    </div>
  );
}

const NO_ROWS: ReadonlySet<number> = new Set();

/** One closed row for each record, such as a service or a table. */
export function Rows({ rows, header }: { rows: Row[]; header?: ReactNode }): ReactElement {
  const localize = useLocalize();
  /** One list per result, so its name does not change as rows arrive. */
  const [open, setOpen] = usePanelState('rows', NO_ROWS);
  const mark = usePanelMark('rows');
  const allOpen = rows.length > 0 && open.size === rows.length;

  const show = (next: ReadonlySet<number>) => {
    setOpen(next);
    mark(next.size > 0);
  };

  const toggle = (index: number) => {
    const next = new Set(open);
    if (!next.delete(index)) {
      next.add(index);
    }
    show(next);
  };

  return (
    <div className="w-full">
      <div className="mb-2 flex items-center justify-between pe-2">
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">{header}</div>
        <Button
          type="secondary"
          label={localize(allOpen ? 'com_ch_collapse_all' : 'com_ch_expand_all')}
          onClick={() => show(new Set(allOpen ? [] : rows.keys()))}
        />
      </div>
      <div className="relative">
        <Fade edge="top" />
        <div className="-mx-0.5 flex max-h-[400px] w-[calc(100%+4px)] flex-col gap-3 overflow-auto px-0.5 py-1.5">
          {rows.map((row, i) => (
            <Section
              key={i}
              label={getRowLabel(row) ?? localize('com_ch_item')}
              open={open.has(i)}
              onToggle={() => toggle(i)}
            >
              <Fields row={row} />
            </Section>
          ))}
        </div>
        <Fade edge="bottom" />
      </div>
    </div>
  );
}
