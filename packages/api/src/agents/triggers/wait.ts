import type { AgentTriggerDeliveryFailure, AgentTriggerWait } from '@librechat/data-schemas';
import { MANUAL_SUBSCRIPTION_EVENT, SUBSCRIPTION_SOURCE } from '~/agents/authority/context';

/** How long an event's run may wait to start when nothing sets it. */
export const START_WITHIN_MINUTES_DEFAULT = 60;
/** The code a run's start is refused with when its owner has no free place for it. */
export const PLACE_REFUSED = 'NO_FREE_PLACE';
/** A delivery given up because no place freed before its latest start. */
export const START_NO_CAPACITY = 'START_NO_CAPACITY';
/** A delivery given up because nothing tried to start it before its latest start. */
export const START_EXPIRED = 'START_EXPIRED';

/** The most runs that may wait to start for one trigger or API key when nothing sets it. */
export const MAX_WAITING_DEFAULT = 50;
/** The same for one person, over all their triggers and keys. */
export const MAX_WAITING_PER_USER_DEFAULT = 200;

/** How long event runs wait and how many may wait or run, as `endpoints.agents.events.runs` sets. */
export interface WaitSettings {
  concurrentPerUser?: number;
  concurrent?: number;
  startWithinMinutes?: number;
  maxWaiting?: number;
  maxWaitingPerUser?: number;
}

/** Reads `endpoints.agents.events.runs` as it stands now, so that a change to it needs no restart. */
export type ReadWaitSettings = () => Promise<WaitSettings | undefined>;

/** An event turned away because as many runs already wait to start as may. */
export class AgentTriggerQueueFullError extends Error {
  constructor() {
    super('Too many runs are waiting to start');
    this.name = 'AgentTriggerQueueFullError';
  }
}

export type StartGivenUp = typeof START_NO_CAPACITY | typeof START_EXPIRED;
export const STARTS_GIVEN_UP: ReadonlySet<string> = new Set([START_NO_CAPACITY, START_EXPIRED]);

/** How late a delivery that was never refused may still be tried, as after a server was away. */
export const UNTRIED_GRACE_MS: number = 5 * 60_000;

/** Whether an outside system's event starts the run: one a key posted or a subscription matched. */
export function fromOutside(event: unknown): boolean {
  if (event == null || typeof event !== 'object') return false;
  const { type, source } = event as { type?: unknown; source?: { type?: unknown } | null };
  return (
    source?.type === 'remote_api_key' ||
    (source?.type === SUBSCRIPTION_SOURCE && type !== MANUAL_SUBSCRIPTION_EVENT)
  );
}

/**
 * Whether a delivery starts a run that nobody is waiting on in person, so it waits for a free
 * place and is given up at its latest start. A manual run answers the person who asked for it,
 * and a steer joins a run that already has its place.
 */
export function waits(envelope: unknown): boolean {
  if (envelope == null || typeof envelope !== 'object') return false;
  const { mode, event } = envelope as { mode?: unknown; event?: unknown };
  if (mode !== 'fire' && mode !== 'continue') return false;
  return fromOutside(event);
}

/** What a delivery's wait is judged by. */
export interface Waiting {
  attempts: number;
  requeueCount?: number;
  wait?: AgentTriggerWait;
  history?: ReadonlyArray<{
    attempt: number;
    outcome: string;
    error?: Pick<AgentTriggerDeliveryFailure, 'certainty' | 'status'>;
  }>;
}

/** The delivery's wait as it stands, or a new one from `now` for a delivery that has none. */
export function waitOf(delivery: Waiting, now: number, windowMs: number): AgentTriggerWait {
  return delivery.wait ?? { by: new Date(now + windowMs), requeues: delivery.requeueCount ?? 0 };
}

/**
 * Whether an attempt may have started the run without saying so: a server that went away while
 * it tried, or an answer that never came. Only trying again settles it, with the same key.
 */
export function inDoubt({ attempts, history, wait }: Waiting): boolean {
  if (attempts === 0 || wait?.clear === attempts) return false;
  const last = history?.[history.length - 1];
  return !(
    last?.outcome === 'retry' &&
    last.attempt === attempts &&
    last.error?.certainty === 'definite'
  );
}

/** Why a claimed delivery is not tried any more, or nothing while it still may start. */
export function expired(delivery: Waiting, now: number): StartGivenUp | undefined {
  const { wait } = delivery;
  if (wait == null || inDoubt(delivery)) return undefined;
  if (wait.refusedAt != null) return wait.by.getTime() <= now ? START_NO_CAPACITY : undefined;
  return wait.by.getTime() + UNTRIED_GRACE_MS <= now ? START_EXPIRED : undefined;
}

/**
 * The wait of a delivery held up in its lane until `next`. It may start as late as the one it
 * is behind, and behind a run that is going its time does not run at all; one whose time is
 * already over gets none back.
 */
export function heldBack(
  wait: AgentTriggerWait,
  block: { reason?: 'active_handling'; startBy?: Date; parked?: true },
  { now, next, windowMs }: { now: number; next: Date; windowMs: number },
): AgentTriggerWait {
  let by = wait.by.getTime();
  if (by + UNTRIED_GRACE_MS > now) {
    const until =
      block.reason === 'active_handling' ? next.getTime() + windowMs : block.startBy?.getTime();
    by = Math.max(by, until ?? by);
  }
  return { ...wait, by: new Date(by), ...(block.parked && { parkedUntil: next }) };
}
