export type Name = 'before' | 'after';

/** The folder in `--builds` that each side runs from. */
export type Pair = Record<Name, string>;

export interface Seat {
  /** Whose server starts first. */
  first: Name;
  /** Who is warmed up first and gets the first measured block. */
  lead: Name;
  places: Pair;
}

/**
 * How a round of `first.mts` treats its two sides. Each of the three changes a server's speed by a
 * few percent whichever build it runs, so the sides take turns: in every four rounds each side has
 * each seat twice, and no two of the three go together.
 */
export function seats(round: number): Seat {
  const step = round % 4;
  return {
    first: step % 2 ? 'after' : 'before',
    lead: step === 0 || step === 3 ? 'before' : 'after',
    places: step < 2 ? { before: 'a', after: 'b' } : { before: 'b', after: 'a' },
  };
}
