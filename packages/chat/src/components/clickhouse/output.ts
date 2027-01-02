import type { CostEntry, ParsedOutput, QueryMetrics, Row } from './types';
import { extractText } from '../../core/parts/output';
import { formatJson, parseJson } from './format';
import { isRecord } from './input';

const isPlainObject = (value: unknown): value is Row => isRecord(value) && !Array.isArray(value);

const toNumber = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

const MAX_ERROR_DEPTH = 6;
const MCP_RESULT_KEYS = new Set(['content', 'isError', 'structuredContent', '_meta']);
const ERROR_FIELDS = ['message', 'error', 'Error', 'detail', 'details'] as const;
const ERROR_ENVELOPE_KEYS = new Set(
  'error Error status statusCode status_code code errorCode error_code message detail details type reason hint stack trace exception cause requestId request_id queryId query_id ok success'.split(
    ' ',
  ),
);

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

function codeOf(record: Row): string | undefined {
  const raw =
    record.code ?? record.errorCode ?? record.error_code ?? record.statusCode ?? record.status_code;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  const status = typeof record.status === 'number' ? String(record.status) : record.status;
  return typeof status === 'string' && /^\d+$/.test(status.trim()) ? status.trim() : undefined;
}

const prefixCode = (code: string | undefined, message: string): string =>
  !code || message.startsWith(`${code}:`) || message.startsWith(`${code} `)
    ? message
    : `${code}: ${message}`;

const withCode = (record: Row, message?: string, fallbackCode?: string): string | undefined =>
  message ? prefixCode(codeOf(record) ?? fallbackCode, message) : undefined;

/** Whether a plain object looks like an error envelope rather than a query row or data record. */
function isErrorEnvelope(record: Row): boolean {
  if (record.jsonrpc === '2.0' && record.error != null && record.error !== false) {
    return true;
  }
  const { status } = record;
  if (
    record.ok === true ||
    record.success === true ||
    (typeof status === 'number' && status >= 200 && status < 300) ||
    (typeof status === 'string' && /^(?:ok|success|succeeded|completed)$/i.test(status.trim()))
  ) {
    return false;
  }
  const keys = Object.keys(record);
  return (
    keys.length > 0 &&
    keys.every(
      (key) =>
        ERROR_ENVELOPE_KEYS.has(key) ||
        ((key === 'data' || key === 'result') && record[key] == null),
    )
  );
}

function parseWrapped(message: string, depth: number): string {
  const json = depth < MAX_ERROR_DEPTH ? message.match(/\{[\s\S]*\}/) : null;
  if (!json) {
    return message;
  }
  try {
    const inner: unknown = parseJson(json[0]);
    const extracted = isPlainObject(inner) ? extractErrorText(inner, depth + 1) : undefined;
    if (extracted) {
      const http =
        isPlainObject(inner) && codeOf(inner) === undefined
          ? message.match(/HTTP (\d+)/)?.[1]
          : undefined;
      return prefixCode(http, extracted);
    }
  } catch {
    return message;
  }
  return message;
}

/** Readable text from an error string, structured error object, or error list. */
function extractErrorText(value: unknown, depth = 0): string | undefined {
  if (depth >= MAX_ERROR_DEPTH || value == null || typeof value === 'boolean') {
    return undefined;
  }
  if (typeof value === 'string') {
    return parseWrapped(value, depth).trim() || undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value !== 0 ? String(value) : undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractErrorText(item, depth + 1))
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  if (!isPlainObject(value)) {
    return undefined;
  }
  for (const field of [
    value.message,
    value.error,
    value.Error,
    value.detail,
    value.details,
    value.reason,
  ]) {
    const text = extractErrorText(field, depth + 1);
    if (text) {
      return withCode(value, text);
    }
  }
  return undefined;
}

/** Newly supported error shapes (object, list, true, empty object, or code+message) on envelopes. */
function readStructuredError(
  record: Row,
  allowString = false,
): { error: true; errorMessage?: string } | null {
  const value = record.error ?? record.Error;
  if (value == null || value === false || !isErrorEnvelope(record)) {
    return null;
  }
  const companion = extractErrorText({ ...record, error: undefined, Error: undefined });
  if (typeof value === 'string') {
    return allowString && value.trim()
      ? { error: true, errorMessage: withCode(record, parseErrorMessage(value.trim())) }
      : null;
  }
  if (typeof value === 'number') {
    return value !== 0 && companion
      ? { error: true, errorMessage: withCode(record, companion, String(value)) }
      : null;
  }
  if (value === true || isPlainObject(value) || (Array.isArray(value) && value.length > 0)) {
    return { error: true, errorMessage: withCode(record, extractErrorText(value) ?? companion) };
  }
  return null;
}

