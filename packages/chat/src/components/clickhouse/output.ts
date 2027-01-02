import type { CostEntry, ParsedOutput, QueryMetrics, Row } from './types';
import { extractText } from '../../core/parts/output';
import { formatJson, parseJson } from './format';
import { isRecord } from './input';

const isPlainObject = (value: unknown): value is Row => isRecord(value) && !Array.isArray(value);

const toNumber = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

const MAX_ERROR_DEPTH = 6;
const MCP_RESULT_KEYS = new Set(['content', 'isError', 'structuredContent', '_meta']);
const ERROR_ENVELOPE_KEYS = new Set(
  'error Error status statusCode status_code code errorCode error_code message detail details type name reason title hint stack trace exception cause requestId request_id ok success'.split(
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

function asText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function codeOf(record: Row): string | undefined {
  const direct = asText(
    record.code ?? record.errorCode ?? record.error_code ?? record.statusCode ?? record.status_code,
  );
  if (direct) {
    return direct;
  }
  const { status } = record;
  if (typeof status === 'number' && Number.isFinite(status)) {
    return String(status);
  }
  return typeof status === 'string' && /^\d+$/.test(status.trim()) ? status.trim() : undefined;
}

function prefixCode(code: string | undefined, message: string): string {
  if (!code || message.startsWith(`${code}:`) || message.startsWith(`${code} `)) {
    return message;
  }
  return `${code}: ${message}`;
}

/** Whether a plain object is an error envelope rather than a query row with an `error` or `status` column. */
function isErrorEnvelope(record: Row): boolean {
  if (record.jsonrpc === '2.0' && hasErrorValue(record.error)) {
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

function hasErrorValue(value: unknown): boolean {
  if (value == null || value === false) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  return !Array.isArray(value) || value.length > 0;
}

function parseWrappedError(message: string, depth: number): string {
  const json = depth < MAX_ERROR_DEPTH ? message.match(/\{[\s\S]*\}/) : null;
  if (!json) {
    return message;
  }
  try {
    const inner: unknown = parseJson(json[0]);
    if (!isPlainObject(inner)) {
      return message;
    }
    const extracted = extractErrorText(inner, depth + 1);
    if (extracted) {
      const http = codeOf(inner) === undefined ? message.match(/HTTP (\d+)/)?.[1] : undefined;
      return prefixCode(http, extracted);
    }
  } catch {
    return message;
  }
  return message;
}

function firstErrorText(values: unknown[], depth = 0): string | undefined {
  for (const field of values) {
    const text = extractErrorText(field, depth);
    if (text) {
      return text;
    }
  }
  return undefined;
}

/** Readable text from an error string, structured error object, or list of errors. */
function extractErrorText(value: unknown, depth = 0): string | undefined {
  if (depth >= MAX_ERROR_DEPTH || value == null || typeof value === 'boolean') {
    return undefined;
  }
  if (typeof value === 'string') {
    return parseWrappedError(value, depth).trim() || undefined;
  }
  if (typeof value === 'number') {
    return String(value);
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
  const code = codeOf(value);
  const text =
    firstErrorText(
      [
        value.message,
        value.error,
        value.Error,
        value.detail,
        value.details,
        value.reason,
        value.title,
      ],
      depth + 1,
    ) ?? asText(value.type ?? value.name);
  return text ? prefixCode(code, text) : undefined;
}

function readEnvelopeError(record: Row): { error: true; errorMessage?: string } | null {
  if (!isErrorEnvelope(record)) {
    return null;
  }
  const value = record.error ?? record.Error;
  if (hasErrorValue(value)) {
    const extracted =
      typeof value === 'boolean'
        ? extractErrorText({ ...record, error: undefined, Error: undefined })
        : extractErrorText(value);
    const text = extracted ?? firstErrorText([record.message, record.detail, record.details]);
    return { error: true, errorMessage: text ? prefixCode(codeOf(record), text) : undefined };
  }
  if (record.status === 'error') {
    return {
      error: true,
      errorMessage: firstErrorText([record.message, record.detail, record.details]),
    };
  }
  return null;
}

/** The message inside an error that wraps a JSON body, such as `HTTP 400: {"error": ...}`. */
export function parseErrorMessage(message: string): string {
  return parseWrappedError(message, 0);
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
      const envelope = isPlainObject(inner) ? readEnvelopeError(inner) : null;
      if (envelope) {
        return envelope.errorMessage;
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
      return parseOutput(parsed.content.map((block) => block.text).join('\n\n'), {
        failed: failed || parsed.isError,
      });
    }
    const raw = JSON.stringify(parsed, null, 2);
    if (!isRecord(parsed)) {
      return failed
        ? {
            error: true,
            errorMessage: typeof parsed === 'string' ? extractTextError(parsed) : undefined,
            raw,
          }
        : { error: false, raw };
    }
    const topError = isPlainObject(parsed) ? readEnvelopeError(parsed) : null;
    if (topError) {
      return { ...topError, raw };
    }
    const result = parsed.result ?? parsed;
    const resultError = isPlainObject(result) ? readEnvelopeError(result) : null;
    if (resultError) {
      return { ...resultError, raw };
    }
    if (failed) {
      return {
        error: true,
        errorMessage: extractErrorText(result) ?? extractErrorText(parsed),
        raw,
      };
    }
    return isRecord(result) ? { error: false, ...parseResult(result), raw } : { error: false, raw };
  } catch {
    return parseText(text, failed);
  }
}
