import { Cron } from 'croner';
import {
  cadenceToCron,
  isOnceCadence,
  toWholeMinute,
  cadenceIntervalMinutes,
  isValidCronExpression,
} from 'librechat-data-provider';
import type { TOnceCadence, TScheduleCadence } from 'librechat-data-provider';
import type { StoredCadence, ISchedule } from '@librechat/data-schemas';

export const SCHEDULE_JITTER_WINDOW_MS = 120_000;

/**
 * Cadence compilation and the interval floor live in `librechat-data-provider` so
 * the dialog validates against the exact rules this engine enforces. Re-exported
 * here to keep the engine's imports pointed at one schedules module.
 */
export { cadenceToCron, cadenceIntervalMinutes, isValidCronExpression };

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The hour, minute, day and month a zone's clock shows at an instant. */
function wallClock(
  at: Date,
  timezone: string,
): Record<'hour' | 'minute' | 'day' | 'month', number> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return { hour: read('hour'), minute: read('minute'), day: read('day'), month: read('month') };
}

/** The moment a stored cadence runs, when it runs only once. A damaged row may have none. */
export function onceAt(cadence: StoredCadence | undefined): Date | undefined {
  return cadence?.frequency === 'cron' && cadence.at != null ? new Date(cadence.at) : undefined;
}

/** What a cadence is stored as; `StoredCadence` says why one run is a yearly expression. */
export function storeCadence(cadence: TScheduleCadence, timezone: string): StoredCadence {
  if (!isOnceCadence(cadence)) return cadence;
  const at = toWholeMinute(new Date(cadence.at));
  const { hour, minute, day, month } = wallClock(at, timezone);
  return { frequency: 'cron', expression: `${minute} ${hour} ${day} ${month} *`, at };
}

/** A stored cadence as clients know it. */
export function readCadence(cadence: StoredCadence, timezone: string): TScheduleCadence {
  const at = onceAt(cadence);
  if (at == null) return cadence;
  const { hour, minute } = wallClock(at, timezone);
  const once: TOnceCadence = { frequency: 'once', at: at.toISOString(), hour, minute };
  return once;
}

/** Whether a schedule has a last run, after which it is finished rather than broken. */
export function hasEnd(schedule: Pick<ISchedule, 'cadence' | 'endsAt' | 'maxRuns'>): boolean {
  return schedule.endsAt != null || schedule.maxRuns != null || onceAt(schedule.cadence) != null;
}

/** Whether every one of a schedule's `maxRuns` has started. */
export function isUsedUp({ maxRuns, runsUsed }: Pick<ISchedule, 'maxRuns' | 'runsUsed'>): boolean {
  return maxRuns != null && (runsUsed ?? 0) >= maxRuns;
}

/** Whether the occurrence due then is one of the runs a schedule has used. */
export function isCounted({ runsUsedFor }: Pick<ISchedule, 'runsUsedFor'>, due: Date): boolean {
  return runsUsedFor?.some((counted) => counted.getTime() === due.getTime()) ?? false;
}

/** The schedule once the occurrence due then is counted, as `takeRun` leaves it. */
export function withRun<T extends Pick<ISchedule, 'maxRuns' | 'runsUsed' | 'runsUsedFor'>>(
  schedule: T,
  due: Date,
): T {
  if (schedule.maxRuns == null || isCounted(schedule, due)) return schedule;
  return {
    ...schedule,
    runsUsed: (schedule.runsUsed ?? 0) + 1,
    runsUsedFor: [...(schedule.runsUsedFor ?? []), due],
  };
}

/** Whether a repeating schedule was armed past its end, as a server that knows no end does. */
export function isPastEnd({ id, endsAt }: Pick<ISchedule, 'id' | 'endsAt'>, due: Date): boolean {
  return endsAt != null && due.getTime() - scheduleJitterMs(id) > endsAt.getTime();
}