function readError(
  parsed: Row,
  result: unknown,
  failed: boolean,
): { error: true; errorMessage?: string } | null {
  if (isPlainObject(parsed)) {
    const topError = parsed.error ?? parsed.Error;
    if (typeof topError === 'string' && topError.trim()) {
      return { error: true, errorMessage: parseErrorMessage(topError.trim()) };
    }
    const structured = readStructuredError(parsed);
    if (structured) {
      return structured;
    }
  }
  if (isPlainObject(result)) {
    if (result.status === 'error') {
      return { error: true, errorMessage: extractErrorText(result) };
    }
    if (result !== parsed) {
      const structured = readStructuredError(result, true);
      if (structured) {
        return structured;
      }
    }
  }
  if (!failed) {
    return null;
  }
  const fromObject = (obj: unknown) =>
    isPlainObject(obj) && (isErrorEnvelope(obj) || ERROR_FIELDS.some((key) => obj[key] != null))
      ? extractErrorText(obj)
      : undefined;
  return { error: true, errorMessage: fromObject(result) ?? fromObject(parsed) };
}

/** The message inside an error that wraps a JSON body, such as `HTTP 400: {"error": ...}`. */
export const parseErrorMessage = (message: string): string => parseWrapped(message, 0);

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
    if (isPlainObject(value)) {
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

function extractTextError(message: string): string | undefined {
  const trimmed = message.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('{')) {
    try {
      const inner: unknown = parseJson(trimmed);
      if (isPlainObject(inner)) {
        const hit = readError(inner, inner.result ?? inner, false);
        if (hit) {
          return extractErrorText(inner) ?? hit.errorMessage;
        }
      }
    } catch {
      /* Not JSON. */
    }
  }
  return parseErrorMessage(trimmed).trim() || undefined;
}

/** Output that is not JSON: a service that is asleep, a tool that failed, or anything else. */
function parseText(text: string, failed = false): ParsedOutput {
  if (/currently idle|waking|try again shortly/i.test(text)) {
    return { error: false, idleMessage: text, raw: text };
  }
  /* The errors LibreChat writes itself, which the plain output shows as such too. */
  const { error, text: message } = extractText(text);
  if (error) {
    return { error: true, errorMessage: extractTextError(message), raw: text };
  }
  if (/^failed to /i.test(text)) {
    const action = text.match(/^failed to (\w[\w\s]*?):/i)?.[1] ?? '';
    return { error: true, failedAction: action, raw: text };
  }
  if (failed) {
    return { error: true, errorMessage: extractTextError(text), raw: text };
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
      if (data.length === 0 || data.some((row) => Object.keys(row).length > 0)) {
        return { rows: data, metrics };
      }
      return { metrics };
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
  return Object.keys(keyValue).length > 0 ? { keyValue, metrics } : { metrics };
}

function parseValue(value: unknown, failed: boolean): ParsedOutput {
  const raw = JSON.stringify(value, null, 2);
  if (!isRecord(value)) {
    return failed
      ? {
          error: true,
          errorMessage: typeof value === 'string' ? extractTextError(value) : undefined,
          raw,
        }
      : { error: false, raw };
  }
  const result = value.result ?? value;
  const failure = readError(value, result, failed);
  if (failure) {
    return { ...failure, raw };
  }
  return isRecord(result) ? { error: false, ...parseResult(result), raw } : { error: false, raw };
}

/**
 * What a ClickHouse tool returned, in the shape the card draws it: a query's rows, a service's
 * fields, costs, or an error. Output of no known shape keeps only its text.
 */
export function parseOutput(text: string, options?: { failed?: boolean }): ParsedOutput {
  const failed = options?.failed === true;
  try {
    const parsed: unknown = parseJson(text);
    if (parsed === null) {
      return failed ? { error: true, raw: text } : parseText(text);
    }
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isTextBlock)) {
      return parseOutput(parsed.map((block) => block.text).join('\n\n'), { failed });
    }
    if (
      isPlainObject(parsed) &&
      typeof parsed.isError === 'boolean' &&
      Array.isArray(parsed.content) &&
      parsed.content.every(isTextBlock) &&
      Object.keys(parsed).every((key) => MCP_RESULT_KEYS.has(key))
    ) {
      const joined = parsed.content.map((block) => block.text).join('\n\n');
      const nextFailed = failed || parsed.isError;
      if (!joined.trim() && parsed.structuredContent != null) {
        return parseValue(parsed.structuredContent, nextFailed);
      }
      return parseOutput(joined, { failed: nextFailed });
    }
    return parseValue(parsed, failed);
  } catch {
    return parseText(text, failed);
  }
}
