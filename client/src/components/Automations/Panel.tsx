import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import {
  Clock,
  History,
  Pencil,
  Plug,
  Plus,
  ShieldCheck,
  Webhook,
  Workflow,
  X,
} from 'lucide-react';
import {
  Alert,
  Button,
  OGDialog,
  Skeleton,
  EmptyState,
  FilterInput,
  TooltipAnchor,
  ControlCombobox,
  OGDialogTemplate,
} from '@librechat/client';
import type { ConnectionProvider, Subscription } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { CreateTrigger } from './CreateMenu';
import type { LocalizeFunction } from '~/common';
import type { AutomationItem } from './items';
import {
  useEventGrants,
  useEventConnections,
  useEventSetupAccess,
  useAllEventSubscriptions,
} from '~/data-provider/Events';
import { useLocalize, useAuthContext, useHasAccess, useClockFormat, useWeekStart } from '~/hooks';
import { PanelHeader, PanelContent, PanelFooter, NoMatches } from '~/components/ui';
import { schedulesEnabled } from '~/components/SidePanel/Schedules/enabled';
import EventDialog from '~/components/SidePanel/Agents/Events/EventDialog';
import { eventItem, filterItems, groupItems, scheduleItem } from './items';
import EventGrant from '~/components/SidePanel/Agents/Events/EventGrant';
import { useGetStartupConfig, useSchedulesQuery } from '~/data-provider';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import { useWorkspace } from '~/components/Workspace/presentation';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { useConnectionText } from '~/components/Events/Provider';
import { Tile, TileGrid } from '~/components/Workspace/Tile';
import SchedulePanelEditor from './SchedulePanelEditor';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import { automationsAgentFilterAtom } from './state';
import { useLiveAnnouncer } from '~/Providers';
import CreateMenu from './CreateMenu';
import { cn } from '~/utils';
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
      <span
        className={cn(
          'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
          item.attention.tone === 'error'
            ? 'bg-status-error-subtle text-status-error'
            : 'bg-status-warning-subtle text-status-warning',
        )}
      >
        {item.attention.label}
      </span>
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
 * groups; opens existing editors until the in-panel editors land in the next stack links.
 */
