import { logger } from '@librechat/data-schemas';
import { isOnceCadence, cadenceIntervalMinutes } from 'librechat-data-provider';
import type { ScheduleMethods, ISchedule } from '@librechat/data-schemas';
import type { ScheduledMCPIdentity } from 'librechat-data-provider';
import type { ScheduleLimits, ScheduleUserContext } from './types';
import type { RunGrantService } from '~/agents/authority/service';
import type { GrantOwner, GrantRenewal } from '~/auth/renewal';
import type { ScheduleWriteDeps } from './write';
import { computeNextRunAt, readCadence } from './cadence';
import { getSafeErrorMetadata } from '~/utils/errors';
import { RENEWAL_CONCURRENCY } from '~/auth/renewal';
import { mapWithConcurrency } from '~/utils/promise';

/** Whether the schedule is off only because its grant ran out: no server failed otherwise. */
export function stoppedByExpiry({
  enabled,
  disabledReason,
  lastRun,
}: Pick<ISchedule, 'enabled' | 'disabledReason' | 'lastRun'>): boolean {
  if (enabled || disabledReason !== 'mcp_reauth_required') return false;
  const failed = (lastRun?.mcp ?? []).filter(
    ({ status, skipped }) => status !== 'ready' && skipped !== true,
  );
  return failed.length > 0 && failed.every(({ reason }) => reason === 'consent_expired');
}

/** A schedule its owner paused, or that has no run left, is theirs to start again. */
const renewable = (schedule: ISchedule): boolean =>
  schedule.mcpConsent != null &&
  schedule.finishedAt == null &&
  (schedule.enabled || schedule.disabledReason != null);

/**
 * Renews what an owner's schedules may use when the owner signs in, and turns on again the ones
 * that stopped only because that had run out. The next run checks the agent, project and servers
 * as every run does, so a schedule with another problem is stopped again for that one.
 */
export function createScheduleRenewal(
  deps: {
    service: Pick<RunGrantService, 'refresh'>;
    methods: Pick<ScheduleMethods, 'getSchedulesByUser' | 'resumeSchedule'>;
    getLimits: (user: ScheduleUserContext) => Promise<ScheduleLimits>;
    findOwner: (id: string) => Promise<ScheduleUserContext | null>;
  } & Pick<ScheduleWriteDeps, 'filterOwnedFileIds' | 'markFilesUsed'>,
): GrantRenewal {
  async function resume(schedule: ISchedule, owner: GrantOwner, grant: string): Promise<boolean> {
    const user = await deps.findOwner(owner.ownerId);
    if (!user) return false;
    const limits = await deps.getLimits(user);
    if (!limits.enabled) return false;
    const { cadence, timezone, endsAt, id } = schedule;
    const wire = readCadence(cadence, timezone);
    if (!isOnceCadence(wire) && cadenceIntervalMinutes(wire, timezone) < limits.minIntervalMinutes)
      return false;
    const nextRunAt = computeNextRunAt({ cadence, timezone, endsAt, scheduleId: id });
    if (nextRunAt == null) return false;
    const files = [...new Set(schedule.file_ids)];
    if (files.length > 0) {
      const owned = await deps.filterOwnedFileIds(files, owner.ownerId);
      if (owned.length !== files.length) return false;
      await deps.markFilesUsed(files, owner.ownerId);
    }
    return deps.methods.resumeSchedule({
      id,
      userId: owner.ownerId,
      reason: 'mcp_reauth_required',
      configRevision: schedule.configRevision,
      grantRevision: grant,
      nextRunAt,
    });
  }

  return async (owner, signal) => {
    const schedules = await deps.methods.getSchedulesByUser(owner.ownerId);
    const held = schedules.filter(
      (schedule) => renewable(schedule) && (schedule.tenantId ?? null) === owner.tenantId,
    );
    await mapWithConcurrency(held, RENEWAL_CONCURRENCY, async (schedule) => {
      if (signal.aborted) return;
      const identity: ScheduledMCPIdentity = {
        scheduleId: schedule.id,
        ...owner,
        agentId: schedule.agent_id,
        invocationMode: 'delegated',
      };
      try {
        const grant = await deps.service.refresh(identity, { signal });
        if (!grant) return;
        const resumed =
          stoppedByExpiry(schedule) && (await resume(schedule, owner, grant.revision));
        if (grant.renewed || resumed)
          logger.info(
            `[signIn] Renewed what schedule ${schedule.id} may use from ` +
              `${new Date(grant.endedAtMs).toISOString()} to ` +
              `${new Date(grant.expiresAtMs).toISOString()}` +
              (resumed ? ' and turned it on again' : ''),
          );
      } catch (error) {
        logger.warn(
          `[signIn] Could not renew what schedule ${schedule.id} may use`,
          getSafeErrorMetadata(error),
        );
      }
    });
  };
}
