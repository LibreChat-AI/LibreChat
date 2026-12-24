/** What the turn of a followed conversation is refused with for good, before a run is on record. */
const FOLLOW_REFUSALS = ['WATCH_GONE', 'WATCH_STALE', 'WATCH_NOT_ALLOWED'] as const;

export type FollowRefusal = (typeof FOLLOW_REFUSALS)[number];

/** Whether a failed delivery's event has no run on record that would say what became of it. */
export function unrecorded(code: string): code is FollowRefusal {
  return (FOLLOW_REFUSALS as readonly string[]).includes(code);
}
