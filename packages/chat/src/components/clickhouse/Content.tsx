import { memo, useEffect, useMemo, useState } from 'react';
import { useLocalize } from '@librechat/client';
import { Badge, Button, Container, Separator, Tabs, Text } from '@clickhouse/click-ui';
import type { ComponentType, NamedExoticComponent, ReactElement, ReactNode } from 'react';
import type { TranslationKeys } from '@librechat/client';
import type { IconName } from '@clickhouse/click-ui';
import type { ChartConfig, ClickHouseChartProps, ParsedOutput, Row } from './types';
import type { ParsedInput } from './input';
import type { Mode } from './Theme';
import { Theme, useMode } from './Theme';
import { parseOutput } from './output';
import { detectChart } from './detect';
import { formatJson } from './format';
import { Boundary } from './Boundary';
import { Metrics } from './Metrics';
import { Params } from './Params';
import { Result } from './Result';
import { Editor } from './Editor';
import { Code } from './Code';

export interface ContentProps {
  args: string;
  input: ParsedInput;
  output?: string | null;
  functionName: string;
  failed?: boolean;
  chart?: ComponentType<ClickHouseChartProps>;
  /** The host's actions for the query, when it has any and the query is known. */
  actions?: ReactNode;
}

/**
 * The tools whose rows may be charted: those that run a query. A list of databases or tables has
 * numbers too, such as row counts, and a chart of them would open in place of the list.
 */
const QUERY_TOOLS = new Set([
  'query',
  'run_query',
  'run_select_query',
  'run_postgres_select_query',
  'run_chdb_select_query',
]);

type Status = {
  label: TranslationKeys;
  state: 'success' | 'danger' | 'info';
  icon: IconName;
};

function getStatus({ error, unknown, idleMessage }: ParsedOutput): Status {
  if (error) {
    return { label: 'com_ch_status_error', state: 'danger', icon: 'warning' };
  }
  if (unknown) {
    return { label: 'com_ch_status_unknown', state: 'info', icon: 'info-in-circle' };
  }
  if (idleMessage) {
    return { label: 'com_ch_status_idle', state: 'info', icon: 'clock' };
  }
  return { label: 'com_ch_status_succeeded', state: 'success', icon: 'check' };
}

const chartKey = ({ chartType, xAxis, yAxis }: ChartConfig): string =>
  [chartType, xAxis, ...yAxis.map(({ column }) => column)].join('|');

function ChartTab({
  rows,
  config,
  mode,
  render: Chart,
  editing,
  onEdit,
  onChange,
}: {
  rows: Row[];
  config: ChartConfig;
  mode: Mode;
  render: ComponentType<ClickHouseChartProps>;
  /** Kept by the card, as a tab that is left is unmounted. */
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onChange: (config: ChartConfig) => void;
}): ReactElement {
  const localize = useLocalize();
  return (
    <div className="pt-3">
      <div className="mb-2 flex justify-end">
        <Button
          type="secondary"
          label={localize(editing ? 'com_ui_close' : 'com_ch_edit_chart')}
          onClick={() => onEdit(!editing)}
        />
      </div>
      {editing && (
        <div className="mb-3">
          <Editor
            rows={rows}
            initial={config}
            onApply={(next) => {
              onChange(next);
              onEdit(false);
            }}
            onClose={() => onEdit(false)}
          />
        </div>
      )}
      <Boundary
        resetKey={chartKey(config)}
        fallback={<div className="p-4">{localize('com_ch_no_chart_data')}</div>}
      >
        <Chart rows={rows} config={config} mode={mode} />
      </Boundary>
    </div>
  );
}

function Source({ label, text }: { label: string; text: string }): ReactElement {
  return (
    <div>
      <Text size="xs" color="muted" weight="medium" className="ch-label">
        {label}
      </Text>
      <div className="max-h-[300px] overflow-auto rounded-lg">
        <Code language="json">{formatJson(text)}</Code>
      </div>
    </div>
  );
}