/** Whether it was armed before its start, likewise by a server that knows no start. */
export function isBeforeStart(
  { id, startsAt }: Pick<ISchedule, 'id' | 'startsAt'>,
  due: Date,
): boolean {
  return startsAt != null && due.getTime() - scheduleJitterMs(id) < startsAt.getTime();
}

/**
 * Deterministic per-schedule jitter so fleet-wide fire spikes (everyone at
 * 9:00) spread across a window while each schedule's displayed next-run time
 * stays stable across recomputations.
 */
export function scheduleJitterMs(
  scheduleId: string,
  windowMs: number = SCHEDULE_JITTER_WINDOW_MS,
): number {
  let hash = 5381;
  for (let i = 0; i < scheduleId.length; i++) {
    hash = ((hash << 5) + hash + scheduleId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % windowMs;
}

export interface ComputeNextRunParams {
  cadence: StoredCadence;
  timezone: string;
  scheduleId: string;
  /** A repeating schedule runs no occurrence after this instant. */
  endsAt?: Date;
  /** Nor one before this instant. */
  startsAt?: Date;
  /** Occurrences at or before this instant are skipped (misfire skip-forward). */
  after?: Date;
  disableJitter?: boolean;
}

/**
 * Next fire instant strictly after `after` (default now), jitter applied.
 * DST semantics are croner's behavior (locked by cadence.spec.ts): a
 * spring-forward gap occurrence fires shifted to the first valid instant
 * (02:30 → 03:30); fall-back ambiguity fires the first occurrence only.
 *
 * A one-time schedule runs at its own moment, with no jitter, and has no next run after it.
 * `startsAt` and `endsAt` are held against the occurrence itself, so the jitter never costs one
 * its run.
 */
export function computeNextRunAt(params: ComputeNextRunParams): Date | null {
  const once = onceAt(params.cadence);
  if (once != null) {
    return once.getTime() > (params.after ?? new Date()).getTime() ? once : null;
  }
  // A malformed stored schedule (e.g. an invalid timezone inserted before
  // validation or by an admin script) makes croner throw at construction. Treat
  // an uncomputable next run as null — the same signal as "no future occurrence"
  // — so the engine disables it (`invalid_schedule`) rather than throwing out of
  // a tick every time the lease expires and starving other due schedules.
  try {
    const cron = new Cron(cadenceToCron(params.cadence), {
      timezone: params.timezone,
      paused: true,
    });
    const base = params.after ?? new Date();
    const jitter = params.disableJitter === true ? 0 : scheduleJitterMs(params.scheduleId);
    // The jittered instant is `cronOccurrence + jitter`. To return the first one
    // strictly after `base`, find the first cron occurrence after `base - jitter`
    // (occurrence O > base - jitter ⇒ O + jitter > base). Querying from `base`
    // directly would skip an occurrence whose jittered time is still in the future
    // but whose unjittered time already passed (e.g. an hourly :00 created at
    // 12:00:30 with 90s jitter must fire at 12:01:30, not 13:01:30).
    const from = Math.max(base.getTime() - jitter, (params.startsAt?.getTime() ?? 0) - 1);
    const next = cron.nextRun(new Date(from));
    if (next == null || (params.endsAt != null && next > params.endsAt)) {
      return null;
    }
    return new Date(next.getTime() + jitter);
  } catch {
    return null;
  }
}

/** The next run of a schedule as it stands, or null where its end or its `maxRuns` leaves none. */
export function nextRunOf(
  schedule: Pick<
    ISchedule,
    'id' | 'cadence' | 'timezone' | 'startsAt' | 'endsAt' | 'maxRuns' | 'runsUsed'
  >,
  after?: Date,
): Date | null {
  if (isUsedUp(schedule)) return null;
  const { id, cadence, timezone, startsAt, endsAt } = schedule;
  return computeNextRunAt({ cadence, timezone, startsAt, endsAt, scheduleId: id, after });
}
