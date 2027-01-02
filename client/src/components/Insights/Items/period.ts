import { useMemo } from 'react';
import type { TInsightsParams, TInsightsResponse, UsagePeriod } from 'librechat-data-provider';
import { periodDays, usageEnd } from '../state';

const day = 86400000;

/** The dashboard's period as the usage reports take it, and whether it began before they reach. */
export function useUsagePeriod(
  range: TInsightsResponse['range'],
  period: TInsightsParams['range'],
  agentId?: string,
): { selection: UsagePeriod; expired: boolean } {
  // Keep the query key stable through rerenders and retries.
  const end = useMemo(() => usageEnd(range.to, Date.now()), [range.to]);
  const days = period === '7d' || period === '30d' ? periodDays[period] : undefined;
  const dates = days
    ? { days }
    : { fromTimestamp: range.from, toTimestamp: new Date(end).toISOString() };
  return {
    selection: agentId ? { ...dates, scope: 'agents', agentIds: agentId } : dates,
    expired: !days && Math.floor(Date.parse(range.from) / day) < Math.floor(Date.now() / day) - 89,
  };
}
