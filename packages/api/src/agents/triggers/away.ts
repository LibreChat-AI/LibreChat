import type { AgentTriggerAway } from '@librechat/data-schemas';
import type { Waiting } from './wait';
import { inDoubt, UNTRIED_GRACE_MS } from './wait';

/** The soonest and the latest that a waiting run is tried again. */
const FIRST_TRY_MS = 5_000;
const LAST_TRY_MS = 60_000;
/** Every waiting run is tried within a minute, so a longer silence says nothing of an absence. */
const SAME_ABSENCE_MS = 2 * LAST_TRY_MS;

/** How long the run process is away, as far as the tries of this server tell. */
export interface Absence {
  /** Takes note of a try that no run process took. Answers since when that is so. */
  refused: (at: Date) => Date;
  /** Takes note of a run that was taken. */
  over: () => void;
}

export function createAbsence(): Absence {
  let since: Date | undefined;
  let last = 0;
  return {
    refused: (at) => {
      if (since == null || at.getTime() - last > SAME_ABSENCE_MS) since = at;
      last = at.getTime();
      return since;
    },
    over: () => {
      since = undefined;
    },
  };
}

interface Delivery extends Waiting {
  away?: AgentTriggerAway;
  /** When its source wants the run to have started at the latest. */
  startBy?: Date;
  createdAt: Date;
}

/**
 * The wait of a run as it stands, or a new one. A run queued during the absence waits from then on.
 * One that was held up behind another waits from the start of the absence: a line of messages is
 * not given the whole time once for each of them.
 */
export function awayOf(delivery: Delivery, absentSince: Date, now: Date): AgentTriggerAway {
  if (delivery.away != null) return delivery.away;
  const requeues = delivery.requeueCount ?? 0;
  if (requeues > 0) return { since: now, requeues };
  const since = Math.max(delivery.createdAt.getTime(), absentSince.getTime());
  return { since: new Date(Math.min(since, now.getTime())), requeues };
}

/** Until when the run may start: the setting, or the latest start its source gave it if sooner. */
export function awayUntil(delivery: Delivery, away: AgentTriggerAway, withinMs: number): Date {
  const until = [away.since.getTime() + withinMs];
  if (delivery.wait != null) until.push(delivery.wait.by.getTime());
  /** Someone who queues a run again after it was given up wants it although it is late. */
  if (delivery.startBy != null && away.requeues === 0) until.push(delivery.startBy.getTime());
  return new Date(Math.min(...until));
}

/**
 * Whether the time of a waiting run was over long before this try, as after a stop of all web
 * processes. The next try of a run that waits is always due within its time. One that was held up
 * for another reason since then is due later, and is left to the rules of that reason.
 */
export function overdue(
  delivery: Delivery & { away: AgentTriggerAway; availableAt: Date },
  now: Date,
  withinMs: number,
): boolean {
  if (delivery.wait?.refusedAt != null || mayHaveStarted(delivery)) return false;
  const until = awayUntil(delivery, delivery.away, withinMs).getTime();
  return delivery.availableAt.getTime() <= until && until + UNTRIED_GRACE_MS <= now.getTime();
}

/**
 * When the run is tried again: after about as long as it waited already, within the two bounds, and
 * at the end of its time once more. No two runs wait equally long, so they do not all start in the
 * moment the run process is back.
 */
export function nextTry(
  away: AgentTriggerAway,
  until: Date,
  now: Date,
  random: () => number,
): Date {
  const waited = now.getTime() - away.since.getTime();
  const delay = Math.min(Math.max(waited, FIRST_TRY_MS), LAST_TRY_MS) * (0.5 + random() / 2);
  return new Date(Math.min(now.getTime() + Math.ceil(delay), until.getTime()));
}

/**
 * Whether an earlier try may have started the run: it ended without an answer, or with one that a
 * server gives also for a run it has accepted. Such a run is never called missed.
 */
export function mayHaveStarted(delivery: Waiting): boolean {
  if (delivery.attempts === 0) return false;
  const status = delivery.history?.[delivery.history.length - 1]?.error?.status ?? 0;
  return inDoubt(delivery) || status >= 500 || status === 408 || status === 409;
}
