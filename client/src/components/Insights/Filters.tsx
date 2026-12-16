import { useMemo } from 'react';
import { useAtom } from 'jotai';
import { Bot, LayoutGrid } from 'lucide-react';
import { INSIGHTS_MAX_RANGE_DAYS } from 'librechat-data-provider';
import { ControlCombobox, DateRangePicker, Radio } from '@librechat/client';
import type { InsightsScope, TInsightsAgent } from 'librechat-data-provider';
import type { InsightsPeriod, ScopeChoice } from './state';
import { insightsFiltersAtom, resolveChoice } from './state';
import { agentAvatar } from './avatar';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The period: a rolling window from the presets, or the dates the calendar applied. */
export function Period({ locale, dense = false }: { locale: string; dense?: boolean }) {
  const localize = useLocalize();
  const [filters, setFilters] = useAtom(insightsFiltersAtom);
  return (
    <div className={cn('flex min-w-0 items-center gap-2', dense && 'w-full')}>
      <Radio
        fullWidth={dense}
        value={filters.custom ? '' : filters.range}
        onChange={(value) =>
          setFilters((current) => ({ ...current, range: value as InsightsPeriod, custom: null }))
        }
        aria-label={localize('com_insights_period')}
        /* A 40px touch target where the controls stack for a phone or the panel. */
        size={dense ? 'lg' : 'default'}
        className={dense ? 'h-11 min-w-0 flex-1' : 'h-9'}
        options={[
          {
            value: '24h',
            label: localize(dense ? 'com_insights_range_24_hours' : 'com_insights_last_24_hours'),
          },
          {
            value: '7d',
            label: localize(dense ? 'com_insights_range_7_days' : 'com_insights_last_7_days'),
          },
          {
            value: '30d',
            label: localize(dense ? 'com_insights_range_30_days' : 'com_insights_last_30_days'),
          },
        ]}
      />
      <DateRangePicker
        value={filters.custom ?? undefined}
        onApply={(range) => setFilters((current) => ({ ...current, custom: range }))}
        locale={locale}
        max={new Date()}
        maxDays={INSIGHTS_MAX_RANGE_DAYS}
        iconOnly={dense || !filters.custom}
        months={dense ? 1 : 2}
        align="end"
        size={dense ? 'default' : 'sm'}
        className={dense ? 'size-11' : undefined}
        labels={{
          trigger: localize('com_insights_choose_dates'),
          apply: localize('com_insights_apply'),
          cancel: localize('com_ui_cancel'),
          previous: localize('com_insights_previous_month'),
          next: localize('com_insights_next_month'),
          pickStart: localize('com_insights_pick_start'),
          pickEnd: localize('com_insights_pick_end', { days: INSIGHTS_MAX_RANGE_DAYS }),
        }}
      />
    </div>
  );
}

/** What the numbers cover: the whole deployment, every agent the viewer reads, or one agent. */
export function ScopePicker({
  scopes,
  agents,
  dense = false,
  unchosen = false,
}: {
  scopes: InsightsScope[];
  agents: TInsightsAgent[];
  dense?: boolean;
  unchosen?: boolean;
}) {
  const localize = useLocalize();
  const [filters, setFilters] = useAtom(insightsFiltersAtom);
  const choice = resolveChoice(filters.scope, scopes);
  const items = useMemo(() => {
    const icon = 'text-text-secondary size-4';
    const base = [
      ...(scopes.includes('all')
        ? [
            {
              value: 'all',
              label: localize('com_insights_scope_all'),
              icon: <LayoutGrid className={icon} aria-hidden="true" />,
            },
          ]
        : []),
      {
        value: 'agents',
        label: localize('com_insights_all_agents', { count: agents.length }),
        icon: <Bot className={icon} aria-hidden="true" />,
      },
    ];
    const named = new Map<string, number>();
    for (const agent of agents) {
      named.set(agent.name, (named.get(agent.name) ?? 0) + 1);
    }
    return [
      ...base,
      ...agents.map((agent) => ({
        value: `agent:${agent.id}`,
        /** Two agents with one name are told apart by the end of their id. */
        label:
          (named.get(agent.name) ?? 0) > 1 ? `${agent.name} (${agent.id.slice(-6)})` : agent.name,
        icon: agentAvatar(agent),
      })),
    ];
  }, [agents, localize, scopes]);
  const current = items.find((item) => item.value === choice) ?? items[0];
  const selected = unchosen ? null : current;

  return (
    <ControlCombobox
      selectedValue={selected?.value ?? ''}
      displayValue={selected?.label}
      SelectIcon={selected?.icon}
      items={items}
      setValue={(value) => setFilters((current) => ({ ...current, scope: value as ScopeChoice }))}
      ariaLabel={localize('com_insights_scope')}
      searchPlaceholder={localize('com_insights_search_agents')}
      selectPlaceholder={localize(unchosen ? 'com_insights_choose_scope' : 'com_insights_scope')}
      isCollapsed={false}
      showCarat
      portal
      placement="bottom-start"
      containerClassName={dense ? 'w-full' : 'w-60'}
      className={dense ? 'h-11' : undefined}
    />
  );
}
