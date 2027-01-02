import { useEffect, useId } from 'react';
import { useSetAtom } from 'jotai';
import { LockKeyhole } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { SystemRoles } from 'librechat-data-provider';
import { ErrorCard, Skeleton, EmptyState, SectionIcons } from '@librechat/client';
import type { TEndpointsConfig, TInsightsParams, TInsightsResponse } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  useInsightsAccessQuery,
  useGetEndpointsQuery,
  useGetStartupConfig,
  useInsightsQuery,
} from '~/data-provider';
import { insightsFiltersAtom, useApplyInsightsLink, useInsightsParams } from './state';
import useLoadFailure, { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useLocalize, usePageTitle } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { PanelContent, PanelHeader } from '~/components/ui';
import { Agents, Endpoints, Models } from './Usage';
import LoadError from '~/components/ui/LoadError';
import { Period, ScopePicker } from './Filters';
import Conversations from './Conversations';
import Sections from './Items/Sections';
import Fixes from './Items/Fixes';
import Activity from './Activity';
import Quality from './Quality';
import People from './People';
import Rhythm from './Rhythm';
import { cn } from '~/utils';
import Tiles from './Tiles';

const responseStatus = (error: unknown) =>
  (error as { response?: { status?: number } } | undefined)?.response?.status;

function Loading({ panel }: { panel: boolean }) {
  return (
    <div className={cn('flex flex-col gap-3', panel && 'px-3')} aria-hidden="true">
      <div className="grid grid-cols-2 gap-3 @5xl/insights:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-25.5 rounded-xl @xl/insights:h-41" />
        ))}
      </div>
      <Skeleton className="h-69.5 rounded-xl @xl/insights:h-84.5" />
      <div className="grid gap-3 @4xl/insights:grid-cols-3">
        {Array.from({ length: 3 }, (_, index) => (
          <Skeleton key={index} className="h-80 rounded-xl" />
        ))}
      </div>
    </div>
  );
}

/** The cards under the timeline, for the scope at hand: one agent needs no agent ranking, and
 *  only the whole deployment has endpoints to compare. */
function cards(
  data: TInsightsResponse,
  params: TInsightsParams,
  locale: string,
  narrow: boolean,
  endpointsConfig?: TEndpointsConfig,
) {
  const single = (params.agentIds?.length ?? 0) === 1;
  return [
    {
      id: 'models',
      node: <Models data={data} locale={locale} endpointsConfig={endpointsConfig} />,
    },
    ...(single ? [] : [{ id: 'agents', node: <Agents data={data} locale={locale} /> }]),
    ...(data.scope === 'all'
      ? [{ id: 'endpoints', node: <Endpoints data={data} locale={locale} /> }]
      : []),
    { id: 'rhythm', node: <Rhythm data={data} locale={locale} dense={narrow} /> },
    { id: 'quality', node: <Quality data={data} locale={locale} /> },
  ];
}

/**
 * One layout for the page, a phone and the side panel. Spacing, type, columns and chart heights
 * follow the width of the Insights container rather than the window, so a narrow panel on a wide
 * screen reads like a phone. The panel leaves out the conversation list.
 */
function Dashboard({
  data,
  params,
  locale,
  narrow,
  panel,
  usage,
  fixes,
  delegated,
  endpointsConfig,
}: {
  delegated: boolean;
  usage: ReactNode;
  fixes: ReactNode;
  data: TInsightsResponse;
  params: TInsightsParams;
  locale: string;
  narrow: boolean;
  panel: boolean;
  endpointsConfig?: TEndpointsConfig;
}) {
  const list = cards(data, params, locale, narrow, endpointsConfig).filter(
    (card) => !delegated || card.id === 'models',
  );
  /** Five cards read as three over two, with the heatmap taking the wider slot; four as a
   *  square; three as a row. */
  const columns = list.length === 4 ? '@4xl/insights:grid-cols-2' : '@4xl/insights:grid-cols-3';
  return (
    <div className={cn('flex flex-col gap-3', panel && 'px-3')}>
      <Tiles data={data} locale={locale} delegated={delegated} />
      {fixes}
      {!delegated && <Activity data={data} locale={locale} />}
      <div className={cn('grid gap-3', !delegated && columns)}>
        {list.map((card) => (
          <div
            key={card.id}
            className={cn(
              'grid min-w-0',
              list.length === 5 && card.id === 'rhythm' && '@4xl/insights:col-span-2',
            )}
          >
            {card.node}
          </div>
        ))}
      </div>
      {usage}
      {!delegated && <People data={data} locale={locale} dense={panel} />}
      {!delegated && !panel && (
        <Conversations
          key={JSON.stringify(params)}
          params={params}
          locale={locale}
          endpointsConfig={endpointsConfig}
        />
      )}
    </div>
  );
}

