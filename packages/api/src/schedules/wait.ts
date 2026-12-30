import type { ScheduleMCPOutcome, ScheduleWaitAction } from 'librechat-data-provider';
import type { FireableSchedule, ScheduleLimits } from './types';
import { computeNextRunAt, onceAt } from './cadence';

const MINUTE_MS = 60_000;

/** How long a run waits before its servers are checked again. */
export const RECHECK_MS: number = MINUTE_MS;

type WaitLimits = Pick<ScheduleLimits, 'mcpWaitMinutes' | 'startWithinMinutes' | 'once'>;

/**
 * When to check a due run's servers again and when to stop, or null to go on without the ones
 * that are down. Only a server that could not be reached is worth waiting for: it may just be starting. One the
 * last run already went without is taken to be down for longer, so an outage delays a schedule
 * once and not at every run. The wait never takes more than half the time the run may be late,
 * and ends a minute before the schedule's next run.
 */
export function recheckAt(
  schedule: FireableSchedule,
  outcomes: readonly ScheduleMCPOutcome[],
  scheduledFor: Date,
  now: Date,
  limits: WaitLimits,
): { at: Date; until: Date } | null {
  const minutes = limits.mcpWaitMinutes ?? 0;
  if (minutes <= 0) return null;
  const missing = outcomes.filter((item) => item.status !== 'ready');
  const down = missing.filter((item) => item.status === 'mcp_unavailable');
  // A strict schedule runs with every server or not at all: one that needs its owner decides it.
  if (schedule.mcpStrict === true && down.length < missing.length) return null;
  const before = new Set(
    schedule.lastRun?.mcp
      ?.filter((item) => item.status === 'mcp_unavailable')
      .map((item) => item.server),
  );
  if (!down.some((item) => !before.has(item.server))) return null;

  const once = onceAt(schedule.cadence) != null;
  const late = once ? limits.once.lateMinutes : limits.startWithinMinutes;
  const latest = scheduledFor.getTime() + Math.min(minutes, late / 2) * MINUTE_MS;
  const next = once
    ? null
    : computeNextRunAt({
        cadence: schedule.cadence,
        timezone: schedule.timezone,
        scheduleId: schedule.id,
        endsAt: schedule.endsAt,
        after: scheduledFor,
      });
  const until = next == null ? latest : Math.min(latest, next.getTime() - RECHECK_MS);
  if (now.getTime() >= until) return null;
  // The last check is at the end of the wait, which is the time its owner is told.
  const at = Math.min(now.getTime() + RECHECK_MS, until);
  return { at: new Date(at), until: new Date(until) };
}

/** How long after its moment a one-time schedule is still on time. */
export const ON_TIME_MS: number = 2 * MINUTE_MS;

/** When a run may start at the latest, by the limits of the deployment and of its owner. */
export function latestStart(
  schedule: Pick<FireableSchedule, 'cadence'>,
  scheduledFor: Date,
  limits: Pick<ScheduleLimits, 'startWithinMinutes' | 'once'>,
): Date {
  const windowMs =
    onceAt(schedule.cadence) != null
      ? Math.max(ON_TIME_MS, limits.once.lateMinutes * MINUTE_MS)
      : limits.startWithinMinutes * MINUTE_MS;
  return new Date(scheduledFor.getTime() + windowMs);
}

/** What the owner decided about the run due at `scheduledFor`, while it waited for a server. */
export function decisionOf(
  schedule: Pick<FireableSchedule, 'mcpWait'>,
  scheduledFor: Date,
): ScheduleWaitAction | undefined {
  const { mcpWait } = schedule;
  return mcpWait?.scheduledFor.getTime() === scheduledFor.getTime() ? mcpWait.decision : undefined;
}

/** Whether nothing but servers that could not be reached keeps the run from having them all. */
export function onlyUnreachable(outcomes: readonly ScheduleMCPOutcome[]): boolean {
  const missing = outcomes.filter((item) => item.status !== 'ready');
  return missing.length > 0 && missing.every((item) => item.status === 'mcp_unavailable');
}

/** Whether the owner's background sign-in is all that is missing. */
export const needsOnlySignIn = (outcomes: ScheduleMCPOutcome[]): boolean => {
  const missing = outcomes.filter(({ status }) => status !== 'ready');
  return missing.length > 0 && missing.every(({ signedOut }) => signedOut === true);
};
