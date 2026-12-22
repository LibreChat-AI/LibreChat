import { useCallback, useMemo } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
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

export const periodDays = { '24h': 1, '7d': 7, '30d': 30 } as const satisfies Record<
  InsightsPeriod,
  number
>;

// A local end-of-day selection can extend into tomorrow in UTC.
export function usageEnd(to: string, now: number): number {
  return Math.min(Date.parse(to), now);
}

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

/**
 * Applies an old Insights link's filters: the whole deployment when it asked for it, one agent
 * when it named one, every agent the viewer reads when it named several, since the picker
 * chooses one at a time. Returns whether the link carried any.
 */
export function useApplyInsightsLink(): (params: URLSearchParams) => boolean {
  const setFilters = useSetAtom(insightsFiltersAtom);
  return useCallback(
    (params: URLSearchParams) => {
      const agentIds = [...new Set(params.getAll('agentIds').filter(Boolean))];
      const scope = params.get('scope');
      let next: ScopeChoice | null = null;
      if (scope === 'all') {
        next = 'all';
      } else if (agentIds.length === 1) {
        next = `agent:${agentIds[0]}`;
      } else if (agentIds.length > 1 || scope === 'agents') {
        next = 'agents';
      }
      if (next != null) {
        const chosen = next;
        setFilters((current) => ({ ...current, scope: chosen }));
      }
      return next != null;
    },
    [setFilters],
  );
}
