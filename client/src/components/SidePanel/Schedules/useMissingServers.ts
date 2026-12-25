import { useMemo } from 'react';
import type { ScheduleMCPOutcome, TSchedule } from 'librechat-data-provider';
import { isServerBack, scheduleMCPRecoveryOutcomes } from './errors';
import { getMCPConnectionView } from '~/hooks/MCP/connection';
import { useMCPServersQuery } from '~/data-provider';
import { useMCPConnectionStatus } from '~/hooks';

/**
 * The server each turned-on schedule's last run went without and that is still not back, by
 * schedule id. Connections are read only when some run missed a server.
 */
export default function useMissingServers(schedules?: readonly TSchedule[]): Map<string, string> {
  const missed = useMemo(() => {
    const found = new Map<string, ScheduleMCPOutcome[]>();
    for (const schedule of schedules ?? []) {
      const outcomes = schedule.enabled ? scheduleMCPRecoveryOutcomes(schedule) : [];
      if (outcomes.length > 0) found.set(schedule.id, outcomes);
    }
    return found;
  }, [schedules]);
  const enabled = missed.size > 0;
  const { data: servers } = useMCPServersQuery({ enabled });
  const { connectionStatus } = useMCPConnectionStatus({ enabled });

  return useMemo(() => {
    const names = new Map<string, string>();
    for (const [id, outcomes] of missed) {
      const still = outcomes.find(
        ({ server }, index) =>
          !isServerBack(
            outcomes[index],
            getMCPConnectionView(connectionStatus?.[server], undefined, undefined, {
              requestScoped: servers?.[server]?.requestScoped,
            }),
          ),
      );
      if (still != null) names.set(id, servers?.[still.server]?.title?.trim() || still.server);
    }
    return names;
  }, [missed, servers, connectionStatus]);
}
