import type { ToolInfo, ToolInfoMatcher } from '../partTypes';
import type { ClickHouseToolInfoOptions } from './types';
import { ClickHouseToolCard } from './Card';

/** Whether a tool's server is ClickHouse's, by the name the deployment gave it. */
export const isClickHouseServer = (domain?: string | null): boolean =>
  domain != null && /clickhouse/i.test(domain);

/**
 * Draws the tools of every ClickHouse server with `ClickHouseToolCard`. Pass the result as
 * `matchToolInfo`, and call this once, outside of a component: each call makes a new card, and a
 * card that is replaced loses its state.
 */
export function clickHouseToolInfo(options: ClickHouseToolInfoOptions = {}): ToolInfoMatcher {
  const Body: ToolInfo = (props) => <ClickHouseToolCard {...options} {...props} />;
  return ({ domain }) => (isClickHouseServer(domain) ? Body : undefined);
}
