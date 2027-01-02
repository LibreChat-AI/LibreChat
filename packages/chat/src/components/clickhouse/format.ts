import type { Row } from './types';

/** The two words `formatValue` shows for a boolean, in the reader's language. */
export type BooleanLabels = { yes: string; no: string };

type JsonReviver = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

const INTEGER = /^-?\d+$/;

/**
 * Parses JSON while keeping integers outside IEEE-754 safe range as their exact text, so 64-bit
 * ClickHouse values do not lose digits.
 */
export function parseJson(text: string): unknown {
  const reviver: JsonReviver = (_key, value, context) => {
    if (
      typeof value === 'number' &&
      context?.source !== undefined &&
      INTEGER.test(context.source) &&
      !Number.isSafeInteger(value)
    ) {
      return context.source;
    }
    return value;
  };
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

export function formatJson(text: string): string {
  try {
    return JSON.stringify(parseJson(text), null, 2);
  } catch {
    return text;
  }
}

export function formatElapsed(seconds: number): string {
  if (seconds < 0.001) {
    return `${(seconds * 1_000_000).toFixed(0)}µs`;
  }
  if (seconds < 1) {
    return `${(seconds * 1000).toFixed(1)}ms`;
  }
  return `${seconds.toFixed(3)}s`;
}

export function formatBytes(bytes: number): string {
  const KiB = 1024;
  const MiB = KiB * KiB;
  const GiB = MiB * KiB;
  if (bytes >= GiB) {
    return `${(bytes / GiB).toFixed(2)} GiB`;
  }
  if (bytes >= MiB) {
    return `${(bytes / MiB).toFixed(2)} MiB`;
  }
  return `${(bytes / KiB).toFixed(2)} KiB`;
}

/** An amount of ClickHouse credits. */
export function formatCredits(value: number): string {
  if (value === 0) {
    return '0 CHC';
  }
  if (value > 0 && value < 0.001) {
    return '<0.001 CHC';
  }
  return `${value.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 })} CHC`;
}

/** Share one formatter across a batch of cells, then let the next batch pick up locale changes. */
let numbers: Intl.NumberFormat | undefined;

/** Every digit of a number, grouped for the reader. `toLocaleString` rounds to three decimals by
 *  itself, which shows `0.00001` as `0`. */
function formatNumber(value: number): string {
  const text = String(value);
  if (text.includes('e')) {
    return text;
  }
  if (!numbers) {
    numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 });
    queueMicrotask(() => {
      numbers = undefined;
    });
  }
  return numbers.format(value);
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,](\d+))?/;

/** The parts `toLocaleString` writes, so a time reads the same with a fraction as without. */
const TIME_PARTS = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** A timestamp in the reader's own zone and format. A `Date` ends at milliseconds and its text at
 *  seconds, so the fraction is put back as it was sent, unless it is zero. */
function formatTimestamp(text: string): string {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    return text;
  }
  const fraction = TIMESTAMP.exec(text)?.[1] ?? '';
  if (/^0*$/.test(fraction)) {
    return date.toLocaleString();
  }
  /* `toLocaleString` writes a plain space where the parts have a narrow one. */
  return TIME_PARTS.formatToParts(date)
    .map(({ type, value }) => (type === 'second' ? `${value}.${fraction}` : value))
    .join('')
    .replace(/\u202f/g, ' ');
}

export function formatValue(value: unknown, labels: BooleanLabels): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? labels.yes : labels.no;
  }
  if (typeof value === 'number') {
    return formatNumber(value);
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return formatTimestamp(value);
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** Whether a field has anything to show in a list of fields. */
export const isFilled = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== '';

/** What a row calls itself, when it has a name of any kind. */
export function getRowLabel(row: Row): string | undefined {
  for (const key of ['name', 'title', 'label', 'id']) {
    const value = row[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}