/**
 * Insights as a sidebar section: a page in the workspace, a compact panel beside the chat.
 * Both read the same filters, so switching presentation keeps the period and scope.
 */
export default function Insights() {
  const startup = useGetStartupConfig();
  const endpoints = useGetEndpointsQuery();
  return (
    <InsightsView
      usageEnabled={startup.data?.interface?.usageStats === true}
      endpointsConfig={endpoints.data}
    />
  );
}

export function InsightsView({
  usageEnabled,
  endpointsConfig,
}: {
  usageEnabled: boolean;
  endpointsConfig?: TEndpointsConfig;
}) {
  const localize = useLocalize();
  const headingId = useId();
  const workspace = useWorkspace();
  const mobile = useDrawerViewport();
  const { user } = useAuthContext();
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';
  const access = useInsightsAccessQuery(user?.id, { enabled: !!user });
  const scopes = access.data?.scopes ?? [];
  const params = useInsightsParams(scopes);
  const insights = useInsightsQuery(params, { enabled: scopes.length > 0, retry: false });
  const setFilters = useSetAtom(insightsFiltersAtom);
  const forbidden = insights.isError && responseStatus(insights.error) === 403;
  const data =
    forbidden || (insights.isError && responseStatus(insights.error) === 404)
      ? undefined
      : insights.data;
  const pickedAgent = (params.agentIds?.length ?? 0) > 0;
  const panel = !workspace;
  /** A phone and the side panel get short labels and the compact heatmap. */
  const narrow = panel || mobile;

  /** A link to the page with old filters on it applies them, then leaves a clean address. */
  const [search, setSearch] = useSearchParams();
  const applyLink = useApplyInsightsLink();
  useEffect(() => {
    if (!workspace || !applyLink(search)) {
      return;
    }
    const next = new URLSearchParams(search);
    next.delete('scope');
    next.delete('agentIds');
    setSearch(next, { replace: true });
  }, [applyLink, search, setSearch, workspace]);

  /** The page names the tab; beside the chat, the conversation keeps its own title. */
  usePageTitle(workspace ? localize('com_insights_title') : null);

  /** An agent picked earlier and since deleted or taken away answers 403; the widest scope the
   *  viewer holds takes its place, rather than a refusal no control can leave. */
  useEffect(() => {
    if (forbidden && pickedAgent) {
      setFilters((current) => ({ ...current, scope: null }));
    }
  }, [forbidden, pickedAgent, setFilters]);

  const paramsKey = JSON.stringify(params);
  const accessError = useLoadFailure(access, user?.id);
  const insightsError = useLoadFailure(insights, paramsKey);
  const refreshFailure = useQueryFailure(insights, paramsKey);
  const loading =
    // Keep the picker available, but never show another agent's figures under the selected name.
    (pickedAgent && insights.isPreviousData) ||
    (access.isLoading && !accessError) ||
    (scopes.length > 0 && insights.isLoading && !insightsError);
  const scope = data ? <ScopePicker scopes={scopes} agents={data.agents} dense={narrow} /> : null;
  /** Its place in the bar is held while the names load; on a phone it has a row of its own. */
  const scopeSlot =
    scope ??
    (loading ? (
      <Skeleton
        className={cn('rounded-lg', narrow ? 'h-11 w-full' : 'h-9 w-60')}
        aria-hidden="true"
      />
    ) : null);

  /** A failed refresh keeps the last figures, and says so above whatever they show. */
  const refreshError =
    data && refreshFailure ? (
      <ErrorCard
        className={cn('mb-3', panel && 'mx-3')}
        message={localize('com_insights_refresh_error')}
        manualRetryFailed={refreshFailure.manualRetryFailed}
        action={retryAction(refreshFailure, localize('com_ui_retry'))}
      />
    ) : null;

  const renderContent = () => {
    const accessStatus = responseStatus(accessError?.error ?? access.error);
    /** A lookup that failed is not a refusal: it says so and can be retried. A 403 or 404 is. */
    const barred = accessStatus === 403 || accessStatus === 404;
    if (accessError && !barred) {
      return <LoadError title={localize('com_insights_load_error')} failure={accessError} />;
    }
    /* A refresh that failed for any other reason keeps what the last answer allowed. */
    if ((access.isError && barred) || (access.data && scopes.length === 0)) {
      return (
        <EmptyState
          icon={LockKeyhole}
          title={localize('com_insights_no_access')}
          description={localize('com_insights_no_access_detail')}
        />
      );
    }
    if (!data && forbidden) {
      return <EmptyState icon={LockKeyhole} title={localize('com_insights_forbidden')} />;
    }
    if (insightsError && !data) {
      const refused = responseStatus(insightsError.error) === 403;
      return (
        <LoadError
          title={localize(refused ? 'com_insights_forbidden' : 'com_insights_load_error')}
          failure={insightsError}
        />
      );
    }
    if (!data) {
      return null;
    }
    /** Empty only when nothing happened in either window and nobody went quiet: a quiet
     *  period still has its comparison and the people who stopped. */
    const idle = (summary: TInsightsResponse['summary']) =>
      summary.totalMessages === 0 && summary.totalConversations === 0;
    const agentId =
      data.scope === 'agents' && params.scope === 'agents' && params.agentIds?.length === 1
        ? params.agentIds[0]
        : undefined;
    const quiet = idle(data.summary) && idle(data.previous) && data.churnedUsers.length === 0;
    const billed = (summary: TInsightsResponse['summary']) =>
      summary.totalTokens > 0 || summary.totalCost != null;
    const delegated =
      quiet &&
      data.scope === 'agents' &&
      (billed(data.summary) || billed(data.previous) || data.models.length > 0);
    const empty = quiet && !delegated;
    const fallback = empty ? (
      <EmptyState
        icon={SectionIcons.insights}
        title={localize('com_insights_empty_period')}
        description={localize('com_insights_empty_period_detail')}
      />
    ) : null;
    const counted =
      usageEnabled &&
      (agentId
        ? scopes.includes('agents')
        : data.scope === 'all' && params.scope === 'all' && scopes.includes('all')) &&
      !insights.isPreviousData &&
      !insights.isError;
    const disabled =
      agentId && !usageEnabled ? (
        <EmptyState
          icon={SectionIcons.insights}
          title={localize(
            user?.role === SystemRoles.ADMIN
              ? 'com_insights_usage_admin_off'
              : 'com_insights_usage_off',
          )}
        />
      ) : null;
    const usage = counted ? (
      <Sections
        agentId={agentId}
        active={!idle(data.summary) || billed(data.summary)}
        fallback={fallback}
        range={data.range}
        period={params.range}
        locale={locale}
      />
    ) : (
      disabled
    );
    if (empty) {
      return (
        <>
          {refreshError}
          {usage ?? fallback}
        </>
      );
    }
    /** The overview keeps its previous figures dimmed while the next period loads. */
    return (
      <div
        className={cn(
          'transition-opacity duration-200 motion-reduce:transition-none',
          insights.isPreviousData && 'opacity-50',
        )}
      >
        {refreshError}
        <Dashboard
          delegated={delegated}
          usage={usage}
          fixes={
            counted && (
              <Fixes agentId={agentId} range={data.range} period={params.range} locale={locale} />
            )
          }
          data={data}
          params={params}
          locale={locale}
          narrow={narrow}
          panel={panel}
          endpointsConfig={endpointsConfig}
        />
      </div>
    );
  };

  return (
    <div
      role="region"
      aria-labelledby={headingId}
      aria-busy={insights.isFetching}
      className={cn(
        '@container/insights flex h-full w-full min-w-0 flex-col overflow-hidden',
        panel && 'pt-2',
      )}
    >
      {/* On a page the scope sits in the bar, beside a phone's sidebar toggle; a wide page puts
        the period there too, and a phone gives it the row below. The panel stacks both. */}
      <PanelHeader
        title={localize('com_insights_title')}
        titleId={headingId}
        action={workspace && !mobile ? <Period locale={locale} /> : undefined}
        search={workspace ? scopeSlot : undefined}
        className={workspace ? '-mb-4' : undefined}
      >
        {narrow && (
          <div className="flex flex-col gap-2">
            {panel && scope}
            <Period locale={locale} dense />
          </div>
        )}
      </PanelHeader>
      <PanelContent isLoading={loading} skeleton={<Loading panel={panel} />}>
        {renderContent()}
      </PanelContent>
    </div>
  );
}
