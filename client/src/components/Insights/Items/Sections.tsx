import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  ErrorCard,
  BarList,
  InfoHoverCard,
  Skeleton,
} from '@librechat/client';
import type {
  UsageKind,
  UsageSection,
  TInsightsResponse,
  TInsightsParams,
} from 'librechat-data-provider';
import type { ReactElement } from 'react';
import type { TranslationKeys } from '~/hooks';
import useLoadFailure, { retryAction, useStaleFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize } from '~/hooks';
import { getResponseStatus } from '~/utils/errors';
import LoadError from '~/components/ui/LoadError';
import { definitions, Metric } from './Item';
import Daily, { chartPeriod } from './Daily';
import { useUsagePeriod } from './period';
import Comparison from './Comparison';
import { exact } from '../format';
import Fixes from './Fixes';
import Tools from './Tools';
import Card from '../Card';

const messages = {
  older: 'com_insights_older_activity',
  expired: 'com_insights_expired_activity',
  outside: 'com_insights_empty_period',
  unavailable: 'com_insights_no_runs',
} as const;

const labels: Record<UsageKind, TranslationKeys> = {
  skill: 'com_ui_skills',
  prompt: 'com_ui_prompts',
  mcp: 'com_ui_mcp_servers',
  agent: 'com_ui_agents',
};

type Props = {
  agentId?: string;
  active: boolean;
  fallback: ReactElement | null;
  range: TInsightsResponse['range'];
  period: TInsightsParams['range'];
  locale: string;
};

export default function Sections({ agentId, active, range, period, locale, fallback }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { selection, expired } = useUsagePeriod(range, period, agentId);
  const chart = chartPeriod(selection);
  const queryScope = JSON.stringify([user?.tenantId, user?.id, user?.role, selection, range.to]);
  const query = useQuery<UsageSection[], { response?: { status?: number } }>(
    [QueryKeys.usageSections, user?.tenantId, user?.id, user?.role, selection, range.to],
    () => dataService.getUsageSections(selection),
    { enabled: !!user?.id && !expired, retry: false, cacheTime: 0, refetchOnMount: 'always' },
  );
  const loadFailure = useLoadFailure(query, queryScope);
  const staleFailure = useStaleFailure(query, queryScope);
  const error = loadFailure?.error ?? staleFailure?.error ?? query.error;
  const status =
    (error as { response?: { status?: number } } | null)?.response?.status ??
    getResponseStatus(error);
  if (!user?.id || status === 401 || status === 403 || status === 404) return fallback;
  if (expired)
    return <EmptyState icon={SectionIcons.insights} title={localize('com_ui_usage_expired')} />;
  if (loadFailure) {
    return (
      <LoadError key={queryScope} title={localize('com_ui_item_error')} failure={loadFailure} />
    );
  }
  if (!query.data) return <Skeleton className="h-72 rounded-xl" />;
  const reason = agentId && query.data[0]?.empty;
  if (reason && !staleFailure) {
    // Charges may already be visible while the run is still in progress.
    const empty = active ? 'unavailable' : reason;
    return (
      <EmptyState
        icon={SectionIcons.insights}
        title={localize(messages[empty] ?? messages.unavailable)}
        description={empty === 'outside' ? localize('com_insights_empty_period_detail') : undefined}
      />
    );
  }
  const scope = JSON.stringify([user.tenantId, user.id, user.role, selection]);
  return (
    <section className="flex flex-col gap-3" aria-label={localize('com_ui_usage')}>
      {agentId && fallback && (
        <Fixes agentId={agentId} range={range} period={period} locale={locale} />
      )}
      <h2 className="text-text-primary mt-2 text-base font-semibold">{localize('com_ui_usage')}</h2>
      {staleFailure && (
        <ErrorCard
          message={localize('com_ui_item_error')}
          manualRetryFailed={staleFailure.manualRetryFailed}
          action={retryAction(staleFailure, localize('com_ui_retry'))}
        />
      )}
      <div className={agentId ? 'grid gap-3' : 'grid gap-3 @4xl/insights:grid-cols-2'}>
        {query.data.map(({ kind, uses, users, items, daily, failed, limited }) => (
          <Card
            key={kind}
            title={localize(agentId ? 'com_insights_runs' : labels[kind])}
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
                  <Metric
                    label={localize(agentId ? 'com_insights_total' : 'com_ui_item_uses')}
                    value={exact(uses, locale)}
                  />
                  {agentId && failed != null && (
                    <Metric label={localize('com_ui_failed')} value={exact(failed, locale)} />
                  )}
                  {!agentId && users != null && (
                    <Metric label={localize('com_ui_item_users')} value={exact(users, locale)} />
                  )}
                </dl>
                {limited && (
                  <EmptyState
                    icon={SectionIcons.insights}
                    title={localize('com_ui_item_limited')}
                  />
                )}
                {daily && <Daily daily={daily} {...chart} locale={locale} />}
                {!agentId && items && (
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
                )}
              </>
            )}
          </Card>
        ))}
      </div>
      {!agentId && <Comparison key={scope} period={selection} locale={locale} />}
      <Tools key={scope + ':tools'} period={selection} locale={locale} />
    </section>
  );
}
