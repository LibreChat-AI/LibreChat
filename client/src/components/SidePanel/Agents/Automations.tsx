import { useId } from 'react';
import { Link } from 'react-router-dom';
import { Info, LayoutList } from 'lucide-react';
import { InfoHoverCard } from '@librechat/client';
import { useChatProjectNames } from '~/components/SidePanel/Schedules/useScheduleProjects';
import ScheduleCard from '~/components/SidePanel/Schedules/ScheduleCard';
import useRunSync from '~/components/SidePanel/Schedules/useRunSync';
import Create from '~/components/Automations/Create';
import { useSchedulesQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Events from './Events/Events';

/**
 * Everything that runs this agent without its owner present, both kinds in one section: its
 * schedules and the viewer's event subscriptions, each as its pipeline. New automation starts
 * either kind on this agent. Each kind shows only where the viewer can use it.
 */
export default function Automations({
  agentId,
  canSchedules,
  canEvents,
  canCreateEvents,
}: {
  agentId?: string;
  /** Schedules are on for the deployment and the viewer may use them. */
  canSchedules: boolean;
  /** `AGENT_EVENTS:USE`. */
  canEvents: boolean;
  /** `AGENT_EVENTS:CREATE`. */
  canCreateEvents: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const schedules = useSchedulesQuery({ enabled: canSchedules });
  /**
   * A schedule that fires while the builder stays open puts its chat in the sidebar, as the
   * Schedules panel and the Automations page do. With more than one of them mounted each
   * announces the same runs: the admission watch takes an announced run once, a surface's
   * release is re-announced by the others on their next poll, and the conversation list
   * refetches once however many invalidate it.
   */
  useRunSync(schedules.data?.schedules, schedules.dataUpdatedAt);
  const projectNames = useChatProjectNames();
  const mine =
    agentId != null
      ? (schedules.data?.schedules ?? []).filter((schedule) => schedule.agent_id === agentId)
      : [];

  return (
    <section
      aria-labelledby={`${id}-heading`}
      data-testid="agent-automations"
      className="mb-3 flex flex-col gap-2"
    >
      <div className="flex items-center justify-between gap-2">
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
        <div className="flex items-center gap-1">
          <Link
            to="/automations"
            aria-label={localize('com_ui_automations_open')}
            title={localize('com_ui_automations_open')}
            className="text-text-secondary hover:text-text-primary focus-visible:ring-text-primary inline-flex size-7 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-hidden"
          >
            <LayoutList className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Link>
          {/* Keyed by the agent, so a dialog opened for one agent never stays open on the next. */}
          {agentId != null && <Create key={agentId} agents={[]} agent={agentId} compact={true} />}
        </div>
      </div>
      {agentId == null && (
        <p className="text-text-secondary text-2xs">{localize('com_ui_automations_save_first')}</p>
      )}
      {canSchedules && agentId != null && schedules.isError && (
        <p role="alert" className="text-text-destructive text-xs">
          {localize('com_ui_automations_error')}
        </p>
      )}
      {mine.length > 0 && (
        <ul data-testid="agent-schedules" className="flex flex-col gap-0.5">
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
        </ul>
      )}
      {canEvents && <Events agentId={agentId} canCreate={canCreateEvents} embedded={true} />}
    </section>
  );
}
