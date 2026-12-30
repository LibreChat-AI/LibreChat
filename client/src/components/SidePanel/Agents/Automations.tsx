import { useContext, useId, useMemo, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Workflow, Plug, Settings } from 'lucide-react';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { EmptyState, Alert, Button, InfoHoverCard, TooltipAnchor } from '@librechat/client';
import type { ConnectionProvider } from 'librechat-data-provider';
import type { CreateTrigger } from '~/components/Automations/CreateMenu';
import type { AutomationItem } from '~/components/Automations/items';
import {
  useEventActors,
  useEventConnections,
  useEventGrantStates,
  useEventSetupAccess,
  useEventSubscriptions,
  useEventsRecorded,
} from '~/data-provider/Events';
import { automationsAgentFilterAtom, automationsTargetAtom } from '~/components/Automations/state';
import { eventItem, groupItems, scheduleItem } from '~/components/Automations/items';
import useMissingServers from '~/components/SidePanel/Schedules/useMissingServers';
import { ClockContext, useWorkspace } from '~/components/Workspace/presentation';
import { AgentEditorContext } from '~/components/Automations/useAgentEditor';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import { useOpenEventConnections } from '~/components/Events/state';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import { useConnectionText } from '~/components/Events/Provider';
import CreateMenu from '~/components/Automations/CreateMenu';
import { activityHref } from '~/components/Workspace/paths';
import { useHasAccess, useLocalize } from '~/hooks';
import { useSchedulesQuery } from '~/data-provider';
import { CompactEmpty } from './Tools/List';
import { ErrorCard } from '~/components/ui';
import ActionHead from './Page/ActionHead';
import Rows from './Page/Rows';

function EventNotices({
  subscriptions,
  connections,
  disconnected,
  recorded,
  canCreate,
  canManage,
}: {
  subscriptions: ReturnType<typeof useEventSubscriptions>;
  connections: ReturnType<typeof useEventConnections>;
  disconnected: boolean;
  recorded: boolean;
  canCreate: boolean;
  canManage: boolean;
}) {
  const localize = useLocalize();
  let notice;
  if (subscriptions.isError || connections.isError) {
    notice = (
      <div className="flex flex-col items-start gap-2">
        <Alert variant="error">{localize('com_ui_events_list_error')}</Alert>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void subscriptions.refetch();
            void connections.refetch();
          }}
        >
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  } else if (subscriptions.isLoading || connections.isLoading) {
    notice = (
      <p role="status" className="text-text-secondary text-xs">
        {localize('com_ui_events_loading')}
      </p>
    );
  } else if (disconnected) {
    notice = (
      <EmptyState
        icon={Workflow}
        title={localize(
          canManage ? 'com_ui_events_no_connection_manage' : 'com_ui_events_no_connection',
        )}
      />
    );
  } else if (subscriptions.data?.length === 0) {
    notice = (
      <EmptyState
        icon={Workflow}
        title={localize(canCreate ? 'com_ui_events_empty' : 'com_ui_events_empty_read_only')}
      />
    );
  }
  return (
    <>
      {notice}
      {!recorded && <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>}
    </>
  );
}

/**
 * The viewer's automations summary for this agent inside Agent Builder:
 * shows a count of schedules and event triggers, a Manage action that opens the Automations panel
 * filtered to this agent, and an Add menu that opens the unified Automations editor with this
 * agent preset.
 */
