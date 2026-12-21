import { useId, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { Workflow, Plug } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { EmptyState, Alert, Button, InfoHoverCard, TooltipAnchor } from '@librechat/client';
import type { ConnectionProvider } from 'librechat-data-provider';
import type { CreateTrigger } from '~/components/Automations/CreateMenu';
import {
  useEventConnections,
  useEventSetupAccess,
  useEventSubscriptions,
  useEventsRecorded,
} from '~/data-provider/Events';
import { automationsAgentFilterAtom, automationsTargetAtom } from '~/components/Automations/state';
import useWorkspacePresentation from '~/hooks/Nav/useWorkspacePresentation';
import { useAskBeforeLeaving } from '~/components/Workspace/Page/guard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import { useOpenEventConnections } from '~/components/Events/state';
import { activePanelAtom } from '~/Providers/ActivePanelContext';
import CreateMenu from '~/components/Automations/CreateMenu';
import { activityHref } from '~/components/Workspace/paths';
import { useHasAccess, useLocalize } from '~/hooks';
import { useSchedulesQuery } from '~/data-provider';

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

  const eventAgent = canEvents ? agentId : undefined;
  const subscriptions = useEventSubscriptions(eventAgent);
  const connections = useEventConnections(eventAgent != null);
  const choices = connections.data ?? [];
  const recorded = useEventsRecorded(eventAgent);
  const access = useEventSetupAccess(canEvents).data;
  const disconnected = eventAgent != null && connections.isSuccess && connections.data.length === 0;
  const canManage = access?.manage === true;
  const showSettings = canEvents && access != null && (disconnected ? canManage : access.read);

  const schedules = useSchedulesQuery({ enabled: canSchedules });
  useRunSync(canSchedules ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);

  const mine =
    canSchedules && agentId != null
      ? (schedules.data?.schedules ?? []).filter((schedule) => schedule.agent_id === agentId)
      : [];
  const eventCount = eventAgent != null ? (subscriptions.data?.length ?? 0) : 0;
  const scheduleCount = mine.length;
  const totalCount = scheduleCount + eventCount;

  const maxPerUser = schedules.data?.limits.maxPerUser;
  const atScheduleLimit =
    maxPerUser !== undefined && (schedules.data?.schedules.length ?? 0) >= maxPerUser;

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

  const connectionsLabel = localize('com_ui_events_connections_manage');
  const connectionsButton = showSettings ? (
    <Button
      ref={connectionsRef}
      type="button"
      variant="section-add"
      size={disconnected ? 'xs' : 'icon-xs'}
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
      {disconnected && connectionsLabel}
    </Button>
  ) : null;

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
        <div className="ms-auto flex items-center gap-1">
          {connectionsButton != null &&
            (disconnected ? (
              connectionsButton
            ) : (
              <TooltipAnchor description={connectionsLabel} render={connectionsButton} />
            ))}
          {!unavailable && agentId != null && (
            <>
              <Button
                type="button"
                variant="section-add"
                size="xs"
                onClick={openManage}
                data-testid="agent-automations-manage"
              >
                {localize('com_ui_automations_manage')}
              </Button>
              <CreateMenu
                key={`create:${agentId}`}
                menuId={`agent-automations-create-${agentId}`}
                testId="automations-new"
                compact={true}
                hideUnconnected={true}
                canSchedule={canCreateSchedules}
                atScheduleLimit={atScheduleLimit}
                canEvents={
                  canEvents && canCreateEvents && subscriptions.isSuccess && connections.isSuccess
                }
                canSetup={false}
                connections={choices}
                onPick={handlePickCreate}
                onConnect={handleConnect}
              />
            </>
          )}
        </div>
      </div>
      {unavailable && (
        <Alert variant="warning">{localize('com_ui_automations_unavailable_clustered')}</Alert>
      )}
      {!unavailable && agentId == null && (
        <p className="text-text-secondary text-2xs">{localize('com_ui_automations_save_first')}</p>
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
      {!unavailable && agentId != null && summaryText != null && (
        <p data-testid="agent-automations-summary" className="text-text-secondary text-xs">
          {summaryText}
        </p>
      )}
    </section>
  );
}
