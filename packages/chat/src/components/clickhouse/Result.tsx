import { useLocalize } from '@librechat/client';
import { Container, Panel, Separator, Text } from '@clickhouse/click-ui';
import type { ReactElement, ReactNode } from 'react';
import type { ParsedOutput, Row } from './types';
import { formatValue, isFilled } from './format';
import { useBooleanLabels } from './labels';
import { Fields, Rows } from './Rows';
import { Params } from './Params';
import { Costs } from './Costs';
import { Table } from './Table';
import { Code } from './Code';

/** Tools that return one record, shown as its fields. */
const RECORD_TOOLS = new Set(['get_service_details', 'get_organization_details']);
/** Tools that return records with much in each, shown as rows that open. */
const LIST_TOOLS = new Set(['get_services_list', 'get_organizations', 'list_tables']);
/** Arguments that say what a result is about. */
const CONTEXT_PARAMS = ['serviceId', 'database', 'organizationId'];
const DATE_PARAMS = new Set(['from', 'to', 'fromDate', 'toDate', 'from_date', 'to_date']);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function Box({
  padding = 'md',
  children,
}: {
  padding?: 'sm' | 'md';
  children: ReactNode;
}): ReactElement {
  return (
    <Panel
      padding={padding}
      gap="none"
      color="default"
      radii="sm"
      orientation="vertical"
      alignItems="start"
      fillWidth
      hasBorder
    >
      {children}
    </Panel>
  );
}

function Failure({ message, action }: { message?: string; action?: string }): ReactElement {
  const localize = useLocalize();
  const fallback = action
    ? localize('com_ch_failed_action', { action })
    : localize('com_ch_failed');
  const text = message?.trim() ? message : fallback;
  return (
    <Box padding="sm">
      <div className="max-h-[300px] w-full overflow-auto">
        <Text size="md" color="danger" className="break-words whitespace-pre-wrap">
          {text}
        </Text>
      </div>
    </Box>
  );
}

function Idle({ message }: { message: string }): ReactElement {
  const localize = useLocalize();
  const service = message.match(UUID)?.[0];
  return (
    <Box>
      <Container orientation="vertical" padding="none" gap="sm">
        <Text size="md">{message}</Text>
        {service && (
          <a
            href={`https://console.clickhouse.cloud/services/${service}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-text-secondary hover:text-text-primary text-sm underline"
          >
            {localize('com_ch_check_service_status')}
          </a>
        )}
      </Container>
    </Box>
  );
}

function KeyValues({ values }: { values: Row }): ReactElement {
  const labels = useBooleanLabels();
  const entries = Object.entries(values).filter(([, value]) => isFilled(value));
  return (
    <Box padding="sm">
      <dl className="m-0 max-h-[400px] w-full overflow-auto">
        {entries.map(([name, value], i) => (
          <div key={name} className="w-full">
            <div className="flex gap-3 py-1.5">
              <Text
                component="dt"
                size="xs"
                color="muted"
                weight="medium"
                className="w-36 shrink-0 break-words sm:w-40"
              >
                {name}
              </Text>
              <Text component="dd" size="xs" className="m-0 min-w-0 flex-1 break-words">
                {formatValue(value, labels)}
              </Text>
            </div>
            {i < entries.length - 1 && <Separator size="xs" />}
          </div>
        ))}
      </dl>
    </Box>
  );
}

/** The arguments of a cost report: what it covers, and the days at the end of the line. */
function CostParams({ params }: { params: Record<string, string> }): ReactElement | null {
  const entries = Object.entries(params).filter(([, value]) => value);
  if (entries.length === 0) {
    return null;
  }
  const pick = (dates: boolean) =>
    Object.fromEntries(entries.filter(([name]) => DATE_PARAMS.has(name) === dates));
  return (
    <div className="mb-3 flex items-center justify-between">
      <Params params={pick(false)} />
      <Params params={pick(true)} className="ms-auto" />
    </div>
  );
}

function Empty(): ReactElement {
  const localize = useLocalize();
  return (
    <Box>
      <Text size="md" color="muted">
        {localize('com_ch_no_rows')}
      </Text>
    </Box>
  );
}

/** What the tool returned, drawn by its shape and, for a few tools, by the tool's name. */
export function Result({
  parsed,
  functionName,
  params,
  actions,
}: {
  parsed: ParsedOutput;
  functionName: string;
  params: Record<string, string>;
  /** The host's actions for the query, drawn where the result is plain text. */
  actions?: ReactNode;
}): ReactElement {
  const { costs, rows, keyValue } = parsed;
  if (parsed.error) {
    return <Failure message={parsed.errorMessage} action={parsed.failedAction} />;
  }
  if (parsed.idleMessage) {
    return <Idle message={parsed.idleMessage} />;
  }
  if (costs) {
    return (
      <>
        <CostParams params={params} />
        <Costs costs={costs} />
      </>
    );
  }
  const context = CONTEXT_PARAMS.some((name) => params[name]) ? params : {};
  if (rows) {
    if (rows.length > 0 && RECORD_TOOLS.has(functionName)) {
      return (
        <div className="w-full">
          {rows.map((row, i) => (
            <Fields key={i} row={row} />
          ))}
        </div>
      );
    }
    if (rows.length > 0 && LIST_TOOLS.has(functionName)) {
      return <Rows rows={rows} header={<Params params={context} className="mb-2" />} />;
    }
    return (
      <>
        <Params params={context} className="mb-2" />
        {rows.length > 0 ? <Table rows={rows} /> : <Empty />}
      </>
    );
  }
  if (keyValue && Object.values(keyValue).some(isFilled)) {
    return functionName === 'get_service_details' ? (
      <div className="w-full">
        <Fields row={keyValue} />
      </div>
    ) : (
      <KeyValues values={keyValue} />
    );
  }
  return (
    <>
      {actions && <div className="mb-2 flex justify-end">{actions}</div>}
      <Params params={context} className="mb-2" />
      <Code language="json">{parsed.raw}</Code>
    </>
  );
}
