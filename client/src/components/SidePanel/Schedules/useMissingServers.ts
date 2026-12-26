import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { ScheduleMCPOutcome, TSchedule } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import {
  getMCPConnectionView,
  getMCPOwner,
  reconcileMCPConnectResult,
} from '~/hooks/MCP/connection';
import { recoveryOf, isServerBack, needsRunToTell, scheduleMCPRecoveryOutcomes } from './errors';
import { useAuthContext, useMCPConnectionStatus } from '~/hooks';
import { useMCPServersQuery } from '~/data-provider';
import { mcpConnectResultsAtom } from '~/store/mcp';

/** The one step a list offers for a server: get it back, or make up for what it cost. */
export interface MissingStep {
  kind: 'connect' | 'configure' | 'run' | 'enable';
  label: TranslationKeys;
}

export interface MissingServer {
  server: string;
  /** The name to show. */
  name: string;
  /** Why the run went without it. Absent while a due run still waits for it. */
  status?: ScheduleMCPOutcome['status'];
  /** It works again; what is left is the run or the schedule it held up. */
  back?: boolean;
  step?: MissingStep;
}

/** The refusals that switch a schedule off until its owner signs in to a server or sets it up. */
const turnedOff = (schedule: TSchedule): boolean =>
  !schedule.enabled &&
  (schedule.disabledReason === 'mcp_reauth_required' ||
    schedule.disabledReason === 'mcp_configuration_missing');

/** What the owner can fix comes before what they can only try, and that before what only a run
 *  can tell, so a run is offered once nothing else is left to do. */
const RANK: Record<MissingStep['kind'], number> = { configure: 0, connect: 1, enable: 2, run: 2 };
const rankOf = ({ status, step }: MissingServer): number => {
  if (step == null) return 1;
  return step.kind === 'connect' && status === 'mcp_reauth_required' ? 0 : RANK[step.kind];
};

/**
 * The server each schedule's row is to name, by schedule id: the one its due run waits for, the
 * one its last run was skipped for, or one its last run went without that is still not back.
 * Servers are read only when there is one to name, connections only when a run missed one.
 */
export default function useMissingServers(
  schedules?: readonly TSchedule[],
  /** The servers the owner acted on from the list. The rows of the schedules that missed one
   *  stay once it is back, to offer the run that went without it. */
  acted?: ReadonlySet<string>,
): Map<string, MissingServer> {
  const missed = useMemo(() => {
    const found = new Map<string, ScheduleMCPOutcome[]>();
    for (const schedule of schedules ?? []) {
      const skipped = schedule.finishedAt != null && schedule.lastRun?.status === 'skipped_mcp';
      const outcomes =
        schedule.enabled || skipped || turnedOff(schedule)
          ? scheduleMCPRecoveryOutcomes(schedule).filter(({ status }) => status !== 'ready')
          : [];
      if (outcomes.length > 0) found.set(schedule.id, outcomes);
    }
    return found;
  }, [schedules]);
  const waiting = schedules?.some((schedule) => schedule.mcpWait != null) === true;
  const { data: servers } = useMCPServersQuery({ enabled: waiting || missed.size > 0 });
  const { connectionStatus, readStartedAt, pending } = useMCPConnectionStatus({
    enabled: missed.size > 0,
  });
  const { user } = useAuthContext();
  const results = useAtomValue(mcpConnectResultsAtom);
  const owner = getMCPOwner(user);

  return useMemo(() => {
    const named = new Map<string, MissingServer>();
    const nameOf = (server: string) => servers?.[server]?.title?.trim() || server;
    for (const schedule of schedules ?? []) {
      const { id, mcpWait, lastRun } = schedule;
      if (mcpWait?.servers[0] != null) {
        named.set(id, { server: mcpWait.servers[0], name: nameOf(mcpWait.servers[0]) });
        continue;
      }
      const outcomes = missed.get(id) ?? [];
      if (outcomes.length === 0) continue;
      const passed = lastRun?.status === 'skipped_mcp';
      const run: MissingStep = {
        kind: 'run',
        label: passed ? 'com_ui_schedule_run_now' : 'com_ui_schedule_mcp_run_again',
      };
      const still = outcomes.flatMap((outcome): MissingServer[] => {
        const { server } = outcome;
        const status = connectionStatus?.[server];
        const result = results[server];
        // A server that connects when it is needed reads as idle again right after it was
        // reached, so a try from here that worked counts by itself.
        const operation =
          result &&
          reconcileMCPConnectResult(result, status, servers?.[server], owner, readStartedAt);
        const view = getMCPConnectionView(status, undefined, operation, {
          requestScoped: servers?.[server]?.requestScoped,
          readStartedAt,
        });
        if (isServerBack(outcome, view)) return [];
        const missing = { server, status: outcome.status, name: nameOf(server) };
        // One this user cannot see is fixed on the agent, which the schedule itself points to.
        // Until the first status answer, a server may well be back, so nothing is asked for yet.
        if (pending || servers?.[server] == null) return [missing];
        return [{ ...missing, step: needsRunToTell(outcome, view) ? run : recoveryOf(outcome) }];
      });
      if (still.length > 0) {
        named.set(
          id,
          still.reduce((first, item) => (rankOf(item) < rankOf(first) ? item : first)),
        );
        continue;
      }
      const mended = outcomes.find((outcome) => acted?.has(outcome.server) === true);
      const { server, status } = mended ?? outcomes[0];
      const back = { server, status, name: nameOf(server), back: true };
      if (turnedOff(schedule)) {
        named.set(id, { ...back, step: { kind: 'enable', label: 'com_ui_automations_turn_on' } });
      } else if (passed || mended != null) {
        named.set(id, { ...back, step: run });
      }
    }
    return named;
  }, [schedules, missed, servers, connectionStatus, readStartedAt, pending, results, owner, acted]);
}
