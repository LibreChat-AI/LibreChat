import { logger } from '@librechat/data-schemas';
import type { Redactor } from '~/agents/credentials/redact';
import { getSafeErrorMetadata, getSafeErrorText } from '~/utils/errors';
import { createRedactor } from '~/agents/credentials/redact';

const MAX_BUFFER_BYTES = 1_000_000;
const MAX_DETAIL_CHARS = 2000;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 50;
const MAX_NODES = 500;
const RESERVED_KEYS = new Set(['tool', 'status', 'detail']);

export interface ToolFailureLog {
  tool: string;
  message: string;
  level?: 'error' | 'warn';
  status?: number;
  error?: unknown;
  detail?: unknown;
  redact?: Redactor;
  secrets?: readonly (string | null | undefined)[];
  context?: Record<string, unknown>;
}

export interface ToolTextCleanOptions {
  redact?: Redactor;
  secrets?: readonly (string | null | undefined)[];
}

function readProp(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

const isStream = (value: object): boolean => typeof readProp(value, 'pipe') === 'function';
const isStatus = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
const clean = (text: string, redact?: Redactor): string => (redact ? String(redact(text)) : text);
const push = (entries: string[], prefix: string, text: string): void => {
  entries.push(prefix ? `${prefix}: ${text}` : text);
};

function resolveRedactor(
  redact?: Redactor,
  secrets?: readonly (string | null | undefined)[],
): Redactor | undefined {
  const own = secrets?.filter((v): v is string => typeof v === 'string' && v.length > 0) ?? [];
  const local = own.length > 0 ? createRedactor(own) : undefined;
  if (redact && local) return (value) => local(redact(value));
  return redact ?? local;
}

function decodeBytes(value: ArrayBufferView | ArrayBuffer, redact?: Redactor): string | undefined {
  if (value.byteLength === 0) return undefined;
  if (value.byteLength > MAX_BUFFER_BYTES) return '[binary payload]';
  const buf = ArrayBuffer.isView(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : Buffer.from(value);
  return clean(buf.toString('utf8'), redact);
}

function tryParseJson(text: string): object | undefined {
  const s = text.trim();
  if (!((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']')))) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(s);
    return parsed != null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function collectText(
  value: unknown,
  prefix: string,
  entries: string[],
  redact: Redactor | undefined,
  depth: number,
  seen: Set<object>,
  budget: { left: number },
): void {
  if (value === undefined || typeof value === 'function') return;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return push(entries, prefix, String(value));
  }
  if (typeof value === 'bigint') return push(entries, prefix, value.toString());
  if (typeof value === 'symbol')
    return push(entries, prefix, getSafeErrorText(clean(String(value), redact)));
  if (typeof value === 'string') {
    const cleaned = clean(value, redact);
    if (cleaned.trim().length === 0) return;
    const parsed = depth < MAX_DEPTH && budget.left > 0 ? tryParseJson(cleaned) : undefined;
    if (parsed !== undefined) {
      const before = entries.length;
      collectText(parsed, prefix, entries, redact, depth + 1, seen, budget);
      if (entries.length > before) return;
    }
    return push(entries, prefix, getSafeErrorText(cleaned));
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    const decoded = decodeBytes(value, redact);
    if (decoded !== undefined) collectText(decoded, prefix, entries, redact, depth, seen, budget);
    return;
  }
  if (value instanceof Date) {
    return push(
      entries,
      prefix,
      Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString(),
    );
  }
  if (value instanceof RegExp)
    return push(entries, prefix, getSafeErrorText(clean(String(value), redact)));
  if (isStream(value)) {
    if (prefix) push(entries, prefix, '[stream]');
    return;
  }
  if (value instanceof Error) {
    const name = readProp(value, 'name');
    const msg = readProp(value, 'message');
    const head = typeof name === 'string' && name.length > 0 ? name : 'Error';
    return push(
      entries,
      prefix,
      getSafeErrorText(
        clean(typeof msg === 'string' && msg.length > 0 ? `${head}: ${msg}` : head, redact),
      ),
    );
  }
  if (seen.has(value)) return push(entries, prefix, '[Circular]');
  if (depth >= MAX_DEPTH || budget.left <= 0) return push(entries, prefix, '[Truncated]');

  budget.left -= 1;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const slice = value.slice(0, MAX_ENTRIES);
      if (
        slice.length > 0 &&
        slice.every((v) => v == null || (typeof v !== 'object' && typeof v !== 'function'))
      ) {
        const items = slice
          .map((v) => (typeof v === 'string' ? getSafeErrorText(clean(v, redact)) : String(v)))
          .filter((v) => v.trim().length > 0);
        if (value.length > MAX_ENTRIES) items.push('[Truncated]');
        if (items.length > 0) push(entries, prefix, items.join(', '));
        return;
      }
      slice.forEach((v, i) =>
        collectText(
          v,
          prefix ? `${prefix}.${i}` : String(i),
          entries,
          redact,
          depth + 1,
          seen,
          budget,
        ),
      );
      if (value.length > MAX_ENTRIES) push(entries, prefix, '[Truncated]');
      return;
    }

    const toJSON = readProp(value, 'toJSON');
    if (typeof toJSON === 'function') {
      try {
        const serialized: unknown = toJSON.call(value);
        if (serialized !== value)
          return collectText(serialized, prefix, entries, redact, depth + 1, seen, budget);
      } catch {
        return push(entries, prefix, '[Unserializable]');
      }
    }

    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_ENTRIES)) {
      const nextPrefix = prefix
        ? `${prefix}.${getSafeErrorText(clean(key, redact))}`
        : getSafeErrorText(clean(key, redact));
      let entry: unknown;
      try {
        entry = (value as Record<string, unknown>)[key];
      } catch {
        push(entries, nextPrefix, '[Unreadable]');
        continue;
      }
      collectText(entry, nextPrefix, entries, redact, depth + 1, seen, budget);
    }
    if (keys.length > MAX_ENTRIES) push(entries, prefix, '[Truncated]');
  } finally {
    seen.delete(value);
  }
}