export default function Automations({
  agentId,
  canSchedules: showSchedules,
  canEvents: showEvents,
  canCreateEvents,
  unavailable = false,
}: {
  agentId?: string;
  /** Schedules are on for the deployment and the viewer may use them. */
  canSchedules: boolean;
  /** `AGENT_EVENTS:USE`. */
  canEvents: boolean;
  /** `AGENT_EVENTS:CREATE`. */
  canCreateEvents: boolean;
  unavailable?: boolean;
}) {
  const canSchedules = showSchedules && !unavailable;
  const canEvents = showEvents && !unavailable;
  const localize = useLocalize();
  const id = useId();
  const connectionsRef = useRef<HTMLButtonElement | null>(null);
  const navigate = useNavigate();
  const workspace = useWorkspacePresentation();
  /** The agent's own page lists the automations; a panel counts them. */
  const page = useWorkspace();
  const askBeforeLeaving = useAskBeforeLeaving();
  const openEventConnections = useOpenEventConnections();
  const setAgentFilter = useSetAtom(automationsAgentFilterAtom);
  const setTarget = useSetAtom(automationsTargetAtom);
  const setActivePanel = useSetAtom(activePanelAtom);

  const mayCreateSchedules = useHasAccess({
    permissionType: PermissionTypes.SCHEDULES,
    permission: Permissions.CREATE,
  });
  const canCreateSchedules = canSchedules && mayCreateSchedules;

  const editor = useContext(AgentEditorContext);
  const eventAgent = canEvents ? agentId : undefined;
  const subscriptions = useEventSubscriptions(eventAgent);
  const connections = useEventConnections(eventAgent != null);
  const choices = connections.data ?? [];
  const recorded = useEventsRecorded(eventAgent);
  const setup = useEventSetupAccess(canEvents);
  const access = setup.data;
  const disconnected = eventAgent != null && connections.isSuccess && connections.data.length === 0;
  const canManage = access?.manage === true;
  /** The page says nothing of a missing event account until an event trigger is to be added:
   *  there, whoever may connect one is offered to, and anybody else is told whom to ask. */
  const offersSetup = page && disconnected && canManage;
  const showSettings = canEvents && access != null && (disconnected ? canManage : access.read);

  const schedules = useSchedulesQuery({ enabled: canSchedules });
  useRunSync(canSchedules ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);

  const listed = schedules.data?.schedules;
  const mine = useMemo(
    () =>
      canSchedules && agentId != null
        ? (listed ?? []).filter((schedule) => schedule.agent_id === agentId)
        : [],
    [canSchedules, agentId, listed],
  );
  const eventCount = eventAgent != null ? (subscriptions.data?.length ?? 0) : 0;
  const scheduleCount = mine.length;
  const totalCount = scheduleCount + eventCount;

  const maxPerUser = schedules.data?.limits.maxPerUser;
  const atScheduleLimit =
    maxPerUser !== undefined && (schedules.data?.schedules.length ?? 0) >= maxPerUser;
  // A single choice opens immediately. Wait until we know whether there is a second one.
  const waitingForChoices =
    page &&
    ((canCreateSchedules && schedules.isLoading) ||
      (eventAgent != null &&
        canCreateEvents &&
        (subscriptions.isLoading || connections.isLoading || (disconnected && setup.isLoading))));

  const openManage = () => {
    if (agentId == null) {
      return;
    }
    askBeforeLeaving(() => {
      if (workspace) {
        navigate(`/workspace/automations?agent=${encodeURIComponent(agentId)}`);
        return;
      }
      setAgentFilter(agentId);
      setActivePanel('automations');
    });
  };

  const handlePickCreate = (trigger: CreateTrigger) => {
    if (agentId == null) {
      return;
    }
    if (editor) {
      editor.open(
        trigger === 'schedule' ? { kind: 'schedule' } : { kind: 'event', provider: trigger },
      );
      return;
    }
    askBeforeLeaving(() => {
      if (trigger === 'schedule') {
        if (workspace) {
          navigate(activityHref(`schedule=new&agent=${encodeURIComponent(agentId)}`));
          return;
        }
        setAgentFilter(agentId);
        setTarget({ kind: 'schedule', id: 'new', agentId });
        setActivePanel('automations');
        return;
      }
      if (workspace) {
        navigate(
          activityHref(
            `subscription=new&provider=${encodeURIComponent(trigger)}&agent=${encodeURIComponent(agentId)}`,
          ),
        );
        return;
      }
      setAgentFilter(agentId);
      setTarget({ kind: 'event', id: 'new', provider: trigger, agentId });
      setActivePanel('automations');
    });
  };

  const handleConnect = (provider: ConnectionProvider) => {
    openEventConnections({
      provider,
      trigger: connectionsRef.current,
      openDialog: true,
    });
  };

  let scheduleNotice;
  if (canSchedules && agentId != null) {
    if (schedules.isError) {
      scheduleNotice = (
        <div className="flex flex-col items-start gap-2">
          <Alert variant="error">{localize('com_ui_automations_schedule_error')}</Alert>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void schedules.refetch()}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      );
    } else if (schedules.isLoading) {
      scheduleNotice = (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_automations_schedule_loading')}
        </p>
      );
    } else if (!canEvents && scheduleCount === 0) {
      scheduleNotice = (
        <EmptyState icon={Workflow} title={localize('com_ui_automations_schedule_empty')} />
      );
    }
  }

  const parts: string[] = [];
  if (scheduleCount > 0) {
    parts.push(
      localize(
        scheduleCount === 1
          ? 'com_ui_automations_agent_schedules_one'
          : 'com_ui_automations_agent_schedules_other',
        { count: scheduleCount },
      ),
    );
  }
  if (eventCount > 0) {
    parts.push(
      localize(
        eventCount === 1
          ? 'com_ui_automations_agent_events_one'
          : 'com_ui_automations_agent_events_other',
        { count: eventCount },
      ),
    );
  }
  const countLabel = localize(
    totalCount === 1
      ? 'com_ui_automations_agent_count_one'
      : 'com_ui_automations_agent_count_other',
    { count: totalCount },
  );
  const summaryText = parts.length > 1 ? `${countLabel} (${parts.join(', ')})` : parts[0];

  const summary = !unavailable && agentId != null && summaryText != null && (
    <p data-testid="agent-automations-summary" className="text-text-secondary text-xs">
      {summaryText}
    </p>
  );

  const { hour12, weekStartsOn } = useContext(ClockContext);
  const connectionText = useConnectionText();
  const { i18n } = useTranslation();
  const missing = useMissingServers(page && canSchedules ? mine : undefined);
  const decided = useEventActors(page ? eventAgent : undefined);
  const grants = useEventGrantStates(page && eventCount > 0);
  const items = useMemo(() => {
    if (!page || agentId == null) {
      return [];
    }
    const next: AutomationItem[] = [];
    if (canSchedules) {
      for (const schedule of mine) {
        const item = scheduleItem(
          schedule,
          localize,
          i18n.language,
          hour12,
          weekStartsOn,
          missing.get(schedule.id),
        );
        // The narrow list omits the next-run column. Keep a final or paused state in its place.
        if (item.attention == null && item.note == null) {
          if (item.finished || schedule.waiting) {
            item.note = item.next;
          } else if (!item.enabled) {
            item.note = localize('com_ui_schedule_paused');
          }
        }
        next.push(item);
      }
    }
    /* A trigger names its connection, and until those are read it would call it removed. */
    if (canEvents && connections.data != null) {
      for (const subscription of subscriptions.data ?? []) {
        const item = eventItem(
          subscription,
          connections.data,
          decided,
          connectionText,
          localize,
          grants.get(subscription.id),
        );
        if (!item.enabled && item.attention == null && item.note == null) {
          item.note = localize('com_ui_automations_state_off');
        }
        next.push(item);
      }
    }
    const { attention, schedules: timed, events } = groupItems(next);
    return [...attention, ...timed, ...events];
  }, [
    page,
    agentId,
    canSchedules,
    canEvents,
    mine,
    missing,
    subscriptions.data,
    connections.data,
    decided,
    grants,
    connectionText,
    localize,
    i18n.language,
    hour12,
    weekStartsOn,
  ]);

  const openItem = (item: AutomationItem, trigger: HTMLButtonElement | null) => {
    if (editor) {
      editor.open(
        item.kind === 'schedule'
          ? { kind: 'schedule', schedule: item.schedule }
          : { kind: 'event', subscription: item.subscription },
        trigger,
      );
      return;
    }
    askBeforeLeaving(() =>
      navigate(
        activityHref(
          `${item.kind === 'schedule' ? 'schedule' : 'subscription'}=${encodeURIComponent(item.id)}`,
        ),
      ),
    );
  };

  const connectionsLabel = localize('com_ui_events_connections_manage');
  const connectionsButton = showSettings ? (
    <Button
      ref={connectionsRef}
      type="button"
      variant="section-add"
      size={disconnected && !page ? 'xs' : 'icon-xs'}
      aria-haspopup="dialog"
      aria-label={connectionsLabel}
      onClick={() =>
        openEventConnections({
          trigger: connectionsRef.current,
          openDialog: true,
        })
      }
    >
      <Plug className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      {disconnected && !page && connectionsLabel}
    </Button>
  ) : null;
  const manage = !unavailable && agentId != null && (
    <Button
      type="button"
      variant="section-add"
      size="xs"
      aria-label={localize('com_ui_automations_manage')}
      onClick={openManage}
      data-testid="agent-automations-manage"
    >
      {page && <Settings data-manage-icon="" className="size-3.5" aria-hidden="true" />}
      <span data-manage-label="">{localize('com_ui_automations_manage')}</span>
    </Button>
  );
  const controls = (
    <div className="ms-auto flex items-center gap-1">
      {connectionsButton != null &&
        (disconnected && !page ? (
          connectionsButton
        ) : (
          <TooltipAnchor description={connectionsLabel} render={connectionsButton} />
        ))}
      {page && manage ? (
        <TooltipAnchor description={localize('com_ui_automations_manage')} render={manage} />
      ) : (
        manage
      )}
      {!unavailable && !waitingForChoices && agentId != null && (
        <CreateMenu
          key={`create:${agentId}`}
          menuId={`agent-automations-create-${agentId}`}
          testId="automations-new"
          compact={true}
          triggerRef={editor?.add}
          addLabel={page ? localize('com_ui_automations_add') : undefined}
          hideUnconnected={!offersSetup}
          eventsNotice={
            page && disconnected && canCreateEvents && setup.isSuccess && !offersSetup
              ? localize('com_ui_events_no_account')
              : undefined
          }
          canSchedule={canCreateSchedules && (!page || schedules.data != null)}
          atScheduleLimit={atScheduleLimit}
          canEvents={
            canEvents && canCreateEvents && subscriptions.isSuccess && connections.isSuccess
          }
          canSetup={offersSetup}
          connections={choices}
          onPick={handlePickCreate}
          onConnect={handleConnect}
        />
      )}
    </div>
  );

  if (page) {
    const eventsFailed =
      eventAgent != null && (subscriptions.isError || connections.isError || setup.isError);
    const failed = agentId != null && ((canSchedules && schedules.isError) || eventsFailed);
    const loading =
      agentId != null &&
      ((canSchedules && schedules.isLoading) ||
        (eventAgent != null && (subscriptions.isLoading || connections.isLoading)));
    return (
      <section
        ref={editor?.section}
        tabIndex={-1}
        aria-labelledby={`${id}-heading`}
        data-testid="agent-automations"
        className="flex flex-1 flex-col gap-2"
      >
        <ActionHead
          id={`${id}-heading`}
          label={localize('com_ui_automations')}
          info={localize('com_ui_automations_agent_description')}
        >
          {controls}
        </ActionHead>
        {unavailable && (
          <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>
        )}
        {failed && (
          <ErrorCard
            message={localize('com_ui_automations_load_error')}
            action={{
              label: localize('com_ui_retry'),
              onClick: () => {
                if (schedules.isError) {
                  void schedules.refetch();
                }
                if (eventsFailed && subscriptions.isError) {
                  void subscriptions.refetch();
                }
                if (eventsFailed && connections.isError) {
                  void connections.refetch();
                }
                if (eventsFailed && setup.isError) {
                  void setup.refetch();
                }
              },
            }}
          />
        )}
        {eventAgent != null && !recorded && (
          <Alert variant="warning">{localize('com_ui_events_not_recorded')}</Alert>
        )}
        {items.length > 0 && <Rows items={items} agentId={agentId} onOpen={openItem} />}
        {loading && items.length === 0 && (
          <p role="status" className="text-text-secondary text-xs">
            {localize('com_ui_loading')}
          </p>
        )}
        {!unavailable && !failed && !loading && items.length === 0 && (
          <div className="flex flex-1 items-center">
            <CompactEmpty icon={Workflow} title={localize('com_ui_automations_empty_title')} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-labelledby={`${id}-heading`}
      data-testid="agent-automations"
      className="mb-3 flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3
            id={`${id}-heading`}
            className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
          >
            {localize('com_ui_automations')}
          </h3>
          <InfoHoverCard text={localize('com_ui_automations_agent_description')} />
        </div>
        {controls}
      </div>
      {unavailable && (
        <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>
      )}
      {eventAgent != null && (
        <EventNotices
          subscriptions={subscriptions}
          connections={connections}
          disconnected={disconnected}
          recorded={recorded}
          canCreate={canCreateEvents}
          canManage={canManage}
        />
      )}
      {scheduleNotice}
      {summary}
    </section>
  );
}
