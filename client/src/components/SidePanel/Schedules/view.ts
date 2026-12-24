import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TSchedule } from 'librechat-data-provider';
import { useLocalize, useClockFormat, useWeekStart } from '~/hooks';
import { useGetAgentByIdQuery } from '~/data-provider';
import { useAgentsMapContext } from '~/Providers';
import { getMessageTimestamp } from '~/utils';
import { describeCadence } from './cadence';
import { scheduleRowState } from './state';

/** What a schedule reads as to its owner: who runs it, how often, when next and in which
 *  state. One derivation, so a list row and the page that opens from it cannot disagree. */
export default function useScheduleView(schedule: TSchedule) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const weekStartsOn = useWeekStart();
  const agentsMap = useAgentsMapContext();
  const mappedAgent = agentsMap?.[schedule.agent_id];
  const { data: fetchedAgent } = useGetAgentByIdQuery(schedule.agent_id, {
    enabled: agentsMap !== undefined && mappedAgent == null && schedule.agent_id !== '',
  });
  const agentName = mappedAgent?.name || fetchedAgent?.name || schedule.agent_id;

  const cadenceText = describeCadence(
    schedule.cadence,
    localize,
    i18n.language,
    hour12,
    weekStartsOn,
    schedule.timezone,
  );

  const nextRun = useMemo(() => {
    if (!schedule.enabled || schedule.nextRunAt == null) {
      return null;
    }
    const timestamp = getMessageTimestamp(schedule.nextRunAt, i18n.language, hour12);
    if (!timestamp) {
      return null;
    }
    return {
      relative: timestamp.relative,
      full: localize('com_ui_schedule_next_run', { time: timestamp.relative }),
    };
  }, [schedule.enabled, schedule.nextRunAt, i18n.language, hour12, localize]);

  /** One state per schedule, derived once so the marker and the word cannot disagree. */
  const rowState = useMemo(() => scheduleRowState(schedule, localize), [schedule, localize]);

  return { agentName, cadenceText, nextRun, rowState, agentsMap };
}