function Views({
  args,
  input: { query, params },
  output,
  functionName,
  failed,
  chart,
  actions,
  mode,
}: ContentProps & { mode: Mode }): ReactElement {
  const localize = useLocalize();
  const parsed = useMemo(() => {
    if (output) {
      return parseOutput(output, { failed });
    }
    return failed ? { error: true, raw: '' } : null;
  }, [output, failed]);
  const rows = parsed?.rows;
  const detected = useMemo(
    () =>
      chart && rows && rows.length > 1 && QUERY_TOOLS.has(functionName) ? detectChart(rows) : null,
    [chart, rows, functionName],
  );
  const [edited, setEdited] = useState<ChartConfig | null>(null);
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState('');

  useEffect(() => {
    setEdited(null);
    setEditing(false);
    setChosen('');
  }, [output]);

  /* The order in which a card with no choice of the reader's opens. */
  const tabs = [
    ...(detected ? ['chart'] : []),
    ...(parsed ? ['result'] : []),
    ...(query ? ['query'] : []),
    'details',
  ];
  const tab = tabs.includes(chosen) ? chosen : tabs[0];
  const status = parsed && getStatus(parsed);

  return (
    <div className="ch-card -m-px flex w-full flex-col gap-2 rounded-lg px-3 py-3">
      <Tabs value={tab} onValueChange={setChosen}>
        <Tabs.TriggersList className="[&]:justify-between">
          <div className="flex">
            {detected && <Tabs.Trigger value="chart">{localize('com_ch_tab_chart')}</Tabs.Trigger>}
            {query && <Tabs.Trigger value="query">{localize('com_ch_tab_query')}</Tabs.Trigger>}
            {parsed && <Tabs.Trigger value="result">{localize('com_ui_result')}</Tabs.Trigger>}
          </div>
          <Tabs.Trigger value="details">{localize('com_ui_details')}</Tabs.Trigger>
        </Tabs.TriggersList>

        {query && (
          <Tabs.Content value="query" tabIndex={-1}>
            <div className="pt-3">
              {actions && <div className="mb-2 flex justify-end">{actions}</div>}
              <Params params={params} className="mb-2" />
              <Code language="sql">{query}</Code>
            </div>
          </Tabs.Content>
        )}

        {detected && chart && rows && (
          <Tabs.Content value="chart" tabIndex={-1}>
            <ChartTab
              rows={rows}
              config={edited ?? detected}
              mode={mode}
              render={chart}
              editing={editing}
              onEdit={setEditing}
              onChange={setEdited}
            />
          </Tabs.Content>
        )}

        {parsed && (
          <Tabs.Content value="result" tabIndex={-1}>
            <div className="pt-3">
              <Result
                parsed={parsed}
                functionName={functionName}
                params={params}
                actions={actions}
              />
            </div>
          </Tabs.Content>
        )}

        <Tabs.Content value="details" tabIndex={-1}>
          <div className="flex flex-col gap-3 pt-3">
            <Source label={localize('com_ui_input')} text={args} />
            {output && (
              <>
                <Separator size="xs" />
                <Source label={localize('com_endpoint_output')} text={output} />
              </>
            )}
          </div>
        </Tabs.Content>
      </Tabs>

      {status && (
        <Container
          orientation="horizontal"
          padding="none"
          gap="md"
          justifyContent="end"
          alignItems="center"
          wrap="wrap"
          isResponsive={false}
        >
          <Badge
            text={localize(status.label)}
            state={status.state}
            icon={status.icon}
            iconDir="start"
            size="sm"
          />
          {parsed?.metrics && <Metrics metrics={parsed.metrics} />}
        </Container>
      )}
    </div>
  );
}

function Content(props: ContentProps): ReactElement {
  const mode = useMode();
  return (
    <Theme mode={mode}>
      <Views {...props} mode={mode} />
    </Theme>
  );
}

/**
 * The card itself. Loaded on demand, as Click UI comes with it. A tool that runs draws its body
 * again with every step of its progress, which changes nothing here.
 */
const MemoContent: NamedExoticComponent<ContentProps> = memo(Content);
export default MemoContent;