function formatPayload(value: unknown, redact?: Redactor): string | undefined {
  if (value == null || (typeof value === 'object' && isStream(value))) return undefined;
  const entries: string[] = [];
  collectText(value, '', entries, redact, 0, new Set(), { left: MAX_NODES });
  if (entries.length === 0) return undefined;
  const joined = clean(entries.join('; '), redact).trim();
  return joined.length > 0 ? joined.slice(0, MAX_DETAIL_CHARS) : undefined;
}

function extractErrorText(
  error: unknown,
  redact: Redactor | undefined,
  seen: Set<object>,
): string | undefined {
  if (error == null) return undefined;
  if (typeof error !== 'object') return formatPayload(error, redact);
  if (seen.has(error)) return undefined;
  seen.add(error);

  const response = readProp(error, 'response');
  const resObj = response != null && typeof response === 'object' ? response : undefined;
  for (const candidate of [
    resObj ? readProp(resObj, 'data') : undefined,
    readProp(error, 'details'),
    resObj ? readProp(resObj, 'bodyAsText') : undefined,
  ]) {
    const text = formatPayload(candidate, redact);
    if (text !== undefined) return text;
  }
  const message = readProp(error, 'message');
  if (typeof message === 'string') {
    const text = formatPayload(message, redact);
    if (text !== undefined) return text;
  }
  const cause = readProp(error, 'cause');
  const fromCause = cause !== undefined ? extractErrorText(cause, redact, seen) : undefined;
  if (fromCause !== undefined) return fromCause;

  const errors = readProp(error, 'errors');
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      const text = extractErrorText(entry, redact, seen);
      if (text !== undefined) return text;
    }
  }
  for (const field of ['code', 'name'] as const) {
    const value = readProp(error, field);
    if (typeof value === 'string') {
      const text = formatPayload(value, redact);
      if (text !== undefined) return text;
    }
  }
  return error instanceof Error ? undefined : formatPayload(error, redact);
}

function extractStatus(error: unknown, explicitStatus?: number): number | undefined {
  if (isStatus(explicitStatus)) return explicitStatus;
  const seen = new Set<object>();
  let current: unknown = error;
  while (current != null && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const { status } = getSafeErrorMetadata(current);
    if (status !== undefined) return status;
    current = readProp(current, 'cause');
  }
  return undefined;
}

/** Cleans provider text for server logs using an explicit redactor and any explicit secrets. */
export function cleanToolText(value: unknown, options?: ToolTextCleanOptions): string {
  return formatPayload(value, resolveRedactor(options?.redact, options?.secrets)) ?? '';
}

/** Logs a built-in tool failure with its tool name, HTTP status (when known), and cleaned text. */
export function logToolFailure({
  tool,
  message,
  level = 'error',
  status: explicitStatus,
  error,
  detail: explicitDetail,
  redact: explicitRedact,
  secrets,
  context,
}: ToolFailureLog): void {
  const redact = resolveRedactor(explicitRedact, secrets);
  const status = extractStatus(error, explicitStatus);
  const detail =
    (explicitDetail !== undefined ? formatPayload(explicitDetail, redact) : undefined) ??
    extractErrorText(error, redact, new Set());
  const parts: string[] = [];
  if (status !== undefined) parts.push(`status ${status}`);
  if (context) {
    for (const [key, value] of Object.entries(context)) {
      if (RESERVED_KEYS.has(key) || value === undefined) continue;
      const cleaned = formatPayload(value, redact);
      if (cleaned !== undefined) parts.push(`${key}: ${cleaned}`);
    }
  }
  const head =
    parts.length > 0 ? `[${tool}] ${message} (${parts.join(', ')})` : `[${tool}] ${message}`;
  logger[level]({
    message: detail !== undefined ? `${head}: ${detail}` : head,
    tool,
    ...(status !== undefined && { status }),
  });
}
