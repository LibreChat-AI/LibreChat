import { useMemo } from 'react';
import type { ScheduleMCPOutcome, TSchedule } from 'librechat-data-provider';
import { isServerBack, scheduleMCPRecoveryOutcomes } from './errors';
import { getMCPConnectionView } from '~/hooks/MCP/connection';
import { useMCPServersQuery } from '~/data-provider';
import { useMCPConnectionStatus } from '~/hooks';

/**
 * The server each schedule's row is to name, by schedule id: the one its due run waits for, the
 * one its last run was skipped for, or one its last run went without that is still not back.
 * Servers are read only when there is one to name, connections only when a run missed one.
 */
export default function useMissingServers(schedules?: readonly TSchedule[]): Map<string, string> {
  const missed = useMemo(() => {
    const found = new Map<string, ScheduleMCPOutcome[]>();
    for (const schedule of schedules ?? []) {
      const skipped = schedule.finishedAt != null && schedule.lastRun?.status === 'skipped_mcp';
      const outcomes = schedule.enabled || skipped ? scheduleMCPRecoveryOutcomes(schedule) : [];
      if (outcomes.length > 0) found.set(schedule.id, outcomes);
    }
    return found;
  }, [schedules]);
  const waiting = schedules?.some((schedule) => schedule.mcpWait != null) === true;
  const { data: servers } = useMCPServersQuery({ enabled: waiting || missed.size > 0 });
  const { connectionStatus } = useMCPConnectionStatus({ enabled: missed.size > 0 });

  return useMemo(() => {
    const names = new Map<string, string>();
    const title = (server: string) => servers?.[server]?.title?.trim() || server;
    for (const { id, mcpWait, lastRun } of schedules ?? []) {
      if (mcpWait?.servers[0] != null) {
        names.set(id, title(mcpWait.servers[0]));
        continue;
      }
      const outcomes = missed.get(id) ?? [];
      const still = outcomes.find(
        ({ server }, index) =>
          lastRun?.status === 'skipped_mcp' ||
          !isServerBack(
            outcomes[index],
            getMCPConnectionView(connectionStatus?.[server], undefined, undefined, {
              requestScoped: servers?.[server]?.requestScoped,
            }),
          ),
      );
      if (still != null) names.set(id, title(still.server));
    }
    return names;
  }, [schedules, missed, servers, connectionStatus]);
}
