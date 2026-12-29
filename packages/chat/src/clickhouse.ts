/**
 * A card for the tools of a ClickHouse MCP server. It draws with Click UI, an optional peer: only
 * an app that imports this entry installs `@clickhouse/click-ui`. The entry itself stays light and
 * loads the card, Click UI and their styles when the first card is drawn.
 */
export { ClickHouseToolCard } from './components/clickhouse/Card';
export type { ClickHouseToolCardProps } from './components/clickhouse/Card';
export { clickHouseToolInfo, isClickHouseServer } from './components/clickhouse/info';
export { clickHouseToolLabel } from './components/clickhouse/names';
export type {
  ChartType,
  ChartConfig,
  ClickHouseChartProps,
  ClickHouseToolInfoOptions,
  ClickHouseQueryActionsProps,
} from './components/clickhouse/types';
