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
export function hasEnd(schedule: Pick<ISchedule, 'cadence' | 'endsAt'>): boolean {
  return schedule.endsAt != null || onceAt(schedule.cadence) != null;
}

/** Whether a repeating schedule was armed past its end, as a server that knows no end does. */
export function isPastEnd({ id, endsAt }: Pick<ISchedule, 'id' | 'endsAt'>, due: Date): boolean {
  return endsAt != null && due.getTime() - scheduleJitterMs(id) > endsAt.getTime();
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
 * `endsAt` is held against the occurrence itself, so the jitter never costs one its run.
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
    const next = cron.nextRun(new Date(base.getTime() - jitter));
    if (next == null || (params.endsAt != null && next > params.endsAt)) {
      return null;
    }
    return new Date(next.getTime() + jitter);
  } catch {
    return null;
  }
}
