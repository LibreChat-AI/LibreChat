import { useCallback, useMemo, useState } from 'react';
import { Clock, History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Alert,
  Button,
  Dropdown,
  EmptyState,
  Radio,
  TooltipAnchor,
  VirtualizedDataTable,
} from '@librechat/client';
import type { TableColumn } from '@librechat/client';
import type { ActivityResultFilter, ActivityRow, ActivityTone } from './activityRows';
import {
  useAllEventSubscriptions,
  useEventActivityFeed,
  useEventSetupAccess,
} from '~/data-provider/Events';
import { schedulesEnabled, fixedSchedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { useGetStartupConfig, useScheduleRunHistory, useSchedulesQuery } from '~/data-provider';
import { useAuthContext, useClockFormat, useHasAccess, useLocalize } from '~/hooks';
import { buildActivityRows, filterActivityRows } from './activityRows';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { ProviderIcon } from '~/components/Events/Provider';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import { OverflowTooltip } from '~/components/ui';
import { cn, getMessageTimestamp } from '~/utils';
import { FIXED_RUN_PARAM } from './fixed/route';
import { subscriptionTitle } from './items';

type ActivityScope = 'mine' | 'everyone';

const STATUS_PILL_CLASSES: Record<ActivityTone, string> = {
  success: 'bg-status-success-subtle text-status-success',
  error: 'bg-status-error-subtle text-status-error',
  warning: 'bg-status-warning-subtle text-status-warning',
  neutral: 'bg-surface-tertiary text-text-secondary',
};

const STATUS_DOT_CLASSES: Record<ActivityTone, string> = {
  success: 'bg-status-success',
  error: 'bg-status-error',
  warning: 'bg-status-warning',
  neutral: 'bg-text-tertiary',
};

/**
 * Automations Activity page (`/workspace/automations/activity`).
 * Shows every scheduled run and event trigger delivery newest-first in a `VirtualizedDataTable`,
 * with result and automation (`?automation=`) filters, managers' Mine/Everyone scope (`?scope=everyone`),
 * and dual cursor paging across schedules and event activity.
 */
export default function Activity() {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const mobile = useDrawerViewport();
  const { isAuthenticated } = useAuthContext();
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
      schedulesById,
      eventEntries,
      nameOf,
      localize,
    });
  }, [
    includeScheduleRuns,
    includeEventFeed,
    history.data?.pages,
    feed.data?.pages,
    schedulesById,
    nameOf,
    localize,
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

  const setScope = (next: string) => {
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

  const needsAccessCheck =
    isAuthenticated && eventsOn && ((!canSchedules && !canEvents) || requestedScope === 'everyone');
  const loading =
    (needsAccessCheck && access.isLoading) ||
    (includeScheduleRuns && (schedules.isLoading || history.isLoading)) ||
    (includeEventFeed && feed.isLoading);

  const accessFailed = needsAccessCheck && access.isError;
  const scheduleFailed =
    includeScheduleRuns && (schedules.isError || history.isError || nextPageError.history);
  const eventFailed =
    (includeEventFeed && (feed.isError || feedNextPageError)) ||
    (includeSubscriptions && subscriptions.isError);
  const failed = accessFailed || scheduleFailed || eventFailed;
  const retrying =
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

  const retry = () => {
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

  const columns = useMemo<TableColumn<ActivityRow, unknown>[]>(
    () => [
      {
        accessorKey: 'name',
        header: localize('com_ui_automations_col_automation'),
        enableSorting: false,
        meta: { isRowHeader: true, width: 42 },
        cell: ({ row }) => {
          const item = row.original;
          const ts = getMessageTimestamp(item.at, i18n.language, hour12);
          const detailed = (item.url != null && item.linkLabel != null) || item.detail !== '';
          return (
            <div
              data-testid="event-activity-entry"
              className="flex w-0 min-w-full items-center gap-3 py-1"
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
                <OverflowTooltip
                  description={[item.linkLabel, item.detail, item.extraNote]
                    .filter(Boolean)
                    .join(' · ')}
                  side="top"
                  focusOutline="hidden"
                  focusableWhenOverflowing
                  render={
                    <span
                      dir="auto"
                      className="text-text-secondary focus-visible:ring-text-primary rounded-xs text-xs focus-visible:ring-2 md:truncate"
                    >
                      <span className="max-md:block max-md:truncate">
                        {item.url != null && item.linkLabel != null ? (
                          <>
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="text-text-primary underline underline-offset-2"
                            >
                              {item.linkLabel}
                            </a>
                            {item.detail ? ` · ${item.detail}` : ''}
                          </>
                        ) : (
                          item.detail
                        )}
                        {ts != null && (
                          <span className="md:hidden">
                            {detailed ? ` · ${ts.relative}` : ts.relative}
                          </span>
                        )}
                      </span>
                      {item.extraNote != null && (
                        <span className="max-md:block max-md:break-words max-md:whitespace-normal">
                          {detailed && <span className="max-md:hidden"> · </span>}
                          {item.extraNote}
                        </span>
                      )}
                    </span>
                  }
                />
              </div>
            </div>
          );
        },
      },
      {
        accessorKey: 'statusLabel',
        header: localize('com_ui_automations_col_result'),
        enableSorting: false,
        meta: { width: 20 },
        cell: ({ row }) => {
          const { tone, statusLabel } = row.original;
          return (
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap',
                STATUS_PILL_CLASSES[tone],
              )}
            >
              <span
                aria-hidden="true"
                className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT_CLASSES[tone])}
              />
              {statusLabel}
            </span>
          );
        },
      },
      {
        accessorKey: 'at',
        header: localize('com_ui_automations_col_started'),
        enableSorting: false,
        meta: { width: 18, desktopOnly: true },
        cell: ({ row }) => {
          const ts = getMessageTimestamp(row.original.at, i18n.language, hour12);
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
        cell: ({ row }) => {
          const cid = row.original.conversationId;
          if (cid == null || cid === '') {
            return null;
          }
          const run = canReviewFixed ? row.original.fixedPauseRunId : undefined;
          const search = run ? `?${new URLSearchParams({ [FIXED_RUN_PARAM]: run })}` : '';
          return (
            <Button asChild variant="ghost" size="sm">
              <GuardedLink to={`/c/${encodeURIComponent(cid)}${search}`}>
                {localize(run ? 'com_ui_fixed_run_review' : 'com_ui_automations_open_chat')}
              </GuardedLink>
            </Button>
          );
        },
      },
    ],
    [localize, i18n.language, hour12, canReviewFixed],
  );

  const renderContent = () => {
    if (failed && allRows.length === 0) {
      return (
        <div className="flex flex-col items-start gap-2 pt-2">
          <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
          <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={retry}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      );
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
    const errorBanner = failed ? (
      <div className="mb-3 flex flex-col items-start gap-2">
        <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
        <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={retry}>
          {localize('com_ui_retry')}
        </Button>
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
            isLoading={loading}
            getRowId={(row) => row.id}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            fetchNextPage={fetchNextPage}
            config={{
              search: { enableSearch: false },
              selection: { enableRowSelection: false, showCheckboxes: false },
              virtualization: { rowHeight: 56 },
            }}
          />
          {hasNextPage && !loading && (
            <div className="mt-3 flex justify-center">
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

  return (
    <main
      data-testid="automations-activity-page"
      className="bg-surface-primary-alt text-text-primary flex h-full min-h-0 flex-col"
    >
      <header className="border-border-light shrink-0 border-b">
        <div className="mx-auto flex min-h-(--chrome-bar-h) w-full max-w-6xl flex-wrap items-center gap-2 px-4 py-2 md:px-6">
          {mobile && <OpenSidebar />}
          <h1 className="text-text-primary text-base font-semibold">
            {localize('com_ui_events_activity')}
          </h1>
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {canEveryone && !onlyEveryone && (
              <Radio
                value={scope}
                onChange={setScope}
                aria-label={localize('com_ui_automations_activity_scope')}
                options={[
                  { value: 'mine', label: localize('com_ui_automations_scope_mine') },
                  { value: 'everyone', label: localize('com_ui_automations_scope_everyone') },
                ]}
              />
            )}
            {scope === 'mine' && automationOptions.length > 1 && (
              <Dropdown
                value={selectedAutomation}
                onChange={setAutomation}
                ariaLabel={localize('com_ui_automations_filter_automation')}
                testId="activity-filter-automation"
                options={automationOptions}
              />
            )}
            <Dropdown
              value={resultFilter}
              onChange={(value) => setResultFilter(value as ActivityResultFilter)}
              ariaLabel={localize('com_ui_automations_filter_result')}
              testId="activity-filter-result"
              options={[
                { value: 'all', label: localize('com_ui_automations_all_results') },
                { value: 'success', label: localize('com_ui_automations_result_succeeded') },
                { value: 'failed', label: localize('com_ui_automations_result_failed') },
                { value: 'skipped', label: localize('com_ui_automations_result_skipped') },
              ]}
            />
          </div>
        </div>
      </header>
      <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col overflow-y-auto px-4 pt-5 pb-4 md:px-6">
        {renderContent()}
      </div>
    </main>
  );
}
