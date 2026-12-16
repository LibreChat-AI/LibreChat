import type { CostEntry, ParsedOutput, QueryMetrics, Row } from './types';
import { extractText } from '../../core/parts/output';
import { isRecord, safeString } from './input';
import { formatJson } from './format';

const toNumber = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

export function extractMetrics(result: Row): QueryMetrics | undefined {
  const stats = isRecord(result.statistics) ? result.statistics : undefined;
  /* A result of tuples keeps the tuples themselves in `rows`, which is no count. */
  const totalRows = toNumber(result.rows);
  if (!stats && totalRows === undefined) {
    return undefined;
  }
  return {
    elapsed: toNumber(stats?.elapsed),
    rowsRead: toNumber(stats?.rows_read),
    bytesRead: toNumber(stats?.bytes_read),
    totalRows,
  };
}

/** The message inside an error that wraps a JSON body, such as `HTTP 400: {"error": …}`. */
export function parseErrorMessage(message: string): string {
  const json = message.match(/\{[\s\S]*\}/);
  if (!json) {
    return message;
  }
  try {
    const inner: unknown = JSON.parse(json[0]);
    if (!isRecord(inner)) {
      return message;
    }
    const error = inner.error ?? inner.message ?? inner.detail;
    if (typeof error === 'string') {
      const status = inner.status ?? message.match(/HTTP (\d+)/)?.[1];
      return status ? `${safeString(status)}: ${error}` : error;
    }
  } catch {
    return message;
  }
  return message;
}

/** The list a result is about: its `data`, or its only list when little else is beside it. */
export function unwrapData(result: Row): unknown {
  const { data } = result;
  if (Array.isArray(data) && (data.length === 0 || typeof data[0] === 'object')) {
    return data;
  }
  const entries = Object.entries(result);
  const lists = entries.filter(([, value]) => Array.isArray(value) && isRecord(value[0]));
  const scalars = entries.filter(([key, value]) => key !== 'status' && !isRecord(value));
  return lists.length === 1 && scalars.length <= 2 ? lists[0][1] : result;
}

const FLATTEN_MAX_DEPTH = 10;

/** Nested fields as one level of dotted names. */
export function flattenObject(source: Row, prefix = '', depth = 0): Row {
  if (depth >= FLATTEN_MAX_DEPTH) {
    return { [prefix || 'value']: JSON.stringify(source) };
  }
  const flat: Row = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'statistics' || key === 'rows') {
      continue;
    }
    const name = prefix ? `${prefix}.${key}` : key;
    if (isRecord(value) && !Array.isArray(value)) {
      Object.assign(flat, flattenObject(value, name, depth + 1));
    } else {
      flat[name] = value;
    }
  }
  return flat;
}

const TEXT_BLOCK_KEYS = new Set(['type', 'text', 'annotations', '_meta']);

/**
 * A text block of an MCP result: those keys and no others. A query's row may have columns named
 * `type` and `text` too, and another column beside them is how to tell.
 */
function isTextBlock(value: unknown): value is { text: string } {
  return (
    isRecord(value) &&
    value.type === 'text' &&
    typeof value.text === 'string' &&
    Object.keys(value).every((key) => TEXT_BLOCK_KEYS.has(key))
  );
}

function isCostEntry(entry: unknown): entry is CostEntry {
  return (
    isRecord(entry) &&
    typeof entry.date === 'string' &&
    typeof entry.entityName === 'string' &&
    typeof entry.entityType === 'string' &&
    typeof entry.entityId === 'string' &&
    typeof entry.totalCHC === 'number' &&
    isRecord(entry.metrics)
  );
}

const isString = (value: unknown): value is string => typeof value === 'string';

/** The rows of `{ columns: string[], rows: unknown[][] }`, with each cell under its column. */
function zipTuples({ columns, rows }: Row): Row[] | undefined {
  if (!Array.isArray(columns) || !Array.isArray(rows) || !columns.every(isString)) {
    return undefined;
  }
  if (rows.length > 0 && !Array.isArray(rows[0])) {
    return undefined;
  }
  return rows.map((tuple) => Object.fromEntries(columns.map((column, i) => [column, tuple[i]])));
}

/** Output that is not JSON: a service that is asleep, a tool that failed, or anything else. */
function parseText(text: string): ParsedOutput {
  if (/currently idle|waking|try again shortly/i.test(text)) {
    return { error: false, idleMessage: text, raw: text };
  }
  /* The errors LibreChat writes itself, which the plain output shows as such too. */
  const { error, text: message } = extractText(text);
  if (error) {
    return { error, errorMessage: parseErrorMessage(message), raw: text };
  }
  if (/^failed to /i.test(text)) {
    const action = text.match(/^failed to (\w[\w\s]*?):/i)?.[1] ?? '';
    return { error: true, failedAction: action, raw: text };
  }
  return { error: false, unknown: true, raw: formatJson(text) };
}

function parseResult(result: Row): Omit<ParsedOutput, 'error' | 'raw'> {
  const metrics = extractMetrics(result);
  if (typeof result.grandTotalCHC === 'number' && Array.isArray(result.costs)) {
    return { costs: result.costs.filter(isCostEntry), metrics };
  }
  const zipped = zipTuples(result);
  if (zipped) {
    return { rows: zipped, metrics: { ...metrics, totalRows: zipped.length } };
  }
  const data = unwrapData(result);
  if (Array.isArray(data)) {
    if (data.every(isRecord)) {
      return { rows: data, metrics };
    }
    if (typeof data[0] === 'string' || typeof data[0] === 'number') {
      return { rows: data.map((value: unknown) => ({ value })), metrics };
    }
  }
  if (Array.isArray(result)) {
    return { metrics };
  }
  const { status: _status, statistics: _statistics, rows: _rows, ...fields } = result;
  const values = Object.values(fields);
  if (values.length > 0 && values.every((value) => !isRecord(value) || Array.isArray(value))) {
    return { rows: [fields], metrics };
  }
  const { status: _flatStatus, ...keyValue } = flattenObject(result);
  return { keyValue, metrics };
}

/**
 * What a ClickHouse tool returned, in the shape the card draws it: a query's rows, a service's
 * fields, costs, or an error. Output of no known shape keeps only its text.
 */
export function parseOutput(text: string): ParsedOutput {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null) {
      return parseText(text);
    }
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isTextBlock)) {
      return parseOutput(parsed.map((block) => block.text).join('\n\n'));
    }
    const raw = JSON.stringify(parsed, null, 2);
    if (!isRecord(parsed)) {
      return { error: false, raw };
    }
    const error = parsed.error ?? parsed.Error;
    if (error && typeof error === 'string') {
      return { error: true, errorMessage: error, raw };
    }
    const result = parsed.result ?? parsed;
    if (!isRecord(result)) {
      return { error: false, raw };
    }
    if (result.status === 'error') {
      const errorMessage = parseErrorMessage(safeString(result.message ?? ''));
      return { error: true, errorMessage, raw };
    }
    return { error: false, ...parseResult(result), raw };
  } catch {
    return parseText(text);
  }
}
