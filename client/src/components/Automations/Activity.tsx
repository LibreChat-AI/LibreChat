import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Button,
  Chip,
  Dropdown,
  EmptyState,
  TooltipAnchor,
  VirtualizedDataTable,
} from '@librechat/client';
import {
  CircleCheck,
  Clock,
  Eye,
  History,
  Info,
  OctagonAlert,
  TriangleAlert,
  Workflow,
} from 'lucide-react';
import type { TableColumn } from '@librechat/client';
import type { ActivityResultFilter, ActivityRow } from './activityRows';
import type { WorkspaceTab } from '~/components/Workspace/Tabs';
import type { FilterGroup } from '~/components/ui';
import {
  useAllEventSubscriptions,
  useEventActivityFeed,
  useEventSetupAccess,
} from '~/data-provider/Events';
import {
  useGetRole,
  useSchedulesQuery,
  useGetStartupConfig,
  useScheduleRunHistory,
} from '~/data-provider';
import { schedulesEnabled, fixedSchedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { useAuthContext, useClockFormat, useHasAccess, useLocalize } from '~/hooks';
import { buildActivityRows, filterActivityRows } from './activityRows';
import { WorkspaceActions } from '~/components/Workspace/presentation';
import { leadingError, useKeptFailure } from '~/hooks/useLoadFailure';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { ProviderIcon } from '~/components/Events/Provider';
import WorkspaceShell from '~/components/Workspace/Shell';
import { FilterMenu, useRefresh } from '~/components/ui';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import { cn, getMessageTimestamp } from '~/utils';
import LoadError from '~/components/ui/LoadError';
import { FIXED_RUN_PARAM } from './fixed/route';
import { subscriptionTitle } from './items';
import { resultWords } from './results';
import Line from './Line';

type ActivityScope = 'mine' | 'everyone';

/** The icons toasts show for the tone of each result's chip. */
const resultIcons: Record<ActivityResultFilter, React.ReactNode> = {
  all: <Eye />,
  progress: <Info />,
  success: <CircleCheck />,
  failed: <OctagonAlert />,
  stopped: <Info />,
  skipped: <TriangleAlert />,
  missed: <TriangleAlert />,
};

/**
 * Automations Activity page (`/workspace/automations/activity`).
 * Shows every scheduled run and event trigger delivery newest-first in a `VirtualizedDataTable`,
 * with result and automation (`?automation=`) filters, managers' Mine/Everyone scope (`?scope=everyone`),
 * and dual cursor paging across schedules and event activity.
 */
function ActivityRuns() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const mobile = useDrawerViewport();
  const { isAuthenticated, user, roles } = useAuthContext();
  /** The query the auth context runs, read here only for whether it failed. */
  const role = useGetRole(user?.role ?? '', { enabled: false });
  const roleFailed = role.isError;
  const [params, setParams] = useSearchParams();
  const { data: startupConfig } = useGetStartupConfig();

  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const canSchedules = mayUseSchedules && schedulesEnabled(startupConfig?.interface?.schedules);
  const canReviewFixed = canSchedules && fixedSchedulesEnabled(startupConfig?.interface?.schedules);
  const eventsOn = startupConfig?.agentEventsEnabled === true;
  const mayUseEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const canEvents = mayUseEvents && eventsOn;

  const access = useEventSetupAccess(isAuthenticated && eventsOn);
  const canEveryone = eventsOn && access.data?.manage === true;
  const onlyEveryone = canEveryone && !canSchedules && !canEvents;
  const requestedScope = params.get('scope');
  const scope: ActivityScope =
    canEveryone && (onlyEveryone || requestedScope === 'everyone') ? 'everyone' : 'mine';
  const automationParam = params.get('automation') ?? 'all';
  const [resultFilter, setResultFilter] = useState<ActivityResultFilter>('all');
  const [nextPageError, setNextPageError] = useState<{
    history: boolean;
    feedScope: ActivityScope | null;
  }>({
    history: false,
    feedScope: null,
  });
  const feedNextPageError = nextPageError.feedScope === scope;

  const awaitingEveryoneAccess =
    isAuthenticated &&
    eventsOn &&
    requestedScope === 'everyone' &&
    (access.isLoading || access.isError);
  const includeScheduleRuns = !awaitingEveryoneAccess && canSchedules && scope === 'mine';
  const includeEventFeed =
    !awaitingEveryoneAccess && (scope === 'everyone' ? canEveryone : canEvents);
  const includeSubscriptions = !awaitingEveryoneAccess && canEvents && scope === 'mine';
  const schedules = useSchedulesQuery({ enabled: includeScheduleRuns });
  const history = useScheduleRunHistory(includeScheduleRuns);
  const subscriptions = useAllEventSubscriptions(includeSubscriptions);
  const feed = useEventActivityFeed(scope === 'everyone' ? 'tenant' : 'mine', includeEventFeed);
  const agents = useAgentsMap({ isAuthenticated, enabled: isAuthenticated });

  useRunSync(includeScheduleRuns ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);

  const nameOf = useCallback((agentId: string) => agents?.[agentId]?.name ?? undefined, [agents]);

  const schedulesById = useMemo(
    () => new Map((schedules.data?.schedules ?? []).map((schedule) => [schedule.id, schedule])),
    [schedules.data?.schedules],
  );

  const allRows = useMemo(() => {
    const scheduleRuns = includeScheduleRuns
      ? (history.data?.pages ?? []).flatMap((page) => page.runs)
      : [];
    const eventEntries = includeEventFeed
      ? (feed.data?.pages ?? []).flatMap((page) => page.activity)
      : [];
    return buildActivityRows({
      scheduleRuns,
      schedulesById: includeScheduleRuns ? schedulesById : new Map(),
      eventEntries,
      nameOf,
      localize,
      locale: i18n.language,
    });
  }, [
    includeScheduleRuns,
    includeEventFeed,
    history.data?.pages,
    feed.data?.pages,
    schedulesById,
    nameOf,
    localize,
    i18n.language,
  ]);

  const automationOptions = useMemo(() => {
    const options: Array<{ value: string; label: string }> = [
      { value: 'all', label: localize('com_ui_automations_all_automations') },
    ];
    if (includeScheduleRuns) {
      for (const schedule of schedules.data?.schedules ?? []) {
        options.push({ value: `schedule:${schedule.id}`, label: schedule.name });
      }
    }
    if (canEvents) {
      for (const sub of subscriptions.data?.subscriptions ?? []) {
        options.push({
          value: `event:${sub.id}`,
          label: subscriptionTitle(sub, localize),
        });
      }
    }
    if (
      automationParam !== 'all' &&
      automationParam !== '' &&
      !options.some((opt) => opt.value === automationParam)
    ) {
      const bareSchedule = schedulesById.get(automationParam);
      const bareSubscription = canEvents
        ? subscriptions.data?.subscriptions?.find((sub) => sub.id === automationParam)
        : undefined;
      if (bareSchedule != null) {
        options.push({ value: automationParam, label: bareSchedule.name });
      } else if (bareSubscription != null) {
        options.push({
          value: automationParam,
          label: subscriptionTitle(bareSubscription, localize),
        });
      } else {
        const retained = allRows.find(
          (row) => row.automationKey === automationParam || row.rawId === automationParam,
        );
        const fallbackLabel =
          retained?.name ??
          localize(
            automationParam.startsWith('event:')
              ? 'com_ui_events_subscription_deleted'
              : 'com_ui_automations_schedule_deleted',
          );
        options.push({ value: automationParam, label: fallbackLabel });
      }
    }
    return options;
  }, [
    includeScheduleRuns,
    canEvents,
    schedules.data?.schedules,
    subscriptions.data?.subscriptions,
    automationParam,
    schedulesById,
    allRows,
    localize,
  ]);

  const selectedAutomation =
    scope === 'everyone' || automationParam === '' ? 'all' : automationParam;

  const rows = useMemo(
    () => filterActivityRows(allRows, resultFilter, selectedAutomation),
    [allRows, resultFilter, selectedAutomation],
  );

  const setScope = (next: ActivityScope) => {
    setNextPageError({ history: false, feedScope: null });
    setParams((prev) => {
      const copy = new URLSearchParams(prev);
      if (next === 'everyone') {
        copy.set('scope', 'everyone');
        copy.delete('automation');
      } else {
        copy.delete('scope');
      }
      copy.delete('tab');
      return copy;
    });
  };

  const setAutomation = (next: string) => {
    setParams((prev) => {
      const copy = new URLSearchParams(prev);
      if (next === 'all') {
        copy.delete('automation');
      } else {
        copy.set('automation', next);
      }
      return copy;
    });
  };

  const hasFilters = resultFilter !== 'all' || selectedAutomation !== 'all';
  const choosesScope = canEveryone && !onlyEveryone;
  const choosesAutomation = scope === 'mine' && automationOptions.length > 1;
  const scopes: WorkspaceTab<ActivityScope>[] = [
    { id: 'mine', label: localize('com_ui_automations_scope_mine') },
    { id: 'everyone', label: localize('com_ui_automations_scope_everyone') },
  ];
  const resultOptions: Array<{ value: ActivityResultFilter; label: string }> = [
    { value: 'all', label: localize('com_ui_automations_all_results') },
    { value: 'progress', label: localize(resultWords.progress) },
    { value: 'success', label: localize(resultWords.ran) },
    { value: 'failed', label: localize(resultWords.failed) },
    { value: 'stopped', label: localize(resultWords.stopped) },
    { value: 'skipped', label: localize(resultWords.skipped) },
    { value: 'missed', label: localize(resultWords.missed) },
  ];
  const setResult = (value: string) => setResultFilter(value as ActivityResultFilter);
  const clearFilters = () => {
    setResultFilter('all');
    setAutomation('all');
  };
  /** The desktop toolbar's controls, in the one menu a phone has room for. */
  const filterMenu = () => {
    const groups: FilterGroup[] = [
      {
        id: 'result',
        label: localize('com_ui_automations_col_result'),
        value: resultFilter,
        options: resultOptions.map((option) => ({ ...option, icon: resultIcons[option.value] })),
        onChange: setResult,
      },
    ];
    /** Last, as the one group that can be long. */
    if (choosesAutomation) {
      groups.push({
        id: 'automation',
        label: localize('com_ui_automations_col_automation'),
        value: selectedAutomation,
        options: automationOptions.map((option) => {
          if (option.value === 'all') return { ...option, icon: <Eye /> };
          return { ...option, icon: option.value.startsWith('event:') ? <Workflow /> : <Clock /> };
        }),
        onChange: setAutomation,
      });
    }
    const active = (selectedAutomation !== 'all' ? 1 : 0) + (resultFilter !== 'all' ? 1 : 0);
    return <FilterMenu groups={groups} active={active} onClear={clearFilters} />;
  };

  /** Until the role and the managers' access are read, every right looks missing. */
  const rightsPending =
    startupConfig == null ||
    (!roleFailed && (user?.role == null || roles?.[user.role] == null)) ||
    (eventsOn && !canSchedules && !canEvents && access.isLoading);
  /** With a read that failed nobody is turned away: the server still decides what is listed. */
  const denied =
    !rightsPending && !roleFailed && !access.isError && !canSchedules && !canEvents && !canEveryone;

  const needsAccessCheck =
    isAuthenticated && eventsOn && ((!canSchedules && !canEvents) || requestedScope === 'everyone');
  const loading =
    rightsPending ||
    (needsAccessCheck && access.isLoading) ||
    (includeScheduleRuns && (schedules.isLoading || history.isLoading)) ||
    (includeEventFeed && feed.isLoading);

  const accessFailed = needsAccessCheck && access.isError;
  const scheduleFailed =
    includeScheduleRuns && (schedules.isError || history.isError || nextPageError.history);
  const eventFailed =
    (includeEventFeed && (feed.isError || feedNextPageError)) ||
    (includeSubscriptions && subscriptions.isError);
  /** With no role read, no right is known and nothing is asked for: that is no empty list. */
  const rightsFailed = roleFailed && !canSchedules && !canEvents && !canEveryone;
  const isError = rightsFailed || accessFailed || scheduleFailed || eventFailed;
  /* Only the requests of the scope on screen, which are the ones Retry asks: a query left behind
     in the other scope keeps its error. */
  const loadError = leadingError(
    rightsFailed ? role.error : null,
    accessFailed ? access.error : null,
    includeScheduleRuns ? schedules.error : null,
    includeScheduleRuns ? history.error : null,
    includeEventFeed ? feed.error : null,
    includeSubscriptions ? subscriptions.error : null,
  );
  const retrying =
    (rightsFailed && role.isFetching) ||
    (needsAccessCheck && access.isFetching) ||
    schedules.isFetching ||
    history.isFetching ||
    history.isFetchingNextPage ||
    (includeSubscriptions && subscriptions.isFetching) ||
    feed.isFetching ||
    feed.isFetchingNextPage;

  const hasNextPage =
    (includeScheduleRuns && history.hasNextPage === true) ||
    (includeEventFeed && feed.hasNextPage === true);
  const isFetchingNextPage =
    (includeScheduleRuns && history.isFetchingNextPage) ||
    (includeEventFeed && feed.isFetchingNextPage);

  const fetchNextPage = useCallback(async () => {
    const tasks: Array<Promise<unknown>> = [];
    if (includeScheduleRuns && history.hasNextPage === true) {
      setNextPageError((prev) => (prev.history ? { ...prev, history: false } : prev));
      tasks.push(
        Promise.resolve(history.fetchNextPage()).then((res) => {
          if (res?.isError) {
            setNextPageError((prev) => ({ ...prev, history: true }));
          }
        }),
      );
    }
    if (includeEventFeed && feed.hasNextPage === true) {
      const requestScope = scope;
      setNextPageError((prev) =>
        prev.feedScope === requestScope ? { ...prev, feedScope: null } : prev,
      );
      tasks.push(
        Promise.resolve(feed.fetchNextPage()).then((res) => {
          if (res?.isError) {
            setNextPageError((prev) => ({ ...prev, feedScope: requestScope }));
          }
        }),
      );
    }
    await Promise.all(tasks);
  }, [includeScheduleRuns, includeEventFeed, scope, history, feed]);

  const refetch = () => {
    if (rightsFailed) {
      void role.refetch();
    }
    if (accessFailed) {
      void access.refetch();
    }
    if (includeScheduleRuns) {
      if (schedules.isError) void schedules.refetch();
      if (nextPageError.history && history.hasNextPage === true) {
        setNextPageError((prev) => ({ ...prev, history: false }));
        void Promise.resolve(history.fetchNextPage()).then((res) => {
          if (res?.isError) {
            setNextPageError((prev) => ({ ...prev, history: true }));
          }
        });
      } else if (history.isError) {
        void history.refetch();
      }
    }
    if (includeSubscriptions && subscriptions.isError) {
      void subscriptions.refetch();
    }
    if (includeEventFeed) {
      if (feedNextPageError && feed.hasNextPage === true) {
        const requestScope = scope;
        setNextPageError((prev) => ({ ...prev, feedScope: null }));
        void Promise.resolve(feed.fetchNextPage()).then((res) => {
          if (res?.isError) {
            setNextPageError((prev) => ({ ...prev, feedScope: requestScope }));
          }
        });
      } else if (feed.isError) {
        void feed.refetch();
      }
    }
  };
  const retry = useRefresh({ isError, isFetching: retrying, refetch }, scope);
  const failure = useKeptFailure(loadError, retry);

  const columns = useMemo<TableColumn<ActivityRow, unknown>[]>(() => {
    const reviews = (item: ActivityRow) => canReviewFixed && item.fixedPauseRunId != null;
    const openChat = (item: ActivityRow) => {
      const cid = item.conversationId;
      if (cid == null || cid === '') {
        return null;
      }
      const run = reviews(item) ? item.fixedPauseRunId : undefined;
      const search = run ? `?${new URLSearchParams({ [FIXED_RUN_PARAM]: run })}` : '';
      return (
        <Button
          asChild
          variant="ghost"
          size="sm"
          className={cn(
            mobile && '-ms-3 mt-1 self-start',
            mobile &&
              run &&
              'h-auto min-h-9 max-w-[calc(100%+1.5rem)] text-start whitespace-normal',
          )}
        >
          <GuardedLink to={`/c/${encodeURIComponent(cid)}${search}`}>
            {localize(run ? 'com_ui_fixed_run_review' : 'com_ui_automations_open_chat')}
          </GuardedLink>
        </Button>
      );
    };
    const startOf = (item: ActivityRow) =>
      item.waits ? null : getMessageTimestamp(item.at, i18n.language, hour12);
    const all: TableColumn<ActivityRow, unknown>[] = [
      {
        accessorKey: 'name',
        header: localize('com_ui_automations_col_automation'),
        enableSorting: false,
        meta: mobile
          ? { isRowHeader: true, className: 'w-full overflow-visible align-top' }
          : { isRowHeader: true, width: 42 },
        cell: ({ row }) => {
          const item = row.original;
          return (
            <div
              data-testid="event-activity-entry"
              className={cn(
                'flex w-0 min-w-full gap-3 py-1',
                mobile ? 'items-start' : 'items-center',
              )}
            >
              <span
                aria-hidden="true"
                className="bg-surface-tertiary text-text-primary flex size-7 shrink-0 items-center justify-center rounded-md"
              >
                {item.kind === 'event' ? (
                  <ProviderIcon provider={item.provider ?? 'webhook'} className="size-3.5" />
                ) : (
                  <Clock className="size-3.5" aria-hidden="true" />
                )}
              </span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span dir="auto" className="text-text-primary truncate text-sm font-medium">
                  {item.name}
                </span>
                <Line item={item} phone={mobile} />
                {/* Longer than any result, so beside one it would take the width of every name. */}
                {mobile && reviews(item) && openChat(item)}
              </div>
            </div>
          );
        },
      },
      {
        accessorKey: 'statusLabel',
        header: localize('com_ui_automations_col_result'),
        enableSorting: false,
        meta: mobile ? { className: 'max-w-none overflow-visible align-top' } : { width: 20 },
        cell: ({ row }) => {
          const { tone, statusLabel } = row.original;
          const chip = <Chip tone={tone}>{statusLabel}</Chip>;
          if (!mobile) {
            return chip;
          }
          const ts = startOf(row.original);
          return (
            <div className="flex flex-col items-start py-1">
              {chip}
              {ts != null && (
                <time dateTime={ts.iso} className="text-text-secondary mt-1 text-xs tabular-nums">
                  {ts.relative}
                </time>
              )}
              {!reviews(row.original) && openChat(row.original)}
            </div>
          );
        },
      },
      {
        accessorKey: 'at',
        header: localize('com_ui_automations_col_started'),
        enableSorting: false,
        meta: { width: 18, desktopOnly: true },
        cell: ({ row }) => {
          const ts = startOf(row.original);
          if (ts == null) {
            return null;
          }
          return (
            <TooltipAnchor
              description={ts.absolute}
              render={
                <time dateTime={ts.iso} className="text-text-secondary text-sm tabular-nums">
                  {ts.relative}
                </time>
              }
            />
          );
        },
      },
      {
        accessorKey: 'conversationId',
        header: () => <span className="sr-only">{localize('com_ui_automations_col_chat')}</span>,
        enableSorting: false,
        meta: { width: 20, className: 'text-end' },
        cell: ({ row }) => openChat(row.original),
      },
    ];
    /* On a phone the chat is opened from below the result, so the names get the width. */
    return mobile ? all.slice(0, 2) : all;
  }, [localize, i18n.language, hour12, canReviewFixed, mobile]);

  const renderContent = () => {
    if (failure && allRows.length === 0) {
      return <LoadError title={localize('com_ui_automations_activity_error')} failure={failure} />;
    }
    if (!loading && allRows.length === 0) {
      return (
        <EmptyState
          icon={History}
          title={localize('com_ui_automations_activity_empty_title')}
          description={localize('com_ui_automations_activity_empty_description')}
        />
      );
    }
    const errorBanner = failure ? (
      <div className="mb-3">
        <LoadError beside title={localize('com_ui_automations_activity_error')} failure={failure} />
      </div>
    ) : null;

    if (!loading && rows.length === 0 && hasFilters) {
      return (
        <>
          {errorBanner}
          <div className="flex flex-col items-center gap-3">
            <EmptyState
              icon={History}
              title={localize('com_ui_no_results_found')}
              description={localize('com_ui_automations_activity_none_match')}
            />
            {hasNextPage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
              >
                {localize('com_ui_events_activity_more')}
              </Button>
            )}
          </div>
        </>
      );
    }
    return (
      <>
        {errorBanner}
        <div className="flex min-h-0 flex-1 flex-col">
          <VirtualizedDataTable
            columns={columns}
            data={rows}
            className="max-h-none"
            surface="page"
            isLoading={loading}
            getRowId={(row) => row.id}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            fetchNextPage={fetchNextPage}
            config={{
              search: { enableSearch: false },
              selection: { enableRowSelection: false, showCheckboxes: false },
              virtualization: { rowHeight: mobile ? 80 : 56, measureRows: mobile },
            }}
          />
          {hasNextPage && !loading && (
            <div className="my-3 flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
              >
                {localize('com_ui_events_activity_more')}
              </Button>
            </div>
          )}
        </div>
      </>
    );
  };

  /* The automations section says it for both layouts, as it does for any section. */
  if (denied) {
    return <Navigate to="/workspace/automations" replace />;
  }

  return (
    <section
      className="flex h-full min-h-0 flex-col"
      aria-label={localize('com_ui_events_activity')}
    >
      <WorkspaceActions>
        {mobile ? (
          filterMenu()
        ) : (
          <>
            {choosesAutomation && (
              <Dropdown
                value={selectedAutomation}
                onChange={setAutomation}
                ariaLabel={localize('com_ui_automations_filter_automation')}
                shape="default"
                testId="activity-filter-automation"
                options={automationOptions}
              />
            )}
            <Dropdown
              value={resultFilter}
              onChange={setResult}
              ariaLabel={localize('com_ui_automations_filter_result')}
              shape="default"
              testId="activity-filter-result"
              options={resultOptions}
            />
          </>
        )}
      </WorkspaceActions>
      <WorkspaceTabs
        label={localize('com_ui_automations_activity_scope')}
        tabs={choosesScope ? scopes : scopes.filter(({ id }) => id === scope)}
        selected={scope}
        onSelect={setScope}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-5">{renderContent()}</div>
      </WorkspaceTabs>
    </section>
  );
}

/** `/workspace/automations/activity`: every run, in the same frame as the other full pages. */
export default function Activity() {
  const localize = useLocalize();
  return (
    <div data-testid="automations-activity-page" className="h-full min-h-0">
      <WorkspaceShell section="activity" title={localize('com_ui_events_activity')}>
        <ActivityRuns />
      </WorkspaceShell>
    </div>
  );
}
