import type { ChartConfig, Row } from './types';

type Kind = 'string' | 'numeric' | 'date';

interface Column {
  name: string;
  kind: Kind;
}

/**
 * The colors a chart's series take, in order. They are data in a `ChartConfig`, for a chart that
 * may draw on a canvas, so they are values and not roles of the theme. They read on the card's
 * background in both modes.
 */
const CHART_COLORS = [
  '#f97316',
  '#3b82f6',
  '#10b981',
  '#8b5cf6',
  '#f59e0b',
  '#ef4444',
  '#06b6d4',
  '#ec4899',
];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}/;

/** Rows read to tell what a column holds. */
const SAMPLE_SIZE = 10;

function classifyValue(value: unknown): Kind {
  if (typeof value === 'number') {
    return 'numeric';
  }
  /* An object is no number and no date, and `String()` throws on some. */
  if (value === null || value === undefined || typeof value === 'object') {
    return 'string';
  }
  const text = String(value);
  if (text.trim().length > 0 && Number.isFinite(Number(text))) {
    return 'numeric';
  }
  return DATE_PATTERN.test(text) ? 'date' : 'string';
}

function classifyColumns(rows: Row[]): Column[] {
  return getColumnNames(rows).map((name) => {
    const kinds = new Set(
      rows
        .slice(0, SAMPLE_SIZE)
        .map((row) => row[name])
        .filter((value) => value !== null && value !== undefined)
        .map(classifyValue),
    );
    const [kind = 'string'] = kinds;
    return { name, kind: kinds.size === 1 ? kind : 'string' };
  });
}

export const getColumnNames = (rows: Row[]): string[] =>
  rows.length > 0 ? Object.keys(rows[0]) : [];

export const getNumericColumns = (rows: Row[]): string[] =>
  classifyColumns(rows)
    .filter(({ kind }) => kind === 'numeric')
    .map(({ name }) => name);

/** The columns to plot, each with the next color. */
export const colorColumns = (columns: string[]): ChartConfig['yAxis'] =>
  columns.map((column, i) => ({ color: CHART_COLORS[i % CHART_COLORS.length], column }));

/** A chart that suits the rows, or `null` when they hold nothing to plot. */
export function detectChart(rows: Row[]): ChartConfig | null {
  const columns = classifyColumns(rows);
  const named = (kind: Kind) => columns.filter((c) => c.kind === kind).map((c) => c.name);
  const strings = named('string');
  const numbers = named('numeric');
  const dates = named('date');

  if (numbers.length === 0) {
    return null;
  }
  if (dates.length === 1) {
    return {
      chartType: numbers.length > 3 ? 'line' : 'area',
      xAxis: dates[0],
      yAxis: colorColumns(numbers),
    };
  }
  if (strings.length === 1) {
    return {
      chartType: numbers.length === 1 && rows.length <= 8 ? 'doughnut' : 'bar',
      xAxis: strings[0],
      yAxis: colorColumns(numbers),
    };
  }
  if (strings.length === 0 && dates.length === 0 && numbers.length >= 2) {
    return { chartType: 'scatter', xAxis: numbers[0], yAxis: colorColumns([numbers[1]]) };
  }
  return null;
}
