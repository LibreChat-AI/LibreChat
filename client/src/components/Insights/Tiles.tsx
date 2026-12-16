import { ArrowDownRight, ArrowUpRight } from 'lucide-react';
import { Sparkbars, SegmentedMeter } from '@librechat/client';
import type { TInsightsPoint, TInsightsResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { change, compact, currency, currencyDigits, exact, percent } from './format';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

type Tile = {
  id: 'users' | 'conversations' | 'messages' | 'tokens' | 'spend';
  title: TranslationKeys;
  description: TranslationKeys;
  value: (data: TInsightsResponse['summary']) => number | null;
  trend?: (point: TInsightsPoint) => number;
  money?: boolean;
};

const users: Tile = {
  id: 'users',
  title: 'com_insights_active_users',
  description: 'com_insights_active_users_definition',
  value: (summary) => summary.totalUsers,
  trend: (point) => point.users,
};
const conversations: Tile = {
  id: 'conversations',
  title: 'com_insights_total_conversations',
  description: 'com_insights_conversations_definition',
  value: (summary) => summary.totalConversations,
  trend: (point) => point.conversations,
};
const messages: Tile = {
  id: 'messages',
  title: 'com_insights_messages',
  description: 'com_insights_messages_definition',
  value: (summary) => summary.totalMessages,
  trend: (point) => point.messages,
};
const tokens: Tile = {
  id: 'tokens',
  title: 'com_insights_total_tokens',
  description: 'com_insights_tokens_definition',
  value: (summary) => summary.totalTokens,
  trend: (point) => point.totalTokens,
};
const spend: Tile = {
  id: 'spend',
  title: 'com_insights_cost',
  description: 'com_insights_cost_definition',
  value: (summary) => summary.totalCost,
  money: true,
};

const money = (value: number, locale: string) => currency(value, locale, currencyDigits(value));

function Delta({
  current,
  previous,
  locale,
  neutral,
}: {
  current: number;
  previous: number;
  locale: string;
  /** Spend going up is not good news, so its change stays uncoloured. */
  neutral: boolean;
}) {
  const localize = useLocalize();
  const delta = change(current, previous);
  if (delta == null) {
    return current > 0 ? (
      <span className="text-text-secondary text-xs">{localize('com_insights_change_new')}</span>
    ) : null;
  }
  const rounded = Math.round(delta * 100);
  const value = percent(Math.abs(delta), locale);
  const Icon = rounded >= 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className={cn(
        'text-text-secondary inline-flex items-center gap-0.5 text-xs font-medium tabular-nums',
        !neutral && rounded > 0 && 'text-status-success',
        !neutral && rounded < 0 && 'text-status-error',
      )}
    >
      {rounded !== 0 && <Icon aria-hidden="true" className="size-3.5" />}
      <span aria-hidden="true">{rounded === 0 ? '0%' : value}</span>
      <span className="sr-only">
        {rounded === 0
          ? localize('com_insights_change_none')
          : localize(rounded > 0 ? 'com_insights_change_up' : 'com_insights_change_down', {
              value,
            })}
      </span>
    </span>
  );
}

/** The headline numbers, each against the same length of time just before. */
export default function Tiles({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const { totalCost, totalMessages } = data.summary;
  const recordedCost = totalCost ?? (totalMessages > 0 ? null : data.previous.totalCost);
  const tiles = [users, conversations, messages, recordedCost != null ? spend : tokens];
  return (
    <div className="grid grid-cols-2 gap-3 @5xl/insights:grid-cols-4">
      {tiles.map((tile) => {
        const value = tile.value(data.summary) ?? 0;
        const previous = tile.value(data.previous) ?? 0;
        const newUsers = tile.id === 'users' ? data.summary.newUsers : null;
        return (
          <section
            key={tile.id}
            aria-label={localize(tile.title)}
            className="border-chart-widget-stroke bg-chart-widget-surface flex min-w-0 flex-col overflow-hidden rounded-xl border p-3 @xl/insights:px-5 @xl/insights:pt-4 @xl/insights:pb-5"
          >
            <h2 className="text-text-primary truncate text-sm font-medium">
              {localize(tile.title)}
            </h2>
            {/* Two lines in a narrow tile rather than a cut-off sentence. */}
            <p className="text-text-secondary line-clamp-2 text-xs">{localize(tile.description)}</p>
            <div className="mt-3 flex flex-wrap items-baseline gap-x-2 @xl/insights:mt-4">
              <span className="text-text-primary text-xl leading-none font-semibold tabular-nums @xs/insights:text-2xl @xl/insights:text-3xl">
                <span aria-hidden="true">
                  {tile.money ? money(value, locale) : compact(value, locale)}
                </span>
                <span className="sr-only">
                  {tile.money ? money(value, locale) : exact(value, locale)}
                </span>
              </span>
              <Delta current={value} previous={previous} locale={locale} neutral={!!tile.money} />
            </div>
            <p className="text-text-secondary mt-1 text-xs">
              {newUsers != null
                ? localize('com_insights_new_users_count', { count: newUsers })
                : localize('com_insights_vs_previous_period', {
                    value: tile.money ? money(previous, locale) : compact(previous, locale),
                  })}
            </p>
            {/* The strips need a wide tile to read; a narrow one keeps the numbers. */}
            {tile.trend && (
              <Sparkbars
                values={data.timeline.map(tile.trend)}
                className="mt-4 hidden @xl/insights:flex"
              />
            )}
            {!tile.trend && (
              /** Spend has no daily series; its strip is the split by model instead. */
              <div className="mt-4 hidden h-6 items-end pb-2 @xl/insights:flex">
                <SegmentedMeter
                  max={Math.max(value, Number.EPSILON)}
                  segments={data.models.slice(0, 4).map((model, index) => ({
                    id: model.model,
                    value: model.cost ?? 0,
                    slot: index + 1,
                  }))}
                />
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
