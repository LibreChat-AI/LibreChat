import type { ComponentType } from 'react';

export type ChartType =
  | 'bar'
  | 'hbar'
  | 'sbar'
  | 'shbar'
  | 'doughnut'
  | 'pie'
  | 'area'
  | 'line'
  | 'scatter';

/** What to plot: the reader's choice in the chart editor, or what the card chose from the rows. */
export interface ChartConfig {
  chartType: ChartType;
  /** The column along the x axis, or the one that names the slices of a pie. */
  xAxis: string;
  /** The columns to draw, each with its color. A pie and a doughnut have one. */
  yAxis: Array<{ color: string; column: string }>;
  title?: string;
}

export type Row = Record<string, unknown>;

/** What the host's chart receives. Rows are as the tool returned them, so a number may be text. */
export interface ClickHouseChartProps {
  rows: Row[];
  config: ChartConfig;
  /** The mode the card is drawn in, with `system` resolved. */
  mode: 'light' | 'dark';
}

/** What the host's actions for a query receive. */
export interface ClickHouseQueryActionsProps {
  /** The query's text, as the model wrote it. */
  query: string;
  /** The call's other arguments as text, such as the service or the database. */
  params: Record<string, string>;
}

export interface ClickHouseToolInfoOptions {
  /** Draws a query's rows. Without it the card has no Chart tab. */
  chart?: ComponentType<ClickHouseChartProps>;
  /** Draws the host's own actions beside a query, such as a button that opens it in an editor. */
  queryActions?: ComponentType<ClickHouseQueryActionsProps>;
}

export interface QueryMetrics {
  elapsed?: number;
  rowsRead?: number;
  bytesRead?: number;
  totalRows?: number;
}

export interface CostEntry {
  date: string;
  entityName: string;
  entityType: string;
  entityId: string;
  totalCHC: number;
  metrics: Record<string, number>;
}

export interface ParsedOutput {
  error: boolean;
  /** Neither a success nor a failure can be told from it, such as text that is not JSON. */
  unknown?: boolean;
  errorMessage?: string;
  /** What a tool that reported only "failed to …" was doing; empty when it did not say. */
  failedAction?: string;
  idleMessage?: string;
  rows?: Row[];
  keyValue?: Row;
  costs?: CostEntry[];
  metrics?: QueryMetrics;
  /** The output as text: formatted when it is JSON. */
  raw: string;
}
