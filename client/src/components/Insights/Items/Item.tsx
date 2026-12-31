import { useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import { CalendarDays } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  ErrorCard,
  Dropdown,
  InfoHoverCard,
  Skeleton,
} from '@librechat/client';
import type { UsageDays, UsageKind, UsageDetail, UsagePeriod } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import useLoadFailure, { retryAction, useStaleFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import { getResponseStatus } from '~/utils/errors';
import LoadError from '~/components/ui/LoadError';
import { formatRecentChatDate } from '../dates';
import Daily, { chartPeriod } from './Daily';
import { exact } from '../format';
import Card from '../Card';

export const definitions: Record<UsageKind, TranslationKeys> = {
  skill: 'com_ui_item_skill_help',
  prompt: 'com_ui_item_prompt_help',
  mcp: 'com_ui_item_mcp_help',
  agent: 'com_ui_item_agent_help',
};

type Props = { kind: UsageKind; itemId: string; initialPeriod?: UsagePeriod };

export default function Item(props: Props) {
  const { kind, itemId } = props;
  const { data } = useGetStartupConfig();
  if (!itemId || data?.interface?.usageStats !== true) return null;
  return <Report key={kind + ':' + itemId} {...props} />;
}

function Report({ kind, itemId, initialPeriod }: Props) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const selection = useMemo(() => atom<UsageDays | undefined>(undefined), []);
  const [days, setDays] = useAtom(selection);
  const period: UsagePeriod = days ? { days } : (initialPeriod ?? { days: 30 });
  const custom = initialPeriod && 'fromTimestamp' in initialPeriod ? initialPeriod : undefined;
  const options = [7, 30, 90].map((value) => ({
    value: String(value),
    label: localize('com_ui_item_days', { days: value }),
  }));
  if (custom) {
    options.unshift({ value: 'dashboard', label: localize('com_ui_usage_dashboard_period') });
  }
  const scope = JSON.stringify([user?.tenantId, user?.id, user?.role, kind, itemId, period]);
  const query = useQuery<UsageDetail, { response?: { status?: number } }>(
    [QueryKeys.itemUsage, user?.tenantId, user?.id, user?.role, kind, itemId, period],
    () => dataService.getItemUsage(kind, itemId, period),
    { enabled: !!user?.id, cacheTime: 0, retry: false, refetchOnMount: 'always' },
  );
  const loadFailure = useLoadFailure(query, scope);
  const staleFailure = useStaleFailure(query, scope);
  const error = loadFailure?.error ?? staleFailure?.error ?? query.error;
  const status =
    (error as { response?: { status?: number } } | null)?.response?.status ??
    getResponseStatus(error);
  if (!user?.id || status === 401 || status === 403 || status === 404) {
    return initialPeriod ? (
      <EmptyState icon={SectionIcons.insights} title={localize('com_ui_usage_unavailable')} />
    ) : null;
  }
  const title = localize('com_ui_usage');
  return (
    <Card
      title={title}
      className={!initialPeriod && (kind === 'prompt' || kind === 'skill') ? 'mt-4' : undefined}
      hint={
        <InfoHoverCard
          icon="info"
          label={localize('com_ui_item_about')}
          text={
            localize(definitions[kind]) +
            ' ' +
            localize('days' in period ? 'com_ui_item_period_help' : 'com_ui_usage_days_help')
          }
        />
      }
      action={
        <Dropdown
          icon={<CalendarDays className="size-4" aria-hidden />}
          variant="compact"
          ariaLabel={localize('com_insights_period')}
          value={'days' in period ? String(period.days) : 'dashboard'}
          onChange={(value) =>
            setDays(value === 'dashboard' ? undefined : (Number(value) as UsageDays))
          }
          options={options}
        />
      }
    >
      {loadFailure && (
        <LoadError key={scope} title={localize('com_ui_item_error')} failure={loadFailure} />
      )}
      {!loadFailure && !query.data && <Skeleton className="h-28 rounded-lg" />}
      {!loadFailure && query.data && (
        <>
          {staleFailure && (
            <ErrorCard
              inline
              className="mb-3"
              message={localize('com_ui_item_error')}
              manualRetryFailed={staleFailure.manualRetryFailed}
              action={retryAction(staleFailure, localize('com_ui_retry'))}
            />
          )}
          <Details data={query.data} period={period} />
        </>
      )}
    </Card>
  );
}

function Details({ data, period }: { data: UsageDetail; period: UsagePeriod }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  return (
    <>
      {data.uses === 0 ? (
        <EmptyState icon={SectionIcons.insights} title={localize('com_ui_item_empty')} />
      ) : (
        <>
          <dl className="grid grid-cols-3 gap-2">
            <Metric label={localize('com_ui_item_uses')} value={exact(data.uses, locale)} />
            <Metric label={localize('com_ui_item_users')} value={exact(data.users, locale)} />
            {!data.limited && data.lastUsed && (
              <Metric
                label={localize('com_ui_item_last')}
                value={formatRecentChatDate(data.lastUsed, locale)}
              />
            )}
          </dl>
          {data.limited ? (
            <EmptyState icon={SectionIcons.insights} title={localize('com_ui_item_limited')} />
          ) : (
            <Daily daily={data.daily} {...chartPeriod(period)} locale={locale} />
          )}
        </>
      )}
      {!data.limited && data.partial && (
        <p className="text-text-secondary mt-2 text-xs">{localize('com_ui_item_partial')}</p>
      )}
    </>
  );
}

export function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-text-secondary text-xs">{label}</dt>
      <dd className="text-text-primary mt-1 text-base font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
