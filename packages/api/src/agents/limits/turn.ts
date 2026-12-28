/** An owner with schedules that wait for a free place. */
export interface Waiting {
  owner: string;
  /** How many of the owner's schedules are running. */
  running: number;
  /** When the one that waits longest fell due, in milliseconds. */
  since: number;
}

/**
 * The order in which owners get free places: who has the fewest running goes first, then who
 * waits longest, so one owner with many cannot hold up the rest.
 */
export function byTurn(a: Waiting, b: Waiting): number {
  return a.running - b.running || a.since - b.since || (a.owner < b.owner ? -1 : 1);
}
