import type { Row } from './types';

export interface ParsedInput {
  query?: string;
  params: Record<string, string>;
}

/** An object or an array, whose fields can be read without throwing. */
export const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null;

/**
 * Any value as text, without throwing. `String()` throws on an object whose `toString` and
 * `valueOf` yield no primitive, such as a cell of a Map or JSON column with a key of that name.
 */
export function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return '';
    }
  }
}

/** A tool's arguments, told apart into the query and the rest. Text that is not JSON yet, such
 *  as arguments still streaming, has neither. */
export function parseInput(raw: string): ParsedInput {
  const params: Record<string, string> = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { params };
  }
  if (!isRecord(parsed)) {
    return { params };
  }
  const query = parsed.query ?? parsed.sql;
  const known = typeof query === 'string';
  for (const [key, value] of Object.entries(parsed)) {
    if (!known || (key !== 'query' && key !== 'sql')) {
      params[key] = safeString(value);
    }
  }
  return { query: known ? query : undefined, params };
}
