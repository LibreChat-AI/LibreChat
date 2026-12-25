import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { FireableSchedule, ScheduleLimits } from './types';
import { computeNextRunAt, onceAt } from './cadence';

const MINUTE_MS = 60_000;

/** How long a run waits before its servers are checked again. */
export const RECHECK_MS: number = MINUTE_MS;

type WaitLimits = Pick<ScheduleLimits, 'mcpWaitMinutes' | 'startWithinMinutes' | 'once'>;

/**
 * When to check a due run's servers again, or null to go on without the ones that are down.
 * Only a server that could not be reached is worth waiting for: it may just be starting. One the
 * last run already went without is taken to be down for longer, so an outage delays a schedule
 * once and not at every run. The wait never takes more than half the time the run may be late,
 * nor reaches the schedule's next run.
 */
export function recheckAt(
  schedule: FireableSchedule,
  outcomes: readonly ScheduleMCPOutcome[],
  scheduledFor: Date,
  now: Date,
  limits: WaitLimits,
): Date | null {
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
  const at = new Date(now.getTime() + RECHECK_MS);
  const until = scheduledFor.getTime() + Math.min(minutes, late / 2) * MINUTE_MS;
  if (at.getTime() > until) return null;
  if (once) return at;
  const next = computeNextRunAt({
    cadence: schedule.cadence,
    timezone: schedule.timezone,
    scheduleId: schedule.id,
    after: scheduledFor,
  });
  return next != null && next.getTime() <= at.getTime() ? null : at;
}