export default function AutomationsPanel() {
  const localize = useLocalize();
  const titleId = useId();
  const navigate = useNavigate();
  const askBeforeLeaving = useAskBeforeLeaving();
  const [params, setParams] = useSearchParams();
  const workspace = useWorkspace();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const weekStartsOn = useWeekStart();
  const connectionText = useConnectionText();
  const { isAuthenticated } = useAuthContext();
  const { announcePolite } = useLiveAnnouncer();
  const { data: startupConfig } = useGetStartupConfig();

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
  const subscriptionIds = useMemo(
    () => (subscriptions.data?.subscriptions ?? []).map((sub) => sub.id),
    [subscriptions.data?.subscriptions],
  );
  const grantStates = useEventGrants(subscriptionIds, canEvents);

  useRunSync(canSchedules ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);

  const [atomAgentFilter, setAtomAgentFilter] = useAtom(automationsAgentFilterAtom);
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
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);

  // Temporary bridges into today's event dialogs until PR 3 moves event editing into the panel.
  const [editingSubscription, setEditingSubscription] = useState<Subscription | null>(null);
  const [grantItem, setGrantItem] = useState<AutomationItem | null>(null);
  const [creatingProvider, setCreatingProvider] = useState<ConnectionProvider | null>(null);
  const [pickedAgent, setPickedAgent] = useState('');
  const [agentChosen, setAgentChosen] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const pendingFocusScheduleIdRef = useRef<string | null>(null);
  const dialogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const grantTriggerRef = useRef<HTMLButtonElement | null>(null);
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const createItemTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastAnnouncedQueryRef = useRef('');

  const nameOf = useCallback((agentId: string) => agents?.[agentId]?.name || agentId, [agents]);
  const pickableAgents = useMemo(
    () => Object.entries(agents ?? {}).map(([id, agent]) => ({ id, name: agent?.name || id })),
    [agents],
  );

  const connectionChoices = useMemo(() => connections.data ?? [], [connections.data]);
  const items = useMemo<AutomationItem[]>(() => {
    const next: AutomationItem[] = [];
    if (canSchedules) {
      for (const schedule of schedules.data?.schedules ?? []) {
        next.push(scheduleItem(schedule, localize, i18n.language, hour12, weekStartsOn));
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
  const failed =
    (canSchedules && schedules.isError && schedules.data == null) ||
    (canEvents &&
      ((subscriptions.isError && subscriptions.data == null) ||
        (connections.isError && connections.data == null)));
  const retrying = schedules.isFetching || subscriptions.isFetching || connections.isFetching;

  const retry = () => {
    if (canSchedules) {
      void schedules.refetch();
    }
    if (canEvents) {
      void subscriptions.refetch();
      void connections.refetch();
    }
  };

  const maxPerUser = schedules.data?.limits.maxPerUser;
  const atScheduleLimit =
    maxPerUser !== undefined && (schedules.data?.schedules.length ?? 0) >= maxPerUser;
  const canSetup =
    eventsOn &&
    (canEvents || access.isError || access.data?.read === true || access.data?.manage === true);

  const handleOpenItem = useCallback(
    (item: AutomationItem, opener: HTMLButtonElement | null) => {
      setRowError(null);
      if (item.kind === 'schedule') {
        if (workspace) {
          askBeforeLeaving(() => navigate(`/automations?schedule=${encodeURIComponent(item.id)}`));
          return;
        }
        pendingFocusScheduleIdRef.current = item.id;
        setEditingScheduleId(item.id);
        return;
      }
      if (item.subscription != null) {
        if (!canCreateEvents) {
          askBeforeLeaving(() =>
            navigate(`/automations?subscription=${encodeURIComponent(item.id)}`),
          );
          return;
        }
        dialogTriggerRef.current = opener;
        setEditingSubscription(item.subscription);
      }
    },
    [workspace, askBeforeLeaving, navigate, canCreateEvents],
  );

  const handlePickCreate = useCallback(
    (trigger: CreateTrigger, itemEl: HTMLButtonElement | null = null) => {
      setRowError(null);
      if (trigger === 'schedule') {
        if (workspace) {
          askBeforeLeaving(() => navigate('/automations?schedule=new'));
          return;
        }
        pendingFocusScheduleIdRef.current = 'new';
        setEditingScheduleId('new');
        return;
      }
      createItemTriggerRef.current = itemEl ?? createTriggerRef.current;
      setPickedAgent(agentFilter ?? '');
      setAgentChosen(agentFilter != null && agentFilter !== '');
      setCreatingProvider(trigger);
    },
    [workspace, askBeforeLeaving, navigate, agentFilter],
  );

  const handleConnect = useCallback(() => {
    askBeforeLeaving(() => navigate('/automations?tab=connections'));
  }, [askBeforeLeaving, navigate]);

  const closeCreateDialog = () => {
    setCreatingProvider(null);
    setPickedAgent('');
    setAgentChosen(false);
  };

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

  const hasFilters = trimmedQuery !== '' || (agentFilter != null && agentFilter !== '');
  const clearFilters = () => {
    setSearch('');
    clearAgentFilter();
  };

  const providerConnections = useMemo(
    () =>
      creatingProvider == null
        ? []
        : connectionChoices.filter((choice) => choice.provider === creatingProvider),
    [connectionChoices, creatingProvider],
  );

  const headerAction = (
    <div className="flex items-center gap-2">
      {workspace && (
        <>
          <Button asChild variant="ghost" size="sm">
            <GuardedLink to="/automations">
              <History className="size-4" aria-hidden="true" />
              {localize('com_ui_events_activity')}
            </GuardedLink>
          </Button>
          {canSetup && (
            <Button asChild variant="ghost" size="sm">
              <GuardedLink to="/automations?tab=connections">
                <Plug className="size-4" aria-hidden="true" />
                {localize('com_ui_events_connections')}
              </GuardedLink>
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
        labeled={workspace}
        triggerRef={createTriggerRef}
        onPick={handlePickCreate}
        onConnect={handleConnect}
      />
    </div>
  );

  const emptyAction =
    canCreateSchedules && !atScheduleLimit ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => handlePickCreate('schedule')}
      >
        <Plus className="size-4" aria-hidden="true" />
        {localize('com_ui_automations_new')}
      </Button>
    ) : undefined;

  const renderList = () => {
    if (shown.length === 0) {
      return (
        <NoMatches
          icon={Workflow}
          message={localize('com_ui_automations_none_match')}
          onClear={hasFilters ? clearFilters : undefined}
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
                  description={`${item.when} · ${nameOf(item.agentId)}`}
                  singleLine={true}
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
                      {canCreateEvents && (
                        <TooltipAnchor
                          description={localize('com_ui_edit')}
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-button-sm"
                              aria-label={`${localize('com_ui_edit')}: ${item.name}`}
                              onClick={(event) => handleOpenItem(item, event.currentTarget)}
                            >
                              <Pencil className="size-4" aria-hidden="true" />
                            </Button>
                          }
                        />
                      )}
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
                description={`${item.when} · ${nameOf(item.agentId)}`}
                singleLine={true}
                badge={renderTileBadge(item, localize)}
                onClick={() => handleOpenItem(item, null)}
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
              onOpen={(opener) => handleOpenItem(item, opener)}
              onDeleted={() => focusAfterDelete(item.id, item.kind)}
              onError={setRowError}
            />
          ))}
        </ul>
      </section>
    ));
  };

  const renderBody = () => {
    if (failed && items.length === 0) {
      return (
        <div className="flex flex-col items-start gap-2 px-2 pt-2">
          <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
          <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={retry}>
            {localize('com_ui_retry')}
          </Button>
        </div>
      );
    }
    if (items.length === 0) {
      return (
        <EmptyState
          icon={Workflow}
          title={localize('com_ui_automations_empty_title')}
          description={localize('com_ui_automations_empty_description')}
          action={emptyAction}
        />
      );
    }
    return (
      <>
        {failed && (
          <div className="mb-3 flex flex-col items-start gap-2">
            <Alert variant="error">{localize('com_ui_automations_error')}</Alert>
            <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={retry}>
              {localize('com_ui_retry')}
            </Button>
          </div>
        )}
        {renderList()}
      </>
    );
  };

  const restoreFocusAfterEditor = useCallback((targetId: string | null) => {
    requestAnimationFrame(() => {
      const container = panelRef.current;
      if (targetId != null && targetId !== 'new' && container != null) {
        const match = container.querySelector<HTMLButtonElement>(
          `[data-automation-id="${CSS.escape(targetId)}"][data-automation-kind="schedule"] button`,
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
  }, []);

  if (!workspace && editingScheduleId != null) {
    const editingSchedule =
      editingScheduleId === 'new'
        ? undefined
        : schedules.data?.schedules.find((schedule) => schedule.id === editingScheduleId);
    return (
      <SchedulePanelEditor
        key={editingScheduleId}
        schedule={editingSchedule}
        agentId={agentFilter ?? undefined}
        consentEnabled={schedules.data?.limits.mcpConsent === true}
        onBack={() => {
          const targetId = pendingFocusScheduleIdRef.current;
          pendingFocusScheduleIdRef.current = null;
          setEditingScheduleId(null);
          restoreFocusAfterEditor(targetId);
        }}
        onDeleted={() => {
          pendingFocusScheduleIdRef.current = null;
          setEditingScheduleId(null);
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
          items.length > 0 ? (
            <div role="search">
              <FilterInput
                inputId="automations-panel-filter"
                label={localize('com_ui_automations_search')}
                surface={workspace ? 'presentation' : undefined}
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
              {localize('com_ui_automations_filtered_agent', { 0: nameOf(agentFilter) })}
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
      <PanelContent isLoading={loading} skeleton={<ListSkeleton />} className="px-3 pb-3">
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
              <GuardedLink to="/automations">
                <History className="size-4" aria-hidden="true" />
                {localize('com_ui_events_activity')}
              </GuardedLink>
            </Button>
            {canSetup && (
              <Button asChild variant="ghost" size="sm">
                <GuardedLink to="/automations?tab=connections">
                  {localize('com_ui_events_connections')}
                </GuardedLink>
              </Button>
            )}
          </div>
        </PanelFooter>
      )}
      {editingSubscription != null && (
        <EventDialog
          agentId={editingSubscription.agentId}
          subscription={editingSubscription}
          connections={connectionChoices}
          decided={subscriptions.data?.actors}
          placeholders={subscriptions.data?.placeholders === true}
          onOpenChange={(open) => {
            if (!open) {
              setEditingSubscription(null);
            }
          }}
          triggerRef={dialogTriggerRef}
        />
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
      {creatingProvider != null && !agentChosen && (
        <OGDialog
          open
          onOpenChange={(open) => !open && closeCreateDialog()}
          triggerRef={createItemTriggerRef}
        >
          <OGDialogTemplate
            title={localize('com_ui_automations_pick_agent')}
            description={localize('com_ui_automations_pick_agent_note')}
            className="w-11/12 max-w-md"
            main={
              <ControlCombobox
                selectedValue={pickedAgent}
                displayValue={pickableAgents.find((agent) => agent.id === pickedAgent)?.name ?? ''}
                selectPlaceholder={localize('com_ui_automations_pick_agent')}
                searchPlaceholder={localize('com_ui_automations_pick_agent')}
                setValue={setPickedAgent}
                items={pickableAgents.map((agent) => ({ label: agent.name, value: agent.id }))}
                ariaLabel={localize('com_ui_automations_pick_agent')}
                isCollapsed={false}
                showCarat={true}
                portal={false}
                matchTriggerWidth={true}
                variant="field"
              />
            }
            buttons={
              <Button
                type="button"
                disabled={pickedAgent === ''}
                onClick={() => setAgentChosen(true)}
              >
                {localize('com_ui_continue')}
              </Button>
            }
          />
        </OGDialog>
      )}
      {creatingProvider != null && agentChosen && pickedAgent !== '' && (
        <EventDialog
          agentId={pickedAgent}
          connections={providerConnections}
          decided={subscriptions.data?.actors}
          placeholders={subscriptions.data?.placeholders === true}
          onOpenChange={(open) => {
            if (!open) {
              closeCreateDialog();
            }
          }}
          triggerRef={createItemTriggerRef}
        />
      )}
    </section>
  );
}
