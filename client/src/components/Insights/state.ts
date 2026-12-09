import { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import type { InsightsRange, InsightsScope, TInsightsParams } from 'librechat-data-provider';

export type InsightsPeriod = Exclude<InsightsRange, 'custom'>;

/** `all`, `agents`, or `agent:<id>` for one agent. */
export type ScopeChoice = InsightsScope | `agent:${string}`;

export type InsightsFilters = {
  range: InsightsPeriod;
  /** A picked window replaces the rolling period until a period is chosen again. */
  custom: { start: Date; end: Date } | null;
  /** `null` until the viewer picks, so the most inclusive scope they hold applies. */
  scope: ScopeChoice | null;
};

/** Shared by the panel and the page, so switching presentation keeps what was shown. */
export const insightsFiltersAtom = atom<InsightsFilters>({
  range: '7d',
  custom: null,
  scope: null,
});

export const periodDays: Record<InsightsPeriod, number> = { '24h': 1, '7d': 7, '30d': 30 };

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** The choice the viewer sees, resolved against the scopes they hold. */
export function resolveChoice(choice: ScopeChoice | null, scopes: InsightsScope[]): ScopeChoice {
  if (choice == null) {
    return scopes[0] ?? 'agents';
  }
  if (choice === 'all' && !scopes.includes('all')) {
    return 'agents';
  }
  return choice;
}

/** The request every card reads. */
export function useInsightsParams(scopes: InsightsScope[]): TInsightsParams {
  const filters = useAtomValue(insightsFiltersAtom);
  return useMemo(() => {
    const choice = resolveChoice(filters.scope, scopes);
    const params: TInsightsParams = choice.startsWith('agent:')
      ? { scope: 'agents', agentIds: [choice.slice('agent:'.length)], timeZone }
      : { scope: choice as InsightsScope, timeZone };
    if (filters.custom) {
      return {
        ...params,
        range: 'custom',
        fromTimestamp: filters.custom.start.toISOString(),
        toTimestamp: filters.custom.end.toISOString(),
      };
    }
    return { ...params, range: filters.range };
  }, [filters, scopes]);
}
