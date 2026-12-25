import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  BarList,
  InfoHoverCard,
  RetryableError,
  Skeleton,
} from '@librechat/client';
import type {
  UsageKind,
  UsageSection,
  TInsightsResponse,
  TInsightsParams,
  UsagePeriod,
} from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useAuthContext, useLocalize } from '~/hooks';
import { periodDays, usageEnd } from '../state';
import { definitions, Metric } from './Item';
import Daily, { chartPeriod } from './Daily';
import Comparison from './Comparison';
import { exact } from '../format';
import Tools from './Tools';
import Card from '../Card';

const labels: Record<UsageKind, TranslationKeys> = {
  skill: 'com_ui_skills',
  prompt: 'com_ui_prompts',
  mcp: 'com_ui_mcp_servers',
  agent: 'com_ui_agents',
};

type Props = {
  fallback: ReactElement | null;
  range: TInsightsResponse['range'];
  period: TInsightsParams['range'];
  locale: string;
};

const day = 86400000;

export default function Sections({ range, period, locale, fallback }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  // Keep the query key stable through rerenders and retries.
  const end = useMemo(() => usageEnd(range.to, Date.now()), [range.to]);
  const days = period === '7d' || period === '30d' ? periodDays[period] : undefined;
  const selection: UsagePeriod = days
    ? { days }
    : { fromTimestamp: range.from, toTimestamp: new Date(end).toISOString() };
  const chart = chartPeriod(selection);
  const expired =
    !days && Math.floor(Date.parse(range.from) / day) < Math.floor(Date.now() / day) - 89;
  const query = useQuery<UsageSection[], { response?: { status?: number } }>(
    [QueryKeys.usageSections, user?.tenantId, user?.id, user?.role, selection, range.to],
    () => dataService.getUsageSections(selection),
    { enabled: !!user?.id && !expired, retry: false, cacheTime: 0, refetchOnMount: 'always' },
  );
  const status = query.error?.response?.status;
  if (!user?.id || status === 401 || status === 403 || status === 404) return fallback;
  if (expired)
    return <EmptyState icon={SectionIcons.insights} title={localize('com_ui_usage_expired')} />;
  if (query.isError || (query.isLoading && query.errorUpdatedAt > 0)) {
    return (
      <RetryableError
        title={localize('com_ui_item_error')}
        onRetry={() => void query.refetch()}
        isRetrying={query.isFetching}
        labels={{
          retry: localize('com_agents_error_retry'),
          retrying: localize('com_agents_error_retrying'),
          countdown: (seconds) => localize('com_agents_error_retry_countdown', { seconds }),
        }}
      />
    );
  }
  if (!query.data) return <Skeleton className="h-72 rounded-xl" />;
  const scope = JSON.stringify([user.tenantId, user.id, user.role, selection]);
  return (
    <section className="flex flex-col gap-3" aria-label={localize('com_ui_usage')}>
      <h2 className="text-text-primary mt-2 text-base font-semibold">{localize('com_ui_usage')}</h2>
      <div className="grid gap-3 @4xl/insights:grid-cols-2">
        {query.data.map(({ kind, uses, users, items, daily }) => (
          <Card
            key={kind}
            title={localize(labels[kind])}
            hint={
              <InfoHoverCard
                icon="info"
                label={localize('com_ui_item_about')}
                text={localize(definitions[kind]) + ' ' + localize('com_ui_usage_days_help')}
              />
            }
          >
            {!uses ? (
              <EmptyState icon={SectionIcons.insights} title={localize('com_ui_item_empty')} />
            ) : (
              <>
                <dl className="grid grid-cols-2 gap-2">
                  <Metric label={localize('com_ui_item_uses')} value={exact(uses, locale)} />
                  <Metric label={localize('com_ui_item_users')} value={exact(users, locale)} />
                </dl>
                <Daily daily={daily} {...chart} locale={locale} />
                <div className="mt-4">
                  <BarList
                    striped
                    label={localize(labels[kind])}
                    rows={items.map((item) => ({
                      id: item.itemId,
                      label: item.name,
                      value: item.uses,
                      display: exact(item.uses, locale),
                      detail: localize('com_insights_agent_users', { count: item.users }),
                    }))}
                  />
                </div>
              </>
            )}
          </Card>
        ))}
      </div>
      <Comparison key={scope} period={selection} locale={locale} />
      <Tools key={scope + ':tools'} period={selection} locale={locale} />
    </section>
  );
}
