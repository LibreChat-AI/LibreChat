import { createContext } from 'react';
import { atom } from 'jotai';
import type { PrimitiveAtom, WritableAtom } from 'jotai';
import type { Context } from 'react';

/**
 * The place inside each waiting call where its request can stand, by the id of the call. A call
 * whose group is closed again keeps its entry without a place, so it is still known to be in the
 * chat. One that was never drawn has no entry.
 */
export const seatsAtom: PrimitiveAtom<ReadonlyMap<string, HTMLElement | null>> = atom<
  ReadonlyMap<string, HTMLElement | null>
>(new Map<string, HTMLElement | null>());

/** The entry of a question whose call is not drawn. Its place is in the message then. */
export const askSpot = (id: string): string => `question:${id}`;

/** Providers can reuse a call id. Only the same pause can inherit a move or fold. */
export const seatKey = (actionId: string, call: string): string =>
  `${JSON.stringify(actionId)}:${call}`;

/** Requests moved into the chat, keyed by action and call. */
export const seatedCallsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** Requests folded inside the call, keyed by action and call. */
export const foldedSeatsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** Leaving the chat is temporary. Only ending the pause releases its positions. */
export const releaseSeatsAtom: WritableAtom<null, [string], void> = atom(
  null,
  (get, set, actionId: string) => {
    const prefix = seatKey(actionId, '');
    for (const positions of [seatedCallsAtom, foldedSeatsAtom]) {
      const current = get(positions);
      if (!current.length) continue;
      const next = current.filter((key) => !key.startsWith(prefix));
      if (next.length !== current.length) set(positions, next);
    }
  },
);

/** The paused actions whose requests a composer draws, at the field or in their calls. The chat
 *  draws no card of its own for them. */
export const heldActionsAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** The questions that are drawn live, in the chat or on the message field, by paused action. */
export const shownAsksAtom: PrimitiveAtom<readonly string[]> = atom<readonly string[]>([]);

/** What the row of a call opens and closes while its request stands in it: the request, in place of
 *  the call's own details, which would say the same again. */
export type Seat = { open: boolean; toggle: () => void };

export const SeatContext: Context<Seat | null> = createContext<Seat | null>(null);
