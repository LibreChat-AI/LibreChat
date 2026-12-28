import { Button } from '@librechat/client';
import { useTranslation } from 'react-i18next';
import type { ScheduleWaitAction, TScheduleMCPWait } from 'librechat-data-provider';
import { useClockFormat, useLocalize } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';

/**
 * A due run that waits for servers it cannot reach: until when, what happens then, and both ways
 * to end the wait now. The scheduler carries the choice out, so until the list says otherwise
 * the notice names what was chosen.
 */
export default function ScheduleMCPWait({
  wait,
  strict,
  busy,
  onDecide,
}: {
  wait: TScheduleMCPWait;
  strict: boolean;
  busy: boolean;
  /** Absent for a viewer who may not run the schedule. */
  onDecide?: (action: ScheduleWaitAction) => void;
}) {
  const localize = useLocalize();
  const hour12 = useClockFormat();
  const { i18n } = useTranslation();
  const { data: servers } = useMCPServersQuery();
  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
    wait.servers.map((server) => servers?.[server]?.title?.trim() || server),
  );
  const until = new Intl.DateTimeFormat(i18n.language, {
    hour: 'numeric',
    minute: '2-digit',
    hour12,
  }).format(new Date(wait.until));

  const text = () => {
    if (wait.decision === 'run') return localize('com_ui_schedule_wait_running', { 0: names });
    if (wait.decision === 'skip') return localize('com_ui_schedule_wait_skipping');
    return localize(strict ? 'com_ui_schedule_wait_skip' : 'com_ui_schedule_wait_run', {
      0: names,
      1: until,
    });
  };

  return (
    <div className="text-text-secondary space-y-2 text-xs" role="status">
      <p>{text()}</p>
      {onDecide != null && wait.decision == null && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => onDecide('run')}
          >
            {localize('com_ui_schedule_wait_run_now')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => onDecide('skip')}
          >
            {localize('com_ui_schedule_wait_skip_now')}
          </Button>
        </div>
      )}
    </div>
  );
}
