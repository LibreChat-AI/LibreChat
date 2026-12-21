import { useMemo, useState } from 'react';
import { useLocalize } from '@librechat/client';
import {
  Text,
  Panel,
  Button,
  Select,
  Container,
  Separator,
  TextField,
  ButtonGroup,
} from '@clickhouse/click-ui';
import type { TranslationKeys } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { ChartConfig, ChartType, Row } from './types';
import { colorColumns, getColumnNames, getNumericColumns } from './detect';

const TYPES: Array<{ value: ChartType; label: TranslationKeys }> = [
  { value: 'bar', label: 'com_ch_chart_type_bar' },
  { value: 'hbar', label: 'com_ch_chart_type_hbar' },
  { value: 'sbar', label: 'com_ch_chart_type_sbar' },
  { value: 'shbar', label: 'com_ch_chart_type_shbar' },
  { value: 'area', label: 'com_ch_chart_type_area' },
  { value: 'line', label: 'com_ch_chart_type_line' },
  { value: 'scatter', label: 'com_ch_chart_type_scatter' },
  { value: 'pie', label: 'com_ch_chart_type_pie' },
  { value: 'doughnut', label: 'com_ch_chart_type_doughnut' },
];

/** A chart that shows one column only, as slices. */
const isRound = (type: ChartType): boolean => type === 'pie' || type === 'doughnut';

function Field({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <Container orientation="vertical" padding="none" gap="sm">
      <Text size="xs" color="muted" weight="medium">
        {label}
      </Text>
      {children}
    </Container>
  );
}

/** The form that changes a chart's type, columns and title. */
export function Editor({
  rows,
  initial,
  onApply,
  onClose,
}: {
  rows: Row[];
  initial: ChartConfig;
  onApply: (config: ChartConfig) => void;
  onClose: () => void;
}): ReactElement {
  const localize = useLocalize();
  const columns = getColumnNames(rows);
  const numeric = useMemo(() => new Set(getNumericColumns(rows)), [rows]);
  const [chartType, setChartType] = useState(initial.chartType);
  const [xAxis, setXAxis] = useState(initial.xAxis);
  const [yAxis, setYAxis] = useState(() => initial.yAxis.map(({ column }) => column));
  const [title, setTitle] = useState(initial.title ?? '');
  const incomplete = !xAxis || yAxis.length === 0;

  const toggle = (column: string) => {
    if (yAxis.includes(column)) {
      setYAxis(yAxis.filter((other) => other !== column));
    } else {
      setYAxis(isRound(chartType) ? [column] : [...yAxis, column]);
    }
  };

  return (
    <Panel padding="md" radii="sm" hasBorder orientation="vertical" fillWidth>
      <Text size="md" weight="bold" className="ch-heading">
        {localize('com_ch_chart_config')}
      </Text>

      <Separator size="xs" />

      <Field label={localize('com_ch_chart_type')}>
        <ButtonGroup
          options={TYPES.map(({ value, label }) => ({ value, label: localize(label) }))}
          selected={chartType}
          onClick={(value) => {
            const next = TYPES.find((type) => type.value === value)?.value ?? chartType;
            setChartType(next);
            if (isRound(next)) {
              setYAxis(yAxis.slice(0, 1));
            }
          }}
        />
      </Field>

      <Separator size="xs" />

      <Field label={localize('com_ch_x_axis')}>
        <Select
          value={xAxis}
          onSelect={(value) => {
            setXAxis(value);
            setYAxis(yAxis.filter((column) => column !== value));
          }}
        >
          {columns.map((column) => (
            <Select.Item key={column} value={column}>
              {column}
            </Select.Item>
          ))}
        </Select>
      </Field>

      <Field label={localize('com_ch_y_axis')}>
        <div className="flex flex-wrap gap-1.5">
          {columns
            .filter((column) => column !== xAxis)
            .map((column) => (
              <Button
                key={column}
                type={yAxis.includes(column) ? 'primary' : 'secondary'}
                label={column}
                disabled={!numeric.has(column)}
                aria-pressed={yAxis.includes(column)}
                onClick={() => toggle(column)}
              />
            ))}
        </div>
      </Field>

      <Separator size="xs" />

      <Field label={localize('com_ch_chart_title')}>
        <div className="w-full [&_input]:!outline-none">
          <TextField
            value={title}
            onChange={setTitle}
            placeholder={localize('com_ch_chart_title_placeholder')}
          />
        </div>
      </Field>

      <Container orientation="horizontal" padding="none" gap="sm" justifyContent="end">
        <Button type="secondary" label={localize('com_ui_cancel')} onClick={onClose} />
        <Button
          type="primary"
          label={localize('com_ch_apply')}
          onClick={() =>
            onApply({ chartType, xAxis, yAxis: colorColumns(yAxis), title: title || undefined })
          }
          disabled={incomplete}
        />
      </Container>
    </Panel>
  );
}
