import { useId, useRef } from 'react';
import { Info } from 'lucide-react';
import { Alert, Button, InfoHoverCard } from '@librechat/client';
import {
  useEventActors,
  useEventConnections,
  useEventPlaceholders,
  useEventSetupAccess,
  useEventSubscriptions,
  useEventsRecorded,
} from '~/data-provider/Events';
import { useChatProjectNames } from '~/components/SidePanel/Schedules/useScheduleProjects';
import { ConnectionSettings, EventNotices, useEventFocus } from './Events/Events';
import ScheduleCard from '~/components/SidePanel/Schedules/ScheduleCard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import Create from '~/components/Automations/Create';
import { useSchedulesQuery } from '~/data-provider';
import Open from '~/components/Automations/Open';
import EventCard from './Events/EventCard';
import { useLocalize } from '~/hooks';

/** The viewer’s schedules and event subscriptions for this agent. */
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
  const section = useRef<HTMLElement>(null);
  const eventAgent = canEvents ? agentId : undefined;
  const subscriptions = useEventSubscriptions(eventAgent);
  const connections = useEventConnections(eventAgent != null);
  const choices = connections.data ?? [];
  const actors = useEventActors(eventAgent);
  const placeholders = useEventPlaceholders(eventAgent);
  const recorded = useEventsRecorded(eventAgent);
  const access = useEventSetupAccess(canEvents).data;
  const disconnected = eventAgent != null && connections.isSuccess && connections.data.length === 0;
  const canManage = access?.manage === true;
  const showSettings = canEvents && access != null && (disconnected ? canManage : access.read);
  useEventFocus(section, eventAgent, subscriptions.data);

  const schedules = useSchedulesQuery({ enabled: canSchedules });
  /**
   * A schedule that fires while the builder stays open puts its chat in the sidebar, as the
   * Automations page does. With both mounted each announces the same runs: the admission watch
   * takes an announced run once, a surface's release is re-announced by the other on its next
   * poll, and the conversation list refetches once however many invalidate it.
   */
  useRunSync(canSchedules ? schedules.data?.schedules : undefined, schedules.dataUpdatedAt);
  const projectNames = useChatProjectNames(canSchedules && agentId != null);
  const mine =
    canSchedules && agentId != null
      ? (schedules.data?.schedules ?? []).filter((schedule) => schedule.agent_id === agentId)
      : [];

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
    } else if (!canEvents && mine.length === 0) {
      scheduleNotice = (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_automations_schedule_empty')}
        </p>
      );
    }
  }

  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-labelledby={`${id}-heading`}
      data-testid="agent-automations"
      className="ring-focus-subtle mb-3 flex flex-col gap-2 rounded-lg outline-hidden focus:ring-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3
            id={`${id}-heading`}
            className="text-text-secondary text-2xs truncate font-medium tracking-wide uppercase"
          >
            {localize('com_ui_automations')}
          </h3>
          <InfoHoverCard text={localize('com_ui_automations_agent_description')}>
            <Info className="text-text-tertiary size-3.5" aria-hidden="true" />
          </InfoHoverCard>
        </div>
        <div className="ms-auto flex items-center gap-1">
          {showSettings && (
            <ConnectionSettings
              key={`connections:${agentId ?? ''}`}
              access={access}
              labelled={disconnected}
            />
          )}
          <Open />
          {/* Keyed by the agent, so a dialog opened for one agent never stays open on the next. */}
          {!unavailable && agentId != null && (
            <Create
              key={`create:${agentId}`}
              agents={[]}
              agent={agentId}
              compact={true}
              allowSchedule={canSchedules}
              eventSource={
                canEvents &&
                canCreateEvents &&
                subscriptions.data != null &&
                connections.data != null
                  ? {
                      connections: connections.data,
                      actors,
                      placeholders,
                      ready: subscriptions.isSuccess && connections.isSuccess,
                    }
                  : null
              }
            />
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
      {(mine.length > 0 || (eventAgent != null && !!subscriptions.data?.length)) && (
        <ul data-testid="agent-automation-list" className="flex flex-col gap-0.5">
          {mine.map((schedule) => (
            <li key={schedule.id} data-schedule={schedule.id}>
              <ScheduleCard
                schedule={schedule}
                pipeline={true}
                consentEnabled={schedules.data?.limits.mcpConsent === true}
                projectName={
                  schedule.chatProjectId
                    ? (projectNames.get(schedule.chatProjectId) ?? schedule.chatProjectId)
                    : null
                }
              />
            </li>
          ))}
          {eventAgent != null &&
            subscriptions.data?.map((subscription) => (
              <EventCard
                key={subscription.id}
                agentId={eventAgent}
                subscription={subscription}
                connections={choices}
                canWrite={canCreateEvents}
                decided={actors}
                placeholders={placeholders}
              />
            ))}
        </ul>
      )}
    </section>
  );
}
