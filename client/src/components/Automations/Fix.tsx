import { useState } from 'react';
import { Button, Spinner } from '@librechat/client';
import type { TSchedule } from 'librechat-data-provider';
import type { MouseEvent } from 'react';
import type {
  MissingServer,
  MissingStep,
} from '~/components/SidePanel/Schedules/useMissingServers';
import { scheduleLastRunKey } from '~/components/SidePanel/Schedules/errors';
import useScheduleActions from '~/components/SidePanel/Schedules/actions';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useLocalize, useMCPServerManager } from '~/hooks';
import { useMCPRefresh } from '~/hooks/MCP/useMCPRefresh';

/**
 * The step that gets a schedule's server back, or makes up for the run it cost, taken from the
 * list without opening the schedule. Mounted only for a schedule with such a step, and it reads
 * the connection while it is, so the row changes by itself once the server works.
 */
export default function Fix({
  schedule,
  missing,
  step,
  onActed,
}: {
  schedule: TSchedule;
  missing: MissingServer;
  step: MissingStep;
  /** Called with the server once the owner acts on it. */
  onActed: (server: string) => void;
}) {
  const localize = useLocalize();
  const actions = useScheduleActions(schedule);
  const { initializeServer, isInitializing, getServerStatusIconProps, getConfigDialogProps } =
    useMCPServerManager();
  useMCPRefresh({ enabled: true });
  /** The last run a new one was started after. The list hears of the new run a little later,
   *  and until then it must not offer the same run twice. */
  const [started, setStarted] = useState<string | null>(null);
  const lastRunKey = scheduleLastRunKey(schedule);
  const dialog = getConfigDialogProps();
  const own = step.kind === 'connect' || step.kind === 'configure';
  const busy = own ? isInitializing(missing.server) : actions.running || actions.toggling;

  const act = (event: MouseEvent<HTMLButtonElement>) => {
    if (step.kind === 'run') return actions.runNow(() => setStarted(lastRunKey));
    if (step.kind === 'enable') return actions.toggle(true);
    onActed(missing.server);
    if (step.kind === 'configure') {
      return getServerStatusIconProps(missing.server).onConfigClick(event);
    }
    void initializeServer(missing.server);
  };

  if (step.kind === 'run' && started === lastRunKey) return null;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={busy}
        aria-busy={busy}
        aria-label={`${own ? missing.name : schedule.name}: ${localize(step.label)}`}
        onClick={act}
      >
        {busy && <Spinner className="size-3" aria-hidden="true" />}
        {localize(step.label)}
      </Button>
      {dialog != null && <MCPConfigDialog {...dialog} />}
    </>
  );
}
