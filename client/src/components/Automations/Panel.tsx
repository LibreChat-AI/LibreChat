import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Clock, History, Pencil, Plug, ShieldCheck, Webhook, Workflow, X } from 'lucide-react';
import {
  Alert,
  Button,
  Chip,
  EmptyState,
  FilterInput,
  Skeleton,
  TooltipAnchor,
} from '@librechat/client';
import type { ConnectionProvider, Subscription } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { AutomationsPanelTarget } from './state';
import type { CreateTrigger } from './CreateMenu';
import type { LocalizeFunction } from '~/common';
import type { AutomationItem } from './items';
import {
  useAllEventSubscriptions,
  useEventConnections,
  useEventGrantStates,
  useEventSetupAccess,
} from '~/data-provider/Events';
import useLoadFailure, { joinFailures, leadingError, useKeptFailure } from '~/hooks/useLoadFailure';
import { useAuthContext, useClockFormat, useHasAccess, useLocalize, useWeekStart } from '~/hooks';
import { PanelContent, PanelFooter, PanelHeader, useRefresh } from '~/components/ui';
import useMissingServers from '~/components/SidePanel/Schedules/useMissingServers';
import { sourceLabels, useConnectionText } from '~/components/Events/Provider';
import { scheduleLastRunKey } from '~/components/SidePanel/Schedules/errors';
import { automationsAgentFilterAtom, automationsTargetAtom } from './state';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import { eventItem, filterItems, groupItems, scheduleItem } from './items';
import { ACTIVITY_PATH, activityHref } from '~/components/Workspace/paths';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { useGetStartupConfig, useSchedulesQuery } from '~/data-provider';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import { useOpenEventConnections } from '~/components/Events/state';
import { useWorkspace } from '~/components/Workspace/presentation';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { TileSkeletons } from '~/components/Workspace/Skeletons';
import { Tile, TileGrid } from '~/components/Workspace/Tile';
import CreateMenu, { offeredProviders } from './CreateMenu';
import SchedulePanelEditor from './SchedulePanelEditor';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import LoadError from '~/components/ui/LoadError';
import EventPanelEditor from './EventPanelEditor';
import { useLiveAnnouncer } from '~/Providers';
import { cn } from '~/utils';
import Fix from './Fix';
import Row from './Row';

function tileIcon(item: AutomationItem): LucideIcon {
  if (item.kind === 'schedule') {
    return Clock;
  }
  if (item.provider === 'webhook') {
    return Webhook;
  }
  return Workflow;
}

function renderTileBadge(item: AutomationItem, localize: LocalizeFunction) {
  if (item.attention != null) {
    return (
      <Chip tone={item.attention.tone} className="shrink-0">
        {item.attention.label}
      </Chip>
    );
  }
  if (!item.enabled) {
    return (
      <span className="text-text-tertiary shrink-0 text-xs">
        {localize('com_ui_automations_state_off')}
      </span>
    );
  }
  return (
    <span className="text-text-tertiary shrink-0 text-xs tabular-nums">
      {item.next ?? localize('com_ui_automations_state_on')}
    </span>
  );
}

