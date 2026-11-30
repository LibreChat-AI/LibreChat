import { Chip } from '@librechat/client';
import { CalendarClock } from 'lucide-react';
import type { TSchedule } from 'librechat-data-provider';
import { Tile } from '~/components/Workspace/Tile';
import useScheduleView from './view';

const CHIP_TONE = {
  paused: 'neutral',
  warning: 'warning',
  error: 'error',
  running: 'neutral',
} as const;

/** One schedule on the page's list: what it runs, how often and where it stands. Opening it
 *  shows its page, where it is edited, switched off or run. */
export default function ScheduleTile({
  schedule,
  projectName,
  onOpen,
}: {
  schedule: TSchedule;
  projectName?: string | null;
  onOpen: () => void;
}) {
  const { agentName, cadenceText, nextRun, rowState } = useScheduleView(schedule);
  const description = [cadenceText, agentName, projectName, nextRun?.full]
    .filter(Boolean)
    .join(' · ');
  return (
    <Tile
      icon={CalendarClock}
      title={schedule.name}
      description={description}
      onClick={onOpen}
      badge={
        rowState.label != null ? (
          <Chip tone={CHIP_TONE[rowState.tone]} className="shrink-0">
            {rowState.label}
          </Chip>
        ) : undefined
      }
    />
  );
}