function ListSkeleton() {
  const workspace = useWorkspace();
  if (workspace) {
    return <TileSkeletons />;
  }
  return (
    <div className="flex flex-col gap-1 px-2">
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="flex items-center gap-3 py-2">
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Automations side panel and workspace section.
 * Lists the viewer's schedules and event triggers in Needs attention, Schedules, and Event triggers
 * groups, and opens schedules and event subscriptions directly in-panel (or full page in workspace mode).
 */
export default function AutomationsPanel() {
  const { data: startupConfig } = useGetStartupConfig();
  const localize = useLocalize();
  const titleId = useId();
  if (startupConfig?.automationsUnavailable === 'clustered') {
    return (
      <section aria-labelledby={titleId} className="flex h-full w-full flex-col pt-2">
        <PanelHeader title={localize('com_ui_automations')} titleId={titleId} />
        <PanelContent isLoading={false} skeleton={null} className="px-3 pb-3">
          <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>
        </PanelContent>
      </section>
    );
  }
  return <AvailableAutomations config={startupConfig} />;
}

function AvailableAutomations({
  config: startupConfig,
}: {
  config: ReturnType<typeof useGetStartupConfig>['data'];
}) {
  const localize = useLocalize();
  const titleId = useId();
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const openEventConnections = useOpenEventConnections();
  const [params, setParams] = useSearchParams();
  const workspace = useWorkspace();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const weekStartsOn = useWeekStart();
  const connectionText = useConnectionText();
  const { isAuthenticated } = useAuthContext();
  const { announcePolite } = useLiveAnnouncer();

  const mayUseSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.USE,
  });
  const mayCreateSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const canSchedules = mayUseSchedules && schedulesEnabled(startupConfig?.interface?.schedules);
  const canCreateSchedules = canSchedules && mayCreateSchedules;

  const eventsOn = startupConfig?.agentEventsEnabled === true;
  const mayUseEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.USE,
  });
  const mayCreateEvents = useHasAccess({
    permissionType: PermissionTypes.AGENT_EVENTS,
    permission: Permissions.CREATE,
  });
  const canEvents = mayUseEvents && eventsOn;
  const canCreateEvents = canEvents && mayCreateEvents;

  const schedules = useSchedulesQuery({ enabled: canSchedules });
  const subscriptions = useAllEventSubscriptions(canEvents);
  const connections = useEventConnections(canEvents);
  const access = useEventSetupAccess(isAuthenticated && eventsOn);
  const agents = useAgentsMap({ isAuthenticated, enabled: isAuthenticated });
  const grantStates = useEventGrantStates(canEvents);

  const [acted, setActed] = useState<ReadonlyMap<string, string>>(new Map());
  const missing = useMissingServers(canSchedules ? schedules.data?.schedules : undefined, acted);
  const noteActed = ({ schedule }: AutomationItem) => {
    if (schedule == null) return;
    setActed((previous) => new Map(previous).set(schedule.id, scheduleLastRunKey(schedule)));
  };

  useRunSync(canSchedules ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);

  const [atomAgentFilter, setAtomAgentFilter] = useAtom(automationsAgentFilterAtom);
  const [pendingTarget, setPendingTarget] = useAtom(automationsTargetAtom);
  const urlAgentFilter = workspace ? params.get('agent') : null;
  const agentFilter = urlAgentFilter ?? atomAgentFilter;
  const clearAgentFilter = useCallback(() => {
    setAtomAgentFilter(null);
    if (workspace && params.has('agent')) {
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('agent');
        return next;
      });
    }
  }, [setAtomAgentFilter, workspace, params, setParams]);

  const [search, setSearch] = useState('');
  const [rowError, setRowError] = useState<string | null>(null);
  const [editor, setEditor] = useState<AutomationsPanelTarget | null>(null);
  const [grantItem, setGrantItem] = useState<AutomationItem | null>(null);

  const panelRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<{ kind: AutomationItem['kind']; id: string } | null>(null);
  const lastSubscriptionRef = useRef<Subscription | undefined>(undefined);
  const grantTriggerRef = useRef<HTMLButtonElement | null>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const connectionsTriggerRef = useRef<HTMLButtonElement>(null);
  const lastAnnouncedQueryRef = useRef('');

  useEffect(() => {
    if (workspace || pendingTarget == null) {
      return;
    }
    pendingFocusRef.current = { kind: pendingTarget.kind, id: pendingTarget.id };
    setEditor(pendingTarget);
    setPendingTarget(null);
  }, [workspace, pendingTarget, setPendingTarget]);

  const nameOf = useCallback((agentId: string) => agents?.[agentId]?.name ?? '', [agents]);
  const describe = (item: AutomationItem) =>
    [item.when, nameOf(item.agentId)].filter(Boolean).join(' · ');

  const connectionChoices = useMemo(() => connections.data ?? [], [connections.data]);
  const items = useMemo<AutomationItem[]>(() => {
    const next: AutomationItem[] = [];
    if (canSchedules) {
      for (const schedule of schedules.data?.schedules ?? []) {
        next.push(
          scheduleItem(
            schedule,
            localize,
            i18n.language,
            hour12,
            weekStartsOn,
            missing.get(schedule.id),
          ),
        );
      }
    }
    if (canEvents) {
      const decided = subscriptions.data?.actors;
      for (const sub of subscriptions.data?.subscriptions ?? []) {
        next.push(
          eventItem(
            sub,
            connectionChoices,
            decided,
            connectionText,
            localize,
            grantStates.get(sub.id),
          ),
        );
      }
    }
    return next;
  }, [
    canSchedules,
    canEvents,
    schedules.data?.schedules,
    subscriptions.data?.subscriptions,
    subscriptions.data?.actors,
    connectionChoices,
    connectionText,
    grantStates,
    missing,
    localize,
    i18n.language,
    hour12,
    weekStartsOn,
  ]);

  const shown = useMemo(
    () => filterItems(items, search, nameOf, agentFilter),
    [items, search, nameOf, agentFilter],
  );
  const grouped = useMemo(() => groupItems(shown), [shown]);

  const trimmedQuery = search.trim();
  useEffect(() => {
    if (items.length === 0 && search !== '') {
      setSearch('');
    }
  }, [items.length, search]);

  useEffect(() => {
    if (trimmedQuery === '') {
      lastAnnouncedQueryRef.current = '';
      return;
    }
    if (trimmedQuery === lastAnnouncedQueryRef.current) {
      return;
    }
    lastAnnouncedQueryRef.current = trimmedQuery;
    announcePolite({
      message: localize(
        shown.length === 1 ? 'com_ui_search_result_count' : 'com_ui_search_results_count',
        { count: shown.length },
      ),
    });
  }, [trimmedQuery, shown.length, announcePolite, localize]);

  const focusAfterDelete = useCallback((deletedId: string, deletedKind: AutomationItem['kind']) => {
    const container = panelRef.current;
    if (container != null) {
      const rows = Array.from(
        container.querySelectorAll<HTMLElement>('[data-testid="automation-row"]'),
      );
      const index = rows.findIndex(
        (row) =>
          row.dataset.automationId === deletedId && row.dataset.automationKind === deletedKind,
      );
      const nextRow = rows[index + 1] ?? rows[index - 1];
      const nextButton = nextRow?.querySelector<HTMLButtonElement>('button');
      if (nextButton != null) {
        nextButton.focus();
        return;
      }
    }
    if (createTriggerRef.current?.isConnected) {
      createTriggerRef.current.focus();
      return;
    }
    container?.focus();
  }, []);

  const loading =
    (canSchedules && schedules.isLoading) ||
    (canEvents && (subscriptions.isLoading || connections.isLoading));
  /* Failed with nothing to show. Retry asks these and their errors decide whether it does so by
     itself, so a refused refresh of another list is neither asked again nor in the way. */
  const unanswered = [
    ...(canSchedules ? [schedules] : []),
    ...(canEvents ? [subscriptions, connections] : []),
  ].filter((query) => query.isError && query.data == null);
  const isError = unanswered.length > 0;
  const retrying = schedules.isFetching || subscriptions.isFetching || connections.isFetching;
  const loadError = leadingError(...unanswered.map((query) => query.error));
  const refetch = () => unanswered.forEach((query) => void query.refetch());
  const retry = useRefresh({ isError, isFetching: retrying, refetch });
  const failure = useKeptFailure(loadError, retry);
  /* The event editor needs only these two, and keeps its failure while they are asked again. */
  const connectionsFailure = useLoadFailure(connections);
  const subscriptionsFailure = useLoadFailure(subscriptions);

  const maxPerUser = schedules.data?.limits.maxPerUser;
  /** A finished one has given its place back. */
  const unfinished = schedules.data?.schedules.filter((schedule) => schedule.finishedAt == null);
  const atScheduleLimit = maxPerUser !== undefined && (unfinished?.length ?? 0) >= maxPerUser;
  const canSetup =
    eventsOn &&
    (canEvents || access.isError || access.data?.read === true || access.data?.manage === true);

  const handleOpenItem = useCallback(
    (item: AutomationItem) => {
      setRowError(null);
      if (item.kind === 'schedule') {
        if (workspace) {
          askBeforeLeaving(() => navigate(activityHref(`schedule=${encodeURIComponent(item.id)}`)));
          return;
        }
        pendingFocusRef.current = { kind: 'schedule', id: item.id };
        setEditor({ kind: 'schedule', id: item.id });
        return;
      }
      if (workspace) {
        askBeforeLeaving(() =>
          navigate(activityHref(`subscription=${encodeURIComponent(item.id)}`)),
        );
        return;
      }
      pendingFocusRef.current = { kind: 'event', id: item.id };
      setEditor({ kind: 'event', id: item.id });
    },
    [workspace, askBeforeLeaving, navigate],
  );

  const handlePickCreate = useCallback(
    (trigger: CreateTrigger) => {
      setRowError(null);
      if (trigger === 'schedule') {
        if (workspace) {
          const query = new URLSearchParams({ schedule: 'new' });
          if (agentFilter) {
            query.set('agent', agentFilter);
          }
          askBeforeLeaving(() => navigate(activityHref(query.toString())));
          return;
        }
        pendingFocusRef.current = { kind: 'schedule', id: 'new' };
        setEditor({ kind: 'schedule', id: 'new', agentId: agentFilter ?? undefined });
        return;
      }
      if (workspace) {
        const query = new URLSearchParams({ subscription: 'new', provider: trigger });
        if (agentFilter) {
          query.set('agent', agentFilter);
        }
        askBeforeLeaving(() => navigate(activityHref(query.toString())));
        return;
      }
      pendingFocusRef.current = { kind: 'event', id: 'new' };
      setEditor({
        kind: 'event',
        id: 'new',
        provider: trigger,
        agentId: agentFilter ?? undefined,
      });
    },
    [workspace, askBeforeLeaving, navigate, agentFilter],
  );

  const handleConnect = useCallback(
    (provider: ConnectionProvider) => {
      openEventConnections({
        provider,
        trigger: createTriggerRef.current,
        openDialog: true,
      });
    },
    [openEventConnections],
  );

  const sections = [
    {
      key: 'attention',
      title: localize('com_ui_automations_group_attention'),
      list: grouped.attention,
    },
    {
      key: 'schedules',
      title: localize('com_ui_automations_group_schedules'),
      list: grouped.schedules,
    },
    {
      key: 'events',
      title: localize('com_ui_automations_group_events'),
      list: grouped.events,
    },
  ].filter((section) => section.list.length > 0);

  const headerAction = (
    <div className="flex items-center gap-2">
      {workspace && (
        <>
          <Button asChild variant="ghost" size="sm">
            <GuardedLink to={ACTIVITY_PATH}>
              <History className="size-4" aria-hidden="true" />
              {localize('com_ui_events_activity')}
            </GuardedLink>
          </Button>
          {canSetup && (
            <Button
              ref={connectionsTriggerRef}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                openEventConnections({
                  trigger: connectionsTriggerRef.current,
                  openDialog: false,
                })
              }
            >
              <Plug className="size-4" aria-hidden="true" />
              {localize('com_ui_events_connections')}
            </Button>
          )}
        </>
      )}
      <CreateMenu
        canSchedule={canCreateSchedules}
        atScheduleLimit={atScheduleLimit}
        canEvents={canCreateEvents}
        canSetup={canSetup}
        connections={connectionChoices}
        triggerRef={createTriggerRef}
        onPick={handlePickCreate}
        onConnect={handleConnect}
      />
    </div>
  );

  const renderList = () => {
    if (shown.length === 0) {
      return (
        <EmptyState
          icon={Workflow}
          title={localize('com_ui_no_results_found')}
          description={localize('com_ui_automations_none_match')}
        />
      );
    }
    if (workspace) {
      return (
        <TileGrid label={localize('com_ui_automations')}>
          {shown.map((item) => {
            if (item.kind === 'event' && item.subscription != null) {
              return (
                <Tile
                  key={`${item.kind}:${item.id}`}
                  icon={tileIcon(item)}
                  title={item.name}
                  description={describe(item)}
                  badge={renderTileBadge(item, localize)}
                  actionsGutter="pe-20"
                  actions={
                    <div className="flex items-center gap-1">
                      <TooltipAnchor
                        description={localize('com_ui_events_grant_title')}
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-button-sm"
                            aria-label={`${localize('com_ui_events_grant_title')}: ${item.name}`}
                            onClick={(event) => {
                              grantTriggerRef.current = event.currentTarget;
                              setGrantItem(item);
                            }}
                          >
                            <ShieldCheck className="size-4" aria-hidden="true" />
                          </Button>
                        }
                      />
                      <TooltipAnchor
                        description={localize(canCreateEvents ? 'com_ui_edit' : 'com_ui_open')}
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-button-sm"
                            aria-label={`${localize(canCreateEvents ? 'com_ui_edit' : 'com_ui_open')}: ${item.name}`}
                            onClick={() => handleOpenItem(item)}
                          >
                            <Pencil className="size-4" aria-hidden="true" />
                          </Button>
                        }
                      />
                    </div>
                  }
                />
              );
            }
            return (
              <Tile
                key={`${item.kind}:${item.id}`}
                icon={tileIcon(item)}
                title={item.name}
                description={describe(item)}
                badge={renderTileBadge(item, localize)}
                actionsGutter="pe-32"
                actions={
                  canCreateSchedules && item.schedule != null && item.missing?.step != null ? (
                    <Fix
                      schedule={item.schedule}
                      missing={item.missing}
                      step={item.missing.step}
                      onActed={() => noteActed(item)}
                    />
                  ) : undefined
                }
                onClick={() => handleOpenItem(item)}
              />
            );
          })}
        </TileGrid>
      );
    }
    return sections.map((section) => (
      <section
        key={section.key}
        aria-labelledby={`${titleId}-${section.key}`}
        className="mb-3 last:mb-0"
      >
        <h3
          id={`${titleId}-${section.key}`}
          className="text-text-secondary text-2xs px-2 pb-1 font-medium tracking-wide uppercase"
        >
          {section.title}
        </h3>
        <ul className="flex flex-col gap-px">
          {section.list.map((item) => (
            <Row
              key={`${item.kind}:${item.id}`}
              item={item}
              agentName={nameOf(item.agentId)}
              canWrite={item.kind === 'schedule' ? canCreateSchedules : canCreateEvents}
              canDelete={item.kind === 'schedule' ? canCreateSchedules : canEvents}
              onOpen={() => handleOpenItem(item)}
              onDeleted={() => focusAfterDelete(item.id, item.kind)}
              onError={setRowError}
              onActed={() => noteActed(item)}
            />
          ))}
        </ul>
      </section>
    ));
  };

  /** Names what the New automation menu offers this viewer in this setup, nothing more. */
  const describeTriggers = () => {
    const scheduled = canCreateSchedules && !atScheduleLimit;
    const providers = offeredProviders({
      canEvents: canCreateEvents,
      canSetup,
      connections: connectionChoices,
    });
    if (providers.length === 0) {
      return scheduled ? localize('com_ui_automations_empty_schedule') : undefined;
    }
    const sources = new Intl.ListFormat(i18n.language, { type: 'disjunction' }).format(
      providers.map((provider) =>
        localize(
          provider === 'webhook' ? 'com_ui_automations_source_webhook' : sourceLabels[provider],
        ),
      ),
    );
    return localize(
      scheduled ? 'com_ui_automations_empty_schedule_events' : 'com_ui_automations_empty_events',
      { 0: sources },
    );
  };

  const renderBody = () => {
    if (failure && items.length === 0) {
      return <LoadError title={localize('com_ui_automations_load_error')} failure={failure} />;
    }
    if (items.length === 0) {
      return (
        <EmptyState
          icon={Workflow}
          title={localize('com_ui_automations_empty_title')}
          description={describeTriggers()}
        />
      );
    }
    return (
      <>
        {failure && (
          <div className="mb-3">
            <LoadError beside title={localize('com_ui_automations_load_error')} failure={failure} />
          </div>
        )}
        {renderList()}
      </>
    );
  };

  const restoreFocusAfterEditor = useCallback(
    (target: { kind: AutomationItem['kind']; id: string } | null) => {
      requestAnimationFrame(() => {
        const container = panelRef.current;
        if (target != null && target.id !== 'new' && container != null) {
          const match = container.querySelector<HTMLButtonElement>(
            `[data-automation-id="${CSS.escape(target.id)}"][data-automation-kind="${target.kind}"] button`,
          );
          if (match != null) {
            match.focus();
            return;
          }
        }
        if (createTriggerRef.current?.isConnected) {
          createTriggerRef.current.focus();
          return;
        }
        container?.focus();
      });
    },
    [],
  );

  if (!workspace && editor != null) {
    if (editor.kind === 'schedule') {
      const editingSchedule =
        editor.id === 'new'
          ? undefined
          : schedules.data?.schedules.find((schedule) => schedule.id === editor.id);
      return (
        <SchedulePanelEditor
          key={`schedule:${editor.id}`}
          schedule={editingSchedule}
          agentId={editor.agentId ?? agentFilter ?? undefined}
          consentEnabled={schedules.data?.limits.mcpConsent === true}
          onBack={() => {
            const target = pendingFocusRef.current;
            pendingFocusRef.current = null;
            setEditor(null);
            restoreFocusAfterEditor(target);
          }}
          onDeleted={() => {
            pendingFocusRef.current = null;
            setEditor(null);
            restoreFocusAfterEditor(null);
          }}
        />
      );
    }

    const liveSubscription =
      editor.id === 'new'
        ? undefined
        : subscriptions.data?.subscriptions.find((sub) => sub.id === editor.id);
    if (liveSubscription != null) {
      lastSubscriptionRef.current = liveSubscription;
    } else if (editor.id === 'new' || lastSubscriptionRef.current?.id !== editor.id) {
      lastSubscriptionRef.current = undefined;
    }
    const editingSubscription = liveSubscription ?? lastSubscriptionRef.current;
    const subscriptionRemoved =
      editor.id !== 'new' && liveSubscription == null && lastSubscriptionRef.current != null;
    const eventConnectionsLoading = connections.data == null && connections.isLoading;
    const editorFailure = joinFailures(
      connectionsFailure,
      editor.id !== 'new' && editingSubscription == null ? subscriptionsFailure : null,
    );
    if (
      editorFailure == null &&
      ((editor.id !== 'new' && editingSubscription == null && subscriptions.isLoading) ||
        eventConnectionsLoading)
    ) {
      return (
        <section
          aria-labelledby={titleId}
          data-testid="automations-panel"
          className="flex h-full w-full flex-col overflow-hidden pt-2"
        >
          <PanelHeader title={localize('com_ui_automations')} titleId={titleId} />
          <PanelContent isLoading={true} skeleton={<ListSkeleton />} className="px-3 pb-3">
            {null}
          </PanelContent>
        </section>
      );
    }
    if (editorFailure) {
      return (
        <section
          aria-labelledby={titleId}
          data-testid="automations-panel"
          className="flex h-full w-full flex-col overflow-hidden pt-2"
        >
          <PanelHeader
            title={localize('com_ui_automations')}
            titleId={titleId}
            action={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  pendingFocusRef.current = null;
                  lastSubscriptionRef.current = undefined;
                  setEditor(null);
                  restoreFocusAfterEditor(null);
                }}
              >
                {localize('com_ui_back')}
              </Button>
            }
          />
          <PanelContent isLoading={false} skeleton={null} className="px-3 pb-3">
            <LoadError
              title={localize(
                editor.id === 'new'
                  ? 'com_ui_automations_load_error'
                  : 'com_ui_automations_item_load_error',
              )}
              failure={editorFailure}
            />
          </PanelContent>
        </section>
      );
    }
    if (editor.id !== 'new' && editingSubscription == null) {
      return (
        <section
          aria-labelledby={titleId}
          data-testid="automations-panel"
          className="flex h-full w-full flex-col overflow-hidden pt-2"
        >
          <PanelHeader
            title={localize('com_ui_automations')}
            titleId={titleId}
            action={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  pendingFocusRef.current = null;
                  setEditor(null);
                  restoreFocusAfterEditor(null);
                }}
              >
                {localize('com_ui_back')}
              </Button>
            }
          />
          <PanelContent isLoading={false} skeleton={null} className="px-3 pb-3">
            <EmptyState
              icon={Workflow}
              title={localize('com_ui_automations_event_not_found')}
              description={localize('com_ui_automations_event_not_found_description')}
            />
          </PanelContent>
        </section>
      );
    }
    const resolvedEventAgentId = editor.agentId ?? agentFilter ?? undefined;
    return (
      <EventPanelEditor
        key={
          editor.id === 'new'
            ? `event:new:${editor.provider ?? ''}:${resolvedEventAgentId ?? ''}`
            : `event:${editor.id}`
        }
        subscription={editingSubscription}
        initialProvider={editor.provider}
        agentId={resolvedEventAgentId}
        connections={connectionChoices}
        decided={subscriptions.data?.actors}
        placeholders={subscriptions.data?.placeholders === true}
        ruleLimit={subscriptions.data?.rules}
        manualRuns={
          subscriptions.data?.manualRuns === true && subscriptions.data?.recorded !== false
        }
        removed={subscriptionRemoved}
        onBack={() => {
          const target = pendingFocusRef.current;
          pendingFocusRef.current = null;
          lastSubscriptionRef.current = undefined;
          setEditor(null);
          restoreFocusAfterEditor(target);
        }}
        onDeleted={() => {
          pendingFocusRef.current = null;
          lastSubscriptionRef.current = undefined;
          setEditor(null);
          restoreFocusAfterEditor(null);
        }}
      />
    );
  }

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-testid="automations-panel"
      className={cn(
        'flex h-full w-full flex-col overflow-hidden pt-2 outline-hidden',
        workspace && 'pt-0',
      )}
    >
      <PanelHeader
        title={localize('com_ui_automations')}
        titleId={titleId}
        action={headerAction}
        search={
          loading || failure != null || items.length > 0 ? (
            <div role="search">
              <FilterInput
                inputId="automations-panel-filter"
                label={localize('com_ui_automations_search')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          ) : undefined
        }
      >
        {agentFilter != null && agentFilter !== '' && (
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-text-secondary truncate text-xs">
              {localize('com_ui_automations_filtered_agent', {
                0: nameOf(agentFilter) || localize('com_ui_agent'),
              })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={clearAgentFilter}
              aria-label={localize('com_ui_automations_clear_agent_filter')}
            >
              <X className="size-3.5" aria-hidden="true" />
              {localize('com_ui_clear')}
            </Button>
          </div>
        )}
      </PanelHeader>
      <PanelContent
        isLoading={loading && !failure}
        skeleton={<ListSkeleton />}
        className="px-3 pb-3"
      >
        {rowError != null && (
          <div className="mb-3 flex flex-col gap-2">
            <Alert variant="error">
              <div className="flex items-start justify-between gap-2">
                <span>{rowError}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={localize('com_ui_close')}
                  onClick={() => setRowError(null)}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </Alert>
          </div>
        )}
        {canEvents && subscriptions.data?.recorded === false && (
          <div className="mb-3">
            <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>
          </div>
        )}
        {renderBody()}
      </PanelContent>
      {!workspace && (
        <PanelFooter>
          <div className="flex w-full items-center justify-between gap-2">
            <Button asChild variant="ghost" size="sm">
              <GuardedLink to={ACTIVITY_PATH}>
                <History className="size-4" aria-hidden="true" />
                {localize('com_ui_events_activity')}
              </GuardedLink>
            </Button>
            {canSetup && (
              <Button
                ref={connectionsTriggerRef}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  openEventConnections({
                    trigger: connectionsTriggerRef.current,
                    openDialog: false,
                  })
                }
              >
                {localize('com_ui_events_connections')}
              </Button>
            )}
          </div>
        </PanelFooter>
      )}
      {grantItem?.subscription != null && (
        <EventGrant
          canConfirm={canCreateEvents}
          subscription={grantItem.subscription}
          workspaces={grantItem.codeWorkspaces === true}
          name={grantItem.name}
          onOpenChange={(open) => !open && setGrantItem(null)}
          triggerRef={grantTriggerRef}
        />
      )}
    </section>
  );
}
